// Seed an isolated demo using the same validation and transactions as the UI.
const fs = require('node:fs'), path = require('node:path')
const folder = path.join(__dirname, 'demo-data')
fs.mkdirSync(folder, {recursive: true})
const target = path.join(folder, 'demo.db')
if (fs.existsSync(target)) throw Error('Demo already exists. Use Demo.cmd to open it.')
const dir = fs.mkdtempSync(path.join(folder, 'demo.db-stage-'))
process.env.DB = path.join(dir, 'source.db')
process.env.ADMIN_PW = 'ShowroomDemo29'
const server = require('./server')
server.installOrderFixtures()
let token

async function request(route, data) {
  const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
    method: data ? 'POST' : 'GET',
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
    body: JSON.stringify(data)
  })
  const result = await response.json()
  if (!response.ok) throw Error(route + ' ' + result.error)
  return result
}

async function seed() {
  token = (await request('/login', {name: 'admin', password: process.env.ADMIN_PW})).token
  const codes = []
  for (const [b, brand] of ['Atlas', 'Terra', 'Meridian', 'Solara'].entries()) {
    for (const [s, size] of ['600x600', '600x1200', '300x600', '800x800', '300x300', '1200x1800'].entries()) {
      for (const [f, surface] of ['Matt', 'Glossy', 'Satin'].entries()) {
        for (const [t, style] of ['Carrara White', 'Dune Beige', 'Slate Grey', 'Onyx Black', 'Travertine Ivory'].entries()) {
          const no = brand.slice(0, 2).toUpperCase() + '-' + (1000 + s * 100 + f * 10 + t)
          const i = codes.push(no)
          await request('/designs', {
            no,
            name: style,
            maxPrice: Math.max([145, 260, 95, 225, 65, 690][s] + b * 10 + f * 8 + t * 5, i <= 16 ? 110 + 15 * (i - 1) : 0),
            brand,
            size,
            surface,
            colour: style.split(' ')[1],
            tileType: s === 2 ? 'Wall' : 'Floor'
          })
          if (i % 19) await request('/purchases', {no, qty: i % 13 ? 60 + i * 37 % 260 : 8, damaged: i % 4, supplier: brand + ' Demo Supplies'})
        }
      }
    }
  }
  const admin = token, staff = {}
  for (const [role, names] of Object.entries({
    reception: ['sneha', 'arjun'],
    sales: ['priya', 'rohan'],
    godown: ['imran', 'vikas'],
    accounts: ['kavya', 'nisha']
  })) {
    staff[role] = []
    for (const name of names) {
      const login = {name: 'demo.' + name, password: process.env.ADMIN_PW}
      await request('/users', {...login, role})
      staff[role].push((await request('/login', login)).token)
    }
  }
  const names = ['Asha Rao', 'Kiran Shah', 'Lakeview Homes', 'Sana Ali', 'Arun Das', 'Meera Nair', 'Vista Interiors', 'Dev Jain', 'Orchid Builders', 'Neha Patel', 'Ravi Roy', 'Anaya Sen', 'Hilltop Villas', 'Maya Singh', 'Amit Kumar', 'Nila Iyer']
  for (const [i, name] of names.entries()) {
    const mobile = String(9000000000 + i)
    token = staff.reception[i % 2]
    const {id: cid} = await request('/customers', {name: 'Demo ' + name, mobile})
    const no = codes[i], rate = 85 + 15 * i, qty = 16 + i
    token = staff.sales[i % 2]
    if (i >= 13) {
      const followup = new Date(Date.now() + 19800000 + (i - 14)*86400000).toISOString().slice(0, 10)
      await request('/inquiries', {
        mobile,
        lines: [{no, rate, qty}, {no: codes[i + 20], rate: 125.5, qty: 8}],
        followup,
        note: 'Demo project quote'
      })
      continue
    }
    const order = await request('/orders', {cid, items: [{no, rate, qty}], confirm: i !== 11, backorder: true})
    if (i >= 9) continue
    const item = (await request('/orders/' + order.id)).items[0]
    token = staff.reception[i % 2]
    const slip = await request('/dispatches', {customerId: cid, lines: [{itemId: item.id, qty: i === 6 ? 8 : qty}]})
    if (i === 8) continue
    const route = '/dispatches/' + slip.id
    token = staff.godown[i % 2]
    await request(route + '/loading', {vehicle: 'DEMO' + i, driver: 'Demo driver ' + (i + 1), freight: 350 + i * 50})
    if (i === 7) continue
    await request(route + '/confirm', {})
    if (i === 6) continue
    token = staff.accounts[i % 2]
    const bill = await request('/invoices', {cid})
    if (i < 4) await request('/invoices/' + bill.id + '/pay', {amount: i === 0 ? bill.total : 500, mode: i % 2 ? 'UPI' : 'Cash', reference: 'DEMO-' + bill.id})
  }
  token = admin
  const checks = await request('/operations')
  if (checks.stockIssues.length || checks.slips.length || checks.bills.length) throw Error('Demo reconciliation failed')
  console.log(await request('/dashboard'))
  require('./backup').snapshot(target)
}
server.listen(0, '127.0.0.1', () => seed().catch (e => {
  console.error(e);
  process.exitCode = 1
}).finally (() => server.close()))
