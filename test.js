// Set these before loading the server. Tests share one in-memory database and run in order.
process.env.ADMIN_PW = 'test-only-password';
process.env.DB = ':memory:';
const assert = require('assert'), server = require('./server');
let base, pass = 0, failed = 0;
const call = async(tok, m, p, b) => {
  const r = await fetch(base + p, {
    method: m,
    headers: {'Content-Type': 'application/json', ...(tok ? {Authorization: 'Bearer ' + tok} : {})},
    body: b ? JSON.stringify(b) : undefined
  });
  return {s: r.status, b: await r.json()}
};
const T = async(n, f) => {
  try {
    await f();
    pass++;
    console.log('PASS', n)
  } catch (e) {
    failed++;
    console.log('FAIL', n, '-', e.message);
    process.exitCode = 1
  }
};
server.listen(0, async() => {
  base = 'http://localhost:' + server.address().port;
  const login = async(n, pw) => (await call(null, 'POST', '/login', {name: n, password: pw})).b.token;
  const ad = await login('admin', process.env.ADMIN_PW);
  await T('Direct order routes are absent from the running application', async() => {
    for (const url of ['/orders', '/orders/1/confirm', '/orders/1/items', '/inquiries/1/convert']) assert.equal((await call(ad, 'POST', url, {})).s, 404)
  })
  server.installOrderFixtures();
  for (const r of['sales', 'godown', 'accounts']) await call(ad, 'POST', '/users', {name: r, password: r + '-test-123', role: r});
  const sa = await login('sales', 'sales-test-123'), go = await login('godown', 'godown-test-123'), ac = await login('accounts', 'accounts-test-123');
  await call(ad, 'POST', '/users', {role: 'reception', name: 'desk', password: 'desk-test-123'})
  const desk = await login('desk', 'desk-test-123')
  async function createLoading({lines, customerId, ...transport}) {
    const d = await call(desk, 'POST', '/dispatches', {lines, customerId})
    assert.equal(d.s, 200)
    const load = await call(go, 'POST', '/dispatches/' + d.b.id + '/loading', {driver: 'Test driver', ...transport})
    assert.equal(load.s, 200)
    return d
  }

  await call(ad, 'POST', '/designs', {no: 'A', name: 'Design A'});
  await call(ad, 'POST', '/designs', {no: 'B', name: 'Design B'});
  await call(ad, 'POST', '/purchases', {no: 'A', qty: 100, supplier: 'S1'});
  await call(ad, 'POST', '/purchases', {no: 'B', qty: 10, supplier: 'S1'});
  const cid = (await call(sa, 'POST', '/customers', {name: 'Ravi', mobile: '9000000000'})).b.id;
  const st = async n => (await call(sa, 'GET', '/stock/' + n)).b;
  const order = async(no, qty, rate = 10) => (await call(sa, 'POST', '/orders', {cid, items: [{no, qty, rate}], confirm: true}));
  await T('Login required / bad password', async() => {
    assert.equal((await call(null, 'GET', '/designs')).s, 401);
    assert.equal((await call(null, 'POST', '/login', {name: 'admin', password: 'x'})).s, 401)
  });
  let o1, i1, d1id;
  await T('Lifecycle: reserve 50 of 100 (SRS 3.1)', async() => {
    o1 = await order('A', 50, 10);
    assert.equal(o1.s, 200);
    const s = await st('A');
    assert.deepEqual([s.physical, s.reserved, s.available], [100, 50, 50]);
    i1 = (await call(sa, 'GET', '/orders/' + o1.b.id)).b.items[0].id
  });
  await T('7.1 Reservation rejected above available', async() => {
    const r = await order('A', 60);
    assert.equal(r.s, 409);
    assert.equal((await st('A')).reserved, 50)
  });
  await T('7.2 Concurrent booking: only one succeeds', async() => {
    const rs = await Promise.all([order('B', 10), order('B', 10)]);
    assert.deepEqual(rs.map(r => r.s).sort(), [200, 409]);
    assert.equal((await st('B')).available, 0)
  });
  await T('Draft orders do not reserve', async() => {
    const r = await call(sa, 'POST', '/orders', {cid, items: [{no: 'A', qty: 5, rate: 1}]});
    assert.equal(r.b.status, 'Draft');
    assert.equal((await st('A')).reserved, 50)
  });
  await T('No ready step or godown-issued slips', async() => {
    assert.equal((await call(go, 'POST', '/items/' + i1 + '/ready', {qty: 1})).s, 404)
    assert.equal((await call(go, 'POST', '/dispatches', {lines: [{itemId: i1, qty: 1}]})).s, 403)
  })
  let d1;
  await T('Loading over reserved qty rejected', async() => {
    assert.equal((await call(desk, 'POST', '/dispatches', {lines: [{itemId: i1, qty: 51}]})).s, 409)
  });
  await T('Abandoned loading deducts nothing', async() => {
    const d = await createLoading({vehicle: 'MH0', lines: [{itemId: i1, qty: 5}]});
    await call(go, 'POST', `/dispatches/${d.b.id}/abandon`);
    assert.equal((await st('A')).physical, 100)
  });
  await T('7.3 Partial dispatch (SRS 3.1 numbers)', async() => {
    d1 = (await createLoading({
      vehicle: 'MH1',
      driver: 'Sam',
      phone: '1',
      freight: 2000,
      lines: [{itemId: i1, qty: 20}]
    })).b.id;
    d1id = d1;
    assert.equal((await call(go, 'POST', `/dispatches/${d1}/confirm`)).s, 200);
    const s = await st('A'), o = (await call(sa, 'GET', '/orders/' + o1.b.id)).b.items.find(i => i.id === i1);
    assert.deepEqual([s.physical, s.reserved, s.available], [80, 30, 50]);
    assert.deepEqual([o.disp, o.pending, o.reserved], [20, 30, 30])
  });
  await T('Confirm twice rejected (no double deduction)', async() => {
    assert.equal((await call(go, 'POST', `/dispatches/${d1}/confirm`)).s, 400);
    assert.equal((await st('A')).physical, 80)
  });
  await T('7.4 Cancel remaining releases only undispatched', async() => {
    const r = await call(sa, 'POST', `/orders/${o1.b.id}/cancel`, {});
    assert.equal(r.b.status, 'Partially Dispatched'.replace('Partially Dispatched', 'Fully Dispatched'));
    const s = await st('A');
    assert.deepEqual([s.physical, s.reserved, s.available], [80, 0, 80])
  });
  let inv;
  await T('7.7 Freight to invoice, no double billing', async() => {
    inv = (await call(ac, 'POST', '/invoices', {cid})).b;
    assert.equal(inv.total, 2200);
    const r = await call(ac, 'POST', `/invoices/${inv.id}/freight`, {dispatchId: d1});
    assert.equal(r.s, 409);
    assert.equal((await call(ac, 'POST', `/invoices/${inv.id}/freight`, {dispatchId: d1})).s, 409)
  });
  await T('Partial freight + invoice payment', async() => {
    assert.equal((await call(ac, 'POST', `/dispatches/${d1}/pay`, {amount: 500})).b.status, 'Partially Paid');
    assert.equal((await call(ac, 'POST', `/dispatches/${d1}/pay`, {amount: 9999})).s, 409);
    assert.equal((await call(ac, 'POST', `/invoices/${inv.id}/pay`, {amount: 200, mode: 'UPI', reference: 'UPI-200'})).b.outstanding, 2000);
    assert.equal((await call(ac, 'GET', `/customers/${cid}/summary`)).b.outstanding, 2000)
  });
  await T('7.6 Rate history kept independently', async() => {
    await call(sa, 'POST', '/inquiries', {mobile: '9000000000', no: 'A', rate: 11});
    await call(sa, 'POST', '/inquiries', {mobile: '9000000000', no: 'A', rate: 12});
    const r = (await call(sa, 'GET', `/rates/${cid}/A`)).b;
    assert.deepEqual(r, {quoted: 12, agreed: 10, billed: 10})
  });
  await T('Only admins can delete a single quoted rate', async() => {
    const path = '/customers/' + cid + '/rates'
    const records = (await call(ad, 'GET', path)).b
    const q = records.find(x => x.type === 'Quoted' && x.rate === 12)
    const url = path + '/' + q.id
    assert.equal((await call(sa, 'DELETE', url, q)).s, 403)
    for (const r of records.filter(x => x.type !== 'Quoted'))
      assert.equal((await call(ad, 'DELETE', path + '/' + r.id, r)).s, 404)
    assert.equal((await call(ad, 'DELETE', url, {ts:'old'})).s, 409)
    assert.equal((await call(ad, 'DELETE', url, {ts:q.ts})).s, 200)
    assert.deepEqual((await call(ad, 'GET', path)).b, records.filter(x => x.id !== q.id))
    assert.deepEqual((await call(ad, 'GET', '/rates/' + cid + '/A')).b, {quoted:11, agreed:10, billed:10})
  })
  await T('7.8 Reconciliation adjustment needs reason', async() => {
    assert.equal((await call(ad, 'POST', '/adjustments', {no: 'A', diff: -7})).s, 400);
    const r = await call(ad, 'POST', '/adjustments', {no: 'A', diff: -7, reason: 'Count'});
    assert.equal(r.b.saleable, 73)
  });
  await T('7.9 Returns: only saleable raises available', async() => {
    const r = await call(sa, 'POST', '/returns', {cid, no: 'A', saleable: 7, damaged: 3, reason: 'Return'});
    assert.deepEqual([r.b.available, r.b.damaged, r.b.physical], [80, 3, 83])
  });
  await T('Returns list subtracts all conditions and protects customer information', async() => {
    const row = (await call(sa, 'GET', '/returnable')).b.find(x => x.cid === cid && x.no === 'A')
    assert.equal(row.returned, 10)
    assert.equal(row.remaining, row.sent - 10)
    assert(row.remaining > 0)
    assert.equal((await call(sa, 'POST', '/returns', {cid, no: 'A', damaged: 1, reason: '   '})).s, 400)
    assert.equal((await call(go, 'GET', '/returnable')).s, 403)
    assert.equal((await call(desk, 'GET', '/returnable')).s, 403)
    assert.equal((await call(ac, 'GET', '/returnable')).s, 403)
  })
  await T('7.10 Permissions enforced on backend', async() => {
    for (const [t, m, p, b] of[[go, 'POST', '/adjustments', {no: 'A', diff: 1, reason: 'x'}], [go, 'POST', '/invoices', {cid}], [sa, 'POST', '/purchases', {no: 'A', qty: 1}], [ac, 'POST', '/orders', {cid, items: []}]]) assert.equal((await call(t, m, p, b)).s, 403)
  });
  await T('Audit trail recorded', async() => assert((await call(ad, 'GET', '/audit')).b.length > 10));
  await T('Backorder accepted, auto-allocated on purchase, never over-reserves', async() => {
    await call(ad, 'POST', '/designs', {no: 'C'});
    await call(ad, 'POST', '/purchases', {no: 'C', qty: 5});
    const o = await call(sa, 'POST', '/orders', {cid, items: [{no: 'C', qty: 8, rate: 1}], confirm: true, backorder: true});
    assert.equal(o.s, 200);
    assert.equal(o.b.status, 'Backordered');
    let s = await st('C');
    assert.deepEqual([s.reserved, s.available], [5, 0]);
    const iid = (await call(sa, 'GET', '/orders/' + o.b.id)).b.items[0].id;
    assert.equal((await call(desk, 'POST', '/dispatches', {lines: [{itemId: iid, qty: 6}]})).s, 409);
    assert.equal((await order('C', 1)).s, 409);
    await call(ad, 'POST', '/purchases', {no: 'C', qty: 10});
    s = await st('C');
    assert.deepEqual([s.reserved, s.available], [8, 7]);
    const o2 = await call(sa, 'POST', '/orders', {cid, items: [{no: 'C', qty: 10, rate: 1}], confirm: true, backorder: true});
    s = await st('C');
    assert.deepEqual([s.reserved, s.available], [15, 0]);
    await call(sa, 'POST', `/orders/${o2.b.id}/cancel`, {itemId: (await call(sa, "GET", "/orders/" + o2.b.id)).b.items.find(i => i.sourceOrder === o2.b.booking).id});
    s = await st('C');
    assert.deepEqual([s.reserved, s.available], [8, 7])
  });
  await T('Shortage report for draft orders', async() => {
    await call(sa, 'POST', '/orders', {cid, items: [{no: 'B', qty: 500, rate: 1}]});
    const r = (await call(ad, 'GET', '/shortages')).b.find(x => x.no === 'B');
    assert(r && r.short > 0);
    const e = await order('B', 500);
    assert(/short by/.test(e.b.error))
  });
  await T('Customer search and lookup by id', async() => {
    const r = await call(sa, 'POST', '/customers/search', {q: 'rav'});
    assert.equal(r.b.length, 1);
    assert.equal((await call(sa, 'POST', '/customers/search', {q: ''})).b.length, 0);
    assert.equal((await call(sa, 'GET', '/customers/' + cid)).b.name, 'Ravi');
    assert.equal((await call(go, 'POST', '/customers/search', {q: 'r'})).s, 403)
  });
  await T('Pending stock to complete orders', async() => {
    const p = (await call(sa, 'GET', '/pending-stock')).b.find(x => x.no === 'B');
    assert(p && p.short > 0 && p.orders[0].customer === 'Ravi');
    assert.equal((await call(go, 'GET', '/pending-stock')).s, 403)
  });
  await T('Order editing: increase, backorder, reduce, add item', async() => {
    await call(ad, 'POST', '/designs', {no: 'E'});
    await call(ad, 'POST', '/purchases', {no: 'E', qty: 20});
    const o = await order('E', 10), oid = o.b.id;
    let it = (await call(sa, 'GET', '/orders/' + oid)).b.items[0];
    const ed = (b) => call(sa, 'POST', `/items/${it.id}/edit`, b);
    assert.equal((await ed({qty: 15})).s, 200);
    let s = await st('E');
    assert.deepEqual([s.reserved, s.available], [15, 5]);
    assert.equal((await ed({qty: 30})).s, 409);
    assert.equal((await ed({qty: 30, backorder: true})).s, 200);
    s = await st('E');
    assert.deepEqual([s.reserved, s.available], [20, 0]);
    assert.equal((await ed({qty: 5, rate: 99})).s, 200);
    s = await st('E');
    assert.deepEqual([s.reserved, s.available], [5, 15]);
    it = (await call(sa, 'GET', '/orders/' + oid)).b.items[0];
    assert.deepEqual([it.qty, it.bo, it.rate, it.reserved], [5, 0, 99, 5]);
    assert.equal((await call(sa, 'POST', `/orders/${oid}/items`, {no: 'E', qty: 3, rate: 1})).s, 200);
    s = await st('E');
    assert.deepEqual([s.reserved, s.available], [8, 12]);
    assert.equal((await call(sa, 'POST', `/orders/${oid}/items`, {no: 'E', qty: 300, rate: 1})).s, 409);
    assert.equal((await call(go, 'POST', `/items/${it.id}/edit`, {qty: 1})).s, 403)
  });
  await T('Dispatch slip flow Draft>Loading>Confirmed, paid on spot, vehicle-wise freight', async() => {
    await call(ad, 'POST', '/designs', {no: 'F'});
    await call(ad, 'POST', '/purchases', {no: 'F', qty: 10});
    const o = await order('F', 10, 5);
    const it = (await call(sa, 'GET', '/orders/' + o.b.id)).b.items[0];
    const d = await call(desk, 'POST', '/dispatches', {lines: [{itemId: it.id, qty: 10}]});
    assert.equal(d.b.status, 'Draft');
    assert.equal((await call(go, 'POST', `/dispatches/${d.b.id}/confirm`, {})).s, 400);
    assert.equal((await call(go, 'POST', `/dispatches/${d.b.id}/loading`, {driver: 'x'})).s, 400);
    assert.equal((await call(go, 'POST', `/dispatches/${d.b.id}/loading`, {vehicle: 'GJ1', driver: 'Sam', phone: '9', freight: 700})).s, 200);
    assert.equal((await call(go, 'POST', `/dispatches/${d.b.id}/confirm`, {paidOnSpot: true})).s, 200);
    const f = (await call(ac, 'GET', '/freight')).b;
    assert.equal(f.items.find(i => i.id === d.b.id).status, 'Paid');
    assert(f.vehicles.find(v => v.vehicle === 'GJ1'))
  });
  await T('Inquiry records, follow-up and history; rate ledger and invoices on profile', async() => {
    const q = await call(sa, 'POST', '/inquiries', {
      mobile: '9000000000',
      no: 'A',
      rate: 15,
      qty: 4,
      note: 'wants blue',
      followup: '2027-01-10'
    });
    assert.equal(q.s, 200);
    assert((await call(sa, 'GET', '/inquiries')).b.some(x => x.id === q.b.id && x.status === 'Pending'));
    await call(sa, 'POST', `/inquiries/${q.b.id}/status`, {status: 'Follow-Up', followup: '2027-01-12'});
    const h = (await call(sa, 'GET', `/customers/${cid}/inquiries`)).b.find(x => x.id === q.b.id);
    assert.deepEqual([h.status, h.followup, h.note], ['Follow-Up', '2027-01-12', 'wants blue']);
    assert.equal((await call(sa, 'POST', `/inquiries/${q.b.id}/status`, {status: 'Bogus'})).s, 400);
    assert((await call(sa, 'GET', `/customers/${cid}/rates`)).b.length > 3);
    assert((await call(sa, 'GET', `/customers/${cid}/invoices`)).b.length >= 1)
  });
  await T('Customer-wise and item-wise reports', async() => {
    const c = (await call(ac, 'GET', '/reports/customers')).b.find(x => x.id === cid);
    assert(c && c.ordered > 0 && 'outstanding' in c);
    const i = (await call(sa, 'GET', '/reports/items')).b.find(x => x.no === 'E');
    assert(i && i.customers.length && i.available >= 0);
    assert.equal((await call(ac, 'GET', '/reports/items')).s, 403)
  });
  await T('Hardening: passwords, self-deactivate, validation, returns limit, stock move, dashboard', async() => {
    assert.equal((await call(ad, 'POST', '/me/password', {old: 'wrong', new: 'newpass1'})).s, 400);
    assert.equal((await call(ac, 'POST', '/me/password', {old: 'accounts-test-123', new: 'acc-new-1234'})).s, 200);
    assert.equal((await call(null, 'POST', '/login', {name: 'accounts', password: 'acc-new-1234'})).s, 200);
    const me = (await call(ad, 'GET', '/users')).b.find(x => x.name === 'admin');
    assert.equal((await call(ad, 'POST', `/users/${me.id}/active`, {active: false})).s, 400);
    assert.equal((await call(sa, 'POST', '/customers', {name: 'X', mobile: '12'})).s, 400);
    assert.equal((await call(sa, 'POST', '/orders', {cid, items: [{no: 'A', qty: 1, rate: -5}]})).s, 400);
    assert.equal((await call(sa, 'POST', '/returns', {cid, no: 'A', saleable: 9999, reason: 'x'})).s, 409);
    assert.equal((await call(sa, 'POST', '/returns', {no: 'A', saleable: 1, reason: 'x'})).s, 400);
    let s = await st('A');
    const mv = await call(ad, 'POST', '/stock/move', {no: 'A', qty: 5, from: 'saleable', to: 'quarantined', reason: 'inspect'});
    assert.equal(mv.s, 200);
    assert.deepEqual([mv.b.saleable, mv.b.quarantined, mv.b.available], [s.saleable - 5, s.quarantined + 5, s.available - 5]);
    assert.equal((await call(ad, 'POST', '/stock/move', {no: 'A', qty: 99999, from: 'saleable', to: 'damaged', reason: 'x'})).s, 409);
    const d = (await call(ad, 'GET', '/dashboard')).b;
    assert(d.designs >= 4 && d.completed >= 1 && d.pendingFreight !== null);
    assert.equal((await call(go, 'GET', '/dashboard')).b.pendingFreight, null)
  });
  await T('Draft with cancelled line does not reserve it on confirm', async() => {
    const o = await call(sa, 'POST', '/orders', {cid, items: [{no: 'A', qty: 3, rate: 1}, {no: 'F', qty: 2, rate: 1}]});
    const its = (await call(sa, 'GET', '/orders/' + o.b.id)).b.items;
    const before = await st('F');
    await call(sa, 'POST', `/orders/${o.b.id}/cancel`, {itemId: its.find(i => i.no === "F").id});
    const c = await call(sa, 'POST', `/orders/${o.b.id}/confirm`, {});
    assert.equal(c.s, 200);
    assert.equal((await st('F')).reserved, before.reserved);
    const o2 = await call(sa, 'POST', '/orders', {cid, items: [{no: 'A', qty: 1, rate: 1}]});
    await call(sa, 'POST', `/orders/${o2.b.id}/cancel`, {});
    assert.equal((await call(sa, 'GET', '/orders/' + o2.b.id)).b.status, 'Cancelled');
    assert.equal((await call(sa, 'POST', `/orders/${o2.b.id}/confirm`, {})).s, 400)
  });
  await T('Same item twice in one dispatch cannot exceed reserved', async() => {
    const o = await order('A', 10, 1);
    const it = (await call(sa, 'GET', '/orders/' + o.b.id)).b.items[0];
    assert.equal((await call(desk, 'POST', '/dispatches', {lines: [{itemId: it.id, qty: 6}, {itemId: it.id, qty: 6}]})).s, 409)
  });
  await T('Deletes: draft order and line, customer, design, inquiry, dispatch; guarded when history exists', async() => {
    const d1 = await call(sa, 'POST', '/orders', {cid, items: [{no: 'A', qty: 2, rate: 1}, {no: 'B', qty: 1, rate: 1}]});
    const its = (await call(sa, 'GET', '/orders/' + d1.b.id)).b.items;
    assert.equal((await call(sa, 'DELETE', '/items/' + its[0].id)).s, 200);
    assert.equal((await call(sa, 'GET', '/orders/' + d1.b.id)).b.items.length, 1);
    assert.equal((await call(sa, 'DELETE', '/orders/' + d1.b.id)).s, 200);
    assert.equal((await call(sa, 'GET', '/orders/' + d1.b.id)).s, 404);
    const cf = await order('A', 1);
    assert.equal((await call(sa, 'DELETE', '/orders/' + cf.b.id)).s, 409);
    const cit = (await call(sa, 'GET', '/orders/' + cf.b.id)).b.items[0];
    assert.equal((await call(sa, 'DELETE', '/items/' + cit.id)).s, 409);
    const nc = (await call(sa, 'POST', '/customers', {name: 'Temp', mobile: '8888888888'})).b.id;
    assert.equal((await call(sa, 'DELETE', '/customers/' + nc)).s, 403);
    assert.equal((await call(ad, 'DELETE', '/customers/' + nc)).s, 200);
    assert.equal((await call(ad, 'DELETE', '/customers/' + cid)).s, 409);
    const n2 = (await call(sa, 'POST', '/customers', {name: 'Idle', mobile: '7777777777'})).b.id;
    assert.equal((await call(ad, 'POST', `/customers/${n2}/active`, {active: false})).s, 200);
    assert.equal((await call(sa, 'POST', '/orders', {cid: n2, items: [{no: 'A', qty: 1}]})).s, 404);
    assert(!(await call(sa, 'GET', '/customers')).b.some(x => x.id === n2));
    assert((await call(sa, 'POST', '/customers/search', {q: 'Idle'})).b[0].active === 0);
    await call(ad, 'POST', '/designs', {no: 'ZZ'});
    assert.equal((await call(ad, 'DELETE', '/designs/ZZ')).s, 200);
    assert.equal((await call(ad, 'DELETE', '/designs/A')).s, 409);
    await call(ad, 'POST', '/designs', {no: 'YY'});
    assert.equal((await call(ad, 'POST', '/designs/YY/active', {active: false})).s, 200);
    assert(!(await call(ad, 'GET', '/designs')).b.some(x => x.no === 'YY'));
    assert((await call(ad, 'GET', '/designs/inactive')).b.some(x => x.no === 'YY'));
    assert.equal((await call(sa, 'POST', '/orders', {cid, items: [{no: 'YY', qty: 1}]})).s, 400);
    assert.equal((await call(ad, 'POST', '/designs/A/active', {active: false})).s, 409);
    const q = await call(sa, 'POST', '/inquiries', {mobile: '9000000000', no: 'A', rate: 77});
    assert.equal((await call(sa, 'DELETE', '/inquiries/' + q.b.id)).s, 200);
    assert.notEqual((await call(sa, 'GET', `/rates/${cid}/A`)).b.quoted, 77);
    assert.equal((await call(go, 'DELETE', '/dispatches/' + d1id)).s, 409)
  });
  await T('Invoice void: only unpaid, un-bills items and freight, keeps record', async() => {
    const o = await order('A', 2, 10);
    const it = (await call(sa, 'GET', '/orders/' + o.b.id)).b.items[0];
    const dd = await createLoading({vehicle: 'V9', freight: 50, lines: [{itemId: it.id, qty: 2}]});
    assert.equal((await call(go, 'POST', `/dispatches/${dd.b.id}/confirm`, {})).s, 200);
    const inv2 = (await call(ac, 'POST', '/invoices', {cid})).b;
    await call(ac, 'POST', `/invoices/${inv2.id}/freight`, {dispatchId: dd.b.id});
    assert.equal((await call(ac, 'POST', `/invoices/${inv.id}/void`, {reason: 'x'})).s, 409);
    assert.equal((await call(ac, 'POST', `/invoices/${inv2.id}/void`, {})).s, 400);
    assert.equal((await call(ac, 'POST', `/invoices/${inv2.id}/void`, {reason: 'wrong rate'})).s, 200);
    assert.equal((await call(ac, 'POST', `/invoices/${inv2.id}/void`, {reason: 'again'})).s, 400);
    const list = (await call(ac, 'GET', '/invoices')).b.find(v => v.id === inv2.id);
    assert.deepEqual([list.void, list.total], [1, 0]);
    const inv3 = await call(ac, 'POST', '/invoices', {cid});
    assert.equal(inv3.s, 200);
    assert.equal((await call(ac, 'POST', `/invoices/${inv3.b.id}/freight`, {dispatchId: dd.b.id})).s, 409)
  });
  await T('Login lockout after 5 failures', async() => {
    for (let i = 0; i < 5; i++) await call(null, 'POST', '/login', {name: 'accounts', password: 'bad'});
    assert.equal((await call(null, 'POST', '/login', {name: 'accounts', password: 'acc-new-1234'})).s, 429)
  });
  await T('List endpoints carry names for printing', async() => {
    const d = (await call(ad, 'GET', '/dispatches')).b[0];
    assert(d.lines[0].customer);
    const v = (await call(ad, 'GET', '/invoices')).b[0];
    assert(v.customer)
  });

  const post = async(t, p, b = {}) => {
    const r = await call(t, 'POST', p, b);
    assert.equal(r.s, 200, p + JSON.stringify(r.b));
    return r.b
  }
  await T('Reception can quote and follow up without billing, staff or warehouse access', async() => {
    const q = await post(desk, '/inquiries', {mobile: '9000000000', no: 'A', rate: 120})
    await post(desk, '/inquiries/' + q.id + '/status', {status: 'Follow-Up', followup: '2027-03-20'})
    for (const path of ['/invoices', '/users', '/dispatches', '/purchases', '/audit']) assert.equal((await call(desk, 'GET', path)).s, 403)
  })
  await post(ad, '/designs', {no: 'X99'})
  await T('Stock watch wakes up after another employee updates stock', async() => {
    const watch = call(sa, 'GET', '/stock/watch')
    await new Promise(resolve => setTimeout(resolve, 60))
    await post(ad, '/purchases', {no: 'X99', qty: 10})
    assert.equal((await watch).b.refresh, true)
  })
  const newOrder = async(qty, confirm = true) => {
    const o = await post(sa, '/orders', {cid, items: [{qty, no: 'X99', rate: 100}], confirm, backorder: true});
    return (await call(sa, 'GET', '/orders/' + o.id)).b.items[0]
  }
  await T('Draft does not claim reservations', async() => assert.equal((await newOrder(5, false)).reserved, 0))
  const first = await newOrder(8), second = await newOrder(5)
  await T('Booked includes unfilled demand and excludes drafts', async() => {
    const s = await st('X99');
    assert.deepEqual([s.available, s.booked, s.reserved, s.backordered], [0, 13, 10, 3])
  })

  const lines = [{itemId: first.id, qty: 6}]
  await T('Reception cannot enter freight or exceed reserved tiles', async() => {
    assert.equal((await call(desk, 'POST', '/dispatches', {lines, freight: -5})).s, 400)
    assert.equal((await call(desk, 'POST', '/dispatches', {lines: [...lines, {itemId: second.id, qty: 3}]})).s, 409)
  })
  const slip = await post(desk, '/dispatches', {lines})
  await T('Open slips hold quantities until confirmation or abandonment', async() => {
    for (const [path, data] of [['/dispatches', {lines}], ['/orders/' + first.oid + '/cancel', {}]]) assert.equal((await call(ad, 'POST', path, data)).s, 409)
  })
  const path = '/dispatches/' + slip.id
  await post(go, path + '/loading', {vehicle: 'Truck', driver: 'Test', freight: 50})
  await post(go, path + '/confirm', {paidOnSpot: true})
  const bill = await post(ac, '/invoices', {cid})
  await T('Spot freight cannot be charged again', async() => {
    assert.equal((await call(ac, 'POST', '/invoices/' + bill.id + '/freight', {dispatchId: slip.id})).s, 409)
    assert(bill.id)
  })
  await T('Fractional returns are rejected', async() => assert.equal((await call(sa, 'POST', '/returns', {cid, no: 'X99', reason: 'test', saleable: 0.5})).s, 400))
  await T('Voided invoices stay closed to charges and payments', async() => {
    const p = '/invoices/' + bill.id
    await post(ac, p + '/void', {reason: 'test'})
    for (const suffix of ['/pay', '/freight']) assert.equal((await call(ac, 'POST', p + suffix, {amount: 1, dispatchId: slip.id})).s, 409)
  })
  await T('Render all role tabs and customer views against HTTP API', async() => {
    const js = require('fs').readFileSync('index.html', 'utf8').split('<script>')[1].split('window.addEventListener(\'hashchange\'')[0]
    for (const [user, token] of Object.entries({admin: ad, sales: sa, reception: desk, accounts: ac, godown: go})) {
      const render = new Function('sessionStorage', 'fetch', js + `
   return async id=>{
    for(const t of TABS[role]){
     T=t;ARG='';
     const html=await views[t]();if(!html)throw Error(role+' '+t)
     if(t==='customers'){
      ARG=String(id);const profile=await views.customers()
      if(!profile.includes(role==='reception'?'Previous quotes':'Rate history'))throw Error('Profile '+role)
     }
    }
   }`)({getItem: k => k === 'tok' ? token : user}, (url, opts) => fetch(base + url, opts))
      await render(cid)
    }
  })
  const clientCode = require('fs').readFileSync('index.html', 'utf8').split('<script>')[1].split("window.addEventListener('hashchange'")[0]
  const client = (role, token, expr) => new Function('sessionStorage', 'fetch', clientCode + ';return (async()=>{' + expr + '})()')({getItem: k => k === 'tok' ? token : role}, (url, options) => fetch(base + url, options))
  await T('Order editor separates tile names, fields and per-line actions', () => {
    const source = clientCode.slice(clientCode.indexOf('const ed = (x, i)'), clientCode.indexOf('const F = {', clientCode.indexOf('const ed = (x, i)')))
    const render = new Function('sales', 'esc', 'tileLabel', source + ';return ed')
    const item = {id: 19, no: 'Long design '.repeat(12), qty: 6, rate: 8.5, disp: 2, can: 1, pending: 3}
    const line = render(true, s => s, s => s)
    const html = line({id: 7, status: 'Confirmed'}, item)
    for (const text of [item.no, 'Quantity<input id="eq19"', 'Rate<input id="er19"', 'step="0.01"', 'id="eb19"', 'Allow backorder', 'editI(19,6,8.5,2,1)', 'cancel(7,19)']) assert(html.includes(text))
    assert(line({status: 'Draft'}, item).includes('rmItem(19)'))
    assert(!line({status: 'Confirmed'}, {...item, pending: 0}).includes('Cancel rest'))
    assert.equal(line({status: 'Fully Dispatched'}, item), '')
    assert.equal(render(false)({status: 'Confirmed'}, item), '')
  })

  await T('Refresh intervals follow staff roles and leave detailed records and forms alone', async() => {
    const timing = new Function('T', 'role', 'ARG', clientCode.slice(clientCode.indexOf('function refreshSeconds'), clientCode.indexOf('function scheduleRefresh')) + ';return refreshSeconds()')
    for (const role of ['sales', 'reception', 'godown']) assert.equal(timing('dashboard', role), 5)
    assert.equal(timing('dashboard', 'admin'), 15)
    assert.equal(timing('dashboard', 'accounts'), 10)
    assert.equal(timing('billing', 'admin'), 10)
    for (const tab of ['slips', 'godown', 'orders']) assert.equal(timing(tab, 'admin'), 5)
    for (const tab of ['billing', 'godown', 'orders']) assert.equal(timing(tab, 'admin', '42'), 0)
    for (const tab of ['inquiries', 'reports', 'returns', 'stock']) assert.equal(timing(tab, 'admin'), 0)
  })
  await T('Find combines fields and rejects mismatches', async() => {
    const search = fields => call(sa, 'POST', '/customers/search', fields)
    assert.ok((await search({name:'Ravi', mobile:'90000-00000'})).b.some(c => c.id === cid))
    assert.equal((await search({name:'Ravi', mobile:'12345678901234'})).b.length, 0)
    assert.ok(await client('sales', sa, "return fieldMatch({brand:'Vista',size:'600x600',colour:'Ivory'}, {brand:'vis',size:'600 × 600',colour:'iv'})"))
    assert.equal(await client('sales', sa, "return fieldMatch({id:12,customer:'Ravi'}, {id:'#1',customer:'Ravi'})"), false)
    assert.ok((await client('sales', sa, "return findRecords('Ravi', 'customers', {name:'Ravi',mobile:'90000'})")).includes('Ravi'))
  })
  await T('Home polls every five seconds, protects searches and discards stale updates', async() => {
    const code = clientCode.slice(clientCode.indexOf('function refreshSeconds'), clientCode.indexOf('function dateLabel', clientCode.indexOf('function refreshSeconds')))
    let tick, renders = 0, reads = 0, revision = 'a', leave = false
    const input = {type: 'search', value: ''}
    const pane = {querySelector: () => null, contains: () => false, querySelectorAll: () => [input]}
    const start = new Function('setTimeout', '$', 'document', 'api', 'istDay', 'home', 'decorate', 'paint',
      "let viewSeq=1, tok='test', T='dashboard', role='sales', refreshTimer, views={dashboard:home}; " + code + ";scheduleRefresh(1);return ()=>viewSeq++")
    const navigate = start((fn, ms) => {assert.equal(ms, 5000); tick = fn},
      s => s === '#m' ? pane : s === '#homeSync' ? {} : null, {},
      async () => {reads++; return {revision}}, () => 'today',
      async () => {if (leave) navigate(); return revision}, () => {}, () => renders++)
    await tick()
    await tick()
    assert.equal(renders, 1)
    input.value = 'customer'
    revision = 'b'
    await tick()
    assert.equal(reads, 2)
    Object.assign(input, {type: 'number', value: '6', defaultValue: '5'})
    await tick()
    assert.equal(reads, 2)
    input.defaultValue = ''
    input.value = ''
    await tick()
    assert.equal(pane.innerHTML, 'b')
    leave = true
    revision = 'c'
    await tick()
    assert.equal(pane.innerHTML, 'b')
  })
  await T('Secondary backup matches local file and a missing directory leaves the source intact', async() => {
    const fs = require('fs'), path = require('path'), {mirror, snapshot} = require('./backup')
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'showroom-test-'))
    const old = process.env.DB
    try {
      process.env.DB = path.join(dir, 'source.db')
      const db = new (require('node:sqlite').DatabaseSync)(process.env.DB)
      db.exec("CREATE TABLE sessions(token); INSERT INTO sessions VALUES('test'); CREATE TABLE users(id,active,role); INSERT INTO users VALUES(1,1,'admin')")
      db.close()
      const file = snapshot(path.join(dir, 'local.db'))
      const copy = await mirror(file, dir)
      await assert.rejects(mirror(file, path.join(dir, 'missing')))
      assert.deepStrictEqual(fs.readFileSync(copy), fs.readFileSync(file))
      const restored = new (require('node:sqlite').DatabaseSync)(copy, {readOnly: true})
      try {
        assert.equal(restored.prepare('SELECT count(*) n FROM sessions').get().n, 0)
      } finally {
        restored.close()
      }
    } finally {
      process.env.DB = old;
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })
  await T('Purchase search prioritizes exact codes, combines filters and clears stale selections', async() => {
    const result = await client('admin', ad, `
 stockData=Array.from({length:2500},(_,i)=>({no:'A'+(2500-i),name:'Stone'}))
 stockData.push({no:'A1B',brand:'Atlas',name:'Cloud & Sky',size:'600 x 600',surface:'Matt'})
 const fields={purchaseOptions:{},purchaseHint:{},pn:{value:'A5'},purchaseSearch:{value:'a1',setAttribute(){},removeAttribute(){}},pq:{focus(){this.focused=true}}}
 globalThis.document={querySelector:q=>fields[q.slice(1)]}
 try{
  findPurchase(fields.purchaseSearch,true)
  const html=fields.purchaseOptions.innerHTML
  const cleared=fields.pn.value
  const matches=purchaseMatches(stockData,'MATT 600x600 atl')
  pickPurchase({dataset:{code:matches[0].no}})
  const selected=fields.pn.value
  fields.purchaseSearch.value='no-such-design'
  findPurchase(fields.purchaseSearch,true)
  return [cleared,html.includes('purchaseOpt0" role="option" aria-selected="false" data-code="A1"'),html.split('role="option"').length-1,matches.length,selected,fields.pq.focused,fields.pn.value,fields.purchaseOptions.hidden]
 }finally{delete globalThis.document}`)
    assert.deepStrictEqual(result, ['', true, 40, 1, 'A1B', true, '', true])
  })
  await T('Invoice age uses Indian midnight, excludes settled and void bills and preserves unknown dates', async() => {
    const rows = await client('accounts', ac, `const time=Date.parse('2026-12-01T18:30:00Z')
 const data=[0,30,31,60,61,90,91,null].map((n,id)=>({id,total:50,paid:10,created:n===null?null:new Date(time-n*86400000).toISOString()}))
 data.push({total:1,paid:1},{total:5,paid:0,void:1},{total:1,paid:0,id:8,created:new Date(time-1).toISOString()})
 return invoiceAges(data,time).map(v=>[v.days,v.band])`)
    assert.deepStrictEqual(rows, [[91, 3], [90, 2], [61, 2], [60, 1], [31, 1], [30, 0], [1, 0], [0, 0], [null, 4]])
  })
  await T('Navigation and dashboard only link to authorized screens', async() => {
    for (const [role, token] of Object.entries({admin: ad, sales: sa, reception: desk, accounts: ac, godown: go})) {
      const [tabs, nav, home] = await client(role, token, "return [TABS[role],menu(),TABS[role].includes('dashboard')?await views.dashboard():'']")
      for (const name of tabs) if (name !== 'inquiries') assert(nav.includes("go('" + name + "')"))
      assert(!/Inquiries|Follow-ups|My inquiries|Inquiry follow-ups/i.test(nav + home))
      assert.equal(home.includes('href="#cart"'), tabs.includes('inquiries'))
      for (const match of home.matchAll(/href="#([a-z]+)/g)) assert(tabs.includes(match[1] === 'cart' ? 'inquiries' : match[1]))
    }
  })
  await T('Customer lookup returns an escaped one-click link', async() => {
    const html = await client('sales', sa, "return results('customers',[{name:'A & B',id:3,mobile:'8888888888',active:1}])")
    assert(html.includes('A &amp; B') && html.includes('#customers/3'))
  })
  await T('Order review calculates quantities and rupee totals', async() => {
    const html = await client('sales', sa, "ARG='" + cid + "';lines.l=[{qty:3,no:'A',rate:100},{qty:2,no:'B',rate:5.5}];return basket()")
    assert(html.includes('5 units') && html.includes('Total ₹311') && html.includes('Remove'))
  })
  await T('Stock cards label all mobile quantities', async() => {
    const html = await client('sales', sa, "const d=await api('GET','/designs');return stockView(d,stockLevels.map(k=>groupKey(d[0][k],k)))")
    for (const name of ['Available', 'Reserved', 'Booked', 'Damaged']) assert(html.includes('data-label="' + name + '"'))
  })
  await T('Reception prints and godown looks up a slip without a ready step', async() => {
    const page = await client('reception', desk, 'return views.slips()')
    assert(page.includes('Print a dispatch slip'))
    const warehouse = await client('godown', go, 'return views.godown()')
    assert(warehouse.includes('Open slip') && !warehouse.includes('Prepare'))
  })

  const reportPath = '/staff-report/2000-01-01/2099-12-31/'
  await T('Only admins see staff menu and can read summary or individual reports', async() => {
    for (const [role, tok] of Object.entries({sales: sa, godown: go, reception: desk, accounts: ac})) {
      assert(!(await client(role, tok, 'return menu()')).includes('Staff report'))
      for (const end of ['all/1', '1/1']) assert.equal((await call(tok, 'GET', reportPath + end)).s, 403)
    }
    assert((await client('admin', ad, 'return menu()')).includes('Staff report'))
    assert.equal((await call(null, 'GET', reportPath + 'all/1')).s, 401)
  })
  await T('Staff totals separate receipts, freight, and warehouse actions', async() => {
    const data = (await call(ad, 'GET', reportPath + 'all/1')).b
    const accounts = data.find(x => x.role === 'accounts')
    assert.equal(accounts.receipts, 200);
    assert.equal(accounts.freight, 500)
    assert(data.find(x => x.role === 'godown').dispatches >= 2)
    const clerk = data.find(x => x.role === 'reception')
    assert.equal(clerk.inquiries, 1);
    assert.equal(clerk.followups, 1)
    const detail = (await call(ad, 'GET', reportPath + clerk.id + '/1')).b
    assert.equal(detail.rows.length, clerk.events)
    assert(detail.rows.every(x => !x.pw && !x.token))
    const html = await client('admin', ad, "staffMember='" + clerk.id + "';return staffView()")
    assert(html.includes('Activity history') && html.includes('Inquiry logged'))
  })
  await T('Staff date ranges reject invalid dates and include zero activity', async() => {
    for (const dates of ['2025-02-29/2025-03-31', '2026-01-02/2026-01-01']) assert.equal((await call(ad, 'GET', '/staff-report/' + dates + '/all/1')).s, 400)
    const rows = (await call(ad, 'GET', '/staff-report/2000-01-01/2000-01-01/all/1')).b
    assert(rows.length >= 5 && rows.every(x => !x.events))
  })
  const tile = {
    no: 'CAR-600',
    name: 'Carrara',
    size: '600 X 600 mm',
    brand: 'Example',
    surface: 'Glossy',
    colour: 'Ivory',
    tileType: 'GVT'
  }
  await T('Tile specifications accept custom brands and normalize dimensions', async() => {
    const result = await post(ad, '/designs', tile)
    assert.equal(result.size, '600 × 600')
    assert.equal(result.brand, tile.brand)
    for (const size of ['600', '0x600', '-50x600']) {
      assert.equal((await call(ad, 'POST', '/designs', {...tile, no: 'INVALID', size})).s, 400)
      assert.equal((await call(ad, 'GET', '/stock/INVALID')).s, 404)
    }
  })
  await T('Only admins edit metadata and stock is preserved', async() => {
    for (const t of [sa, go, ac, desk]) assert.equal((await call(t, 'POST', '/designs/specifications', tile)).s, 403)
    await post(ad, '/purchases', {no: tile.no, qty: 55})
    const old = await st('A')
    const updated = await post(ad, '/designs/specifications', {...tile, no: 'A', size: '600x1200'})
    assert.equal(updated.available, old.available);
    assert.equal(updated.reserved, old.reserved)
  })
  await T('Stock tools require a design selection and keep removal separate', async() => {
    const page = await client('admin', ad, 'return views.stock()')
    for (const id of ['an','mn','xn']) {
      assert(page.includes('<select id="' + id + '"><option value="" disabled selected>Choose a design</option>'))
    }
    assert(page.includes('value="quarantined">Set aside'))
    assert(page.includes('</section>\n <details class="card designAccess">'))
    assert(!page.slice(0, page.indexOf('designAccess')).includes('onclick="delDes()"'))
    assert(!(await client('sales', sa, 'return views.stock()')).includes('designAccess'))
    const receipt = await client('admin', ad, "return purchaseLog([{ts:Date.now(),no:'T1',received:3,damaged:1}])")
    assert(receipt.includes('1 receipt</small>'))
  })
  await T('Tile stock filters and designer dropdown render for staff', async() => {
    const html = await client('sales', sa, "return views.stock()")
    assert(html.includes('by-brand') && html.includes('by-surface') && html.includes('Glossy') && !html.includes('id="tileEditor"'))
    assert((await client('admin', ad, "return views.stock()")).includes('id="tileEditor"'))
    assert(await client('sales', sa, "return normalizeTile('600 × 600 mm').includes(normalizeTile('600X600'))"))
  })
  await T('Order and dispatch show tile specs and issued invoice keeps its original finish', async() => {
    const cust = await post(sa, '/customers', {name: 'Tile test', mobile: '9001234589'})
    const o = await post(sa, '/orders', {cid: cust.id, items: [{no: tile.no, qty: 4, rate: 90}], confirm: true})
    const row = (await call(go, 'GET', '/orders/' + o.id)).b.items[0]
    assert.equal(row.brand, tile.brand)

    const d = (await createLoading({lines: [{itemId: row.id, qty: 3}], vehicle: 'DEMO'})).b
    await post(go, '/dispatches/' + d.id + '/confirm')
    assert.equal((await call(go, 'GET', '/dispatches')).b.find(x => x.id === d.id).lines[0].size, '600 × 600')
    const inv = await post(ac, '/invoices', {cid: cust.id})
    await post(ad, '/designs/specifications', {...tile, surface: 'Matt'})
    const billed = (await call(ac, 'GET', '/invoices')).b.find(x => x.id === inv.id)
    assert.equal(JSON.parse(billed.lines)[0].surface, 'Glossy')
    assert.equal((await st(tile.no)).surface, 'Matt')
  })
  const company = await post(sa, '/customers', {name: 'Example shop', mobile: '9999911122'})
  const other = await post(sa, '/customers', {name: 'Example shop', mobile: '9999911123'})
  const model = 'DEMO24'
  await post(ad, '/designs', {...tile, no: model})
  const book24 = async(c, q, extra = {}) => post(sa, '/orders', {
    cid: c,
    confirm: true,
    backorder: true,
    items: [{qty: q, no: model, rate: 20}],
    ...extra
  })
  const one24 = await book24(company.id, 8, {refType: 'Architect', refName: 'Test Architect'})
  const row24 = async o => (await call(sa, 'GET', '/orders/' + o.id)).b.items.find(i => (i.sourceOrder || i.oid) === o.booking)
  await T('Damage is excluded from backorder allocation and invalid receipts roll back', async() => {
    const s = await post(ad, '/purchases', {no: model, qty: 10, damaged: 4})
    assert.deepEqual([s.saleable, s.damaged, s.physical, s.reserved, s.available], [6, 4, 10, 6, 0])
    assert.equal((await row24(one24)).bo, 2)
    for (const damaged of [4, -1, 0.2]) assert.equal((await call(ad, 'POST', '/purchases', {no: model, qty: 3, damaged})).s, 400)
    const log = (await call(ad, 'GET', '/purchases')).b.filter(x => x.no === model)
    assert.equal(log.length, 1);
    assert.equal(log[0].damaged, 4)
    const html = await client('sales', sa, "ARG='" + company.id + "';return views.customers()")
    assert(html.includes('Ready (Reserved) · 6') && html.includes('Not ready (Backorder) · 2'))
  })
  await post(ad, '/purchases', {no: model, qty: 20, damaged: 1})
  const two24 = await book24(company.id, 4, {refType: 'Mistri', refName: 'Test Mistri', refPhone: '8888800000'})
  const third24 = await book24(other.id, 3)
  const records = await Promise.all([one24, two24, third24].map(row24))

  const packs = records.map(r => ({itemId: r.id, qty: 2}))
  await T('Same-name customers stay separate and cannot share a dispatch', async() => {
    const r = await call(desk, 'POST', '/dispatches', {customerId: company.id, lines: [packs[0], packs[2]]})
    assert.equal(r.s, 409)
    const html = await client('reception', desk, "return views.slips()")
    assert.deepEqual(html.split('issueSlip(' + company.id + ',[')[1].split(']')[0].split(',').map(Number).sort(), records.slice(0, 2).map(x => x.id).sort())
  })
  await T('Combined slip deducts each original line only once', async() => {
    const d = (await createLoading({customerId: company.id, lines: packs.slice(0, 2), vehicle: 'TRUCK24'})).b
    await post(go, '/dispatches/' + d.id + '/confirm')
    assert.equal((await row24(one24)).disp, 2);
    assert.equal((await row24(two24)).disp, 2)
    assert.equal((await row24(third24)).disp, 0)
    assert.equal((await st(model)).saleable, 21)
  })
  await T('Two payment methods on a shared bill appear once and only for the correct customer', async() => {
    const bill = await post(ac, '/invoices', {cid: company.id})
    assert.equal(bill.total, 80)
    for (const mode of ['Bank Transfer', 'Cash']) await post(ac, '/invoices/' + bill.id + '/pay', {amount: 30, mode, reference: mode === 'Cash' ? '' : 'BANK-30'})
    const path = '/customers/' + company.id + '/payments'
    const payments = (await call(sa, 'GET', path)).b
    assert.equal(payments.length, 2);
    assert(payments.every(p => p.ts && p.inv === bill.id))
    assert.equal((await call(ac, 'GET', '/customers/' + other.id + '/payments')).b.length, 0)
    for (const t of [desk, go]) assert.equal((await call(t, 'GET', path)).s, 403)
    const html = await client('accounts', ac, "ARG='" + company.id + "';return views.customers()")
    assert(html.includes('Received ₹60.00') && html.includes('Invoice due ₹20.00') && html.includes('Balance ₹20.00') && html.includes('<b>Dispatch #') && !html.includes('Balance mismatch') && html.includes('Bank Transfer') && html.includes('Cash'))
  })
  await T('Referral type is optional, separate for each booking and excludes cancellations', async() => {
    const path = '/reports/referrals'
    assert.equal((await call(desk, 'GET', path)).s, 403)
    const report = async() => (await call(ad, 'GET', path)).b
    const data = await report()
    assert.equal(data.find(g => g.type === 'Architect').amount, 160)
    assert.equal(data.find(g => g.type === 'Mistri').amount, 80)
    await post(sa, '/orders/' + two24.id + '/cancel')
    assert.equal((await report()).find(g => g.type === 'Mistri').amount, 40)
    assert.equal((await call(sa, 'POST', '/orders', {cid: company.id, items: [{no: model, qty: 1, rate: 1}], refType: 'Architect'})).s, 400)
  })
  await T('One persistent order per customer with distinct booking histories', async() => {
    assert.equal(one24.id, two24.id)
    assert.notEqual(one24.booking, two24.booking)
    const orders = (await call(sa, 'GET', '/orders')).b.filter(o => o.cid === company.id)
    assert.equal(orders.length, 1)
    assert.equal(orders[0].items.length, 2)
    assert(orders[0].items.every(i => i.oid === one24.id))
    assert.equal((await call(sa, 'GET', '/orders/' + two24.booking)).b.id, one24.id)
  })
  await T('Earlier draft merges on confirmation and completed orders stay closed', async() => {
    const c = await post(sa, '/customers', {name: 'Draft case', mobile: '9911111111'})
    const draft = await book24(c.id, 1, {confirm: false})
    const active = await book24(c.id, 1)
    const result = await post(sa, '/orders/' + draft.id + '/confirm')
    assert.equal(result.id, active.id)
    const items = (await call(sa, 'GET', '/orders/' + active.id)).b.items
    assert.equal(items.length, 2)

    const slip = (await createLoading({vehicle: 'V', lines: items.map(i => ({itemId: i.id, qty: 1}))})).b
    await post(go, '/dispatches/' + slip.id + '/confirm')
    assert.equal((await call(sa, 'GET', '/orders/' + active.id)).b.status, 'Fully Dispatched')
    await T('Customer order screens hide dispatched orders and keep the next pending order', async() => {
      const page = (role, token) => client(role, token, "ARG='" + c.id + "';return views.orders()")
      assert((await page('sales', sa)).includes('No orders pending dispatch.'))
      const next = await book24(c.id, 1)
      assert.notEqual(next.id, active.id)
      for (const [role, token] of [['reception', desk], ['admin', ad], ['sales', sa]]) {
        const html = await page(role, token)
        assert(html.includes('data-orders="' + next.id + '"'))
        assert(!html.includes('data-orders="' + active.id + '"'))
      }
      const profile = await client('sales', sa, "ARG='" + c.id + "';return views.customers()")
      assert(profile.includes('Pending orders') && !profile.includes('Fully Dispatched'))
      const pending = await client('sales', sa, `return pendingOrders(['Draft','Cancelled','Partially Dispatched','Backordered','Partially Cancelled'].map(status=>({status,items:[{pending:status==='Partially Cancelled'?0:1}]}))).map(o=>o.status)`)
      assert.deepEqual(pending, ['Partially Dispatched', 'Backordered'])
    })
  })
  await T('Customer pending items omit sent and cancelled lines without changing order history', async() => {
    const result = await client('sales', sa, `const o={status:'Partially Dispatched',items:[{id:1,pending:0,disp:4},{id:2,pending:2,disp:3},{id:3,pending:0,can:6},{id:4,pending:5,bo:5}]}
 const [visible]=pendingOrders([o])
 return [visible.items.map(i=>[i.id,i.pending]),o.items.length]`)
    assert.deepEqual(result, [[[2, 2], [4, 5]], 4])
  })
  await T('Paper handoff, reprint, wrong number and atomic release', async() => {
    const id = (await post(sa, '/customers', {name: 'Paper test', mobile: '7788990011'})).id
    const order = await book24(id, 2), line = await row24(order)
    const form = {customerId: id, lines: [{itemId: line.id, qty: 1}]}
    const before = await st(model)
    const slip = await post(desk, '/dispatches', form)
    const path = '/dispatches/' + slip.id
    for (let n = 0; n < 2; n++) {
      const copy = (await call(desk, 'GET', '/slips/' + slip.id)).b
      assert.equal(copy.issuer, 'desk');
      assert.equal(copy.lines[0].qty, 1)
      assert(!('freight' in copy));
      assert(!('rate' in copy.lines[0]))
    }
    assert.equal((await call(go, 'GET', '/slips/999999')).s, 404)
    assert.equal((await call(sa, 'GET', '/slips/' + slip.id)).s, 403)
    assert.equal((await st(model)).physical, before.physical)
    const open = await client('godown', go, "ARG='" + slip.id + "';return views.godown()")
    assert(open.includes('Release goods') && open.includes('Driver name') && !open.includes('Save &amp; print'))
    const data = {vehicle: 'UP 12', driver: 'Driver', freight: 250}
    assert.equal((await call(desk, 'POST', path + '/release', data)).s, 403)
    for (const fields of [{vehicle: ''}, {driver: ' '}, {freight: -1}]) {
      assert.equal((await call(go, 'POST', path + '/release', {...data, ...fields})).s, 400)
      assert.equal((await call(go, 'GET', '/slips/' + slip.id)).b.status, 'Draft')
    }
    const attempts = await Promise.all([1, 2].map(() => call(go, 'POST', path + '/release', data)))
    assert.deepEqual(attempts.map(x => x.s).sort(), [200, 409])
    assert.equal((await st(model)).physical, before.physical - 1)
    const sent = await client('godown', go, "ARG='" + slip.id + "';return views.godown()")
    assert(sent.includes('Already dispatched') && !sent.includes('Release goods'))
    const cancel = await post(desk, '/dispatches', form)
    await post(desk, '/dispatches/' + cancel.id + '/abandon')
    assert.equal((await call(go, 'POST', '/dispatches/' + cancel.id + '/release', data)).s, 409)
    assert.equal((await post(desk, '/dispatches', form)).id > cancel.id, true)
  })
  await T('All generated screens compile their controls and omit Ready labels', async() => {
    for (const [role, token] of Object.entries({admin: ad, reception: desk, sales: sa, godown: go, accounts: ac})) {
      const views = await client(role, token, "const pages=[];for(const page of TABS[role]){T=page;pages.push(await views[page]())}return pages")
      for (const page of views) {
        assert(!/Ready quantity|Ready for dispatch|>Ready</i.test(page))
        for (const m of page.matchAll(/on(?:click|change|submit|input|keydown)="([^"]+)"/g))new Function(m[1].replaceAll('&amp;', '&'))
        for (const tr of page.matchAll(/<table>(.*?)<\/table>/gs)) {
          const width = (tr[1].match(/<th>/g) || []).length
          for (const row of tr[1].matchAll(/<tr>(.*?)<\/tr>/gs)) assert.equal((row[1].match(/<t[hd][ >]/g) || []).length, width)
        }
      }
    }
  })
  const keyed = async(t, path, b, key) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + t, 'Idempotency-Key': key},
      body: JSON.stringify(b)
    })
    return {s: r.status, b: await r.json()}
  }
  const day = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const dayData = async() => (await call(ac, 'GET', '/daybook/' + day)).b
  const sample = await post(sa, '/customers', {name: 'Customer 27', mobile: '8888777799'})
  const sku = 'LIVE27'
  await post(ad, '/designs', {...tile, no: sku, name: 'Stock retry sample'})
  await T('Resubmitted receipt of tiles adds stock once and detects a conflicting retry', async() => {
    const data = {no: sku, qty: 120, damaged: 20}
    const send = data => keyed(ad, '/purchases', data, 'stock-retry-test')
    const results = await Promise.all([send(data), send(data)])
    assert(results.every(r => r.s === 200))
    assert.equal((await st(sku)).physical, 120)
    assert.equal((await send({...data, qty: 90})).s, 409)
  })
  const sale = await post(sa, '/orders', {cid: sample.id, items: [{no: sku, qty: 25, rate: 10.55}], confirm: true})
  const itm = await row24(sale)
  const delivery = await post(desk, '/dispatches', {lines: [{itemId: itm.id, qty: 10}]})
  await post(go, '/dispatches/' + delivery.id + '/release', {driver: 'Sam', vehicle: 'DEMO27', freight: 15})
  await T('Changed invoice preview rolls back even after a partial dispatch', async() => {
    assert.equal((await call(ac, 'POST', '/invoices', {cid: sample.id, expectedQty: 9, expectedTotal: 94.95})).s, 409)
    const d = (await dayData()).unbilled.find(x => x.id === sample.id)
    assert.deepEqual([d.qty, d.amount], [10, 120.5])
  })
  const v27 = await post(ac, '/invoices', {cid: sample.id, expectedQty: 10, expectedTotal: 120.5})
  const p27 = '/invoices/' + v27.id + '/pay'
  let receipt27
  await T('Non-cash payments require a reference and leave the balance intact on failure', async() => {
    for (const mode of ['UPI', 'Bank Transfer', 'Cheque']) {
      assert.equal((await call(ac, 'POST', p27, {amount: 10, mode, reference: '   '})).s, 400)
    }
    assert.equal((await call(ac, 'GET', '/invoices')).b.find(v => v.id === v27.id).paid, 0)
  })
  await T('Short passwords rejected for creation, reset and self-service', async() => {
    const weak = '12345'
    assert.equal((await call(ad, 'POST', '/users', {name: 'short', role: 'sales', password: weak})).s, 400)
    const id = (await call(ad, 'GET', '/users')).b.find(x => x.name === 'sales').id
    assert.equal((await call(ad, 'POST', '/users/' + id + '/password', {new: weak})).s, 400)
    assert.equal((await call(sa, 'POST', '/me/password', {old: 'sales-test-123', new: weak})).s, 400)
  })
  await T('Six characters work for creation, self-service and admin reset', async() => {
    const name = 'password-test'
    const create = password => call(ad, 'POST', '/users', {name, role: 'sales', password})
    assert.equal((await create(' 12345 ')).s, 400)
    const user = await create('test01')
    assert.equal(user.s, 200)
    const token = await login(name, 'test01')
    assert.ok(token)
    assert.equal((await call(token, 'POST', '/me/password', {old: 'test01', new: 'test02'})).s, 200)
    assert.ok(await login(name, 'test02'))
    assert.equal((await call(ad, 'POST', '/users/' + user.b.id + '/password', {new: 'test03'})).s, 200)
    assert.ok(await login(name, 'test03'))
  })
  const initialNet = (await dayData()).net
  await T('Concurrent retries issue a single customer receipt', async() => {
    const send = () => keyed(ac, p27, {amount: 25.25, mode: 'UPI', reference: 'PAY-TEST', expectedPaid: 0}, 'payment-duplicate')
    const [a, b] = await Promise.all([send(), send()])
    assert.equal(a.s, 200);
    assert.equal(b.s, 200)
    receipt27 = a.b.receiptId
    assert(receipt27 && receipt27 === b.b.receiptId)
    assert.equal(a.b.outstanding, 95.25)
    assert.equal((await dayData()).net, +(initialNet + 25.25).toFixed(2))
  })
  await T('Stale balances and duplicate payment references fail without extra charges', async() => {
    for (const b of [{expectedPaid: 0}, {reference: 'pay-test', mode: 'UPI'}])
      assert.equal((await call(ac, 'POST', p27, {amount: 10, ...b})).s, 409)
    assert.equal((await call(ac, 'GET', '/customers/' + sample.id + '/summary')).b.outstanding, 95.25)
  })
  await T('Only admin can reverse with a reason, once, preserving receipt history', async() => {
    const path = '/receipts/' + receipt27
    const data = {reason: 'Incorrect amount'}
    for (const token of [go, desk, sa, ac]) assert.equal((await call(token, 'POST', path + '/reverse', data)).s, 403)
    assert.equal((await call(ad, 'POST', path + '/reverse', {})).s, 400)
    await post(ad, path + '/reverse', data)
    assert.equal((await call(ad, 'POST', path + '/reverse', data)).s, 409)
    assert.equal((await call(ac, 'GET', path)).b.reason, data.reason)
    assert.equal((await dayData()).net, initialNet)
    assert.equal((await call(ac, 'GET', '/customers/' + sample.id + '/summary')).b.outstanding, 120.5)
    const profile = await client('accounts', ac, "ARG='" + sample.id + "';return views.customers()")
    assert(profile.includes('Invoice due ₹120.50') && profile.includes('Reversal #') && profile.includes('(reversed)'))
  })
  await T('Day book shows both entries, no stale freight payment and no staff access', async() => {
    const path = '/dispatches/' + delivery.id + '/pay'
    await post(ac, path, {amount: 3, expectedPaid: 0})
    assert.equal((await call(ac, 'POST', path, {amount: 3, expectedPaid: 0})).s, 409)
    assert.equal((await dayData()).rows.filter(r => r.id === receipt27).length, 2)
    for (const token of [go, desk, sa]) assert.equal((await call(token, 'GET', '/daybook/' + day)).s, 403)
    assert.equal((await call(ac, 'GET', '/operations')).s, 403)
    const ops = (await call(ad, 'GET', '/operations')).b
    assert.deepEqual([ops.bills, ops.stockIssues, ops.slips], [[], [], []])
  })
  await T('Daily checks distinguish local snapshots and disconnected Drive', async() => {
    const ops = (await call(ad, 'GET', '/operations')).b
    const local = typeof server.on === 'function'
    const [page, warning] = await client('admin', ad, 'return [await checks(),backupWarning((await api("GET","/operations")).backup)]')
    assert.equal(page.includes('Back up now'), local)
    assert.equal(page.includes('Google Drive is not connected'), !local)
    assert.equal(!!ops.backup.stale, local)
    assert.equal(warning, true)
    if (!local) {
      assert.equal((await call(sa,'POST','/operations/download',{})).s,403)
      assert.equal((await call(sa,'POST','/operations/drive',{})).s,403)
      assert.equal((await call(ad,'POST','/operations/drive',{})).s,409)
    }
    assert(page.includes('Stock, dispatch and payment checks'))
  })
  await T('Editing a stale order cannot overwrite a later change', async() => {
    const previous = {qty: itm.qty, rate: itm.rate, sent: 0, cancelled: 0}
    assert.equal((await call(sa, 'POST', '/items/' + itm.id + '/edit', {qty: 30, previous})).s, 409)
    const records = (await call(sa, 'GET', '/customers/' + sample.id + '/orders')).b
    assert.equal(records.length, 1)
    assert.equal(records[0].items[0].qty, 25)
    assert.equal((await call(desk, 'GET', '/customers/' + sample.id + '/orders')).s, 200)
  })
  await T('Repeated purchase, reservation, partial release and cancellation reconcile after every round', async() => {
    const no = 'STRESS27'
    await post(ad, '/designs', {...tile, no, name: 'Reconciliation sample'})
    let available = 0, damaged = 0
    for (let i = 0; i < 50; i++) {
      const damage = i % 4, qty = 8 + i % 3, send = i % 6 + 1
      await post(ad, '/purchases', {no, qty: 15, damaged: damage})
      available += 15 - damage;
      damaged += damage
      const customer = await post(sa, '/customers', {name: 'Check ' + i, mobile: '9123400' + String(i).padStart(3, '0')})
      const order = await post(sa, '/orders', {cid: customer.id, confirm: true, items: [{no, qty, rate: 15}]})
      const item = await row24(order)
      const issue = () => post(desk, '/dispatches', {lines: [{itemId: item.id, qty: send}]})
      if (i % 2 === 0) {
        const abandoned = await issue()
        await post(desk, '/dispatches/' + abandoned.id + '/abandon')
      }
      const slip = await issue()
      const held = await st(no)
      assert.deepEqual([held.reserved, held.available], [qty, available - qty])
      await post(go, '/dispatches/' + slip.id + '/release', {vehicle: 'Test', driver: 'Test'})
      available -= send
      await post(sa, '/orders/' + order.id + '/cancel', {})
      const stock = (await call(sa, 'GET', '/designs')).b.find(x => x.no === no)
      assert.deepEqual([stock.reserved, stock.physical, stock.available, stock.damaged], [0, available + damaged, available, damaged])
    }
  })
  await T('New staff sessions are independent and revoked on password change', async() => {
    const a = await login('desk', 'desk-test-123'), b = await login('desk', 'desk-test-123')
    await post(a, '/logout')
    assert.equal((await call(a, 'GET', '/slips')).s, 401)
    assert.equal((await call(b, 'GET', '/slips')).s, 200)
    await post(b, '/me/password', {old: 'desk-test-123', new: 'new-desk-pass'})
    assert.equal((await call(desk, 'GET', '/slips')).s, 401)
    assert.equal((await call(b, 'GET', '/slips')).s, 200)
  })
  const browseFixtures = [
  ['Ivory1', 'Pearl', '600 × 600', 'Glossy', 12, 3],
  ['Ivory2', 'Stone', '600X600 mm', 'glossy', 5, 1],
  ['Sand', 'Pearl', '600 x 600', 'Matt', 0, 6],
  ['White', 'Pearl', '300 x 600', 'Glossy', 8, 1],
  ['Legacy', '', '', '', 4, 0]
  ].map(([no, brand, size, surface, available, reserved]) => ({no, brand, size, surface, available, reserved, booked: reserved}))
  const browseTest = (...args) => client('sales', sa, 'return stockView(...' + JSON.stringify([browseFixtures, ...args]) + ')')
  await T('Stock opens by size, combines equivalent sizes and excludes reservations', async() => {
    const html = await browseTest()
    assert(html.includes('Choose a size') && !html.includes('Ivory1'))
    assert(html.includes('600 × 600 mm') && html.includes('17 available') && html.includes('10 reserved · 3 designs'))
    assert(html.includes('Size not set') && html.includes('4 available'))
    assert(html.indexOf('300 × 600 mm') < html.indexOf('600 × 600 mm'))
  })
  await T('Finish opens all matching designs directly across brands', async() => {
    const size = ['600x600'], finish = [...size, 'glossy']
    const surfaces = await browseTest(size)
    assert(surfaces.includes('Glossy') && surfaces.includes('17 available') && surfaces.includes('Matt') && surfaces.includes('0 available'))
    const designs = await browseTest(finish)
    assert(designs.includes('Pearl') && designs.includes('Stone') && !designs.includes('Choose a brand'))
    assert(designs.includes('<b>600 X 600 mm \u00b7 Ivory1</b>') && designs.includes('<b>600 X 600 mm \u00b7 Ivory2</b>') && !/White|Sand/.test(designs))
    assert((await browseTest(['', ''])).includes('<b>Legacy</b>'))
  })
  await T('Direct search, view designs and availability filters respect selection', async() => {
    assert((await browseTest([], 'IVORY2')).includes('<b>600 X 600 mm \u00b7 Ivory2</b>'))
    assert((await browseTest(['600x600'], 'White')).includes('No matching designs'))
    assert(!(await browseTest(['600x600'], '', 'yes')).includes('Matt'))
    assert((await browseTest(['600x600'], '', 'no')).includes('Matt'))
    assert((await browseTest([], '', 'all', true)).includes('<b>600 X 600 mm \u00b7 Sand</b>'))
  })
  await T('Navigation and live refresh preserve the selection and update counts', async() => {
    const checks = await client('sales', sa, `
 const pane={scrollIntoView(){}},controls={'#stockPane':pane}
 for(const id of ['ds','by-size','by-brand','by-surface','availableOnly'])controls['#'+id]={value:''}
 const documentStub={querySelector:k=>controls[k]}
 globalThis.document=documentStub
 try{
 stockData=${JSON.stringify(browseFixtures)}
 resetStock()
 chooseStock('600x600')
 chooseStock('glossy')
 const before=pane.innerHTML.includes('<b>12</b>')
 stockData[0].available=9
 drawStock()
 const updated=pane.innerHTML.includes('<b>9</b>')&&pane.innerHTML.includes('Tile designs')
 const leaf=pane.innerHTML.includes('<b>600 X 600 mm \u00b7 Ivory1</b>')
 upStock(1)
 const back=pane.innerHTML.includes('Choose a surface finish')
resetStock()
 const cleared=controls['#ds'].value===''
return [before,updated,leaf,back,pane.innerHTML.includes('Choose a size') && cleared]
 }finally{delete globalThis.document}`)
    assert.deepEqual(checks, [true, true, true, true, true])
  })
  await T('Customer order screens direct new sales to the cart', async() => {
    const customer = await post(sa, '/customers', {name: 'Quote trial', mobile: '9000000912'})
    const inquiry = await post(sa, '/inquiries', {mobile: '9000000912', no: 'A', qty: 46, rate: 175})
    const [start, quote, other] = await client('sales', sa, `
  lastQuery='view=new'
  const start=await views.orders()
  ARG='${customer.id}'
  lastQuery='quote=${inquiry.id}'
  const quote=await views.orders()
  ARG='${cid}'
  return [start,quote,await views.orders()]`)
    assert(start.includes('Browse all orders') && !start.includes('Find order, customer or design'))
    assert(quote.includes('#cart/' + customer.id) && !quote.includes('Confirm &amp; reserve') && !quote.includes('id="od"'))
    assert(!other.includes('id="quoteSource"'))
    assert.equal((await call(sa, 'GET', '/customers/' + customer.id + '/orders')).b.length, 0)
  })
  await T('Collect payment shows only open invoices and preserves a separate freight view', async() => {
    const [due, freight] = await client('accounts', ac, "lastQuery='view=due';const due=await views.billing();lastQuery='view=freight';return [due,await views.billing()]")
    assert(due.includes('Collect payment') && !due.includes('Pay transporter'))
    const all = (await call(ac, 'GET', '/invoices')).b
    const customers = new Set(all.filter(v => !v.void && v.total > v.paid).map(v => v.cid))
    assert.equal((due.match(/Full balance/g) || []).length, customers.size)
    assert(due.includes('filterBalances') && !due.includes('Record payment'))
    for (const cid of customers) assert(due.includes('data-customer-pay="' + cid + '"'))
    assert(freight.includes('<details open><summary>Vehicle'))
  })
  await T('Slip preview adds quantities and flags invalid entries', async() => {
    const values = await client('godown', go, `
 const output={},inputs=[2,4].map(value=>({value,validity:{valid:true}}))
 const control={closest:()=>({querySelectorAll:()=>inputs,querySelector:()=>output})}
 slipTotal(control)
 const before=output.textContent
 inputs[0].validity.valid=false
 slipTotal(control)
 return [before,output.textContent]`)
    assert.deepStrictEqual(values, ['6 tiles selected', 'Check quantities'])
  })
  await T('Home shortcuts open the right tasks for each role', async() => {
    for (const [r, token, first, count] of [
      ['admin', ad, 'cart', 6], ['sales', sa, 'cart', 6], ['reception', desk, 'slips', 5],
      ['accounts', ac, 'billing?view=due&receive=1', 4], ['godown', go, 'godown', 2]
    ]) {
      const html = await client(r, token, 'return deskHeader()')
      const routes = [...html.matchAll(/class="deskTask" href="#([^"]+)"/g)].map(m => m[1])
      assert.equal(routes[0], first, r)
      assert.equal(new Set(routes).size, count, r)
      assert.equal(routes.includes('cart?view=open'), ['sales','admin','reception'].includes(r))
      assert.equal(routes.includes('billing?view=due&receive=1'), ['admin','accounts'].includes(r))
    }
  })
  await T('Sale steps allow review only after a cart exists', async() => {
    const [start, tiles, saved, review] = await client('sales', sa,
      'return [await inquiryDesk(), saleProgress(1,7), saleProgress(1,7,9,2), saleProgress(2,7,9,2)]')
    assert(start.includes('aria-current="step"><b>1</b>Customer') && start.includes('newBuyer'))
    assert(tiles.includes('href="#cart"') && !tiles.includes('review=1'))
    assert(saved.includes('href="#cart/7?cart=9&review=1"'))
    assert(review.includes('aria-current="step"><b>3</b>Review (2)') && review.includes('href="#cart/7?cart=9"'))
  })
  await T('Home screens and search stay inside each staff role', async() => {
    for (const [r, t, title] of [['admin', ad, 'Showroom overview'], ['sales', sa, 'Sales desk'], ['godown', go, 'Dispatch queue'], ['accounts', ac, 'Accounts desk']]) {
      const [html, hits] = await client(r, t, "return [await home(),await findRecords('#1')]")
      assert(html.includes(title), r)
      assert.equal(hits.includes('#billing?invoice=1'), ['admin', 'accounts'].includes(r))
      assert.equal(hits.includes('#godown/1'), ['admin', 'godown'].includes(r))
      assert.equal(html.includes('Staff activity today'), r === 'admin')
      assert.equal(html.includes('Low stock'), ['admin', 'sales'].includes(r))
    }
    const token = await login('desk', 'new-desk-pass')
    const [homePage, results] = await client('reception', token, "return [await home(),await findRecords('Ravi')]")
    assert(homePage.includes('Reception desk') && results.includes('#customers/'))
    assert(!/billing|#stock/.test(results))
  })
  await T('Low stock includes zero and ten but excludes eleven available tiles', async() => {
    const page = await client('admin', ad, "return stockView([0,10,11].map(available=>({no:'CODE'+available,available,reserved:0,saleable:available})),[],'','low',true)")
    assert(page.includes('CODE0') && page.includes('CODE10') && !page.includes('CODE11'))
  })
  await T('Customer timeline sorts newest first and escapes display values', async() => {
    const html = await client('admin', ad, `return activityHistory([{created:'2026-01-01',no:'<abc>',rate:100}],[],[],[],[{id:7,ts:'2026-01-03',reversed:'2026-01-05',amount:20,mode:'Cash'}])`)
    assert(html.indexOf('Reversal #7') < html.indexOf('Receipt #7'))
    assert(html.includes('&lt;abc&gt;') && !html.includes('<abc>'))
  })
  await T('Multi-line quotations retain staff ownership, rates and private visit history without reserving tiles', async() => {
    const clerkToken = await login('desk', 'new-desk-pass')
    const staff = (await call(sa, 'GET', '/inquiry-team')).b
    const mobile = '9000043001'
    const lines = [{no: 'QA-TILE', qty: 8, rate: 115.25}, {no: 'QB-TILE', qty: 4, rate: 250}]
    for (const i of lines) {
      await post(ad, '/designs', {no: i.no, name: 'Stone & quartz ' + (i.no === 'QA-TILE' ? 'Ivory' : 'Grey')})
      await post(ad, '/purchases', {no: i.no, qty: 20, supplier: 'Test'})
    }
    const q = await post(clerkToken, '/inquiries', {
      name: 'Quote customer',
      mobile,
      lines,
      owner: staff.me,
      note: 'Private note',
      followup: '2027-06-12'
    })
    const path = '/inquiries/' + q.id
    const saved = (await call(sa, 'GET', path)).b
    assert(saved.mine && saved.lines.length === 2 && saved.creator === 'desk')
    assert.equal((await st(lines[0].no)).reserved, 0)
    assert.equal((await call(sa, 'GET', '/rates/' + q.cid + '/QB-TILE')).b.quoted, 250)
    const preview = await client('sales', sa, "const q=await api('GET','" + path + "');return [quotationText(q),quotationPaper(q),quoteSum(q.lines)]")
    assert.equal(preview[2], 1922)
    assert.equal(preview.length, 3)
    for (const doc of preview.slice(0, 2)) assert(doc.includes('Ivory') && doc.includes('Grey') && !doc.includes('Private note'))
    assert(preview[1].includes('Stone &amp; quartz'))
    assert.equal((await call(go, 'GET', path)).s, 403)
    assert.equal((await call(ac, 'POST', path + '/convert', {})).s, 403)
    await post(sa, path + '/status', {
      status: 'Follow-Up',
      revision: 0,
      visit: 'Requested another visit',
      followup: '2027-06-13'
    })
    assert.equal((await call(sa, 'POST', path + '/convert', {revision: 0})).s, 409)
    assert.equal((await call(sa, 'GET', path)).b.visits[0].note, 'Requested another visit')
    const results = await Promise.all([sa, clerkToken].map(t => call(t, 'POST', path + '/convert', {revision: 1})))
    assert.deepEqual(results.map(r => r.s).sort(), [200, 409])
    const converted = (await call(sa, 'GET', path)).b
    const items = (await call(sa, 'GET', '/orders/' + converted.orderId)).b.items
    assert.equal(converted.status, 'Converted')
    assert.equal(items.length, 2)
    for (const l of lines) {
      const i = items.find(i => i.no === l.no)
      assert.equal(i.rate, l.rate);
      assert.equal(i.reserved, l.qty)
    }
    assert.equal((await call(sa, 'POST', path + '/status', {status: 'Pending'})).s, 409)
  })
  await T('A bad second line or insufficient stock leaves no partial inquiry or order', async() => {
    const mobile = '9000043002'
    const lines = [{no: 'QA-TILE', qty: 2, rate: 100}, {no: 'QB-TILE', qty: 0, rate: 50}]
    assert.equal((await call(sa, 'POST', '/inquiries', {mobile, name: 'Short', lines})).s, 400)
    assert.equal((await call(sa, 'POST', '/customers/search', {q: mobile})).b.length, 0)
    lines[1].qty = 60
    const q = await post(sa, '/inquiries', {mobile, name: 'Short', lines})
    const path = '/inquiries/' + q.id
    assert.equal((await call(sa, 'POST', path + '/convert', {})).s, 409)
    assert.equal((await st('QA-TILE')).reserved, 8)
    assert.equal((await call(sa, 'GET', path)).b.status, 'Pending')
    assert.equal((await call(sa, 'GET', '/customers/' + q.cid + '/orders')).b.length, 0)
    await post(sa, path + '/convert', {backorder: true})
    assert.equal((await st('QA-TILE')).reserved, 10)
  })
  await T('A revised quote supersedes the previous one while preserving prices and a single reminder', async() => {
    const mobile = '9000043003'
    const data = {
      name: 'Revisions',
      mobile,
      followup: '2027-04-02',
      lines: [{no: 'QA-TILE', qty: 3, rate: 85}, {no: 'QB-TILE', qty: 12, rate: 50}]
    }
    const first = await post(sa, '/inquiries', data)
    const update = {...data, replaces: first.id, revision: 0, lines: [{no: 'QA-TILE', qty: 4, rate: 81.50}]}
    const next = await post(sa, '/inquiries', update)
    assert.equal((await call(sa, 'POST', '/inquiries', update)).s, 409)
    const history = (await call(sa, 'GET', '/customers/' + first.cid + '/inquiries')).b
    assert.equal(history.length, 2)
    assert.equal(history[1].lines[0].rate, 85)
    assert.equal(history[1].status, 'Revised')
    assert.equal(history[0].lines[0].rate, 81.50)
    assert.equal((await call(sa, 'POST', '/inquiries/' + first.id + '/convert', {})).s, 409)
    const reminders = (await call(sa, 'GET', '/inquiries')).b.filter(q => q.cid === first.cid)
    assert.deepStrictEqual(reminders.map(q => q.id), [next.id])
    const form = await client('sales', sa, "ARG='" + first.cid + "';lastQuery='copy=" + next.id + "';return views.inquiries()")
    assert(form.includes('Review cart') && !form.includes('Follow-up date'))
  })
  await T('Only maximum and latest quoted rates appear per design across visits', async() => {
    const sample = [{id: 3, no: 'A', rate: 104, type: 'Quoted'}, {id: 6, no: 'A', rate: 190, type: 'Billed'}, {id: 2, no: 'A', rate: 120, type: 'Quoted'}, {id: 4, no: 'B', rate: 90, type: 'Quoted'}, {id: 1, no: 'A', rate: 110, type: 'Quoted'}, {id: 7, no: 'A', rate: 200, type: 'Agreed'}]
    const result = await client('sales', sa, "const records=" + JSON.stringify(sample) + ";return [rateSummary(records),quotedRates(records).get('A'),quotedRates(records).get('B')]")
    assert.deepStrictEqual(result[1], {max: 120, last: 104, id: 3})
    assert.deepStrictEqual(result[2], {max: 90, last: 90, id: 4})
    assert(result[0].includes('Highest quoted rate') && result[0].includes('Last quoted rate') && !/190|200|110/.test(result[0]))
  })
  await T('Rates alone save, print and revise without reserving stock or inventing totals', async() => {
    const mobile = '9000043966'
    const lines = [{no: 'QA-TILE', rate: 82.5, qty: null}, {no: 'QB-TILE', rate: 120}]
    const saved = await post(sa, '/inquiries', {mobile, name: 'Rates only', lines})
    const path = '/inquiries/' + saved.id
    const q = (await call(sa, 'GET', path)).b
    assert.deepEqual(q.lines.map(x => x.qty), [0, 0])
    const [paper, card, txt] = await client('sales', sa, "const q=await api('GET','" + path + "');return [quotationPaper(q),quoteSummary(q.lines),quotationText(q)]")
    assert(!/Quantity|Amount|Total/.test(paper) && paper.includes('Rate per tile'))
    assert(card.includes('Rates only') && !card.includes('0 tiles'))
    assert(!txt.includes('Total') && txt.includes('82.5'))
    assert.equal((await call(sa, 'POST', path + '/convert', {})).s, 400)
    assert.equal((await call(sa, 'POST', '/inquiries', {mobile, lines: [{no: 'QA-TILE'}]})).s, 400)
    const revised = await post(sa, '/inquiries', {mobile, replaces: q.id, revision: 0, lines: [{...lines[0], qty: 3}, lines[1]]})
    assert.equal((await call(sa, 'POST', '/inquiries/' + revised.id + '/convert', {})).s, 400)
    assert.equal((await call(sa, 'GET', '/customers/' + q.cid + '/orders')).b.length, 0)
  })
  await T('Customer cart reopens with rate-only tiles and checks out once at revised prices', async() => {
    const {id} = await post(sa, '/customers', {name: 'Cart trial', mobile: '9000043932'})
    const base = '/customers/' + id, add = base + '/cart/add'
    for (const no of ['CT1', 'CT2']) {
      await post(ad, '/designs', {no, name: 'Cart ' + no})
      await post(ad, '/purchases', {no, qty: 50, supplier: 'Test'})
    }
    const first = await post(sa, add, {line: {no: 'CT1', rate: 120}})
    const cartLink = '#cart/' + id + '?cart=' + first.id + '&review=1'
    const queue = () => client('sales', sa, "lastQuery='view=open';return views.inquiries()")
    assert((await queue()).includes(cartLink))
    const second = {id: first.id, revision: first.revision, line: {no: 'CT2', rate: 175}}
    assert.equal((await call(ac, 'POST', add, second)).s, 403)
    assert.equal((await call(sa, 'POST', '/customers/' + cid + '/cart/add', second)).s, 409)
    const cart = await post(sa, add, second)
    assert.equal((await call(sa, 'POST', add, second)).s, 409)
    assert.deepEqual(cart.lines.map(x => x.qty), [0, 0])
    assert.equal((await st('CT1')).reserved, 0)
    const html = await client('sales', sa, "ARG='" + id + "';return views.inquiries()")
    assert(html.includes('Review cart') && html.includes('Confirm order'))
    const checkout = {
      replaces: cart.id,
      revision: cart.revision,
      owner: cart.owner,
      lines: [{no: 'CT1', qty: 3, rate: 105}, {no: 'CT2', qty: 51, rate: 150}]
    }
    const path = base + '/checkout'
    assert.equal((await call(sa, 'POST', path, checkout)).s, 409)
    assert.equal((await st('CT1')).reserved, 0)
    assert.equal((await call(sa, 'GET', base + '/inquiries')).b.length, 1)
    checkout.lines[1].qty = 4
    const order = await post(sa, path, checkout)
    assert(!(await queue()).includes(cartLink))
    assert.equal((await call(sa, 'POST', path, checkout)).s, 409)
    const placed = (await call(sa, 'GET', '/orders/' + order.id)).b
    assert.equal(placed.items.reduce((n, x) => n + x.qty * x.rate, 0), 915)
    assert.equal((await st('CT1')).reserved, 3)
    assert.equal((await st('CT2')).reserved, 4)
    const history = (await call(sa, 'GET', base + '/rates')).b
    assert.deepEqual(history.filter(x => x.no === 'CT1' && x.type === 'Quoted').map(x => x.rate), [105, 120])
  })
  await T('Designs without numbers distinguish pattern, finish, brand, shade and size', async() => {
    const tile = {
      name: 'Marble Cloud',
      colour: 'Pearl',
      surface: 'Matt',
      endless: 'yes',
      brand: 'Vista',
      size: '600x600'
    }
    const first = await post(ad, '/designs', tile)
    const second = await post(ad, '/designs', {...tile, endless: 'no'})
    assert.notEqual(first.no, second.no)
    for (const extra of [{colour: 'White'}, {brand: 'Sky'}, {size: '600x1200'}, {surface: 'Satin'}]) {
      const variant = await post(ad, '/designs', {...tile, ...extra})
      assert.notEqual(variant.no, first.no)
    }
    assert.equal((await call(ad, 'POST', '/designs', {...tile, name: ' marble   CLOUD ', size: '600 X 600'})).s, 409)
    for (const k of ['name', 'colour', 'brand', 'surface', 'endless']) assert.equal((await call(ad, 'POST', '/designs', {...tile, [k] : ''})).s, 400)
    await post(ad, '/purchases', {no: first.no, qty: 25, supplier: 'Trial'})
    const changed = await post(ad, '/designs/specifications', {...tile, no: first.no, name: 'Cloud White'})
    assert.equal(changed.available, 25)
    assert.equal((await st(second.no)).available, 0)
    const result = await client('sales', sa, `const data=${JSON.stringify([changed, second])};return [tileText(data[0]),purchaseMatches(data,'endless').length,purchaseMatches(data,'not endless')[0].no,stockView(data,['600x600','matt'])]`)
    assert(result[0].includes('Cloud White · Pearl · Matt · Endless · Vista'))
    assert.equal(result[1], 1)
    assert.equal(result[2], second.no)
    assert(result[3].includes('Not endless') && !result[3].includes(first.no))
  })
  await T('Phone formatting does not split customers or hide them from staff', async() => {
    const customer = await post(sa, '/customers', {name: 'Test Phone Format', mobile: '98888 40123'})
    assert.equal((await call(sa, 'POST', '/customers', {name: 'Other', mobile: '9888840123'})).s, 409)
    const rows = await post(sa, '/customers/search', {q: '98888-40123'})
    assert.equal(rows[0].id, customer.id)
    assert.equal((await call(sa, 'GET', '/customers/by-mobile/9888840123')).b.id, customer.id)
  })
  await T('Design dropdowns distinguish endless patterns and ignore internal keys', async() => {
    const matches = await client('sales', sa, `const a={no:'tile_deadbeef',name:'Sky',endless:'yes'},b={...a,no:'tile_123',endless:'no'}
 tileLabels=new Map([[a.no,a],[b.no,b]])
 const check=(d,q)=>matchesOption({value:d.no,text:tileText(d)},q.split(' '))
 return [check(a,'endless'),check(b,'endless'),check(b,'not  endless'),purchaseMatches([a,b],'deadbeef').length]`)
    assert.deepEqual(matches, [true, false, true, 0])
  })
  await T('Reception edits orders and sees customer reservations and backorders without billing access', async() => {
    const token = await login('desk', 'new-desk-pass')
    const {id: cid} = await post(token, '/customers', {name: 'Front desk order', mobile: '9000078223'})
    const no = 'RC-Test'
    await post(ad, '/designs', {no, name: 'Desk tile'})
    await post(ad, '/purchases', {no, qty: 5})
    const {id} = await post(token, '/orders', {cid, items: [{no, qty: 4, rate: 100}]})
    const path = '/orders/' + id
    const added = await post(token, path + '/items', {no, qty: 1, rate: 90})
    assert.equal((await call(token, 'DELETE', '/items/' + added.id)).s, 200)
    await post(token, path + '/confirm', {})
    const line = (await call(token, 'GET', path)).b.items[0]
    await post(token, '/items/' + line.id + '/edit', {qty: 8, rate: 95, backorder: true})
    const profile = await client('reception', token, "ARG='" + cid + "';return views.customers()")
    assert(profile.includes('customerAllocation') && profile.indexOf('Ready (Reserved)') < profile.indexOf('Not ready (Backorder)'))
    assert(profile.includes('Ready (Reserved) · 5') && profile.includes('Not ready (Backorder) · 3'))
    assert(profile.includes('View / edit orders'))
    assert.equal((await call(token, 'GET', '/customers/' + cid + '/orders')).b[0].items[0].rate, 95)
    for (const url of ['/invoices', '/purchases', '/adjustments', '/users']) assert.equal((await call(token, 'POST', url, {})).s, 403)
    await post(token, path + '/cancel', {itemId: line.id})
    assert.equal((await st(no)).reserved, 0)
  })
  await T('Closing a cart keeps rates and starts the next visit with an empty cart', async() => {
    const {id} = await post(sa, '/customers', {name: 'Cart only', mobile: '9000072031'})
    const path = '/customers/' + id
    const q = await post(sa, path + '/cart/add', {line: {no: 'CT1', rate: 124}})
    const open = await client('sales', sa, "ARG='" + id + "';return views.inquiries()")
    assert(open.includes('Close cart') && open.includes('Review cart'))
    await post(sa, '/inquiries/' + q.id + '/status', {status: 'Closed', revision: q.revision})
    const fresh = await client('sales', sa, "ARG='" + id + "';return views.inquiries()")
    assert(fresh.includes('New cart') && !fresh.includes('Review cart'))
    const history = (await call(sa, 'GET', path + '/rates')).b
    assert(history.some(r => r.type === 'Quoted' && r.rate === 124))
    assert.equal((await call(sa, 'GET', path + '/orders')).b.length, 0)
  })
  await T('Moving a draft preserves its referral and reserves tiles only on cart checkout', async() => {
    const {id: cid} = await post(sa, '/customers', {name: 'Legacy draft', mobile: '9000081334'})
    const before = (await st('CT1')).reserved
    const {id} = await post(sa, '/orders', {
      cid,
      items: [{no: 'CT1', qty: 2, rate: 110}],
      refType: 'Architect',
      refName: 'Test architect'
    })
    const path = '/orders/' + id + '/cart'
    const moved = await post(sa, path)
    assert.equal((await call(sa, 'POST', path, {})).s, 409)
    assert.equal((await st('CT1')).reserved, before)
    const q = (await call(sa, 'GET', '/inquiries/' + moved.id)).b
    assert.equal(q.refName, 'Test architect')
    const checkout = '/customers/' + cid + '/checkout'
    const data = {replaces: q.id, revision: q.revision, owner: q.owner, lines: q.lines}
    assert.equal((await call(sa, 'POST', checkout, {...data, lines: [{no: 'CT2', qty: 1, rate: 100}]})).s, 409)
    const order = await post(sa, checkout, data)
    assert.equal((await st('CT1')).reserved, before + 2)
    assert.equal((await call(sa, 'GET', '/orders/' + order.id)).b.refName, 'Test architect')
  })
  await T('Quote only keeps the cart price and stock unchanged', async() => {
    const {id} = await post(sa, '/customers', {name: 'Only rates', mobile: '9000028192'})
    const path = '/customers/' + id, url = path + '/quote-only', no = 'CT1'
    const before = (await st(no)).reserved
    await post(sa, url, {no, rate: 85})
    assert.deepEqual((await call(sa, 'GET', path + '/inquiries')).b, [])
    const cart = await post(sa, path + '/cart/add', {line: {no, rate: 75}})
    await post(ad, url, {no, rate: 65})
    assert.equal((await call(go, 'POST', url, {no, rate: 12})).s, 403)
    assert.equal((await call(sa, 'POST', url, {no, rate: 0})).s, 400)
    const saved = (await call(sa, 'GET', path + '/inquiries')).b
    assert.deepEqual(saved.map(q => [q.id, q.lines[0].rate, q.revision]), [[cart.id, 75, cart.revision]])
    const stats = await client('sales', sa, "return quotedRates(await api('GET','" + path + "/rates')).get('CT1')")
    assert.deepEqual([stats.max, stats.last], [85, 65])
    assert.deepEqual((await call(sa, 'GET', path + '/orders')).b, [])
    assert.equal((await st(no)).reserved, before)
  })
  await T('Design maximum price remains separate from customer quotes', async() => {
    const tile = {
      name: 'Cloud Test',
      surface: 'Matt',
      colour: 'Grey',
      brand: 'Test',
      size: '600x600',
      endless: 'yes',
      maxPrice: 125.50
    }
    const saved = await post(ad, '/designs', tile)
    assert.equal(saved.maxPrice, 125.5)
    assert.equal((await call(sa, 'GET', '/designs')).b.find(x => x.no === saved.no).maxPrice, 125.5)
    assert.equal((await call(ad, 'POST', '/designs/specifications', {no: saved.no, maxPrice: -1})).s, 400)
    const edited = await post(ad, '/designs/specifications', {no: saved.no, maxPrice: 135})
    assert.equal(edited.maxPrice, 135)
    assert.equal(await client('sales', sa, "return designPrice({maxPrice:135})"), 'Design maximum ₹135 per tile')
  })
  await T('Cart referral appears above tiles and survives saving and checkout', async() => {
    const {id} = await post(sa, '/customers', {name: 'Referral test', mobile: '9777012345'})
    const base = '/customers/' + id
    const q = await post(sa, base + '/cart/add', {line: {no: 'CT1', rate: 50}})
    const data = {
      cid: id,
      mobile: q.mobile,
      owner: q.owner,
      replaces: q.id,
      revision: q.revision,
      lines: [{no: 'CT1', rate: 50, qty: 1}],
      refType: 'Mistri',
      refName: 'Demo worker',
      refPhone: '9990007777'
    }
    const saved = await post(sa, '/inquiries', data)
    const page = await client('sales', sa, "ARG='" + id + "';return views.inquiries()")
    assert(page.includes('Referral (optional)') && page.indexOf('id="refType"') < page.indexOf('id="quoteRows"') && page.includes('Demo worker'))
    const order = await post(sa, base + '/checkout', {...data, replaces: saved.id, revision: 0})
    const row = (await call(sa, 'GET', '/orders/' + order.id)).b
    assert.deepEqual([row.refType, row.refName, row.refPhone], [data.refType, data.refName, data.refPhone])
  })
  await T('Godown releases without freight and reports unpaid freight once from history', async() => {
    const {id} = await post(sa, '/customers', {name: 'Raj Journey', mobile: '9000028654'})
    const order = await book24(id, 1), line = await row24(order)
    const slip = await post(ad, '/dispatches', {customerId: id, lines: [{itemId: line.id, qty: 1}]})
    const path = '/dispatches/' + slip.id
    const page = await client('godown', go, "ARG='" + slip.id + "';return views.godown()")
    assert(!/freight|paid the driver/i.test(page))
    await post(go, path + '/release', {vehicle: 'TEST51', driver: 'Raj'})
    const history = await client('godown', go, 'return views.godown()')
    assert(history.includes('Dispatch history') && history.includes('Not paid by customer') && history.includes('Raj Journey'))
    const freight = async() => (await call(ac, 'GET', '/freight')).b.items.find(d => d.id === slip.id)
    assert.equal((await freight()).pending, 0)
    const url = path + '/unpaid-freight'
    assert.equal((await call(sa, 'POST', url, {amount: 250})).s, 403)
    assert.equal((await call(go, 'POST', url, {amount: 0})).s, 400)
    await post(go, url, {amount: 250})
    assert.equal((await freight()).pending, 250)
    const bill = await post(ac, '/invoices', {cid: id})
    assert.equal((await freight()).invoice, bill.id)
    assert.equal((await call(ac, 'GET', '/invoices')).b.find(x => x.id === bill.id).freight, 250)
    assert.equal((await call(go, 'POST', url, {amount: 300})).s, 409)
  })
  await T('Late freight creates one separate invoice after goods have been billed', async() => {
    const {id} = await post(sa, '/customers', {name: 'Late freight', mobile: '9000028674'})
    const order = await book24(id, 1), line = await row24(order)
    const slip = await post(ad, '/dispatches', {customerId: id, lines: [{itemId: line.id, qty: 1}]})
    const path = '/dispatches/' + slip.id
    await post(go, path + '/release', {vehicle: 'TEST52', driver: 'Raj'})
    const bill = await post(ac, '/invoices', {cid: id})
    const fee = await post(go, path + '/unpaid-freight', {amount: 350})
    assert.equal((await call(go, 'POST', path + '/unpaid-freight', {amount: 350})).s, 409)
    const bills = (await call(ac, 'GET', '/customers/' + id + '/invoices')).b
    assert.equal(bills.length, 2)
    assert.equal(bills.find(v => v.id === fee.invoice).total, 350)
    assert.equal(bills.find(v => v.id === bill.id).total, bill.total)
    await post(ad, '/invoices/' + fee.invoice + '/void', {reason: 'Reissue'})
    const pending = (await dayData()).unbilled.filter(c => c.id === id)
    assert.deepEqual(pending.map(c => [c.qty, c.amount, c.lines.length]), [[0, 350, 0]])
    const body = {cid: id, expectedQty: 0, expectedTotal: 350}
    assert.equal((await call(ac, 'POST', '/invoices', {...body, expectedTotal: 300})).s, 409)
    assert.equal((await post(ac, '/invoices', body)).total, 350)
    assert.equal((await call(ac, 'POST', '/invoices', body)).s, 409)
    assert.ok(!(await dayData()).unbilled.some(c => c.id === id))
  })
  await T('Advance applies across partial deliveries once and reverses across both invoices', async() => {
    const {id} = await post(sa, '/customers', {name: 'Advance buyer', mobile: '9011122211'})
    const base = '/customers/' + id
    const q = await post(sa, base + '/cart/add', {line: {no: 'CT1', rate: 100}})
    const body = {
      replaces: q.id,
      revision: q.revision,
      owner: q.owner,
      lines: [{no: 'CT1', qty: 4, rate: 100}],
      mode: 'UPI',
      reference: 'ADV-901',
      advance: 450
    }
    assert.equal((await call(sa, 'POST', base + '/checkout', body)).s, 400)
    assert.equal((await call(sa, 'GET', base + '/orders')).b.length, 0)
    body.advance = 250
    const order = await post(sa, base + '/checkout', body)
    const line = (await call(sa, 'GET', '/orders/' + order.id)).b.items[0]
    assert.equal((await call(ac, 'GET', '/receipts/' + order.receiptId)).b.amount, 250)
    for (const applied of [200, 50]) {
      const slip = await post(ad, '/dispatches', {customerId: id, lines: [{itemId: line.id, qty: 2}]})
      await post(go, '/dispatches/' + slip.id + '/release', {driver: 'Raj', vehicle: 'ADV'})
      const screen = await client('accounts', ac, 'return views.billing()')
      assert(screen.includes('Print all') && !screen.includes('Unsettled customers'))
      const payments = await client('accounts', ac, "lastQuery='view=due';return views.billing()")
      assert(payments.includes('Unsettled customers') && !payments.includes('Print all'))
      const book = await dayData()
      assert.equal(book.releases.find(r => r.id === slip.id).amount, 200)
      const dailyScreen = await client('accounts', ac, 'return dayView()')
      assert(dailyScreen.includes('Dispatches released') && dailyScreen.includes('ADV-901'))
      const bill = await post(ac, '/invoices', {cid: id})
      assert.equal(bill.applied, applied)
    }
    const profile = await client('accounts', ac, "ARG='" + id + "';return views.billing()")
    assert(profile.includes('Invoice due ₹150.00') && !profile.includes('Balance mismatch'))
    assert.deepEqual((await call(ad, 'GET', '/operations')).b.bills, [])
    await post(ad, '/receipts/' + order.receiptId + '/reverse', {reason: 'test correction'})
    assert.equal((await call(ac, 'GET', base + '/summary')).b.outstanding, 400)
    assert.deepEqual((await call(ad, 'GET', '/operations')).b.bills, [])
  })
  await T('Print one or all unbilled customers and exclude settled accounts', async() => {
    const result = await client('accounts', ac, `const rows=[1,2].map(id=>({id,name:'Buyer '+id,amount:100,freight:0,lines:[{oid:id,no:'A',qty:2,rate:50}]}))
 unbilledList(rows)
 const docs=[];printDoc=h=>docs.push(h)
 printUnbilled(1);printUnbilled()
 return [...docs,unsettled([{cid:3,total:10,paid:10}],{unbilled:rows,credits:[{cid:2,amount:100}]},rows)]`)
    assert(result[0].includes('Buyer 1') && !result[0].includes('Buyer 2'))
    assert(result[1].includes('Buyer 2') && result[1].includes('₹200'))
    assert(result[2].includes('Buyer 1') && !result[2].includes('Buyer 2') && !result[2].includes('#billing/3'))
  })
  await T('Oldest invoices first across orders, customer receipt, reversal and credit carry forward', async() => {
    const {id} = await post(sa, '/customers', {name: 'FIFO buyer', mobile: '9300014122'})
    const base = '/customers/' + id
    const checkout = async advance => {
      const q = await post(sa, base + '/cart/add', {line: {no: 'CT1', rate: 100}})
      return post(sa, base + '/checkout', {
        replaces: q.id,
        revision: q.revision,
        owner: q.owner,
        lines: [{no: 'CT1', qty: 1, rate: 100}],
        advance
      })
    }
    async function bill() {
      const order = await checkout(0)
      const line = (await call(sa, 'GET', '/orders/' + order.id)).b.items[0]
      const slip = await post(ad, '/dispatches', {customerId: id, lines: [{itemId: line.id, qty: 1}]})
      await post(go, '/dispatches/' + slip.id + '/release', {driver: 'Test', vehicle: 'ABC'})
      return post(ac, '/invoices', {cid: id})
    }
    const first = await bill(), second = await bill()
    const paid = async() => (await call(ac, 'GET', base + '/invoices')).b.sort((a, b) => a.id - b.id).map(v => v.paid)
    const payment = await post(ac, base + '/settle', {amount: 115, expectedDue: 200, mode: 'Cash'})
    assert.deepEqual(await paid(), [100, 15])
    const allocations = (await call(ac, 'GET', '/receipts/' + payment.receiptId)).b.allocations
    assert.deepEqual(allocations.map(a => [a.invoice, a.amount]), [[first.id, 100], [second.id, 15]])
    assert.equal((await call(ac, 'POST', base + '/settle', {amount: 50, expectedDue: 200})).s, 409)
    await checkout(100)
    assert.deepEqual(await paid(), [100, 100])
    assert.equal((await dayData()).credits.find(c => c.cid === id).amount, 15)
    await post(ad, '/receipts/' + payment.receiptId + '/reverse', {reason: 'Correction'})
    assert.deepEqual(await paid(), [100, 0])
    assert.deepEqual((await call(ad, 'GET', '/operations')).b.bills, [])
    // The simple customer receipt is explicit about excess becoming credit.
    assert.equal((await call(ac, 'POST', base + '/settle', {amount: 125, expectedDue: 100})).s, 400)
    assert.equal((await call(sa, 'POST', base + '/settle', {amount: 125, expectedDue: 100, allowAdvance: true})).s, 403)
    assert.equal((await call(ac, 'POST', base + '/settle', {amount: 125, expectedDue: 200, allowAdvance: true})).s, 409)
    assert.equal((await call(ac, 'POST', base + '/settle', {amount: 125, expectedDue: 100, allowAdvance: true, discount: 1})).s, 409)
    const extra = await post(ac, base + '/settle', {amount: 125, expectedDue: 100, allowAdvance: true})
    assert.equal(extra.outstanding, 0)
    assert.equal(extra.credit, 25)
    const extraReceipt = (await call(ac, 'GET', '/receipts/' + extra.receiptId)).b
    assert.equal(extraReceipt.credit, 25)
    assert.deepEqual(extraReceipt.allocations.map(a => [a.invoice, a.amount]), [[second.id, 100]])
    const third = await bill()
    assert.deepEqual(await paid(), [100, 100, 25])
    assert.equal((await call(ac, 'GET', '/receipts/' + extra.receiptId)).b.credit, 0)
    await post(ad, '/receipts/' + extra.receiptId + '/reverse', {reason: 'Correction'})
    assert.deepEqual(await paid(), [100, 0, 0])
    assert.deepEqual((await call(ad, 'GET', '/operations')).b.bills, [])
  })
  await T('Simple customer receipt groups invoices and permits explicitly labelled advance credit', async() => {
    const {id} = await post(sa, '/customers', {name: 'Advance receipt test', mobile: '9300014123'})
    const base = '/customers/' + id
    assert.equal((await call(ac, 'POST', base + '/settle', {amount: 25, expectedDue: 0})).s, 400)
    const result = await post(ac, base + '/settle', {amount: 25, expectedDue: 0, allowAdvance: true})
    assert.equal(result.outstanding, 0)
    assert.equal(result.credit, 25)
    assert.equal((await dayData()).credits.find(c => c.cid === id).amount, 25)
    const output = await client('accounts', ac, `const label={},out={},reference={closest:()=>label},mode={value:'Cash'},amount={max:'10000000000',value:'125',validity:{valid:true}}
 const form={dataset:{allowAdvance:'1',due:'100'},elements:{reference,mode,amount},querySelector:()=>out}
 previewPayment(form);const preview=out.textContent;
 const chosen={value:'Example buyer / 111 / #7',dataset:{id:'7',due:'130',count:'2'}};
 const formNode={dataset:{}},fieldNode={focus(){this.focused=true}};
 const target={replaceChildren(){this.innerHTML=''},querySelector:q=>q==='form'?formNode:fieldNode};
 const input={value:chosen.value,list:{options:[chosen]},closest:()=>({querySelector:()=>target})};
 choosePayer(input)
 return [preview, receivePayment([{cid:7,customer:'Example buyer',mobile:'111',total:100,paid:10},{cid:7,customer:'Example buyer',mobile:'111',total:40,paid:0}],true,[{id:8,name:'No invoice buyer',mobile:'222',active:1}]),paymentFields(100,true),target.innerHTML,formNode.dataset.payer,fieldNode.focused]`)
    assert.equal(output[0], 'Invoice due ₹0 · Advance credit ₹25')
    assert.equal((output[1].match(/data-id="7"/g)||[]).length, 1)
    assert(output[1].includes('data-id="7" data-due="130" data-count="2"'))
    assert(output[1].includes('data-id="8" data-due="0" data-count="0"'))
    assert(!output[2].includes('name="settlement"'))
    assert(output[3].includes('₹130') && output[3].includes('2 unpaid invoices') && output[3].includes('data-allow-advance="1"'))
    assert.equal(output[4], 'Example buyer / 111 / #7')
    assert.equal(output[5], true)
    await post(ad, '/receipts/' + result.receiptId + '/reverse', {reason: 'Synthetic test cleanup'})
    assert(!(await dayData()).credits.some(c=>c.cid===id))
  })
  await T('Payment preview calculates balance and only requires a reference for non-cash', async() => {
    const values = await client('accounts', ac, `const label={},out={},reference={closest:()=>label},mode={value:'Cash'},amount={max:'100',value:'25',validity:{valid:true}}
 const form={elements:{reference,mode,amount},querySelector:()=>out}
 previewPayment(form)
 const cashState=[out.textContent,label.hidden,reference.disabled]
 mode.value='UPI';amount.value='100';previewPayment(form)
 return [...cashState,out.textContent,label.hidden,reference.required]`)
    assert.deepEqual(values, ['Remaining invoice due ₹75', true, true, 'Remaining invoice due ₹0', false, true])
  })
  await T('Settlement discount closes invoices without inflating receipts and reverses with payment', async() => {
    const {id} = await post(sa, '/customers', {name: 'Discount buyer', mobile: '9011122366'})
    const base = '/customers/' + id
    const q = await post(sa, base + '/cart/add', {line: {no: 'CT1', rate: 2900}})
    const order = await post(sa, base + '/checkout', {
      replaces: q.id,
      revision: q.revision,
      owner: q.owner,
      lines: [{no: 'CT1', qty: 1, rate: 2900}]
    })
    const line = (await call(sa, 'GET', '/orders/' + order.id)).b.items[0]
    const slip = await post(ad, '/dispatches', {customerId: id, lines: [{itemId: line.id, qty: 1}]})
    await post(go, '/dispatches/' + slip.id + '/release', {driver: 'Raj', vehicle: 'TX'})
    await post(ac, '/invoices', {cid: id})
    const before = await dayData(), body = {amount: 2800, expectedDue: 2900, mode: 'Cash', discount: 100}
    assert.equal((await call(ac, 'POST', base + '/settle', {...body, discount: 101})).s, 409)
    const result = await post(ac, base + '/settle', body)
    assert.equal(result.outstanding, 0)
    const after = await dayData()
    assert.equal(after.net - before.net, 2800)
    const slipReceipt = (await call(ac, 'GET', '/receipts/' + result.receiptId)).b
    assert.deepEqual(slipReceipt.allocations.map(a => [a.amount, a.discount]), [[2800, 100]])
    assert.equal(slipReceipt.credit, 0)
    assert.equal(after.discounts - before.discounts, 100)
    const invoice = async() => (await call(ac, 'GET', base + '/invoices')).b[0]
    assert.equal((await invoice()).discount, 100)
    assert.deepEqual((await call(ad, 'GET', '/operations')).b.bills, [])
    const html = await client('accounts', ac, "ARG='" + id + "';return views.billing()")
    assert(html.includes('Settlement discount') && !html.includes('Balance mismatch'))
    await post(ad, '/receipts/' + result.receiptId + '/reverse', {reason: 'Correction'})
    assert.equal((await invoice()).paid, 0)
    assert.equal((await invoice()).discount, 0)
    assert.equal((await dayData()).discounts, before.discounts)
    assert.equal((await dayData()).net, before.net)
  })
  await T('Cart autosave keeps the cart ID and rejects stale edits and invalid rates', async() => {
    const {id} = await post(sa, '/customers', {name: 'Autosave test', mobile: '9876543251'})
    const q = await post(sa, '/customers/' + id + '/cart/add', {line: {no: 'CT1', rate: 100}})
    const body = {
      cid: id,
      mobile: '9876543251',
      owner: q.owner,
      replaces: q.id,
      revision: q.revision,
      lines: [{no: 'CT1', rate: 95, qty: 7}]
    }
    const saved = await post(sa, '/cart/autosave', body)
    assert.equal(saved.id, q.id)
    assert.equal(saved.revision, q.revision + 1)
    assert.equal((await call(ad, 'POST', '/cart/autosave', {...body, lines: [{no: 'CT1', rate: 80}]})).s, 409)
    assert.equal((await call(sa, 'POST', '/cart/autosave', {...body, revision: saved.revision, lines: [{no: 'CT1', rate: 0}]})).s, 400)
    const carts = (await call(sa, 'GET', '/customers/' + id + '/inquiries')).b
    assert.deepEqual(carts.map(c => [c.id, c.lines[0].rate, c.lines[0].qty]), [[q.id, 95, 7]])
  })
  await T('Tile editor supports batch entry, escaped suggestions and required pattern', async() => {
    const html = await client('admin', ad, `return tileEditor([{no:'test',brand:'A & B',name:'<sample>'}])`)
    assert(html.includes('id="anotherTile"') && html.includes('id="tile-endless" required'))
    assert(html.includes('A &amp; B') && !html.includes('<sample>'))
    assert(html.includes('data-field="colour"') && html.includes('data-field="size"'))
  })
  await T('Tile preview converts mm to square feet, rejects zero sizes and clears stale rates', async() => {
    const preview = await client('admin', ad, `
      const fields = {}
      globalThis.document = {querySelector: k => fields[k] ||= {value:'', style:{}, setCustomValidity(m){this.error=m}}, querySelectorAll:()=>[]}
      try {
        $('#tile-maxPrice').value='150'
        $('#tile-colour').value='Ivory'
        pickSpec({dataset:{field:'size'},value:'600 × 1200'})
        const result = [$('#sampleRate').textContent,$('#sizeSample').style.width,$('#tile-size').error]
        $('#tile-size').value='0 x 300'
        previewSpec()
        return [...result,$('#sampleRate').hidden,!!$('#tile-size').error]
      } finally {delete globalThis.document}
    `)
    assert.deepEqual(preview, ['≈ ₹19.35 per sq ft','52px','',true,true])
  })
  await T('Tile form saves an addition and edits the same catalogue entry', async() => {
    const result = await client('admin', ad, `
      const fields = {}
      globalThis.document = {querySelector:k=>fields[k] ||= {value:'',style:{},isConnected:true,setCustomValidity(){}},querySelectorAll:()=>[]}
      globalThis.location = {hash:'#stock'}
      try {
        show = async()=>{}
        toast = (msg,ok)=>{if(!ok)throw Error(msg)}
        $('#dm').value='Preview test'
        for(const [key,value] of Object.entries({size:'600 × 1200',surface:'Matt',colour:'Grey',brand:'Example',endless:'yes',maxPrice:'190'})) $('#tile-'+key).value=value
        await newD()
        const added = (await api('GET','/designs')).find(x=>x.name==='Preview test')
        $('#tileChoose').value = added.no
        await fillTile(added.no)
        $('#tile-colour').value='Ivory'
        await newD()
        const edited = await api('GET','/stock/'+added.no)
        await api('DELETE','/designs/'+added.no)
        return [added.size,edited.colour,$('#saveTile').textContent]
      } finally {delete globalThis.document;delete globalThis.location}
    `)
    assert.deepEqual(result,['600 × 1200','Ivory','Save changes'])
  })

  await T('Only admins can change other roles, invalidating sessions and logging the change', async() => {
    const name = 'role-test', password = 'staff-test-231'
    const {id} = await post(ad, '/users', {name, password, role:'sales'})
    const path = '/users/' + id + '/role'
    const first = await login(name,password), second = await login(name,password)
    const change = {role:'admin', previousRole:'sales'}
    const self = (await call(ad,'GET','/users')).b.find(x => x.name === 'admin')
    assert.equal((await call(first,'POST',path,change)).s,403)
    assert.equal((await call(ad,'POST','/users/'+self.id+'/role',{role:'sales',previousRole:'admin'})).s,400)
    assert.equal((await call(ad,'POST',path,{...change,role:'owner'})).s,400)
    assert.equal((await call(ad,'POST','/users/99999999/role',change)).s,404)
    const page = await client('admin',ad,'return views.users()')
    assert(page.includes('editRole(this,'+id+')') && !page.includes('editRole(this,'+self.id+')'))
    assert.equal((await call(ad,'POST',path,change)).s,200)
    for (const token of [first,second]) assert.equal((await call(token,'GET','/users')).s,401)
    const elevated = await login(name,password)
    assert.equal((await call(elevated,'GET','/users')).s,200)
    assert.equal((await call(ad,'POST',path,{...change,role:'accounts'})).s,409)
    await post(ad,path,{previousRole:'admin',role:'godown'})
    assert.equal((await call(elevated,'GET','/users')).s,401)
    assert.equal((await call(await login(name,password),'GET','/users')).s,403)
    const logs = (await call(ad,'GET','/audit')).b.filter(x => x.action === 'Role changed' && x.ref === String(id))
    assert.equal(logs.length,2)
    assert(logs[0].detail.includes('admin to godown') && logs[0].uid === self.id)
  })
  await T('Transferring staff keeps existing carts editable without allowing new assignments', async() => {
    const name = 'transfer-test', password = 'staff-test-432'
    const {id} = await post(ad,'/users',{name,password,role:'sales'})
    const mobile = '9876543217'
    const {id: cid} = await post(sa,'/customers',{name:'Transfer test',mobile})
    const q = await post(await login(name,password),'/customers/'+cid+'/cart/add',{line:{no:'CT1',rate:100}})
    await post(ad,'/users/'+id+'/role',{previousRole:'sales',role:'accounts'})
    const body = {cid,mobile,owner:id,lines:[{no:'CT1',qty:2,rate:100}]}
    const saved = await post(ad,'/cart/autosave',{...body,replaces:q.id,revision:q.revision})
    assert.equal(saved.id,q.id)
    assert.equal((await call(ad,'POST','/inquiries',body)).s,400)
  })
  await T('Admin edits customer details without duplicates or stale overwrites', async () => {
    const {id} = await post(ad, '/customers', {name:'Before',mobile:'9123456798'})
    const url = '/customers/' + id
    const change = (token, mobile) => call(token,'POST',url+'/details',{oldName:'Before',oldMobile:'9123456798',name:'After',mobile})
    const html = await client('admin', ad, "ARG='"+id+"';return views.customers()")
    assert(html.includes('Edit customer details') && html.includes('id="customerEdit"') && !/Change customer|Deactivate/.test(html))
    assert.equal((await change(sa,'9123456799')).s,403)
    assert.equal((await change(ad,'9000000000')).s,409)
    assert.equal((await change(ad,'9123456799')).s,200)
    assert.equal((await change(ad,'9123456798')).s,409)
    const saved = (await call(ad,'GET',url)).b
    assert.equal(saved.name,'After')
    assert.equal(saved.mobile,'9123456799')
  })
  await T('User list admin-only; deactivation kills access', async() => {
    assert.equal((await call(sa, 'GET', '/users')).s, 403);
    const u = (await call(ad, 'GET', '/users')).b.find(x => x.name === 'sales');
    await call(ad, 'POST', `/users/${u.id}/active`, {active: false});
    assert.equal((await call(sa, 'GET', '/designs')).s, 401)
  });
  console.log(`\n${pass} passed, ${failed} failed`);
  server.close();
});
