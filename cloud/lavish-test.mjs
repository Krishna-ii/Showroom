let stockScans = 0, labelScans = 0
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
      if (query.includes('tileType,no FROM designs d ORDER BY')) labelScans++
      if (query.includes('FROM designs d LEFT JOIN demand')) stockScans++
      if (/^CREATE|^ALTER/i.test(query.trim())) return db.exec(query)
      const rows = db.prepare(query).all(...args)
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

// Shared test sessions exercise the generated worker.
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
// Synthetic only. Run from the project root with node cloud/lavish-test.mjs
const id=n=>'tile_'+n.toString(16).padStart(32,'0')
const add=db.prepare("INSERT INTO designs(no,name,brand,size,surface,sale,dmg,qua,active) VALUES(?,?,?,?,?,?,?,?,?)")
function seed(n,{brand='Lavish',size='',surface='',sale=0,dmg=0,qua=0,active=1,no=id(n)}={}){
  add.run(no,'Sample '+n,brand,size,surface,sale,dmg,qua,active)
}
for(let n=1;n<=315;n++)seed(n,{surface:n%2?'Matt':''})
seed(316,{sale:1})
seed(317,{size:'600 x 600'})
seed(318,{brand:'Lavish Plus'})
seed(319,{brand:'lavish'})
seed(320,{no:'tile_'+randomUUID()})
seed(321,{active:0})
const preview='/operations/lavish-preview',hide='/operations/lavish-hide'
const first=await ok(admin,preview)
assert.deepEqual([first.matched,first.count],[316,315])
for(const token of staff.slice(1)){
  assert.equal((await request(token,preview)).status,403)
  assert.equal((await request(token,hide,first)).status,403)
}
assert.equal((await request(null,preview)).status,401)
seed(322,{dmg:2});seed(323,{qua:1})
let n=324
for(const table of ['ledger','items','receipts','inquiries','rates','returns']){
  seed(n);db.prepare('INSERT INTO '+table+'(no) VALUES(?)').run(id(n++))
}
seed(330);seed(331);seed(332)
db.prepare('INSERT INTO inquiry_details(inquiry,lines) VALUES(1,?)').run(JSON.stringify([{no:id(330)}]))
db.prepare('INSERT INTO invoices(lines) VALUES(?)').run(JSON.stringify([{no:id(331)}]))
db.prepare('INSERT INTO audit(ref) VALUES(?)').run(id(332))
const current=await ok(admin,preview)
assert.equal(current.count,315)
db.prepare('UPDATE designs SET sale=1 WHERE no=?').run(id(1))
db.prepare('UPDATE designs SET sale=0 WHERE no=?').run(id(316))
assert.equal((await request(admin,hide,current)).status,409)
assert.equal((await ok(admin,preview)).count,315)
db.prepare('UPDATE designs SET sale=1 WHERE no=?').run(id(316))
db.prepare('UPDATE designs SET sale=0 WHERE no=?').run(id(1))
seed(333)
assert.equal((await request(admin,hide,await ok(admin,preview))).status,409)
db.prepare('UPDATE designs SET active=0 WHERE no=?').run(id(333))
assert.equal((await ok(admin,'/designs')).some(d=>d.no===id(1)),true)
const labelsBefore = await ok(sales[0], '/tile-labels')
const before = await ok(reception[1], '/dashboard-version')
stockScans = labelScans = 0
db.exec("CREATE TRIGGER block_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'test audit rollback'); END")
assert.notEqual((await request(admin,hide,current)).status,200)
assert.equal((await ok(admin,preview)).count,315)
db.exec('DROP TRIGGER block_audit')
assert.equal((await ok(admin,hide,current)).hidden,315)
assert.equal((await ok(admin,preview)).count,0)
assert.equal((await request(admin,hide,current)).status,409)
assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE action='Design active=false'").get().n,315)
assert.equal(db.prepare("SELECT COUNT(*) n FROM designs").get().n,333)
const visible=await ok(sales[0],'/designs')
assert.notEqual((await ok(reception[1], '/dashboard-version')).revision, before.revision)
// Labels intentionally include inactive designs for historical documents.
assert.deepEqual(await ok(accounts[0], '/tile-labels'), labelsBefore)
assert.deepEqual([stockScans,labelScans],[1,1])
assert.equal(visible.length,16)
assert.equal(visible.find(d=>d.no===id(316)).physical,1)
assert(visible.some(d=>d.no===id(317)))
assert(!visible.some(d=>d.no===id(1)))
await ok(admin,'/designs/'+id(1)+'/active',{active:true})
assert((await ok(admin,'/designs')).some(d=>d.no===id(1)))
console.log('PASS guarded 315/316 hide, roles, history, stock, stale set, cap, audit rollback, refresh and reactivation')
db.close()
