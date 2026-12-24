import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {createRequire} from 'node:module'
import crypto from 'node:crypto'
import './build.mjs'
process.chdir('..')
// Exercise the generated routes against SQLite without a network or customer files.
const db = new DatabaseSync(':memory:')
const storage = {
  sql:{exec(query,...args){
    if (/^CREATE|^ALTER/i.test(query.trim())) return db.exec(query)
    const rows = db.prepare(query).all(...args)
    return {toArray:()=>rows,one:()=>rows[0]}
  }},
  transactionSync(fn){
    db.exec('BEGIN')
    try { const result=fn(); db.exec('COMMIT'); return result }
    catch(e){ db.exec('ROLLBACK'); throw e }
  }
}
const desktop=fs.readFileSync('server.js','utf8')
const fixture=desktop.slice(desktop.indexOf('server.installOrderFixtures ='))
const source=fs.readFileSync('cloud/worker.mjs','utf8').replace('  return (req,body)=>',fixture+'\n  return (req,body)=>')
const server={listen(_,fn){fn()},address(){return {port:1234}},close(){}}
const Shop=new Function('crypto','server','DurableObject',source.slice(source.indexOf('export class Shop')).replace('export class','class')+';return Shop')(crypto,server,class {constructor(ctx,env){this.ctx=ctx;this.env=env}})
const shop=new Shop({storage},{ADMIN_PW:'test-only-password',PEPPER:'x'.repeat(48)})
const fetch=(url,options)=>shop.fetch(new Request(url,options))
new Function('require','fetch','server',fs.readFileSync('test.js','utf8').replace(", server = require('./server')",''))(createRequire(new URL('../test.js',import.meta.url)),fetch,server)
