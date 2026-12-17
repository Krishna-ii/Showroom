import crypto from 'node:crypto'
const page = /*PAGE*/
const mobile = /*MOBILE*/
export default {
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

export class Shop {
  constructor(ctx,env) {
    if (!env.PEPPER || env.PEPPER.length < 32) throw Error('Missing cloud secret')
    this.handle = createHandler(ctx.storage,env)
  }
  async fetch(request) {
    const url = new URL(request.url)
    const body = await request.text()
    if (body.length > 1e6) return new Response('Too large',{status:413})
    return this.handle({url:url.pathname+url.search,method:request.method,headers:Object.fromEntries(request.headers)},body)
  }
}

function createHandler(storage,env) {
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
