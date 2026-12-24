const http = require('http'), crypto = require('crypto'), {DatabaseSync} = require('node:sqlite');
if (!require('node:fs').existsSync(process.env.DB || 'data.db') && !validNewPassword(process.env.ADMIN_PW))
  throw Error('Set ADMIN_PW to at least 6 characters for first start');
const sourceFile = process.env.DB || 'data.db'
const localSnapshots = true
if (require.main === module && sourceFile !== ':memory:' && require('node:fs').existsSync(sourceFile) && require('node:fs').statSync(sourceFile).size) {
  const probe = new DatabaseSync(sourceFile, {readOnly: true})
  const upgrade = !probe.prepare('PRAGMA table_info(payments)').all().some(c => c.name === 'discount') || !probe.prepare('PRAGMA table_info(designs)').all().some(c => c.name === 'maxPrice')
  probe.close()
  if (upgrade) require('./backup').snapshot()
}
const db = new DatabaseSync(process.env.DB || 'data.db');
try {
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL')
} catch {}
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT UNIQUE,pw TEXT,role TEXT,active INT DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,uid INT,ts INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS designs(no TEXT PRIMARY KEY,name TEXT,sale INT DEFAULT 0 CHECK(sale>=0),dmg INT DEFAULT 0 CHECK(dmg>=0),qua INT DEFAULT 0 CHECK(qua>=0));
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY,name TEXT,mobile TEXT UNIQUE,active INT DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,cid INT,status TEXT,created TEXT);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY,oid INT,no TEXT,qty INT CHECK(qty>0),rate REAL,ready INT DEFAULT 0,disp INT DEFAULT 0,can INT DEFAULT 0,billed INT DEFAULT 0,bo INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY,ts TEXT,type TEXT,no TEXT,qty INT,ref TEXT,uid INT,note TEXT);
CREATE TABLE IF NOT EXISTS dispatches(id INTEGER PRIMARY KEY,status TEXT,vehicle TEXT,driver TEXT,phone TEXT,freight REAL,paid REAL DEFAULT 0,invoice INT);
CREATE TABLE IF NOT EXISTS dlines(id INTEGER PRIMARY KEY,did INT,item INT,qty INT);
CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY,cid INT,lines TEXT,freight REAL DEFAULT 0,total REAL,paid REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY,inv INT,amount REAL,mode TEXT,ts TEXT);
CREATE TABLE IF NOT EXISTS rates(id INTEGER PRIMARY KEY,cid INT,no TEXT,type TEXT,rate REAL,ref TEXT,ts TEXT);
CREATE TABLE IF NOT EXISTS returns(id INTEGER PRIMARY KEY,cid INT,no TEXT,s INT,x INT,q INT,reason TEXT,ref TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,ts TEXT,uid INT,action TEXT,ref TEXT,detail TEXT);
CREATE TABLE IF NOT EXISTS inquiries(id INTEGER PRIMARY KEY,cid INT,no TEXT,rate REAL,qty INT,note TEXT,status TEXT DEFAULT 'Pending',followup TEXT,created TEXT,uid INT);`);
// Only pass schema constants here. SQLite cannot bind identifiers as parameters.
// Check the schema first so a failed upgrade cannot be mistaken for a duplicate column.

function ensureColumns(table, definitions) {
  const existing = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name))
  for (const definition of definitions) {
    const [name] = definition.split(' ')
    if (!existing.has(name)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + definition)
  }
}

ensureColumns('items', ['bo INT DEFAULT 0'])
ensureColumns('sessions', ['ts INT DEFAULT 0'])
ensureColumns('designs', ['active INT DEFAULT 1'])
ensureColumns('invoices', ['void INT DEFAULT 0', 'created TEXT'])
ensureColumns('dispatches', ['spot INT DEFAULT 0', 'confirmed TEXT'])
db.exec(`
 CREATE INDEX IF NOT EXISTS line_design ON items(no,oid);
 CREATE INDEX IF NOT EXISTS line_order ON items(oid);
 CREATE INDEX IF NOT EXISTS slip_item ON dlines(item);
 CREATE INDEX IF NOT EXISTS rate_profile ON rates(cid,no);
`);

const money = x => {
  const v = Number(x ?? 0);
  if (!Number.isFinite(v) || v < 0 || v > 1e10 || r2(v) !== v) bad('Enter a non-negative amount with up to two decimals');
  return v
};
const allocated = id => one("SELECT COALESCE(SUM(qty),0) n FROM dlines JOIN dispatches ON did=dispatches.id WHERE item=? AND status IN ('Draft','Loading')", id).n;
const watchers = new Set();
// A new process gets a new revision, so open dashboards also refresh after restarts.
let dashboardRevision = crypto.randomUUID()
// Shared staff views only. Booking and dispatch always validate against SQLite.
const stockViews = new Map()
function stockView(key, load) {
  if (!stockViews.has(key)) stockViews.set(key, load())
  return stockViews.get(key)
}

// Classify matched route templates, never customer-supplied IDs. Unknown writes
// conservatively invalidate every view. All writes still signal other tabs.
const nonStockPosts = new Set([
  '/customers', '/customers/:id/details', '/customers/:id/cart/add', '/cart/autosave',
  '/inquiries', '/invoices', '/invoices/:id/pay', '/invoices/:id/void',
  '/customers/:id/settle', '/receipts/:id/reverse', '/dispatches/:id/pay'
])
const inventoryRoutes = new Set([
  '/purchases', '/adjustments', '/stock/move', '/returns', '/customers/:id/checkout',
  '/orders/:id', '/orders/:id/cart', '/orders/:id/cancel', '/items/:id', '/items/:id/edit',
  '/dispatches', '/dispatches/:id', '/dispatches/:id/confirm', '/dispatches/:id/complete',
  '/dispatches/:id/abandon', '/dispatches/:id/loading', '/dispatches/:id/release'
])
function notifyStock(route) {
  if (inventoryRoutes.has(route.path)) {
    stockViews.delete('designs')
    stockViews.delete('issues')
  } else if (route.m !== 'POST' || !nonStockPosts.has(route.path)) {
    stockViews.clear()
  }
  dashboardRevision = crypto.randomUUID()
  for (const end of [...watchers]) end()
}

const all = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => Number(db.prepare(s).run(...a).lastInsertRowid);
const FAIL = Object.create(null);
const now = () => new Date().toISOString(), bad = (m, c = 400) => {
  throw Object.assign(new Error(m), {code: c})
};
// Handlers must stay synchronous. Commit the business change and its retry
// record together before notifying any clients waiting for stock updates.

function tx(handler) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = handler()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
const hash = (p, s = crypto.randomBytes(8).toString('hex')) => s + ':' + crypto.scryptSync(p, s, 32).toString('hex');
const check = (p, h) => hash(p, h.split(':')[0]) === h;
const log = (type, no, qty, ref, uid, note = '') => run('INSERT INTO ledger(ts,type,no,qty,ref,uid,note) VALUES(?,?,?,?,?,?,?)', now(), type, no, qty, String(ref), uid, note);
const aud = (uid, action, ref, detail = '') => run('INSERT INTO audit(ts,uid,action,ref,detail) VALUES(?,?,?,?,?)', now(), uid, action, String(ref), detail);
const rate = (cid, no, type, r, ref) => run('INSERT INTO rates(cid,no,type,rate,ref,ts) VALUES(?,?,?,?,?,?)', cid, no, type, r, String(ref), now());
const r2 = n => Math.round(n * 100) / 100, rt = v => {
  v = Number(v || 0);
  if (!(v >= 0)) bad('Rate cannot be negative');
  return money(v)
}, mob = m => {
  const d = String(m || '').replace(/\D/g, '');
  if (d.length < 7 || d.length > 15) bad('Enter a valid mobile number');
  return String(m).trim()
};
const pos = (v, n) => {
  v = Number(v);
  if (!Number.isSafeInteger(v) || v <= 0 || v > 100000000) bad(n + ' must be a positive whole number');
  return v
};
// Both the catalogue and the single-design view use the same stock rules.
// Backorders count towards demand but do not tie up saleable boxes.
const demandTotals = `
  SUM(i.qty - i.disp - i.can) booked,
  SUM(i.bo) backordered,
  SUM(i.qty - i.disp - i.can - i.bo) held
  FROM items i JOIN orders o ON o.id = i.oid
  WHERE o.status = 'Confirmed'`

function stock(no) {
  const design = one('SELECT * FROM designs WHERE no=?', no)
  if (!design) bad('Unknown design ' + no, 404)
  const demand = one('SELECT ' + demandTotals + ' AND i.no=?', no)
  const reserved = demand.held ?? 0
  return {
    ...tileInfo(no),
    maxPrice: design.maxPrice,
    booked: demand.booked ?? 0,
    backordered: (demand.booked ?? 0) - reserved,
    no,
    name: design.name,
    physical: design.sale + design.dmg + design.qua,
    saleable: design.sale,
    reserved,
    available: design.sale - reserved,
    damaged: design.dmg,
    quarantined: design.qua
  }
}
const live = no => {
  const s = stock(no);
  if (!one('SELECT active a FROM designs WHERE no=?', no).a) bad('Design is deactivated');
  return s
};
const item = id => one('SELECT * FROM items WHERE id=?', id) || bad('Unknown item ' + id, 404);
const rem = i => i.qty - i.disp - i.can;
// Confirmed orders retain their stored status for inventory queries.
// Derive the display status from live lines, prioritising dispatch over shortages.

function orderStatus(orderId) {
  const order = one('SELECT status FROM orders WHERE id=?', orderId)
  if (!order) bad('Unknown order', 404)
  const lines = all('SELECT qty, can, disp, bo FROM items WHERE oid=?', orderId)
  if (order.status === 'Draft') {
    return lines.length && lines.every(line => line.can >= line.qty) ? 'Cancelled' : 'Draft'
  }
  const total = field => lines.reduce((sum, line) => sum + line[field], 0)
  const cancelled = total('can')
  const active = total('qty') - cancelled
  const dispatched = total('disp')
  if (active === 0) return 'Cancelled'
  if (dispatched >= active) return 'Fully Dispatched'
  if (dispatched > 0) return 'Partially Dispatched'
  if (total('bo') > 0) return 'Backordered'
  return cancelled > 0 ? 'Partially Cancelled' : 'Confirmed'
}

// Start each line fully backordered. Reserving one line immediately reduces
// availability for the next, even when both refer to the same design.

function confirmOrder(oid, uid, allowBackorder) {
  const order = one('SELECT * FROM orders WHERE id=?', oid);
  if (!order) bad('Unknown order', 404);
  if (order.status !== 'Draft') bad('Order is not a draft');
  const lines = all('SELECT * FROM items WHERE oid=? AND qty>can ORDER BY id', oid);
  if (!lines.length) bad('Order has no active items');
  run("UPDATE orders SET status='Confirmed' WHERE id=?", oid);
  run('UPDATE items SET bo=qty-can-disp WHERE oid=?', oid);
  lines.forEach(line => {
    const requested = line.qty - line.can, available = Math.max(0, stock(line.no).available), reservedQty = Math.min(available, requested);
    if (reservedQty < requested && !allowBackorder) bad(`Cannot reserve ${requested} of ${designLabel(line.no)}: only ${available} available, short by ${requested - available}. Purchase more stock first or confirm as backorder.`, 409);
    run('UPDATE items SET bo=? WHERE id=?', requested - reservedQty, line.id);
    rate(order.cid, line.no, 'Agreed', line.rate, oid);
    if (reservedQty > 0) log('Reserve', line.no, reservedQty, oid, uid);
    if (reservedQty < requested) log('Backorder', line.no, requested - reservedQty, oid, uid, 'awaiting stock')
  });
  aud(uid, allowBackorder ? 'Order confirmed (backorder allowed)' : 'Order confirmed', oid);
  return combineOrders(order.cid, uid, oid)
}
// Preserve booking priority after multiple orders have been merged.

function allocateBackorders(no, uid) {
  all("SELECT i.* FROM items i JOIN orders o ON o.id=i.oid WHERE o.status='Confirmed' AND i.no=? AND i.bo>0 ORDER BY COALESCE(i.sourceOrder,o.id),i.id", no).forEach(line => {
    const available = stock(no).available;
    if (available <= 0) return;
    const reservedQty = Math.min(available, line.bo);
    run('UPDATE items SET bo=bo-? WHERE id=?', reservedQty, line.id);
    log('Reserve', no, reservedQty, line.oid, uid, 'backorder fulfilled')
  })
}
const fstatus = d => !d.freight && !d.spot ? 'Customer expected to pay' : d.paid >= d.freight ? 'Paid' : d.paid > 0 ? 'Partially Paid' : 'Pending';

function pendingFreight(cid) {
  return all(`SELECT d.id,d.freight FROM dispatches d WHERE d.status IN ('Confirmed','Completed')
 AND d.spot=0 AND d.freight>0 AND d.invoice IS NULL AND EXISTS
 (SELECT 1 FROM dlines l JOIN items i ON i.id=l.item JOIN orders o ON o.id=i.oid WHERE l.did=d.id AND o.cid=?)`, cid)
}

function linkFreight(rows, invoice, uid) {
  for (const row of rows) {
    run('UPDATE dispatches SET invoice=? WHERE id=?', invoice, row.id)
    aud(uid, 'Freight billed', row.id, 'invoice ' + invoice)
  }
}
const dcust = did => one('SELECT o.cid FROM dlines l JOIN items i ON i.id=l.item JOIN orders o ON o.id=i.oid WHERE l.did=? LIMIT 1', did).cid;

const R = [];
const add = (m, p, roles, h) => R.push({m, path: p, re: new RegExp('^' + p.replace(/:\w+/g, '([^/]+)') + '$'), roles, h});
const A = 'admin', S = 'sales', G = 'godown', AC = 'accounts', RC = 'reception', ALL = [A, S, G, AC], STAFF = [...ALL, RC];
// New payment information is additive. Original receipts are immutable.
tx(() => {
  const cols = all('PRAGMA table_info(payments)').map(c => c.name)
  for (const col of ['operator INTEGER', 'reference TEXT', 'reversed TEXT', 'reason TEXT', 'reversedBy INTEGER', 'discount REAL NOT NULL DEFAULT 0', 'advanceOrder INTEGER', 'customerId INTEGER REFERENCES customers(id)']) {
    if (!cols.includes(col.split(' ')[0])) db.exec('ALTER TABLE payments ADD COLUMN ' + col)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS request_log(
  user_id INTEGER, request_id TEXT, digest TEXT, response TEXT, created INTEGER,
  PRIMARY KEY(user_id,request_id));
  CREATE INDEX IF NOT EXISTS request_age ON request_log(created);
  CREATE INDEX IF NOT EXISTS payment_date ON payments(ts);
  CREATE INDEX IF NOT EXISTS invoice_customer ON invoices(cid);
  CREATE INDEX IF NOT EXISTS chronological_audit ON audit(ts);
  CREATE UNIQUE INDEX IF NOT EXISTS transfer_ref ON payments(mode,reference COLLATE NOCASE)
  WHERE reversed IS NULL AND reference IS NOT NULL AND reference<>'' AND mode<>'Cash'`)
})

function executeRequest(req, path, user, body, handler) {
  const key = req.headers['idempotency-key']
  if (!key || !user || req.method === 'GET' || ['/customers/search', '/logout', '/me/password'].includes(path) || path.startsWith('/users')) return handler()
  if (!/^[a-zA-Z0-9-]{12,80}$/.test(key)) bad('Invalid request number')
  const digest = crypto.createHash('sha256').update(JSON.stringify([req.method, path, body])).digest('hex')
  const prev = one('SELECT * FROM request_log WHERE user_id=? AND request_id=?', user.id, key)
  if (prev) {
    if (prev.digest !== digest) bad('This request number has already been used', 409)
    return JSON.parse(prev.response)
  }
  const result = handler()
  run('DELETE FROM request_log WHERE created<?', Date.now() - 7 * 86400000)
  run('INSERT INTO request_log VALUES(?,?,?,?,?)', user.id, key, digest, JSON.stringify(result), Date.now())
  return result
}
db.exec('CREATE TABLE IF NOT EXISTS advance_use(payment INTEGER REFERENCES payments(id),invoice INTEGER REFERENCES invoices(id),amount REAL,PRIMARY KEY(payment,invoice))')
db.exec('CREATE TABLE IF NOT EXISTS discounts(payment INTEGER REFERENCES payments(id),invoice INTEGER REFERENCES invoices(id),amount REAL NOT NULL CHECK(amount>0),PRIMARY KEY(payment,invoice))')
const invoiceDiscount = 'COALESCE((SELECT ROUND(SUM(d.amount),2) FROM discounts d JOIN payments r ON r.id=d.payment WHERE d.invoice=v.id AND r.reversed IS NULL),0)'
const creditSQL = 'ROUND(p.amount-COALESCE((SELECT SUM(a.amount) FROM advance_use a WHERE a.payment=p.id),0),2)'
// Called within the same transaction as the receipt, invoice or reversal.

function rebalanceCustomer(cid) {
  const rows = all(`SELECT a.invoice,SUM(a.amount) amount FROM advance_use a JOIN payments p ON p.id=a.payment
 WHERE p.customerId=? AND p.reversed IS NULL GROUP BY a.invoice`, cid)
  for (const row of rows) run('UPDATE invoices SET paid=ROUND(paid-?,2) WHERE id=? AND cid=?', row.amount, row.invoice, cid)
  run('DELETE FROM advance_use WHERE payment IN (SELECT id FROM payments WHERE customerId=? AND reversed IS NULL)', cid)
  settleCustomer(cid)
}

function settleCustomer(cid) {
  const bills = all('SELECT id,ROUND(total-paid,2) due FROM invoices WHERE cid=? AND void=0 AND total>paid ORDER BY created,id', cid)
  const applied = new Map()
  if (!bills.length) return applied
  const credits = all('SELECT p.id,' + creditSQL + ' credit FROM payments p WHERE p.customerId=? AND p.reversed IS NULL ORDER BY p.ts,p.id', cid)
  let next = 0
  for (const p of credits) {
    let left = p.credit
    while (left > 0 && next < bills.length) {
      const bill = bills[next], amount = Math.min(left, bill.due)
      if (amount > 0) {
        run('INSERT INTO advance_use(payment,invoice,amount) VALUES(?,?,?) ON CONFLICT(payment,invoice) DO UPDATE SET amount=ROUND(amount+excluded.amount,2)', p.id, bill.id, amount)
        run('UPDATE invoices SET paid=ROUND(paid+?,2) WHERE id=?', amount, bill.id)
        applied.set(bill.id, r2((applied.get(bill.id) || 0)+amount))
        left = r2(left - amount)
        bill.due = r2(bill.due - amount)
      }
      if (bill.due <= 0) next++
    }
  }
  return applied
}
tx(() => {
  run('UPDATE payments SET customerId=(SELECT cid FROM orders WHERE id=advanceOrder) WHERE advanceOrder IS NOT NULL AND customerId IS NULL')
  for (const p of all('SELECT DISTINCT customerId FROM payments WHERE customerId IS NOT NULL AND reversed IS NULL')) settleCustomer(p.customerId)
})

function receipt(id) {
  const p = one(`SELECT p.*,c.id cid,c.name customer,u.name staff FROM payments p
 LEFT JOIN invoices v ON v.id=p.inv LEFT JOIN orders o ON o.id=p.advanceOrder JOIN customers c ON c.id=COALESCE(v.cid,p.customerId,o.cid)
 LEFT JOIN users u ON u.id=p.operator WHERE p.id=?`, id)
  if (!p) bad('Receipt not found', 404)
  p.allocations = p.reversed ? [] : p.customerId ? all(`SELECT invoice,ROUND(SUM(amount),2) amount,ROUND(SUM(discount),2) discount FROM (
 SELECT invoice,amount,0 discount FROM advance_use WHERE payment=?
 UNION ALL SELECT invoice,0,amount FROM discounts WHERE payment=?
 ) GROUP BY invoice ORDER BY invoice`, id, id) : p.inv ? [{invoice: p.inv, amount: p.amount, discount: 0}] : []
  p.credit = p.customerId && !p.reversed ? r2(p.amount - p.allocations.reduce((n, a) => n + a.amount, 0)) : 0
  return p
}

add('GET', '/receipts/:id', [A, AC], (b, [id]) => receipt(id))

add('POST', '/receipts/:id/reverse', [A], (b, [id], u) => {
  const p = receipt(id), reason = String(b.reason || '').trim()
  if (p.reversed) bad('Receipt already reversed', 409)
  if (!reason || reason.length > 250) bad('Give a reason of up to 250 characters')
  if (p.customerId) {
    for (const a of all('SELECT * FROM advance_use WHERE payment=? UNION ALL SELECT * FROM discounts WHERE payment=?', id, id))
      run('UPDATE invoices SET paid=ROUND(paid-?,2) WHERE id=?', a.amount, a.invoice)
    run('UPDATE payments SET reversed=?,reason=?,reversedBy=? WHERE id=?', now(), reason, u.id, id)
    rebalanceCustomer(p.cid)
    aud(u.id, 'Receipt reversed', id, 'Customer #' + p.cid + ' ' + reason)
    return receipt(id)
  }
  const v = one('SELECT * FROM invoices WHERE id=?', p.inv)
  if (v.void || r2(v.paid) < p.amount) bad('Check invoice balance before reversing', 409)
  run('UPDATE payments SET reversed=?,reason=?,reversedBy=? WHERE id=?', now(), reason, u.id, id)
  run('UPDATE invoices SET paid=ROUND(paid-?,2) WHERE id=?', p.amount, p.inv)
  rebalanceCustomer(p.cid)
  aud(u.id, 'Receipt reversed', id, 'Invoice #' + p.inv + ' · ' + p.amount + ' · ' + reason)
  return receipt(id)
})

add('GET', '/daybook/:day', [A, AC], (b, [day]) => {
  const t = businessMidnight(day), span = [new Date(t).toISOString(), new Date(t + 86400000).toISOString()]
  const payments = all(`SELECT p.*,c.name customer FROM payments p LEFT JOIN invoices v ON p.inv=v.id LEFT JOIN orders o ON o.id=p.advanceOrder JOIN customers c ON c.id=COALESCE(v.cid,p.customerId,o.cid)
 WHERE (p.ts>=? AND p.ts<?) OR (p.reversed>=? AND p.reversed<?)`, ...span, ...span)
  const rows = []
  for (const p of payments) {
    if (p.ts >= span[0] && p.ts < span[1]) rows.push({...p, event: p.ts, net: p.amount})
    if (p.reversed >= span[0] && p.reversed < span[1]) rows.push({...p, event: p.reversed, net: -p.amount})
  }
  rows.sort((a, b) => b.event.localeCompare(a.event))
  const modes = Object.create(null)
  for (const p of rows) modes[p.mode] = r2((modes[p.mode] || 0)+p.net)
  const invoices = all(`SELECT v.id,v.total,v.void,c.name customer FROM invoices v JOIN customers c ON c.id=v.cid
 WHERE v.created>=? AND v.created<? ORDER BY v.id DESC`, ...span)
  const movements = all(`SELECT type,SUM(qty) qty FROM ledger WHERE ts>=? AND ts<? GROUP BY type`, ...span)
  const driverPayments = all("SELECT ts,ref,CAST(detail AS REAL) amount FROM audit WHERE action='Freight payment' AND ts>=? AND ts<? ORDER BY ts DESC", ...span)
  const freight = r2(driverPayments.reduce((sum, p) => sum + p.amount, 0))
  // Count goods when released, independently of invoicing and transport charges.
  const releases = all(`SELECT d.id,d.confirmed,d.vehicle,c.name customer,SUM(l.qty) qty,
    ROUND(SUM(l.qty*i.rate),2) amount FROM dispatches d
    JOIN dlines l ON l.did=d.id JOIN items i ON i.id=l.item
    JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid
    WHERE d.confirmed>=? AND d.confirmed<? AND d.status IN ('Confirmed','Completed')
    GROUP BY d.id,c.id ORDER BY d.confirmed DESC`, ...span)
  const unbilled = all(`SELECT c.id,c.name,c.mobile,SUM(i.disp-i.billed) qty,ROUND(SUM((i.disp-i.billed)*i.rate),2) amount
 FROM items i JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid WHERE i.disp>i.billed GROUP BY c.id
 UNION ALL SELECT DISTINCT c.id,c.name,c.mobile,0,0 FROM dispatches d JOIN dlines l ON l.did=d.id JOIN items i ON i.id=l.item JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid
 WHERE d.invoice IS NULL AND d.spot=0 AND d.freight>0 AND d.status IN ('Confirmed','Completed')
 AND NOT EXISTS (SELECT 1 FROM items t JOIN orders h ON h.id=t.oid WHERE h.cid=c.id AND t.disp>t.billed)`)
  for (const c of unbilled) {
    c.lines = all('SELECT i.oid,i.no,i.disp-i.billed qty,i.rate FROM items i JOIN orders o ON o.id=i.oid WHERE o.cid=? AND i.disp>i.billed', c.id)
    c.freight = r2(pendingFreight(c.id).reduce((n, d) => n + d.freight, 0))
    c.amount = r2(c.amount + c.freight)
  }
  const credits = all('SELECT p.customerId cid,ROUND(SUM(' + creditSQL + '),2) amount FROM payments p WHERE p.customerId IS NOT NULL AND p.reversed IS NULL GROUP BY p.customerId HAVING ROUND(SUM(' + creditSQL + '),2)>0')
  return {
    day,
    releases,
    driverPayments,
    rows,
    modes,
    invoices,
    movements,
    freight,
    unbilled,
    credits,
    discounts: r2(rows.reduce((n, p) => n + (p.net < 0 ? -1 : 1)*p.discount, 0)),
    net: r2(rows.reduce((n, p) => n + p.net, 0)),
    billed: r2(invoices.reduce((n, i) => n + i.total, 0))
  }
})
let backupState = {time: null, failed: false}

function saveBackup() {
  try {
    const {snapshot, mirror} = require('./backup')
    const file = snapshot()
    const state = backupState = {time: now(), failed: false}
    if (process.env.BACKUP_COPY_DIR) {
      state.copy = 'pending'
      mirror(file, process.env.BACKUP_COPY_DIR).then(() => {
        state.copy = 'verified'
      }, e => {
        state.copy = 'failed'
        console.error('SECOND BACKUP COPY FAILED', e.message)
      })
    }
  }
  catch (e) {
    backupState.failed = true;
    console.error('BACKUP FAILED', e.message)
  }
}

add('POST', '/operations/backup', [A], () => {
  if (process.env.DB === ':memory:') bad('A persistent database is required')
  saveBackup()
  if (backupState.failed) bad('Backup failed. Check storage space and folder permissions.', 503)
  return backupState
})

add('GET', '/operations', [A], () => {
  const stockIssues = stockView('issues', () => all(`SELECT d.no FROM designs d LEFT JOIN (
 SELECT no,SUM(qty-disp-can-bo) held FROM items JOIN orders ON oid=orders.id WHERE status='Confirmed' GROUP BY no
 ) v ON v.no=d.no WHERE d.sale<COALESCE(v.held,0) OR d.sale<>CAST(d.sale AS INTEGER)`))
  const slips = all(`SELECT i.id FROM items i LEFT JOIN (
 SELECT item,SUM(qty) held FROM dlines JOIN dispatches ON did=dispatches.id WHERE status IN ('Draft','Loading') GROUP BY item
 ) v ON v.item=i.id WHERE i.qty-i.disp-i.can-i.bo<COALESCE(v.held,0) OR i.billed>i.disp OR i.bo<0`)
  const bills = all(`SELECT v.id FROM invoices v LEFT JOIN payments p ON v.id=p.inv AND p.reversed IS NULL
 GROUP BY v.id HAVING ROUND(v.paid,2)<>ROUND(${invoiceDiscount}+COALESCE(SUM(p.amount),0)+COALESCE((SELECT SUM(a.amount) FROM advance_use a JOIN payments z ON z.id=a.payment WHERE a.invoice=v.id AND z.reversed IS NULL),0),2) OR v.paid>v.total OR v.paid<0`)
  return {
    backup: localSnapshots ? {
      ...backupState,
      stale: !backupState.time || Date.now() - Date.parse(backupState.time) > 25 * 3600000
    } : {local: false, stale: false, failed: false},
    stockIssues,
    slips,
    bills
  }
})

// Only check new passwords. Existing sign-ins must still use the exact original value.
function validNewPassword(password) {
  return typeof password === 'string' && password.trim().length >= 6;
}

add('GET', '/dashboard-version', STAFF, () => ({revision: dashboardRevision}))
add('POST', '/login', null, b => {
  const u = one('SELECT * FROM users WHERE name=? AND active=1', b.name);
  const f = FAIL[b.name] || (FAIL[b.name] = {n: 0, t: 0});
  if (f.n >= 5 && Date.now() - f.t < 9e5) bad('Too many attempts, try again in 15 minutes', 429);
  if (!u || !check(String(b.password || ''), u.pw)) {
    f.n++;
    f.t = Date.now();
    bad('Invalid credentials', 401)
  }
  f.n = 0;
  const token = crypto.randomBytes(24).toString('hex');
  run('DELETE FROM sessions WHERE ts<?', Date.now() - 43200000);
  run('INSERT INTO sessions(token,uid,ts) VALUES(?,?,?)', token, u.id, Date.now());
  aud(u.id, 'Signed in', u.id);
  return {token, role: u.role, name: u.name}
});

add('POST', '/logout', STAFF, (b, p, u) => {
  run('DELETE FROM sessions WHERE token=?', u.session);
  return {ok: true}
});

add('POST', '/users', [A], (b, p, u) => {
  if (!STAFF.includes(b.role)) bad('Invalid role');
  if (!String(b.name || '').trim() || !validNewPassword(b.password)) bad('Name and password of at least 6 characters required');
  const id = run('INSERT INTO users(name,pw,role) VALUES(?,?,?)', b.name, hash(b.password), b.role);
  aud(u.id, 'User created', id, b.role);
  return {id}
});

add('POST', '/users/:id/role', [A], (b, p, u) => {
  const id = pos(p[0], 'Team member')
  if (id === u.id) bad('Ask another admin to change your role.')
  if (!STAFF.includes(b.role)) bad('Choose a valid role.')
  const member = one('SELECT name,role FROM users WHERE id=?', id)
  if (!member) bad('Team member not found.', 404)
  if (member.role !== b.previousRole) bad('This role changed. Refresh the team list and try again.', 409)
  if (member.role === b.role) return {role: member.role}
  run('UPDATE users SET role=? WHERE id=?', b.role, id)
  run('DELETE FROM sessions WHERE uid=?', id)
  aud(u.id, 'Role changed', id, member.name + ' (' + member.role + ' to ' + b.role + ')')
  return {role: b.role}
})

add('POST', '/users/:id/active', [A], (b, p, u) => {
  if (!b.active && +p[0] === u.id) bad('You cannot deactivate your own account');
  run('UPDATE users SET active=? WHERE id=?', b.active ? 1 : 0, p[0]);
  if (!b.active) run('DELETE FROM sessions WHERE uid=?', p[0]);
  aud(u.id, 'User active=' + !!b.active, p[0]);
  return {ok: true}
});
const tileFields = ['brand', 'size', 'surface', 'colour', 'tileType', 'endless']
ensureColumns('designs', ['maxPrice REAL', ...tileFields.map(field => field + " TEXT NOT NULL DEFAULT ''")])

function designLabel(no) {
  const d = tileInfo(no)
  return [d.name || no, d.colour, d.surface, d.endless === 'yes' ? 'Endless' : d.endless === 'no' ? 'Not endless' : '', d.brand, d.size].filter(Boolean).join(' / ')
}
const tileInfo = no => one('SELECT name,brand,size,surface,colour,tileType,endless FROM designs WHERE no=?', no) || {}

function cleanTile(b) {
  const data = {maxPrice: b.maxPrice == null || b.maxPrice === '' ? null : money(b.maxPrice)}
  if (data.maxPrice === 0) bad('Enter a positive maximum price or leave it blank')
  for (const k of [...tileFields, 'name']) {
    const v = b[k] ?? ''
    if (typeof v !== 'string' || v.length > 80) bad('Enter up to 80 characters for ' + k)
    data[k] = v.trim().replace(/\s+/g, ' ')
  }
  if (!['', 'yes', 'no'].includes(data.endless)) bad('Choose Endless or Not endless')
  if (!data.brand || !data.surface) bad('Enter a brand and surface finish')
  const dims = data.size.match(/^(\d{1,5})\s*[xX×]\s*(\d{1,5})\s*(?:mm)?$/i)
  if (!dims || !+dims[1] || !+dims[2]) bad('Enter size in millimetres, e.g. 600 × 600')
  data.size = Number(dims[1]) + ' × ' + Number(dims[2])
  return data
}

function saveTile(no, data) {
  if (no.startsWith('tile_') && (!data.name || !data.colour || !data.endless)) bad('Enter design name, colour and endless status')
  const key = x => JSON.stringify(['name', 'colour', 'surface', 'endless', 'brand', 'size'].map(k => String(x[k] || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()))
  const identity = key(data)
  if (data.name && all('SELECT * FROM designs WHERE no<>? AND size=?', no, data.size).some(x => key(x) === identity)) bad('This tile already exists in this size. Check active and inactive designs.', 409)
  run('UPDATE designs SET name=?,brand=?,size=?,surface=?,colour=?,tileType=?,endless=?,maxPrice=? WHERE no=?', data.name, ...tileFields.map(k => data[k]), data.maxPrice, no)
}

add('POST', '/designs/specifications', [A], (b, p, u) => {
  const old = stock(b.no), data = cleanTile({...old, ...b})
  saveTile(old.no, data)
  aud(u.id, 'Tile details updated', old.no, JSON.stringify({
    before: ['name', 'maxPrice', ...tileFields].map(k => old[k]),
    after: ['name', 'maxPrice', ...tileFields].map(k => data[k])
  }))
  return stock(old.no)
})

const tileOrder = `(d.size='' OR d.size IS NULL),CAST(d.size AS INTEGER),CAST(substr(d.size,instr(lower(d.size),'x')+1) AS INTEGER),d.name COLLATE NOCASE,d.colour,d.surface,d.endless,d.brand,d.no`
add('GET', '/tile-labels', STAFF, () => stockView('labels', () => all(`SELECT size,name,colour,surface,endless,brand,tileType,no FROM designs d ORDER BY ${tileOrder}`)))

add('POST', '/designs', [A], (b, p, u) => {
  if (!b.no) {
    const data = cleanTile(b), no = 'tile_' + crypto.randomUUID()
    run('INSERT INTO designs(no,name) VALUES(?,?)', no, data.name)
    saveTile(no, data)
    aud(u.id, 'Design created', no, data.name)
    return stock(no)
  }
  if (typeof b.no !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 ._/-]{0,63}$/.test(b.no) || b.no in Object.prototype) bad('Design number required');
  run('INSERT INTO designs(no,name) VALUES(?,?)', b.no, b.name || '');
  if (tileFields.some(k => k in b)) saveTile(b.no, cleanTile(b));
  aud(u.id, 'Design created', b.no);
  return stock(b.no)
});

add('GET', '/designs', STAFF, () => stockView('designs', () => all(`
 WITH demand AS (
  SELECT i.no, ${demandTotals} GROUP BY i.no
 )
 SELECT d.size,d.name,d.no,d.brand,d.surface,d.colour,d.tileType,d.endless,d.maxPrice,
 d.sale+d.dmg+d.qua physical,d.sale saleable,d.dmg damaged,d.qua quarantined,
 COALESCE(booked,0) booked,COALESCE(backordered,0) backordered,COALESCE(held,0) reserved,
 d.sale-COALESCE(held,0) available
 FROM designs d LEFT JOIN demand q ON q.no=d.no WHERE d.active=1 ORDER BY ${tileOrder}`)))

add('GET', '/customers/:id/orders', [RC, A, S, AC], (b, [id]) => all(
'SELECT id FROM orders WHERE cid=? AND mergedInto IS NULL ORDER BY id DESC', id).map(r => orderView(r.id)))

add('GET', '/customers/:id/deliveries', [A, AC], (b, [id]) => all(`
 SELECT DISTINCT d.id,d.status,d.vehicle,d.freight,d.spot,d.confirmed,d.invoice,(SELECT MAX(ts) FROM audit WHERE action='Freight billed' AND ref=CAST(d.id AS TEXT)) freightDate FROM dispatches d JOIN dlines l ON d.id=l.did
 JOIN items i ON l.item=i.id JOIN orders o ON i.oid=o.id WHERE o.cid=? ORDER BY d.id DESC`, id).map(d => ({
  ...d,
  lines: all(`SELECT i.oid,i.id item,i.no,i.rate,l.qty FROM dlines l JOIN items i ON i.id=l.item
 JOIN orders o ON o.id=i.oid WHERE l.did=? AND o.cid=? ORDER BY l.id`, d.id, id).map(l => ({...tileInfo(l.no), ...l}))
})))

add('GET', '/stock/:no', STAFF, (b, p) => stock(p[0]));

add('GET', '/ledger/:no', [A, AC], (b, p) => all('SELECT * FROM ledger WHERE no=? ORDER BY id DESC', p[0]));
// Additive upgrade. Each entry keeps its own date, rates and referral.
for (const field of ['refType', 'refName', 'refPhone']) {
  if (!all('PRAGMA table_info(orders)').some(x => x.name === field))
    db.exec("ALTER TABLE orders ADD COLUMN " + field + " TEXT NOT NULL DEFAULT ''")
}
db.exec(`CREATE TABLE IF NOT EXISTS receipts(
 id INTEGER PRIMARY KEY,ts TEXT,no TEXT,supplier TEXT,received INTEGER,damaged INTEGER,uid INTEGER);
 CREATE INDEX IF NOT EXISTS payments_invoice ON payments(inv)`)

function referral(b) {
  const type = String(b.refType || '').trim()
  if (!type) return ['', '', '']
  const name = String(b.refName || '').trim().replace(/\s+/g, ' ')
  const phone = String(b.refPhone || '').trim()
  if (!['Architect', 'Mistri'].includes(type) || !name || name.length > 100) bad('Choose Architect or Mistri and enter a name')
  if (phone && !/^\+?[0-9]{7,15}$/.test(phone)) bad('Enter 7–15 digits for the referral phone')
  return [type, name, phone]
}

add('GET', '/purchases', [A], () => all('SELECT r.*,u.name staff FROM receipts r LEFT JOIN users u ON r.uid=u.id ORDER BY r.id DESC'))

add('GET', '/customers/:id/payments', [A, S, AC], (b, p) => all(`SELECT p.*,${creditSQL} credit FROM payments p LEFT JOIN invoices v ON p.inv=v.id LEFT JOIN orders o ON o.id=p.advanceOrder WHERE COALESCE(v.cid,p.customerId,o.cid)=CAST(? AS INTEGER) ORDER BY p.ts DESC,p.id DESC`, p[0]))

add('GET', '/reports/referrals', [A, S, AC], () => {
  const entries = all(`SELECT COALESCE(o.mergedInto,o.id) id,o.cid,c.name customer,o.created,o.refType,o.refName,o.refPhone,
 SUM(i.qty-i.can) qty,SUM(i.disp) sent,ROUND(SUM((i.qty-i.can)*i.rate),2) amount
 FROM orders o JOIN customers c ON c.id=o.cid JOIN items i ON COALESCE(i.sourceOrder,i.oid)=o.id
 WHERE o.status IN ('Confirmed','Merged') AND o.refType<>'' GROUP BY o.id HAVING SUM(i.qty-i.can)>0 ORDER BY o.id DESC`)
  const groups = new Map()
  for (const entry of entries) {
    const key = JSON.stringify([entry.refType, entry.refName.toLowerCase(), entry.refPhone])
    if (!groups.has(key)) groups.set(key, {
      type: entry.refType,
      name: entry.refName,
      phone: entry.refPhone,
      orders: [],
      qty: 0,
      sent: 0,
      amount: 0
    })
    const g = groups.get(key)
    g.orders.push(entry);
    g.qty += entry.qty;
    g.sent += entry.sent;
    g.amount = r2(g.amount + entry.amount)
  }
  return [...groups.values()]
})

add('POST', '/purchases', [A], (b, p, u) => {
  const total = pos(b.qty, 'Total received'), damaged = Number(b.damaged ?? 0)
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(damaged) || damaged < 0 || damaged > total)
    bad('Damaged tiles must be a whole number between zero and total received')
  const good = total - damaged, supplier = b.supplier || ''
  live(b.no)
  run('UPDATE designs SET sale=sale+?,dmg=dmg+? WHERE no=?', good, damaged, b.no)
  const id = run('INSERT INTO receipts(ts,no,supplier,received,damaged,uid) VALUES(?,?,?,?,?,?)', now(), b.no, supplier, total, damaged, u.id)
  const note = `Received ${total}, damaged ${damaged}, saleable ${good} · ${supplier}`
  log('Purchase', b.no, good, id, u.id, note)
  if (good) allocateBackorders(b.no, u.id)
  aud(u.id, 'Purchase', b.no, note)
  return stock(b.no)
})

add('POST', '/adjustments', [A], (b, p, u) => {
  const d = Number(b.diff), s = stock(b.no);
  if (!Number.isSafeInteger(d) || Math.abs(d) > 100000000 || d === 0 || !String(b.reason || '').trim()) bad('Non-zero whole diff and a reason are required');
  if (s.saleable + d < s.reserved) bad('Adjustment would make available stock negative', 409);
  run('UPDATE designs SET sale=sale+? WHERE no=?', d, b.no);
  log('Adjustment', b.no, d, '', u.id, b.reason);
  if (d > 0) allocateBackorders(b.no, u.id);
  aud(u.id, 'Stock adjustment', b.no, d + ': ' + b.reason);
  return stock(b.no)
});
const phoneDigits = value => String(value ?? '').replace(/\D/g, '')
db.function('phone_digits', {deterministic: true}, phoneDigits)

function customerByPhone(mobile) {
  const exact = one('SELECT * FROM customers WHERE mobile=?', mobile)
  if (exact) return exact
  const digits = phoneDigits(mobile)
  if (!digits) return null
  const matches = all('SELECT * FROM customers WHERE phone_digits(mobile)=? LIMIT 2', digits)
  if (matches.length > 1) bad('Multiple records match. Search by name and select the customer.', 409)
  return matches[0]
}

add('POST', '/customers', [RC, A, S], (b, p, u) => {
  if (!String(b.name || '').trim() || !b.mobile) bad('Name and mobile required');
  mob(b.mobile);
  if (customerByPhone(b.mobile)) bad('Mobile already registered. Search for this number to open the existing customer.', 409);
  const id = run('INSERT INTO customers(name,mobile) VALUES(?,?)', b.name, b.mobile);
  aud(u.id, 'Customer registered', id, b.name);
  return {id}
});

add('POST', '/customers/:id/details', [A], (b, [id], u) => {
  const c = one('SELECT * FROM customers WHERE id=?', id) || bad('Customer not found', 404)
  if (c.name !== b.oldName || c.mobile !== b.oldMobile) bad('Customer details changed. Refresh and try again.', 409)
  const name = typeof b.name === 'string' && b.name.trim()
  const mobile = typeof b.mobile === 'string' && b.mobile.trim()
  if (!name || !mobile) bad('Name and mobile required')
  if (mobile !== c.mobile) {
    mob(mobile)
    const match = customerByPhone(mobile)
    if (match && match.id !== c.id) bad('Mobile already registered to another customer.', 409)
  }
  run('UPDATE customers SET name=?, mobile=? WHERE id=?', name, mobile, c.id)
  aud(u.id, 'Customer details updated', c.id, name)
  return {id: c.id}
})

add('GET', '/customers/by-mobile/:m', [A, S, AC], (b, p) => customerByPhone(p[0]) || bad('Not found', 404));
// Keep the original first-line columns for old records. New quotes snapshot every design.
db.exec(`CREATE TABLE IF NOT EXISTS inquiry_details(
 inquiry INTEGER PRIMARY KEY REFERENCES inquiries(id) ON DELETE CASCADE,
 owner INTEGER, lines TEXT, order_id INTEGER, revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS inquiry_visits(
 id INTEGER PRIMARY KEY,inquiry INTEGER REFERENCES inquiries(id) ON DELETE CASCADE,
 uid INTEGER,ts TEXT,action TEXT,note TEXT,followup TEXT
);
CREATE INDEX IF NOT EXISTS visits_inquiry ON inquiry_visits(inquiry,id)`)
const desks = [RC, A, S]

function ownerId(value) {
  const id = Number(value)
  if (!one("SELECT id FROM users WHERE id=? AND active=1 AND role IN ('admin','reception','sales')", id)) bad('Choose an active staff member')
  return id
}
db.exec('CREATE TABLE IF NOT EXISTS cart_referrals(inquiry INTEGER PRIMARY KEY REFERENCES inquiries(id) ON DELETE CASCADE,refType TEXT,refName TEXT,refPhone TEXT)')

function inquiryRows(where, u, ...args) {
  const rows = all(`SELECT q.*,f.refType,f.refName,f.refPhone,c.name customer,c.mobile,creator.name creator,
  COALESCE(m.owner,q.uid) owner,staff.name ownerName,m.lines,m.order_id orderId,COALESCE(m.revision,0) revision
  FROM inquiries q JOIN customers c ON c.id=q.cid LEFT JOIN inquiry_details m ON m.inquiry=q.id LEFT JOIN cart_referrals f ON f.inquiry=q.id
  LEFT JOIN users creator ON creator.id=q.uid LEFT JOIN users staff ON staff.id=COALESCE(m.owner,q.uid)
  WHERE ${where}`, ...args)
  return rows.map(q => {
    const lines = q.lines ? JSON.parse(q.lines) : [{no: q.no, qty: q.qty, rate: q.rate, ...tileInfo(q.no)}]
    const visits = all('SELECT v.*,u.name staff FROM inquiry_visits v LEFT JOIN users u ON u.id=v.uid WHERE v.inquiry=? ORDER BY v.id DESC', q.id)
    return {...q, lines, visits, mine: q.owner === u.id}
  })
}

function openInquiry(id, b, u) {
  const q = inquiryRows('q.id=?', u, id)[0]
  if (!q) bad('Inquiry not found', 404)
  if (q.status === 'Revised') bad('This quotation was replaced. Open the latest version.', 409)
  if (q.orderId || q.status === 'Converted') bad('This inquiry is already converted', 409)
  if (b.revision != null && q.revision !== b.revision) bad('This inquiry changed. Refresh before continuing.', 409)
  return q
}

add('GET', '/inquiry-team', desks, (b, p, u) => ({
  me: u.id,
  team: all("SELECT id,name,role FROM users WHERE active=1 AND role IN ('sales','admin','reception') ORDER BY name COLLATE NOCASE")
}))

add('GET', '/inquiries/:id', desks, (b, p, u) => inquiryRows('q.id=?', u, p[0])[0] || bad('Inquiry not found', 404))

add('POST', '/inquiries', desks, saveInquiry)

add('POST', '/cart/autosave', desks, (b, p, u) => saveInquiry(b, p, u, true))

function saveInquiry(b, p, u, autosave = false) {
  if (!b.mobile) bad('Enter a mobile number')
  const input = b.lines === undefined ? [b] : b.lines
  if (!Array.isArray(input) || !input.length) bad('Add at least one design')
  let cents = 0
  const lines = input.map(i => {
    if (!i || typeof i.no !== 'string') bad('Choose a design')
    const d = live(i.no), rate = money(i.rate), qty = i.qty == null || i.qty === '' || (b.lines === undefined && i.qty === 0) ? 0 : pos(i.qty, 'Quantity')
    if (!rate) bad('Quoted rate required for ' + designLabel(i.no))
    cents += Math.round(rate * 100) * qty
    if (!Number.isSafeInteger(cents)) bad('Quotation total too large')
    return {no: i.no, name: d.name, ...tileInfo(i.no), qty, rate}
  })
  const mobile = mob(b.mobile)
  let c = customerByPhone(mobile)
  if (b.cid != null && c?.id !== Number(b.cid)) bad('Customer details changed. Check the mobile number.', 409)
  if (c && !c.active) bad('Customer is deactivated')
  if (!c) {
    const name = String(b.name || '').trim()
    if (!name) bad('New customer needs a name')
    c = {id: run('INSERT INTO customers(name,mobile) VALUES(?,?)', name, mobile)}
    aud(u.id, 'Customer registered', c.id, name)
  }
  const prior = b.replaces ? openInquiry(b.replaces, b, u) : null
  if (prior && (prior.cid !== c.id || prior.status === 'Closed' || b.revision !== prior.revision)) bad('Refresh the original quotation before revising it.', 409)
  // Existing carts keep their owner when that person moves to a different desk.
  const owner = prior && b.owner === prior.owner ? prior.owner : ownerId(b.owner ?? u.id)
  const first = lines[0]
  if (autosave) {
    if (!prior || prior.owner !== owner) bad('Reopen the current cart before saving.', 409)
    const id = prior.id, ref = referral(b)
    run('UPDATE inquiries SET no=?,rate=?,qty=? WHERE id=?', first.no, first.rate, first.qty, id)
    run('INSERT INTO inquiry_details(inquiry,owner,lines,revision) VALUES(?,?,?,1) ON CONFLICT(inquiry) DO UPDATE SET lines=excluded.lines,revision=revision+1', id, owner, JSON.stringify(lines))
    run('DELETE FROM cart_referrals WHERE inquiry=?', id)
    if (ref[0]) run('INSERT INTO cart_referrals VALUES(?,?,?,?)', id, ...ref)
    for (const i of lines) if (!prior.lines.some(x => x.no === i.no && x.rate === i.rate)) rate(c.id, i.no, 'Quoted', i.rate, 'INQ-' + id)
    aud(u.id, 'Cart saved', id, lines.length + ' lines')
    return {id, revision: prior.revision + 1}
  }
  const id = run('INSERT INTO inquiries(cid,no,rate,qty,note,status,followup,created,uid) VALUES(?,?,?,?,?,?,?,?,?)', c.id, first.no, first.rate, first.qty, b.note || '', 'Pending', b.followup || '', now(), u.id)
  run('INSERT INTO inquiry_details(inquiry,owner,lines) VALUES(?,?,?)', id, owner, JSON.stringify(lines))
  const ref = referral(b.refType === undefined && prior ? prior : b)
  if (ref[0]) run('INSERT INTO cart_referrals VALUES(?,?,?,?)', id, ...ref)
  for (const i of lines) rate(c.id, i.no, 'Quoted', i.rate, 'INQ-' + id)
  if (prior) {
    run("UPDATE inquiries SET status='Revised',followup='' WHERE id=?", prior.id)
    visit(prior, u, 'Revised', 'Replaced by quote #' + id)
    visit({id}, u, 'Revision', 'Based on quote #' + prior.id)
  }
  aud(u.id, 'Inquiry logged', id, lines.length + ' lines / owner #' + owner)
  return {cid: c.id, id}
}

add('GET', '/rates/:cid/:no', ALL, (b, p) => {
  const o = {};
  ['Quoted', 'Agreed', 'Billed'].forEach(t => {
    const r = one('SELECT rate FROM rates WHERE cid=? AND no=? AND type=? ORDER BY id DESC', p[0], p[1], t);
    o[t.toLowerCase()] = r ? r.rate : null
  });
  return o
});

add('POST', '/orders/:id/cart', desks, (b, [id], u) => {
  const o = one("SELECT o.*,c.mobile FROM orders o JOIN customers c ON c.id=o.cid WHERE o.id=? AND o.status='Draft' AND o.mergedInto IS NULL", id)
  if (!o) bad('Choose an existing draft', 409)
  const lines = all('SELECT no,qty-can qty,rate FROM items WHERE oid=? AND qty>can ORDER BY id', id)
  const cart = saveInquiry({
    cid: o.cid,
    mobile: o.mobile,
    refType: o.refType,
    refPhone: o.refPhone,
    refName: o.refName,
    lines
  }, [], u)
  run('DELETE FROM items WHERE oid=?', id)
  run('DELETE FROM orders WHERE id=?', id)
  aud(u.id, 'Draft moved to cart', id, 'Cart #' + cart.id)
  return cart
})

function createOrder(b, p, u) {
  if (!one('SELECT 1 x FROM customers WHERE id=? AND active=1', b.cid)) bad('Unknown or inactive customer', 404);
  if (!Array.isArray(b.items) || !b.items.length) bad('Items required');
  const oid = run("INSERT INTO orders(cid,status,created,refType,refName,refPhone) VALUES(?,'Draft',?,?,?,?)", b.cid, now(), ...referral(b));
  b.items.forEach(i => {
    live(i.no);
    run('INSERT INTO items(oid,no,qty,rate) VALUES(?,?,?,?)', oid, i.no, pos(i.qty, 'qty'), rt(i.rate))
  });
  aud(u.id, 'Order created', oid, 'Customer #' + b.cid);
  const id = b.confirm ? confirmOrder(oid, u.id, b.backorder) : oid;
  return {id, booking: oid, status: orderStatus(id)}
}

// Keep every original booking for referral history. Only the parent owns live lines.

function combineOrders(cid, uid, newId) {
  const open = all("SELECT o.id FROM orders o WHERE cid=? AND status='Confirmed' AND EXISTS (SELECT 1 FROM items WHERE oid=o.id AND qty>disp+can) ORDER BY o.id", cid)
  const parent = open.find(x => x.id !== newId)?.id ?? open[0]?.id
  for (const {id} of open) {
    if (id === parent) continue
    run('UPDATE items SET sourceOrder=COALESCE(sourceOrder,oid),oid=? WHERE oid=?', parent, id)
    run("UPDATE orders SET status='Merged',mergedInto=? WHERE id=?", parent, id)
    aud(uid, 'Order merged', parent, 'Booking #' + id)
  }
  return parent
}
tx(() => {
  if (!all('PRAGMA table_info(orders)').some(x => x.name === 'mergedInto')) db.exec('ALTER TABLE orders ADD COLUMN mergedInto INTEGER')
  if (!all('PRAGMA table_info(items)').some(x => x.name === 'sourceOrder')) db.exec('ALTER TABLE items ADD COLUMN sourceOrder INTEGER')
  db.exec('CREATE INDEX IF NOT EXISTS active_customer ON orders(cid,status)')
  for (const c of all("SELECT cid FROM orders WHERE status='Confirmed' GROUP BY cid HAVING COUNT(*)>1")) combineOrders(c.cid, null)
})

function orderView(id) {
  const o = one('SELECT * FROM orders WHERE id=?', id)
  if (!o) bad('Unknown order', 404)
  if (o.mergedInto) return orderView(o.mergedInto)
  const items = all("SELECT i.*,qty-disp-can AS pending,CASE WHEN ?='Confirmed' THEN qty-disp-can-bo ELSE 0 END AS reserved,b.created bookedAt,b.refName sourceName,b.refType sourceType FROM items i JOIN orders b ON b.id=COALESCE(i.sourceOrder,i.oid) WHERE i.oid=? ORDER BY i.id DESC", o.status, o.id)
  return {
    ...o,
    status: orderStatus(o.id),
    customer: one('SELECT name FROM customers WHERE id=?', o.cid)?.name,
    items: items.map(i => ({...i, ...tileInfo(i.no), onSlip: allocated(i.id)}))
  }
}

add('GET', '/orders/:id', STAFF, (b, p) => orderView(+p[0]));

add('POST', '/orders/:id/cancel', desks, (b, p, u) => {
  const o = one('SELECT * FROM orders WHERE id=?', p[0]);
  if (!o) bad('Unknown order', 404);
  if (o.mergedInto) bad('Use merged order #' + o.mergedInto, 409);
  const its = b.itemId ? [item(b.itemId)] : all('SELECT * FROM items WHERE oid=?', p[0]);
  its.forEach(i => {
    if (i.oid !== o.id) bad('Item not in order');
    if (allocated(i.id)) bad('Abandon the open slip before cancelling', 409);
    const r = rem(i);
    if (r <= 0) return;
    run('UPDATE items SET can=can+?,bo=0 WHERE id=?', r, i.id);
    if (o.status === 'Confirmed' && r > i.bo) log('Release', i.no, r - i.bo, o.id, u.id, 'undispatched reservation released')
  });
  new Set(its.map(i => i.no)).forEach(n => allocateBackorders(n, u.id));
  aud(u.id, 'Order cancelled', o.id, b.itemId || 'all');
  return {status: orderStatus(o.id)}
});
const slipFields = all('PRAGMA table_info(dispatches)')
for (const k of ['issued', 'issuer']) if (!slipFields.some(x => x.name === k)) db.exec('ALTER TABLE dispatches ADD COLUMN ' + k + ' TEXT')

function slipLines(id) {
  return all(`SELECT l.qty,i.no,i.oid,c.name customer,o.cid cid FROM dlines l
 JOIN items i ON i.id=l.item JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid
 WHERE l.did=? ORDER BY l.id`, id).map(l => ({...l, ...tileInfo(l.no)}))
}

add('GET', '/slips', [A, RC], () => {
  const orders = all(`SELECT o.id,c.id cid,c.name customer,c.mobile FROM orders o JOIN customers c ON o.cid=c.id
 WHERE o.status='Confirmed' ORDER BY o.id DESC`).map(o => ({
    ...o,
    items: all(
    'SELECT id,no,qty-disp-can-bo AS reserved FROM items WHERE oid=? AND qty-disp-can>bo', o.id
    ).map(i => ({...i, ...tileInfo(i.no), free: i.reserved - allocated(i.id)})).filter(i => i.free > 0)
  })).filter(o => o.items.length)
  const slips = all("SELECT id,issued,issuer,status FROM dispatches WHERE status IN ('Draft','Loading') ORDER BY id DESC")
  return {
    orders,
    slips: slips.map(d => {
      const lines = slipLines(d.id)
      return {
        ...d,
        lines,
        mobile: lines.length ? one('SELECT mobile FROM customers WHERE id=?', lines[0].cid)?.mobile : ''
      }
    })
  }
})

add('GET', '/slips/:id', [A, RC, G], (b, [id], u) => {
  const d = one('SELECT * FROM dispatches WHERE id=?', id)
  if (!d) bad('Slip number not found', 404)
  if (u.role === RC) return {id: d.id, status: d.status, issued: d.issued, issuer: d.issuer, lines: slipLines(id)}
  return {...d, lines: slipLines(id)}
})

add('POST', '/dispatches', [A, RC], (b, p, u) => {
  if (!Array.isArray(b.lines) || !b.lines.length) bad('Lines required');
  if (['vehicle', 'driver', 'phone', 'freight'].some(k => k in b)) bad('Godown enters transport details after receiving the slip')
  const sI = Object.create(null);
  b.lines.forEach(l => {
    l.itemId = pos(l.itemId, 'Item')
  });
  const sources = [...new Set(b.lines.map(x => item(x.itemId).oid))]
  const customers = new Set(sources.map(id => one('SELECT cid FROM orders WHERE id=?', id).cid))
  if (customers.size !== 1) bad('A dispatch must belong to one customer', 409)
  if ((sources.length > 1 || b.customerId != null) && Number(b.customerId) !== [...customers][0]) bad('Select the customer for a combined dispatch', 409)

  b.lines.forEach(l => {
    sI[l.itemId] = (sI[l.itemId] || 0)+pos(l.qty, 'qty')
  });
  for (const k in sI) {
    const i = item(k)
    if (one('SELECT status FROM orders WHERE id=?', i.oid).status !== 'Confirmed' || sI[k] + allocated(k) > rem(i) - i.bo)
      bad('Slip exceeds unassigned reserved tiles for ' + i.no, 409)
  }
  const id = run("INSERT INTO dispatches(status,vehicle,driver,phone,freight,issued,issuer) VALUES('Draft','','','',0,?,?)", now(), u.name);
  b.lines.forEach(l => run('INSERT INTO dlines(did,item,qty) VALUES(?,?,?)', id, l.itemId, l.qty));
  aud(u.id, 'Slip created', id, 'Orders #' + sources.join(', #'));
  return {id, status: 'Draft'}
});
const confirmDispatch = (b, p, u) => {
  const d = one('SELECT * FROM dispatches WHERE id=?', p[0]);
  if (!d) bad('Unknown dispatch', 404);
  if (d.status !== 'Loading') bad('Dispatch is not in Loading state');
  if (!d.vehicle?.trim() || !d.driver?.trim()) bad('Vehicle and driver are required');
  all('SELECT * FROM dlines WHERE did=?', d.id).forEach(l => {
    const i = item(l.item), s = stock(i.no);
    if (l.qty > rem(i) - i.bo || l.qty > s.saleable) bad(`Loaded qty exceeds reserved qty for ${designLabel(i.no)}`, 409);
    run('UPDATE items SET disp=disp+? WHERE id=?', l.qty, i.id);
    run('UPDATE designs SET sale=sale-? WHERE no=?', l.qty, i.no);
    log('Dispatch', i.no, -l.qty, d.id, u.id, 'order ' + i.oid)
  });
  run("UPDATE dispatches SET status='Confirmed' WHERE id=?", d.id);
  run('UPDATE dispatches SET confirmed=?,spot=? WHERE id=?', now(), b.paidOnSpot ? 1 : 0, d.id);
  if (b.paidOnSpot) run('UPDATE dispatches SET paid=freight WHERE id=?', d.id);
  aud(u.id, 'Dispatch confirmed', d.id);
  return {status: 'Confirmed'}
};

add('POST', '/dispatches/:id/confirm', [A, G], confirmDispatch);

add('POST', '/dispatches/:id/complete', [A, G], (b, p, u) => {
  const d = one('SELECT * FROM dispatches WHERE id=?', p[0]);
  if (!d || d.status !== 'Confirmed') bad('Only confirmed dispatches can be completed');
  run("UPDATE dispatches SET status='Completed' WHERE id=?", d.id);
  aud(u.id, 'Dispatch completed', d.id);
  return {status: 'Completed'}
});

add('POST', '/dispatches/:id/abandon', [A, G, RC], (b, p, u) => {
  const d = one('SELECT * FROM dispatches WHERE id=?', p[0]);
  if (u.role === RC && d?.status !== 'Draft') bad('Loading has started. Contact godown.', 409);
  if (!d || !['Draft', 'Loading'].includes(d.status)) bad('Only draft or loading dispatches can be abandoned');
  run("UPDATE dispatches SET status='Cancelled' WHERE id=?", d.id);
  aud(u.id, 'Dispatch abandoned', d.id);
  return {status: 'Cancelled'}
});

add('GET', '/freight', [A, AC], () => {
  const ds = all("SELECT * FROM dispatches WHERE status IN ('Confirmed','Completed')");
  return {
    total: r2(ds.reduce((a, d) => a + d.freight, 0)),
    paid: r2(ds.reduce((a, d) => a + d.paid, 0)),
    pending: r2(ds.reduce((a, d) => a + d.freight - d.paid, 0)),
    items: ds.map(d => ({...d, cid: dcust(d.id), pending: r2(d.freight - d.paid), status: fstatus(d)})),
    vehicles: Object.values(ds.reduce((m, d) => {
      const v = m[d.vehicle] || (m[d.vehicle] = {vehicle: d.vehicle, dispatches: 0, total: 0, paid: 0, pending: 0});
      v.dispatches++;
      v.total = r2(v.total + d.freight);
      v.paid = r2(v.paid + d.paid);
      v.pending = r2(v.total - v.paid);
      return m
    }, Object.create(null)))
  }
});

add('POST', '/dispatches/:id/unpaid-freight', [A, G], (b, [id], u) => {
  const amount = money(b.amount)
  if (!amount) bad('Enter the freight amount above zero')
  const changed = db.prepare("UPDATE dispatches SET freight=? WHERE id=? AND status IN ('Confirmed','Completed') AND freight=0 AND paid=0 AND spot=0 AND invoice IS NULL").run(amount, id)
  if (!changed.changes) bad('Freight already recorded or slip not dispatched. Refresh the history.', 409)
  aud(u.id, 'Customer did not pay freight', id, String(amount))
  const cid = dcust(id)
  let invoice = null
  if (!one('SELECT 1 FROM items i JOIN orders o ON o.id=i.oid WHERE o.cid=? AND i.disp>i.billed', cid)) {
    invoice = run("INSERT INTO invoices(cid,lines,total,freight,created) VALUES(?,'[]',?,?,?)", cid, amount, amount, now())
    linkFreight([{id}], invoice, u.id)
    settleCustomer(cid)
    aud(u.id, 'Invoice generated', invoice, amount)
  }
  return {id: +id, freight: amount, invoice}
})

add('POST', '/dispatches/:id/pay', [A, AC], (b, p, u) => {
  const d = one('SELECT * FROM dispatches WHERE id=?', p[0]);
  if (!d || ['Draft', 'Loading', 'Cancelled'].includes(d.status)) bad('Freight exists only for confirmed dispatches');
  if (b.expectedPaid !== undefined && money(b.expectedPaid) !== d.paid) bad('Another payment changed this balance. Refresh before paying.', 409);
  const a = money(b.amount);
  if (!(a > 0) || r2(a) > r2(d.freight - d.paid)) bad('Payment must be positive and within pending freight', 409);
  run('UPDATE dispatches SET paid=ROUND(paid+?,2) WHERE id=?', a, d.id);
  aud(u.id, 'Freight payment', d.id, a);
  return {status: fstatus(one('SELECT * FROM dispatches WHERE id=?', d.id))}
});

add('POST', '/invoices', [A, AC], (b, p, u) => {
  const lines = [];
  all("SELECT i.*,o.cid FROM items i JOIN orders o ON o.id=i.oid WHERE o.cid=? AND o.status='Confirmed' AND i.disp>i.billed", b.cid).forEach(i => {
    lines.push({
      ...tileInfo(i.no),
      order: i.oid,
      item: i.id,
      no: i.no,
      qty: i.disp - i.billed,
      rate: i.rate
    });
    run('UPDATE items SET billed=disp WHERE id=?', i.id)
  });
  const fees = pendingFreight(b.cid);
  if (!lines.length && !fees.length) bad('Nothing to bill for this customer', 409);
  const freight = r2(fees.reduce((n, d) => n + d.freight, 0)), total = r2(freight + lines.reduce((a, l) => a + l.qty * l.rate, 0));
  if ((b.expectedQty != null && lines.reduce((n, l) => n + l.qty, 0) !== b.expectedQty) || (b.expectedTotal != null && total !== b.expectedTotal)) bad('Dispatched items changed. Refresh the bill first.', 409);
  const id = run('INSERT INTO invoices(cid,lines,total,freight,created) VALUES(?,?,?,?,?)', b.cid, JSON.stringify(lines), total, freight, now());
  linkFreight(fees, id, u.id);
  const applied = settleCustomer(b.cid).get(id) || 0;
  lines.forEach(l => rate(b.cid, l.no, 'Billed', l.rate, id));
  aud(u.id, 'Invoice generated', id, total);
  return {id, total, applied, outstanding: r2(total - applied)}
});

add('POST', '/invoices/:id/freight', [A, AC], () => bad('Freight is included automatically', 409))

add('POST', '/invoices/:id/pay', [A, AC], (b, p, u) => {
  const v = one('SELECT * FROM invoices WHERE id=?', p[0]);
  if (!v) bad('Unknown invoice', 404);
  if (v.void) bad('Invoice is void', 409);
  if (b.expectedPaid !== undefined && money(b.expectedPaid) !== v.paid) bad('Another payment changed this balance. Refresh before paying.', 409);
  const a = money(b.amount);
  if (!(a > 0) || r2(a) > r2(v.total - v.paid)) bad('Payment must be positive and within outstanding', 409);
  run('UPDATE invoices SET paid=ROUND(paid+?,2) WHERE id=?', a, v.id);
  const mode = b.mode || 'Cash', reference = typeof b.reference === 'string' ? b.reference.trim() : ''
  if (!['Cash', 'Bank Transfer', 'UPI', 'Cheque'].includes(mode) || reference.length > 80) bad('Check the payment method and reference')
  if (mode !== 'Cash' && !reference) bad('Enter the transaction reference or cheque number')
  if (reference && mode !== 'Cash' && one('SELECT id FROM payments WHERE mode=? AND reference=? COLLATE NOCASE AND reversed IS NULL', mode, reference)) bad('This payment reference is already recorded', 409)
  const receiptId = run('INSERT INTO payments(inv,amount,mode,ts,operator,reference) VALUES(?,?,?,?,?,?)', v.id, a, mode, now(), u.id, reference)
  aud(u.id, 'Payment', v.id, a);
  return {receiptId, outstanding: r2(v.total - v.paid - a)}
});

add('POST', '/customers/:id/settle', [A, AC], (b, [cid], u) => {
  if (!one('SELECT id FROM customers WHERE id=?', cid)) bad('Customer not found', 404)
  const due = one('SELECT ROUND(COALESCE(SUM(total-paid),0),2) amount FROM invoices WHERE cid=? AND void=0', cid).amount
  if (due !== b.expectedDue) bad('Customer balance changed. Refresh billing first.', 409)
  const amount = money(b.amount), discount = money(b.discount)
  // Only the explicit customer-receipt flow permits advance credit. Invoice
  // settlement keeps its existing within-balance limit and discount rules.
  if (!amount || (amount > due && b.allowAdvance !== true)) bad('Enter a payment within the invoice balance')
  if (discount && (amount >= due || discount !== r2(due - amount))) bad('Discount must match the remaining invoice balance', 409)
  const mode = b.mode || 'Cash', reference = typeof b.reference === 'string' ? b.reference.trim() : ''
  if (!['Cash', 'Bank Transfer', 'UPI', 'Cheque'].includes(mode) || reference.length > 80) bad('Check the payment method and reference')
  if (mode !== 'Cash' && !reference) bad('Enter the transaction reference or cheque number')
  if (reference && mode !== 'Cash' && one('SELECT id FROM payments WHERE mode=? AND reference=? COLLATE NOCASE AND reversed IS NULL', mode, reference)) bad('This payment reference is already recorded', 409)

  const receiptId = run('INSERT INTO payments(customerId,amount,mode,ts,operator,reference) VALUES(?,?,?,?,?,?)', cid, amount, mode, now(), u.id, reference)
  settleCustomer(cid)
  if (discount) {
    const open = all('SELECT id,ROUND(total-paid,2) balance FROM invoices WHERE cid=? AND void=0 AND total>paid', cid)
    if (r2(open.reduce((n, v) => n + v.balance, 0)) !== discount) bad('Refresh the outstanding balance', 409)
    for (const v of open) {
      run('INSERT INTO discounts VALUES(?,?,?)', receiptId, v.id, v.balance)
      run('UPDATE invoices SET paid=total WHERE id=?', v.id)
    }
    run('UPDATE payments SET discount=? WHERE id=?', discount, receiptId)
    aud(u.id, 'Settlement discount', receiptId, discount)
  }
  aud(u.id, 'Payment', cid, amount)
  return {receiptId, discount,
    outstanding: one('SELECT ROUND(COALESCE(SUM(total-paid),0),2) amount FROM invoices WHERE cid=? AND void=0', cid).amount,
    credit: receipt(receiptId).credit
  }
})

add('GET', '/returnable', [A, S], () => all(`
 WITH delivered AS (
   SELECT o.cid,i.no,SUM(i.disp) sent FROM items i JOIN orders o ON o.id=i.oid
   WHERE i.disp>0 GROUP BY o.cid,i.no
 ), received AS (
   SELECT cid,no,SUM(s+x+q) returned FROM returns GROUP BY cid,no
 )
 SELECT d.cid,c.name customer,c.mobile,d.no,d.sent,COALESCE(r.returned,0) returned,
 d.sent-COALESCE(r.returned,0) remaining
 FROM delivered d JOIN customers c ON c.id=d.cid JOIN designs t ON t.no=d.no
 LEFT JOIN received r ON r.cid=d.cid AND r.no=d.no
 WHERE d.sent>COALESCE(r.returned,0) ORDER BY c.name,c.id,t.name,t.colour,t.size`))

add('POST', '/returns', [A, S], (b, p, u) => {
  const s = +b.saleable || 0, x = +b.damaged || 0, q = +b.quarantined || 0;
  stock(b.no);
  if (![s, x, q].every(Number.isSafeInteger) || s < 0 || x < 0 || q < 0 || s + x + q <= 0 || typeof b.reason !== 'string' || !b.reason.trim()) bad('Quantities and a reason are required');
  if (!b.cid) bad('Customer required');
  if (!one('SELECT 1 y FROM customers WHERE id=?', b.cid)) bad('Unknown customer', 404);
  {
    const dsp = one('SELECT COALESCE(SUM(i.disp),0) y FROM items i JOIN orders o ON o.id=i.oid WHERE o.cid=? AND i.no=?', b.cid, b.no).y, got = one('SELECT COALESCE(SUM(s+x+q),0) y FROM returns WHERE cid=? AND no=?', b.cid, b.no).y;
    if (got + s + x + q > dsp) bad(`Return exceeds quantity dispatched to this customer (dispatched ${dsp}, already returned ${got})`, 409)
  }
  run('UPDATE designs SET sale=sale+?,dmg=dmg+?,qua=qua+? WHERE no=?', s, x, q, b.no);
  const id = run('INSERT INTO returns(cid,no,s,x,q,reason,ref) VALUES(?,?,?,?,?,?,?)', b.cid, b.no, s, x, q, b.reason, b.ref || '');
  log('Return', b.no, s, id, u.id, `saleable ${s}, damaged ${x}, quarantined ${q}`);
  if (s > 0) allocateBackorders(b.no, u.id);
  aud(u.id, 'Return', id, b.reason);
  return stock(b.no)
});

add('GET', '/customers/:id/summary', [A, S, AC], (b, p) => {
  const it = all("SELECT i.* FROM items i JOIN orders o ON o.id=i.oid WHERE o.cid=? AND o.status='Confirmed'", p[0]), s = f => it.reduce((a, i) => a + f(i), 0);
  const inv = all('SELECT * FROM invoices WHERE cid=?', p[0]);
  return {
    ordered: s(i => i.qty - i.can),
    dispatched: s(i => i.disp),
    pending: s(rem),
    reserved: s(i => rem(i) - i.bo),
    backordered: s(i => i.bo),
    outstanding: r2(inv.reduce((a, v) => a + v.total - v.paid, 0))
  }
});

add('GET', '/users', [A], () => all('SELECT id,name,role,active FROM users'));

add('GET', '/customers', [A, S, AC], () => all('SELECT * FROM customers WHERE active=1 ORDER BY name'));

add('POST', '/customers/search', [RC, A, S, AC], b => {
  // Apply both filters before limiting results so a common name cannot hide a phone match.
  if (b.name != null || b.mobile != null) {
    const name = String(b.name || '').replace(/[%_]/g, '').trim()
    const mobile = phoneDigits(String(b.mobile || ''))
    if ((!name && !mobile) || (b.mobile && !mobile)) return []
    return all(`SELECT * FROM customers WHERE name LIKE ? AND phone_digits(mobile) LIKE ?
      ORDER BY (phone_digits(mobile)=?) DESC,active DESC,name LIMIT 10`,
      '%' + name + '%', '%' + mobile + '%', mobile)
  }
  const q = String(b.q || '').replace(/[%_]/g, '').trim();
  if (!q) return [];
  const digits = /^[+()\d .-]+$/.test(q) ? phoneDigits(q) : ''
  const l = '%' + q + '%'
  return all(`SELECT * FROM customers WHERE name LIKE ? OR mobile LIKE ? OR (?<>'' AND phone_digits(mobile) LIKE ?)
 ORDER BY (mobile=?) DESC,(phone_digits(mobile)=?) DESC,(name=? COLLATE NOCASE) DESC,active DESC,name LIMIT 10`, l, l, digits, '%' + digits + '%', q, digits, q)
});

add('GET', '/customers/:id', [RC, A, S, AC], (b, p) => one('SELECT * FROM customers WHERE id=?', p[0]) || bad('Customer not found', 404));

add('GET', '/orders', STAFF, (b, p, u) => all('SELECT o.id,c.mobile FROM orders o JOIN customers c ON c.id=o.cid WHERE o.mergedInto IS NULL ORDER BY o.id DESC').map(o => ({...orderView(o.id), ...(desks.includes(u.role) ? {mobile: o.mobile} : {})})));

add('GET', '/dispatches', [A, G, AC], () => all('SELECT * FROM dispatches ORDER BY id DESC').map(d => ({
  ...d,
  lines: all('SELECT l.qty,i.no,i.oid,c.name customer,o.cid cid FROM dlines l JOIN items i ON i.id=l.item JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid WHERE l.did=?', d.id).map(l => ({...l, ...tileInfo(l.no)}))
})));

add('GET', '/invoices', [A, AC], () => all('SELECT v.*,' + invoiceDiscount + ' discount,c.name customer,c.mobile FROM invoices v LEFT JOIN customers c ON c.id=v.cid ORDER BY v.id DESC'));

add('GET', '/shortages', desks, () => {
  const m = {};
  all("SELECT i.no,SUM(i.qty) q FROM items i JOIN orders o ON o.id=i.oid WHERE o.status='Draft' AND i.can=0 GROUP BY i.no").forEach(r => m[r.no] = r.q);
  all("SELECT i.no,SUM(i.bo) q FROM items i JOIN orders o ON o.id=i.oid WHERE o.status='Confirmed' AND i.bo>0 GROUP BY i.no").forEach(r => m[r.no] = (m[r.no] || 0)+r.q);
  return Object.keys(m).map(no => {
    const a = stock(no).available;
    return {no, demand: m[no], available: a, short: Math.max(0, m[no] - a)}
  }).filter(r => r.short > 0)
});

add('GET', '/pending-stock', [A, S], () => {
  const rows = all("SELECT i.no,i.qty,i.bo,o.id oid,o.status,c.name customer FROM items i JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid WHERE i.can=0 AND ((o.status='Confirmed' AND i.bo>0) OR o.status='Draft') ORDER BY o.id"), m = {};
  rows.forEach(r => {
    const need = r.status === 'Draft' ? r.qty : r.bo, x = m[r.no] || (m[r.no] = {no: r.no, orders: [], demand: 0});
    x.orders.push({oid: r.oid, customer: r.customer, status: r.status, need});
    x.demand += need
  });
  return Object.values(m).map(x => {
    const a = stock(x.no).available;
    return {...x, available: a, short: Math.max(0, x.demand - a)}
  }).filter(x => x.short > 0)
});

function reserveMore(i, d, bo, uid, oid) {
  const a = Math.max(0, stock(i.no).available), t = Math.min(a, d);
  if (t < d && !bo) bad(`Only ${a} available, short by ${d - a}. Purchase more stock first or allow backorder.`, 409);
  run('UPDATE items SET bo=bo-? WHERE id=?', t, i.id);
  if (t > 0) log('Reserve', i.no, t, oid, uid, 'order edited');
  if (t < d) log('Backorder', i.no, d - t, oid, uid, 'order edited')
}

add('POST', '/items/:id/edit', desks, (b, p, u) => {
  const i = item(p[0]), o = one('SELECT * FROM orders WHERE id=?', i.oid);
  if (orderStatus(o.id) === 'Fully Dispatched') bad('Start a new order for a completed sale', 409);
  if (orderStatus(o.id) === 'Cancelled') bad('Order is cancelled');
  if (b.previous && (b.previous.qty !== i.qty || b.previous.rate !== i.rate || b.previous.sent !== i.disp || b.previous.cancelled !== i.can)) bad('This item changed. Refresh the order before saving.', 409)
  const q = b.qty === undefined ? i.qty : pos(b.qty, 'qty'), r = b.rate === undefined ? i.rate : money(b.rate);
  if (!(r >= 0)) bad('Invalid rate');
  if (q < i.disp + i.can) bad(`Quantity cannot be below dispatched + cancelled (${i.disp + i.can})`, 409);
  const d = q - i.qty;
  if (q < i.disp + i.can + allocated(i.id)) bad('Quantity is committed to a slip', 409);
  if (i.disp > i.billed && r !== i.rate) bad('Invoice dispatched goods before changing the rate', 409);
  if (o.status === 'Confirmed') {
    if (d > 0) {
      run('UPDATE items SET qty=?,bo=bo+? WHERE id=?', q, d, i.id);
      reserveMore(i, d, b.backorder, u.id, o.id)
    }
    else if (d < 0) {
      const rel = -d, fb = Math.min(i.bo, rel);
      run('UPDATE items SET qty=?,bo=bo-? WHERE id=?', q, fb, i.id);
      if (rel > fb) log('Release', i.no, rel - fb, o.id, u.id, 'order edited');
      allocateBackorders(i.no, u.id)
    }
  }
  else run('UPDATE items SET qty=? WHERE id=?', q, i.id);
  if (r !== i.rate) {
    run('UPDATE items SET rate=? WHERE id=?', r, i.id);
    if (o.status === 'Confirmed') rate(o.cid, i.no, 'Agreed', r, o.id)
  }
  aud(u.id, 'Order item edited', i.id, `qty ${i.qty}->${q}, rate ${i.rate}->${r}`);
  return {item: item(i.id), status: orderStatus(o.id)}
});

const enterTransport = (b, p, u) => {
  const d = one('SELECT * FROM dispatches WHERE id=?', p[0]);
  if (!d || !['Draft', 'Loading'].includes(d.status)) bad('Only draft or loading dispatches can be updated');
  if (!String(b.vehicle || '').trim()) bad('Vehicle number required');
  if (typeof b.driver !== 'string' || !b.driver.trim()) bad('Driver name required');
  run("UPDATE dispatches SET status='Loading',vehicle=?,driver=?,phone=?,freight=? WHERE id=?", b.vehicle, b.driver || '', b.phone || '', money(b.freight), d.id);
  aud(u.id, 'Loading started', d.id, b.vehicle);
  return {status: 'Loading'}
};

add('POST', '/dispatches/:id/loading', [A, G], enterTransport);

add('POST', '/dispatches/:id/release', [A, G], (b, p, u) => {
  if (!['Draft', 'Loading'].includes(one('SELECT status FROM dispatches WHERE id=?', p[0])?.status)) bad('Slip already released or cancelled', 409)
  if (b.freight == null) b.freight = one('SELECT freight FROM dispatches WHERE id=?', p[0]).freight || 0
  enterTransport(b, p, u)
  return confirmDispatch(b, p, u)
})

function visit(q, u, action, note, followup) {
  run('INSERT INTO inquiry_visits(inquiry,uid,ts,action,note,followup) VALUES(?,?,?,?,?,?)', q.id, u.id, now(), action, note || '', followup || '')
  aud(u.id, 'Inquiry ' + action, q.id, note || '')
}

add('POST', '/inquiries/:id/status', desks, (b, p, u) => {
  const q = openInquiry(p[0], b, u)
  if (!['Pending', 'Follow-Up', 'Converted', 'Closed'].includes(b.status)) bad('Invalid status')
  if (b.status === 'Converted' && q.lines.length > 1) bad('Convert the complete quotation to an order')
  const owner = b.owner == null || b.owner === q.owner ? q.owner : ownerId(b.owner)
  run('INSERT INTO inquiry_details(inquiry,owner,revision) VALUES(?,?,1) ON CONFLICT(inquiry) DO UPDATE SET owner=excluded.owner,revision=revision+1', q.id, owner)
  run('UPDATE inquiries SET status=?,followup=?,note=COALESCE(?,note) WHERE id=?', b.status, b.followup || '', b.note ?? null, q.id)
  visit(q, u, b.status, b.visit || b.note, b.followup)
  if (owner !== q.owner) aud(u.id, 'Inquiry reassigned', q.id, 'Staff #' + owner)
  return {ok: true}
})

function convertInquiry(b, p, u) {
  const q = openInquiry(p[0], b, u)
  if (q.status === 'Closed') bad('Reopen the inquiry before converting', 409)
  if (q.lines.some(x => !x.qty)) bad('Add missing quantities in a revised quotation')
  const order = createOrder({
    refType: q.refType,
    refName: q.refName,
    refPhone: q.refPhone,
    cid: q.cid,
    items: q.lines,
    confirm: true,
    backorder: b.backorder === true
  }, [], u)
  run("UPDATE inquiries SET status='Converted',followup='' WHERE id=?", q.id)
  run('INSERT INTO inquiry_details(inquiry,owner,order_id,revision) VALUES(?,?,?,1) ON CONFLICT(inquiry) DO UPDATE SET order_id=excluded.order_id,revision=revision+1', q.id, q.owner, order.id)
  visit(q, u, 'Converted', 'Order #' + order.id)
  return order
}

add('POST', '/customers/:id/quote-only', desks, (b, [cid], u) => {
  const customer = one('SELECT id FROM customers WHERE id=? AND active=1', cid)
  if (!customer) bad('Customer unavailable', 409)
  if (typeof b.no !== 'string' || !b.no) bad('Choose a tile')
  const tile = live(b.no), price = money(b.rate)
  if (!price) bad('Enter a positive quoted rate')
  const id = rate(customer.id, tile.no, 'Quoted', price, 'Quote only')
  aud(u.id, 'Rate quoted', customer.id, designLabel(tile.no) + ' at ' + price)
  return {id, rate: price}
})

add('POST', '/customers/:id/quote-only', desks, (b, [cid], u) => {
  if (!one('SELECT id FROM customers WHERE id=? AND active=1', cid)) bad('Customer unavailable', 409)
  if (typeof b.no !== 'string' || !b.no) bad('Choose a tile')
  const tile = live(b.no), price = money(b.rate)
  if (!price) bad('Enter a positive quoted rate')
  const id = rate(+cid, tile.no, 'Quoted', price, 'Quote only')
  aud(u.id, 'Rate quoted', +cid, designLabel(tile.no) + ' at ' + price)
  return {id, rate: price}
})

add('POST', '/customers/:id/cart/add', desks, (b, [cid], u) => {
  const customer = one('SELECT * FROM customers WHERE id=? AND active=1', cid)
  if (!customer) bad('Customer unavailable', 409)
  const line = b.line
  if (!line || typeof line.no !== 'string') bad('Choose a tile')
  if (!b.id) {
    const saved = saveInquiry({cid: customer.id, mobile: customer.mobile, lines: [line]}, [], u)
    return inquiryRows('q.id=?', u, saved.id)[0]
  }
  const q = openInquiry(b.id, b, u)
  if (q.cid !== customer.id || q.revision !== b.revision || q.status === 'Closed') bad('Cart changed. Reopen it before adding tiles.', 409)
  if (q.lines.some(x => x.no === line.no)) bad('Already in cart. Edit the price or quantity there.', 409)
  const d = live(line.no), price = money(line.rate)
  if (!price) bad('Enter a quoted rate')
  const lines = [...q.lines, {no: d.no, name: d.name, ...tileInfo(d.no), qty: 0, rate: price}]
  run('INSERT INTO inquiry_details(inquiry,owner,lines,revision) VALUES(?,?,?,1) ON CONFLICT(inquiry) DO UPDATE SET lines=excluded.lines,revision=revision+1', q.id, q.owner, JSON.stringify(lines))
  rate(q.cid, d.no, 'Quoted', price, 'INQ-' + q.id)
  aud(u.id, 'Tile added to cart', q.id, d.no)
  return inquiryRows('q.id=?', u, q.id)[0]
})
// A saved inquiry is a customer cart. All price revisions and reservations
// in a checkout commit together, including when joining an existing order.

add('POST', '/customers/:id/checkout', desks, (b, [cid], u) => {
  if (!b.replaces || !Number.isInteger(b.revision)) bad('Save the cart first')
  const q = openInquiry(b.replaces, b, u)
  if (q.cid !== Number(cid) || q.status === 'Closed') bad('Choose an open cart for this customer', 409)
  if (!Array.isArray(b.lines) || !b.lines.length || b.lines.some(x => !x?.qty)) bad('Enter quantities for all tiles')
  const remaining = q.lines.map(x => x.no)
  for (const line of b.lines) {
    const index = remaining.indexOf(line.no)
    if (index < 0) bad('Add each tile to this cart before confirming', 409)
    remaining.splice(index, 1)
  }
  const same = q.lines.length === b.lines.length && q.lines.every((x, i) => {
    const line = b.lines[i]
    return x.no === line.no && x.qty === line.qty && x.rate === line.rate
  }) && q.owner === b.owner && q.note === (b.note || '') && q.followup === (b.followup || '')
  const refSame = b.refType === undefined || JSON.stringify(referral(b)) === JSON.stringify(referral(q))
  const id = same && refSame ? q.id : saveInquiry({...b, cid: Number(cid), mobile: q.mobile}, [], u).id
  const order = convertInquiry({revision: same && refSame ? q.revision : 0, backorder: b.backorder}, [id], u)
  const amount = money(b.advance || 0)
  if (amount) {
    if (amount > r2(b.lines.reduce((n, l) => n + l.qty * l.rate, 0))) bad('Advance exceeds this order total')
    const mode = b.mode || 'Cash', reference = typeof b.reference === 'string' ? b.reference.trim() : ''
    if (!['Cash', 'Bank Transfer', 'UPI', 'Cheque'].includes(mode) || reference.length > 80) bad('Check the payment method and reference')
    if (mode !== 'Cash' && !reference) bad('Enter the transaction reference or cheque number')
    if (reference && mode !== 'Cash' && one('SELECT id FROM payments WHERE mode=? AND reference=? COLLATE NOCASE AND reversed IS NULL', mode, reference)) bad('This payment reference is already recorded', 409)

    order.receiptId = run('INSERT INTO payments(customerId,advanceOrder,amount,mode,ts,operator,reference) VALUES(?,?,?,?,?,?,?)', +cid, order.id, amount, mode, now(), u.id, reference)
    settleCustomer(+cid)
    aud(u.id, 'Payment', order.id, amount)
  }
  return order
})

add('GET', '/inquiries', desks, (b, p, u) => inquiryRows("q.status IN ('Pending','Follow-Up') ORDER BY q.followup='',q.followup,q.id DESC", u))

add('GET', '/customers/:id/inquiries', desks, (b, p, u) => inquiryRows('q.cid=? ORDER BY q.id DESC', u, p[0]))

add('DELETE', '/customers/:id/rates/:rateId', [A], (b, [cid, id], u) => {
  const quote = one("SELECT * FROM rates WHERE cid=? AND id=? AND type='Quoted'", cid, id)
  if (!quote) bad('Quote not found', 404)
  if (quote.ts !== b.ts) bad('Quote changed. Refresh and try again.', 409)
  run("DELETE FROM rates WHERE id=? AND type='Quoted'", quote.id)
  aud(u.id, 'Quoted rate deleted', quote.cid, quote.no + ' at ' + quote.rate + ' (#' + quote.id + ', ' + quote.ref + ')')
  return {ok: true}
})

add('GET', '/customers/:id/rates', [RC, A, S, AC], (b, p, u) => all("SELECT * FROM rates WHERE cid=? AND (? <> 'reception' OR type='Quoted') ORDER BY id DESC", p[0], u.role));

add('GET', '/customers/:id/invoices', [A, S, AC], (b, p) => all('SELECT v.*,' + invoiceDiscount + ' discount FROM invoices v WHERE v.cid=? ORDER BY v.id DESC', p[0]));

add('GET', '/reports/customers', [A, S, AC], () => all('SELECT * FROM customers ORDER BY name').map(c => {
  const it = all("SELECT i.* FROM items i JOIN orders o ON o.id=i.oid WHERE o.cid=? AND o.status='Confirmed'", c.id), s = f => it.reduce((a, i) => a + f(i), 0);
  return {
    id: c.id,
    name: c.name,
    mobile: c.mobile,
    ordered: s(i => i.qty - i.can),
    dispatched: s(i => i.disp),
    pending: s(rem),
    reserved: s(i => rem(i) - i.bo),
    backordered: s(i => i.bo),
    outstanding: one('SELECT ROUND(COALESCE(SUM(total-paid),0),2) x FROM invoices WHERE cid=?', c.id).x
  }
}).filter(r => r.ordered > 0 || r.outstanding > 0));

add('GET', '/reports/items', [A, S], () => all('SELECT no FROM designs ORDER BY no').map(d => {
  const s = stock(d.no), it = all("SELECT i.*,o.cid,c.name customer FROM items i JOIN orders o ON o.id=i.oid JOIN customers c ON c.id=o.cid WHERE o.status='Confirmed' AND i.no=?", d.no), sum = f => it.reduce((a, i) => a + f(i), 0);
  return {
    ...s,
    ordered: sum(i => i.qty - i.can),
    dispatched: sum(i => i.disp),
    pending: sum(rem),
    backordered: sum(i => i.bo),
    customers: Object.values(it.filter(i => rem(i) > 0).reduce((m, i) => {
      const c = m[i.cid] || (m[i.cid] = {cid: i.cid, customer: i.customer, ordered: 0, dispatched: 0, pending: 0, reserved: 0});
      c.ordered += i.qty - i.can;
      c.dispatched += i.disp;
      c.pending += rem(i);
      c.reserved += rem(i) - i.bo;
      return m
    }, {}))
  }
}));
const hist = (sqls, id) => sqls.reduce((a, q) => a + one(q, id).n, 0);

add('DELETE', '/orders/:id', desks, (b, p, u) => {
  const o = one('SELECT * FROM orders WHERE id=?', p[0]);
  if (!o) bad('Unknown order', 404);
  if (o.status !== 'Draft') bad('Only draft orders can be deleted. Cancel a confirmed order instead.', 409);
  run('DELETE FROM items WHERE oid=?', o.id);
  run('DELETE FROM orders WHERE id=?', o.id);
  aud(u.id, 'Draft order deleted', o.id);
  return {ok: true}
});

add('DELETE', '/items/:id', desks, (b, p, u) => {
  const i = item(p[0]), o = one('SELECT * FROM orders WHERE id=?', i.oid);
  if (o.status !== 'Draft') bad('Only lines of draft orders can be removed. Use Cancel rest on a confirmed order.', 409);
  run('DELETE FROM items WHERE id=?', i.id);
  const gone = !one('SELECT 1 x FROM items WHERE oid=?', o.id);
  if (gone) run('DELETE FROM orders WHERE id=?', o.id);
  aud(u.id, gone ? 'Draft order deleted' : 'Draft line removed', gone ? o.id : i.id, i.no);
  return {ok: true, orderDeleted: gone}
});

add('DELETE', '/customers/:id', [A], (b, p, u) => {
  const c = one('SELECT * FROM customers WHERE id=?', p[0]);
  if (!c) bad('Customer not found', 404);
  if (hist(['SELECT COUNT(*) n FROM orders WHERE cid=?', 'SELECT COUNT(*) n FROM inquiries WHERE cid=?', 'SELECT COUNT(*) n FROM invoices WHERE cid=?', 'SELECT COUNT(*) n FROM returns WHERE cid=?', 'SELECT COUNT(*) n FROM rates WHERE cid=?'], c.id)) bad('This customer has history and cannot be deleted. Deactivate the customer instead.', 409);
  run('DELETE FROM customers WHERE id=?', c.id);
  aud(u.id, 'Customer deleted', c.id, c.name);
  return {ok: true}
});

add('POST', '/customers/:id/active', [A], (b, p, u) => {
  if (!one('SELECT 1 x FROM customers WHERE id=?', p[0])) bad('Customer not found', 404);
  run('UPDATE customers SET active=? WHERE id=?', b.active ? 1 : 0, p[0]);
  aud(u.id, 'Customer active=' + !!b.active, p[0]);
  return {ok: true}
});

// Admin-only, reversible maintenance. The request dispatcher encloses the check,
// audit and update in a single synchronous transaction.
function lavishPreview() {
  const matching = all(`SELECT no,name,surface,sale,dmg,qua FROM designs
    WHERE active=1 AND brand='Lavish' COLLATE BINARY
    AND trim(coalesce(size,''),char(9,10,13,32))=''
    AND length(no)=37 AND substr(no,1,5)='tile_'
    AND substr(no,6) NOT GLOB '*[^0-9a-f]*' ORDER BY no`)
  // Durable Object SQLite limits compound SELECT terms. Keep all history checks
  // in the same transaction and deduplicate across the smaller queries here.
  const used = new Set()
  for (const query of [
    `SELECT no FROM items UNION SELECT no FROM ledger UNION SELECT no FROM rates`,
    `SELECT no FROM inquiries UNION SELECT no FROM returns UNION SELECT no FROM receipts`,
    `SELECT ref AS no FROM audit
      UNION SELECT t.atom FROM inquiry_details d,json_tree(d.lines) t WHERE t.type='text'
      UNION SELECT t.atom FROM invoices v,json_tree(v.lines) t WHERE t.type='text'`
  ]) for (const row of all(query)) used.add(row.no)
  for (const row of all(`SELECT detail FROM audit WHERE instr(detail,'tile_')>0
      UNION ALL SELECT note AS detail FROM inquiry_visits WHERE instr(note,'tile_')>0`)) {
    for (const no of row.detail.match(/tile_[0-9a-f]{32}/g)||[]) used.add(no)
  }
  const eligible = matching.filter(r=>r.sale===0 && r.dmg===0 && r.qua===0 && !used.has(r.no))
  const revision = crypto.createHash('sha256').update(JSON.stringify(eligible)).digest('hex')
  return {matched:matching.length,count:eligible.length,revision,ids:eligible.map(r=>r.no)}
}
add('GET', '/operations/lavish-preview', [A], () => {
  const {matched,count,revision}=lavishPreview()
  return {matched,count,revision}
})
add('POST', '/operations/lavish-hide', [A], (b,p,u) => {
  const {ids,revision,count}=lavishPreview()
  if (!count || b.count!==count || b.revision!==revision || count>315)
    bad('Catalogue changed or unexpected count. Review again before hiding.',409)
  const list=JSON.stringify(ids)
  run(`UPDATE designs SET active=0 WHERE active=1 AND no IN (SELECT value FROM json_each(?))`,list)
  if(one('SELECT changes() AS n').n!==count) bad('Catalogue changed. Nothing hidden.',409)
  run(`INSERT INTO audit(ts,uid,action,ref,detail)
    SELECT ?,?,'Design active=false',value,'Unused Lavish import without size' FROM json_each(?)`,now(),u.id,list)
  return {hidden:count}
})

add('GET', '/designs/inactive', [A], () => all('SELECT no FROM designs WHERE active=0').map(d => stock(d.no)));

add('POST', '/designs/:no/active', [A], (b, p, u) => {
  const s = stock(p[0]);
  if (!b.active && (s.reserved > 0 || one("SELECT COUNT(*) n FROM items i JOIN orders o ON o.id=i.oid WHERE i.no=? AND ((o.status='Confirmed' AND i.qty>i.disp+i.can) OR (o.status='Draft' AND i.qty>i.can))", p[0]).n > 0)) bad('This design has open orders. Complete or cancel them first.', 409);
  run('UPDATE designs SET active=? WHERE no=?', b.active ? 1 : 0, p[0]);
  aud(u.id, 'Design active=' + !!b.active, p[0]);
  return stock(p[0])
});

add('DELETE', '/designs/:no', [A], (b, p, u) => {
  stock(p[0]);
  const n = ['items', 'ledger', 'rates', 'inquiries', 'returns'].reduce((a, t) => a + one(`SELECT COUNT(*) n FROM ${t} WHERE no=?`, p[0]).n, 0);
  if (n) bad('This design has history and cannot be deleted. Deactivate it instead.', 409);
  run('DELETE FROM designs WHERE no=?', p[0]);
  aud(u.id, 'Design deleted', p[0]);
  return {ok: true}
});

add('DELETE', '/inquiries/:id', [A, S], (b, p, u) => {
  const q = one('SELECT * FROM inquiries WHERE id=?', p[0]);
  if (!q) bad('Unknown inquiry', 404);
  if (['Converted', 'Revised'].includes(q.status) || one('SELECT id FROM inquiry_visits WHERE inquiry=?', q.id)) bad('Keep the visit history. Close the inquiry instead.', 409);
  run("DELETE FROM rates WHERE type='Quoted' AND ref=?", 'INQ-' + q.id);
  run('DELETE FROM inquiries WHERE id=?', q.id);
  aud(u.id, 'Inquiry deleted', q.id);
  return {ok: true}
});

add('DELETE', '/dispatches/:id', [A, G], () => bad('Cancel the slip instead. Printed slip numbers must never be reused.', 409));

add('POST', '/invoices/:id/void', [A, AC], (b, p, u) => {
  const v = one('SELECT * FROM invoices WHERE id=?', p[0]);
  if (!v) bad('Unknown invoice', 404);
  if (v.void) bad('Invoice is already void');
  if (v.paid > 0) bad('This invoice has payments. Only unpaid invoices can be voided.', 409);
  if (!String(b.reason || '').trim()) bad('Reason required');
  JSON.parse(v.lines).forEach(l => run('UPDATE items SET billed=MAX(0,billed-?) WHERE id=?', l.qty, l.item));
  run('UPDATE dispatches SET invoice=NULL WHERE invoice=?', v.id);
  run("DELETE FROM rates WHERE type='Billed' AND ref=?", String(v.id));
  run('UPDATE invoices SET void=1,total=0,freight=0 WHERE id=?', v.id);
  aud(u.id, 'Invoice voided', v.id, b.reason);
  return {ok: true}
});
// Dates are inclusive Indian business dates. Audit timestamps are stored in UTC.
db.exec('CREATE INDEX IF NOT EXISTS audit_employee_date ON audit(uid,ts)')

function businessMidnight(day) {
  const ms = Date.parse(day + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day)
    bad('Choose a valid calendar date')
  return ms - 330 * 60000
}

add('GET', '/staff-report/:from/:to/:employee/:page', [A], (b, [from, to, employee, page]) => {
  const start = businessMidnight(from), end = businessMidnight(to) + 86400000
  if (start >= end) bad('Start date must come before or equal the end date')
  if (!/^\d{1,8}$/.test(page) || +page < 1) bad('Invalid page')
  const dates = [new Date(start).toISOString(), new Date(end).toISOString()]
  if (employee === 'all') {
    return all(`SELECT u.id,u.name,u.role,u.active,COUNT(a.id) events,MAX(a.ts) latest,
   COUNT(CASE WHEN a.action='Signed in' THEN 1 END) logins,
   COUNT(CASE WHEN a.action='Customer registered' THEN 1 END) customers,
   COUNT(CASE WHEN a.action='Inquiry logged' THEN 1 END) inquiries,
   COUNT(CASE WHEN a.action='Inquiry Follow-Up' THEN 1 END) followups,
   COUNT(CASE WHEN a.action LIKE 'Order confirmed%' THEN 1 END) orders,
   COUNT(CASE WHEN a.action='Dispatch confirmed' THEN 1 END) dispatches,
   COUNT(CASE WHEN a.action='Invoice generated' THEN 1 END) invoices,
   ROUND(SUM(CASE WHEN a.action='Payment' THEN CAST(a.detail AS REAL) ELSE 0 END),2) receipts,
   ROUND(SUM(CASE WHEN a.action='Freight payment' THEN CAST(a.detail AS REAL) ELSE 0 END),2) freight
   FROM users u LEFT JOIN audit a ON a.uid=u.id AND a.ts>=? AND a.ts<?
   GROUP BY u.id ORDER BY u.active DESC,u.name COLLATE NOCASE`, ...dates)
  }
  if (!/^\d+$/.test(employee) || !one('SELECT id FROM users WHERE id=?', employee)) bad('Unknown employee', 404)
  const args = [employee, ...dates]
  const counts = all('SELECT action,COUNT(*) n FROM audit WHERE uid=? AND ts>=? AND ts<? GROUP BY action ORDER BY n DESC,action', ...args)
  const rows = all('SELECT ts,action,ref,detail FROM audit WHERE uid=? AND ts>=? AND ts<? ORDER BY ts DESC,id DESC LIMIT 40 OFFSET ?', ...args, (page - 1)*40)
  return {counts, rows}
})

add('GET', '/audit', [A], () => all('SELECT a.*,u.name by_name FROM audit a LEFT JOIN users u ON u.id=a.uid ORDER BY a.id DESC LIMIT 200'));

add('GET', '/ledger', [A, AC], () => all('SELECT l.*,u.name by_name FROM ledger l LEFT JOIN users u ON u.id=l.uid ORDER BY l.id DESC LIMIT 200'));

add('POST', '/me/password', STAFF, (b, p, u) => {
  if (!check(String(b.old || ''), u.pw)) bad('Current password is wrong');
  if (!validNewPassword(b.new)) bad('New password must be at least 6 characters');
  run('UPDATE users SET pw=? WHERE id=?', hash(b.new), u.id);
  run('DELETE FROM sessions WHERE uid=? AND token<>?', u.id, u.session);
  aud(u.id, 'Password changed', u.id);
  return {ok: true}
});

add('POST', '/users/:id/password', [A], (b, p, u) => {
  if (!validNewPassword(b.new)) bad('New password must be at least 6 characters');
  run('UPDATE users SET pw=? WHERE id=?', hash(b.new), p[0]);
  run('DELETE FROM sessions WHERE uid=?', p[0]);
  aud(u.id, 'Password reset', p[0]);
  return {ok: true}
});
const COL = {saleable: 'sale', damaged: 'dmg', quarantined: 'qua'};

add('POST', '/stock/move', [A], (b, p, u) => {
  const q = pos(b.qty, 'qty'), s = stock(b.no), f = COL[b.from], t = COL[b.to];
  if (!f || !t || f === t) bad('Choose two different buckets: saleable, damaged or quarantined');
  if (!b.reason) bad('Reason required');
  const have = {sale: s.saleable, dmg: s.damaged, qua: s.quarantined}[f];
  if (q > have) bad(`Only ${have} in ${b.from}`, 409);
  if (f === 'sale' && s.saleable - q < s.reserved) bad('Cannot move reserved stock out of saleable', 409);
  run(`UPDATE designs SET ${f}=${f}-?,${t}=${t}+? WHERE no=?`, q, q, b.no);
  log('Move', b.no, q, b.from + '>' + b.to, u.id, b.reason);
  if (t === 'sale') allocateBackorders(b.no, u.id);
  aud(u.id, 'Stock move', b.no, `${q} ${b.from}->${b.to}: ${b.reason}`);
  return stock(b.no)
});

add('GET', '/dashboard', ALL, (b, p, u) => {
  const os = all('SELECT id FROM orders WHERE mergedInto IS NULL').map(o => orderStatus(o.id)), c = l => os.filter(x => l.includes(x)).length, fin = ['admin', 'accounts'].includes(u.role), fr = all("SELECT freight,paid FROM dispatches WHERE status IN ('Confirmed','Completed')");
  return {
    designs: one('SELECT COUNT(*) n FROM designs WHERE active=1').n,
    ongoing: c(['Confirmed', 'Backordered', 'Partially Dispatched', 'Partially Cancelled']),
    backordered: c(['Backordered']),
    drafts: c(['Draft']),
    completed: c(['Fully Dispatched']),
    openInquiries: one("SELECT COUNT(*) n FROM inquiries WHERE status IN ('Pending','Follow-Up')").n,
    pendingFreight: fin ? r2(fr.reduce((a, d) => a + d.freight - d.paid, 0)) : null,
    outstanding: fin ? r2(one('SELECT COALESCE(SUM(total-paid),0) y FROM invoices').y) : null
  }
});

const server = http.createServer((req, res) => {
  if (req.method === 'GET') {
    const assets = require('./mobile')
    if (Object.hasOwn(assets, req.url)) {
      const [type, body] = assets[req.url]
      res.writeHead(200, {'Content-Type': type, 'Cache-Control': 'no-cache'})
      return res.end(type === 'image/png' ? Buffer.from(body, 'base64') : body)
    }
  }
  req.setEncoding('utf8');
  let body = '';
  req.on('data', c => {
    body += c;
    if (body.length > 1e6) req.destroy()
  });
  req.on('end', () => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff'
      });
      const page = require('fs').readFileSync(__dirname + '/index.html', 'utf8')
      return res.end(require('path').basename(sourceFile) === 'demo.db' ? page.replace('<h1>Showroom ERP</h1>', '<h1>Showroom DEMO</h1>').replace('<title>', '<title>DEMO - ') : page)
    }
    const send = (c, o) => {
      res.writeHead(c, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(JSON.stringify(o))
    };
    try {
      const path = req.url.split('?')[0];
      if (path === '/stock/watch' && req.method === 'GET') {
        const token = (req.headers.authorization || '').slice(7);
        if (!one('SELECT 1 FROM sessions JOIN users ON uid=users.id WHERE token=? AND active=1 AND ts>?', token, Date.now() - 43200000)) return send(401, {error: 'Login required'});
        const end = () => {
          cleanup();
          send(200, {refresh: true})
        };
        const timer = setTimeout(end, 5000);
        function cleanup() {
          clearTimeout(timer);
          watchers.delete(end)
        }
        watchers.add(end);
        res.on('close', cleanup);
        return
      }
      let m, r;
      for (r of R) {
        if (r.m === req.method && (m = path.match(r.re))) break;
        m = null
      }
      if (!m) return send(404, {error: 'Not found'});
      let user = null;
      if (r.roles) {
        const t = (req.headers.authorization || '').replace('Bearer ', '');
        user = one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.uid WHERE s.token=? AND u.active=1 AND s.ts>?', t, Date.now() - 43200000);
        if (user) {
          user.session = t;
          if (path !== '/designs' && path !== '/dashboard-version' && req.headers['x-auto-refresh'] !== '1')
            run('UPDATE sessions SET ts=? WHERE token=?', Date.now(), t)
        }
        if (!user) return send(401, {error: 'Login required'});
        if (!r.roles.includes(user.role)) return send(403, {error: 'Forbidden for role ' + user.role})
      }
      let b = {};
      try {
        b = body ? JSON.parse(body) : {}
      } catch {
        return send(400, {error: 'Invalid JSON'})
      }
      if (!b || typeof b !== 'object' || Array.isArray(b)) bad('Expected an object');
      if (path === '/login' && (typeof b.name !== 'string' || typeof b.password !== 'string')) bad('Enter username and password');
      if ('vehicle' in b) b.vehicle = String(b.vehicle).trim().toUpperCase();
      if ('mobile' in b) b.mobile = String(b.mobile).trim();
      if (b.followup) businessMidnight(b.followup);
      if (b.followup && !/^\d{4}-\d{2}-\d{2}$/.test(b.followup)) bad('Invalid follow-up date');
      send(200, tx(() => executeRequest(req, path, user, b, () => r.h(b, m.slice(1).map(x => {
        try {
          return decodeURIComponent(x)
        } catch {
          return x
        }
      }), user))));
      if (req.method !== 'GET' && !['/login', '/logout', '/customers/search'].includes(path)) notifyStock(r)
    } catch (e) {
      send(Number.isInteger(e.code) ? e.code : (String(e.message).includes('UNIQUE') ? 409 : 500), {error: e.message})
    }
  })
});
if (!one('SELECT 1 x FROM users')) {
  if (!validNewPassword(process.env.ADMIN_PW)) throw Error('Set ADMIN_PW to at least 6 characters for first start');
  run('INSERT INTO users(name,pw,role) VALUES(?,?,?)', 'admin', hash(process.env.ADMIN_PW), 'admin');
}
if (require.main === module && process.env.DB !== ':memory:') {
  const save = saveBackup
  save()
  setInterval(save, 24 * 60 * 60 * 1000).unref()
}
if (require.main === module) server.listen(process.env.PORT || 3000, process.env.HOST || '127.0.0.1', () => console.log('API on :' + (process.env.PORT || 3000)));
module.exports = server;
// Only isolated fixture builders install the legacy order endpoints.
server.installOrderFixtures = () => {
  add('POST', '/orders', desks, createOrder)
  add('POST', '/orders/:id/confirm', desks, (b, p, u) => {
    const id = confirmOrder(+p[0], u.id, b.backorder);
    return {id, status: orderStatus(id)}
  });
  add('POST', '/orders/:id/items', desks, (b, p, u) => {
    const o = one('SELECT * FROM orders WHERE id=?', p[0]);
    if (!o) bad('Unknown order', 404);
    if (o.mergedInto) bad('Use merged order #' + o.mergedInto, 409);
    if (orderStatus(o.id) === 'Fully Dispatched') bad('Start a new order for a completed sale', 409);
    if (orderStatus(o.id) === 'Cancelled') bad('Order is cancelled');
    live(b.no);
    const q = pos(b.qty, 'qty'), r = rt(b.rate);
    const id = run('INSERT INTO items(oid,no,qty,rate,bo) VALUES(?,?,?,?,?)', o.id, b.no, q, r, o.status === 'Confirmed' ? q : 0);
    if (o.status === 'Confirmed') {
      rate(o.cid, b.no, 'Agreed', r, o.id);
      reserveMore(item(id), q, b.backorder, u.id, o.id)
    }
    aud(u.id, 'Order item added', id, b.no + ' x' + q);
    return {id, status: orderStatus(o.id)}
  });
  add('POST', '/inquiries/:id/convert', desks, convertInquiry)
}
