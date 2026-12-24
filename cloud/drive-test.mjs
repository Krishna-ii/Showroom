import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomBytes,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {sync,download,expired} from './drive.mjs'
import {restore} from './restore.mjs'

const dir=mkdtempSync(join(tmpdir(),'shop-drive-'))
const config={secret:randomBytes(32).toString('base64url'),folder:'demo'}
const key=join(dir,'key')
writeFileSync(key,config.secret)
const db=new DatabaseSync(':memory:')
db.exec("CREATE TABLE sales(id INTEGER PRIMARY KEY,n INTEGER);INSERT INTO sales VALUES(1,10);CREATE TABLE sessions(token TEXT);INSERT INTO sessions VALUES('test')")
const store={sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows}}},transactionSync(fn){db.exec('BEGIN');const result=fn();db.exec('COMMIT');return result}}
db.exec('CREATE TABLE bk_head(id INTEGER PRIMARY KEY,k TEXT,ts INTEGER,h TEXT)')
const files=[]
let offline=false
globalThis.fetch=async(url,init)=>{
  if(url.includes('oauth2')) return Response.json({access_token:'mock'})
  if(!url.includes('/upload/')) return Response.json({files})
  if(offline) return new Response(null,{status:503})
  const boundary=init.headers['Content-Type'].split('boundary=')[1]
  const parts=init.body.toString('latin1').split('--'+boundary)
  const meta=JSON.parse(parts[1].split('\r\n\r\n')[1])
  const data=Buffer.from(parts[2].slice(parts[2].indexOf('\r\n\r\n')+4,-2),'latin1')
  writeFileSync(join(dir,meta.name),data)
  const id=String(files.length)
  files.push({...meta,id,size:data.length})
  return Response.json({id,md5Checksum:createHash('md5').update(data).digest('hex')})
}
await sync(store,config)
db.exec('UPDATE sales SET n=22')
offline=true
await assert.rejects(sync(store,config))
offline=false
await sync(store,config)
assert.equal(files.length,2)
assert.ok(files[1].appProperties.prev)
await sync(store,config)
assert.equal(files.length,2)
function verify(name,out){
  restore(dir,name,join(dir,out),key)
  const copy=new DatabaseSync(join(dir,out))
  assert.equal(copy.prepare('SELECT n FROM sales').get().n,22)
  assert.equal(copy.prepare('SELECT count(*) n FROM sessions').get().n,0)
  copy.close()
}
verify(files[1].name,'chain.db')
const snapshot=await download(store,config.secret)
const path=join(dir,snapshot.name)
writeFileSync(path,Buffer.from(snapshot.content,'base64'))
verify(snapshot.name,'single.db')
const corrupted=readFileSync(path)
corrupted[15]^=1
writeFileSync(path,corrupted)
assert.throws(()=>verify(snapshot.name,'tampered.db'))
const now=Date.now()
const old=Array.from({length:400},(_,i)=>({name:String(i),ts:now-i*86400000}))
old[0].previous='399'
const removed=expired(old,now)
assert(removed.length>300&&!removed.some(f=>f.name==='399'||Number(f.name)<30))
console.log('PASS simulated Drive upload, failed retry, incremental and full restore, session exclusion, tamper rejection and retention')
