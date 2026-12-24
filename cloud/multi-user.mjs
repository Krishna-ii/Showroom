let stockScans = 0, labelScans = 0, selects = 0, listRows = 0
// Run with npm run test:multi. No HTTP listener, live credentials or persistent database.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import './build.mjs'

import {registerHooks} from 'node:module'
registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers') return {shortCircuit:true,url:'data:text/javascript,export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env}}'}
  return next(specifier,context)
}})
// Import after the build, so this exercises the current application without legacy fixture routes.
const { default: worker, Shop } = await import('./worker.mjs')
const db = new DatabaseSync(':memory:')
const storage = {
  sql: {
    exec(query, ...args) {
      if (query.includes('FROM designs d LEFT JOIN demand')) stockScans++
      if (/^CREATE|^ALTER/i.test(query.trim())) return db.exec(query)
      const rows = db.prepare(query).all(...args)
      const labels = query.includes('tileType,no FROM designs d ORDER BY')
      if (labels) labelScans++
      if (/^\s*(SELECT|WITH)\b/i.test(query)) selects++
      if (labels || query.includes('FROM designs d LEFT JOIN demand')) listRows += rows.length
      return { toArray: () => rows, one: () => rows[0] }
    }
  },
  transactionSync(action) {
    db.exec('BEGIN')
    try {
      const result = action()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
const env = { ADMIN_PW: randomUUID(), PEPPER: randomUUID() }
const shop = new Shop({ storage }, env)
env.SHOP = {
  idFromName: name => name,
  get(name) {
    assert.equal(name, 'main')
    return shop
  }
}

let requests = 0
async function request(token, path, body, key) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  if (key) headers['Idempotency-Key'] = key
  const req = new Request('https://test.invalid' + path, {
    method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body)
  })
  requests++
  const res = await worker.fetch(req, env)
  return { status: res.status, data: await res.json() }
}

async function ok(...args) {
  const { status, data } = await request(...args)
  assert.equal(status, 200, args[1] + ' returned ' + status + ': ' + data.error)
  return data
}

// Both users act on the same starting state. Either may win, but never both.
async function compete(attempts, reason) {
  const results = await Promise.all(attempts)
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409], JSON.stringify(results))
  const index = results.findIndex(r => r.status === 200)
  assert.match(results[1 - index].data.error, reason)
  return { index, ...results[index].data }
}

const login = async (name, password) => (await ok(null, '/login', { name, password })).token
const admin = await login('admin', env.ADMIN_PW)
async function pair(role) {
  return Promise.all([1, 2].map(async n => {
    const name = role + n, password = randomUUID()
    await ok(admin, '/users', { name, password, role })
    return login(name, password)
  }))
}
const [sales, reception, godown, accounts] = await Promise.all(
  ['sales', 'reception', 'godown', 'accounts'].map(pair)
)
const staff = [admin, ...sales, ...reception, ...godown, ...accounts]
assert.equal(new Set(staff).size, 9)
for (const token of staff) assert.ok(token)
const forbidden = await Promise.all([
  request(sales[0], '/users'), request(reception[0], '/invoices', {}),
  request(godown[0], '/dispatches', {}), request(accounts[0], '/purchases', {})
])
assert.deepEqual(forbidden.map(r => r.status), [403, 403, 403, 403])
console.log('PASS 9 separate sessions and 4 forbidden cross-role actions')

async function cart(token, n, no) {
  const mobile = String(9000000000 + n)
  const { id: cid } = await ok(token, '/customers', { name: 'Buyer ' + n, mobile })
  const base = '/customers/' + cid
  const q = await ok(token, base + '/cart/add', { line: { no, rate: 100 } })
  const body = { cid, mobile, replaces: q.id, owner: q.owner, revision: q.revision,
    lines: [{ no, qty: 5, rate: 100 }] }
  return { base, body, cid }
}

async function checkStock(no, physical, reserved) {
  const views = await Promise.all(staff.map(token => ok(token, '/stock/' + no)))
  for (const s of views) {
    assert.deepEqual([s.physical, s.reserved, s.available], [physical, reserved, physical - reserved])
  }
}

// Optional serial replay with a stock viewer and a label reader between writes.
// Run the same script against the parent server with --baseline for comparison.
let probing = false, lastBuyer
async function view(no, available, stockChanged, labelsChanged = false) {
  if (!probing) return
  const s = stockScans, l = labelScans
  const list = await ok(reception[1], '/designs')
  const labels = await ok(godown[1], '/tile-labels')
  assert.equal(list.find(d => d.no === no).available, available)
  assert.equal(labels.find(d => d.no === no).name, 'Design ' + no.slice(5))
  if (!process.argv.includes('--baseline')) {
    assert.equal(stockScans - s, Number(stockChanged), 'stock refresh ' + no)
    assert.equal(labelScans - l, Number(labelsChanged), 'label refresh ' + no)
  }
}

async function sale(n) {
  const no = 'TILE-' + n
  // Reverse the submission order on alternate designs, without changing the shared sessions.
  const sequence = pair => n % 2 ? pair : [...pair].reverse()
  const sellers = sequence(sales), cashiers = sequence(accounts)
  await ok(admin, '/designs', { no, name: 'Design ' + n, brand: 'Test', colour: 'Ivory',
    surface: 'Matt', size: '600x600', endless: 'no', maxPrice: 120 })
  await view(no, 0, true, true)
  await ok(admin, '/purchases', { no, qty: 5 })
  await view(no, 5, true)
  const carts = await Promise.all(sellers.map((token, i) => cart(token, 2 * n + i, no)))
  // Sales and reception both opened the same cart before either saved it.
  const edit = carts[0].body
  const saved = await compete(sequence([sellers[0], reception[0]]).map((t, i) =>
    request(t, '/cart/autosave', { ...edit, lines: [{ no, rate: 100, qty: 5 + i }] })), /refresh|revision|changed/i)
  assert.equal(saved.revision, edit.revision + 1)
  assert.equal((await ok(admin, '/inquiries/' + edit.replaces)).lines[0].qty, 5 + saved.index)
  edit.revision = saved.revision
  await view(no, 5, false)
  const winner = await compete(carts.map(({ base, body }, i) =>
    request(sellers[i], base + '/checkout', body)), /short by 5/)
  const { base, cid } = carts[winner.index]
  await view(no, 0, true)
  if (probing) lastBuyer = cid
  await checkStock(no, 5, 5)
  const order = await ok(reception[0], '/orders/' + winner.id)
  const form = { customerId: cid, lines: [{ itemId: order.items[0].id, qty: 5 }] }
  const slip = await compete(sequence(reception).map(t => request(t, '/dispatches', form)), /unassigned/)
  await compete(sequence(godown).map(t => request(t, '/dispatches/' + slip.id + '/release',
    { driver: 'Driver', vehicle: 'TEST' })), /already released/)
  await checkStock(no, 0, 0)
  await view(no, 0, true)
  const bill = await compete(cashiers.map(t => request(t, '/invoices',
    { cid, expectedQty: 5, expectedTotal: 500 })), /Nothing to bill/)
  assert.equal(bill.total, 500)
  await view(no, 0, false)
  const previous = probing && await ok(reception[1], '/dashboard-version')
  const path = base + '/settle'
  const payment = { amount: 500, expectedDue: 500, mode: 'Cash' }
  const keys = accounts.map(() => randomUUID())
  const paid = await compete(cashiers.map((t, i) => request(t, path, payment, keys[i])), /balance changed/)
  if (probing) assert.notEqual((await ok(reception[1], '/dashboard-version')).revision, previous.revision)
  await view(no, 0, false)
  const retry = await ok(cashiers[paid.index], path, payment, keys[paid.index])
  assert.equal(retry.receiptId, paid.receiptId)
  assert.ok(paid.receiptId)
  const invoices = await ok(accounts[1], base + '/invoices')
  assert.deepEqual(invoices.map(v => [v.id, v.paid]), [[bill.id, 500]])
  const payments = await ok(accounts[0], base + '/payments')
  assert.deepEqual(payments.map(p => p.amount), [500])
}

// Overlap independent customer workflows as well as competing writes within each one.
const rounds = 20
await Promise.all(Array.from({ length: rounds }, (_, i) => sale(i + 1)))
const ops = await ok(admin, '/operations')
assert.deepEqual([ops.stockIssues, ops.slips, ops.bills], [[], [], []])
const bills = await ok(admin, '/invoices')
assert.equal(bills.length, rounds)
assert.equal(bills.reduce((sum, v) => sum + v.paid, 0), rounds * 500)
assert.equal((await ok(admin, '/dispatches')).length, rounds)
assert.equal((await ok(admin, '/orders')).length, rounds)
console.log('PASS', rounds, 'sales with competing cart edits, stock reservations, slips, releases, invoices and payments')
console.log('PASS payment retries and all stock, slip and billing checks')

// Stock screens long-poll for a signal, then re-read the list. Do not count a 15s timeout as a signal.
const viewers = staff.slice(1)
const before = await ok(sales[0], '/dashboard-version')
const watching = Promise.all(viewers.map(token => ok(token, '/stock/watch')))
await new Promise(resolve => setImmediate(resolve))
const started = performance.now()
await ok(admin, '/purchases', { no: 'TILE-1', qty: 7 })
const events = await watching
const after = await ok(reception[0], '/dashboard-version')
assert.notEqual(after.revision, before.revision)
assert.ok(performance.now() - started < 10000, 'Stock watches timed out')
assert.ok(events.every(event => event.refresh))
stockScans = 0
const lists = await Promise.all(viewers.map(token => ok(token, '/designs')))
assert.equal(stockScans, 1, 'All staff should share one stock scan')
for (const list of lists) assert.equal(list.find(d => d.no === 'TILE-1').available, 7)
console.log('PASS 8 staff sessions received refresh signals and read the updated stock')
if (process.argv.includes('--probe')) {
  for (let i = 0; i < 500; i++)
    db.prepare('INSERT INTO designs(no,name) VALUES(?,?)').run('EXTRA-' + i, 'Sample ' + i)
  probing = true
  const start = requests
  stockScans = labelScans = selects = listRows = 0
  for (let i = 21; i <= 40; i++) await sale(i)
  console.log({requests: requests - start, selects, stockScans, labelScans, listRows})
  // Outside the scan comparison, check allocation and release on warm caches.
  const no = 'TILE-40'
  const buyer = await cart(sales[1], 1000, no)
  const order = await ok(sales[1], buyer.base + '/checkout', {...buyer.body, backorder: true})
  const check = async (available, backordered, reserved) => {
    await view(no, available, true)
    const row = (await ok(admin, '/designs')).find(d => d.no === no)
    assert.deepEqual([row.backordered, row.reserved], [backordered, reserved])
  }
  await check(0, 5, 0)
  await ok(admin, '/purchases', {no, qty: 3})
  await check(0, 2, 3)
  await ok(admin, '/orders/' + order.id + '/cancel', {})
  await check(3, 0, 0)
  await ok(admin, '/returns', {cid: lastBuyer, no, saleable: 1, reason: 'Test'})
  await check(4, 0, 0)
  console.log('PASS backorder, allocation, cancellation and return on warm caches')
}
await ok(sales[0], '/logout', {})
assert.equal((await request(sales[0], '/designs')).status, 401)
await ok(sales[1], '/designs')
console.log('PASS logout isolation;', requests, 'requests in total')
db.close()
