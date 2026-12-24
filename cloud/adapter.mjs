import {sync,download} from './drive.mjs'
import {backup} from './backup.mjs'
import {DurableObject} from 'cloudflare:workers'
import crypto from 'node:crypto'
const page = /*PAGE*/
const mobile = /*MOBILE*/
export default {
  async scheduled(event,env) {
    if(!env.DRIVE_CONFIG && !env.BACKUPS) return
    await env.SHOP.get(env.SHOP.idFromName('main')).saveSnapshot()
  },
  fetch(request,env) {
    const url = new URL(request.url)
    if (request.method === 'GET' && Object.hasOwn(mobile, url.pathname)) {
      const [type, body] = mobile[url.pathname]
      const data = type === 'image/png' ? Uint8Array.from(atob(body), c => c.charCodeAt(0)) : body
      return new Response(data, {headers: {'Content-Type': type, 'Cache-Control': 'no-cache'}})
    }
    if (request.method === 'GET' && ['/', '/index.html'].includes(url.pathname))
      return new Response(page,{headers:{'Content-Type':'text/html; charset=utf-8','X-Frame-Options':'DENY','Cache-Control':'no-cache'}})
    return env.SHOP.get(env.SHOP.idFromName('main')).fetch(request)
  }
}

export class Shop extends DurableObject {
  async saveSnapshot(manual=false){
    if (!this.pendingBackup) {
      this.pendingBackup = (this.env.DRIVE_CONFIG ? this.saveDrive(manual) : backup(this.ctx.storage,this.env.BACKUPS))
        .finally(()=>{ this.pendingBackup = null })
    }
    return this.pendingBackup
  }
  async saveDrive(manual){
    const storage=this.ctx.storage
    const sql=storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS bk_head(id INTEGER PRIMARY KEY,k TEXT,ts INTEGER,h TEXT)')
    sql.exec('CREATE TABLE IF NOT EXISTS bk_status(id INTEGER PRIMARY KEY,value TEXT)')
    const save=value=>sql.exec('INSERT OR REPLACE INTO bk_status VALUES(1,?)',JSON.stringify(value))
    try{
      save(await sync(storage,JSON.parse(this.env.DRIVE_CONFIG),manual))
    }catch{
      save({...driveStatus(storage,this.env),failed:true})
      throw Error('Drive backup failed')
    }
  }
  constructor(ctx,env) {
    super(ctx,env)
    if (!env.PEPPER || env.PEPPER.length < 32) throw Error('Missing cloud secret')
    this.handle = createHandler(ctx.storage,env)
  }
  async fetch(request) {
    const url = new URL(request.url)
    const body = await request.text()
    if (body.length > 1e6) return new Response('Too large',{status:413})
    if(url.pathname==='/operations/drive' || url.pathname==='/operations/download'){
      if(request.method!=='POST') return new Response(null,{status:405})
      const auth=await this.handle({url:'/operations',method:'GET',headers:Object.fromEntries(request.headers)},'')
      if(!auth.ok) return auth
      if(!this.env.DRIVE_CONFIG) return Response.json({error:'Connect Google Drive first.'},{status:409})
      try{
        if(url.pathname.endsWith('/download')) return Response.json(await download(this.ctx.storage,JSON.parse(this.env.DRIVE_CONFIG).secret),{headers:{'Cache-Control':'no-store'}})
        await this.saveSnapshot(true)
        return Response.json({ok:true})
      }catch{return Response.json({error:'Backup failed. Check Drive access and available storage.'},{status:502})}
    }
    return this.handle({url:url.pathname+url.search,method:request.method,headers:Object.fromEntries(request.headers)},body)
  }
}

function driveStatus(storage,env){
  if(!env.DRIVE_CONFIG) return {local:false,connected:false}
  const sql=storage.sql
  const value=sql.exec("SELECT 1 FROM sqlite_schema WHERE name='bk_status'").toArray().length ?
    sql.exec('SELECT value FROM bk_status WHERE id=1').toArray()[0]?.value:null
  const state=JSON.parse(value||'{}')
  return {...state,local:false,connected:true,stale:!state.checked||Date.now()-state.checked>7200000}
}

function createHandler(storage,env) {
  const localSnapshots = false
  const sql = storage.sql
  const db = {
    exec: statement => sql.exec(statement),
    prepare(statement) {
      const query = args => sql.exec(statement,...args.map(x=>typeof x==='boolean'?Number(x):x))
      return {
        all: (...args)=>query(args).toArray(),
        get: (...args)=>query(args).toArray()[0],
        run(...args) {
          query(args).toArray()
          return sql.exec('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid').one()
        }
      }
    }
  }
  // Cloud accounts are separate from desktop accounts. Keep the pepper outside SQLite.
  function hash(password,salt=crypto.randomBytes(16).toString('hex')) {
    const key = crypto.createHmac('sha256',env.PEPPER).update(password).digest()
    return salt+':'+crypto.pbkdf2Sync(key,salt,100000,32,'sha256').toString('hex')
  }
  const check = (p,h)=>crypto.timingSafeEqual(Buffer.from(hash(p,h.split(':')[0])),Buffer.from(h))
  /*CORE*/
  return (req,body)=>new Promise(resolve=>{
    let status,headers
    const res = {
      writeHead(code,values){ status=code; headers=values },
      end(value){ resolve(new Response(value,{status,headers})) },
      on(){} // Pending stock watches expire on the route's timer.
    }
    /*ROUTES*/
  })
}
