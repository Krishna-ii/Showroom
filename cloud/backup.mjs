import {createHash,randomUUID} from 'node:crypto'
const digest = value => createHash('sha256').update(value).digest('hex')
const quote = name => '"' + name.replaceAll('"','""') + '"'

// Install tracking and capture a consistent batch before yielding to network I/O.
export async function backup(storage,bucket,now=Date.now(),options={}){
  const sql = storage.sql
  const read = (q,...args)=>sql.exec(q,...args).toArray()
  const {batch,cut} = storage.transactionSync(()=>{
    sql.exec('CREATE TABLE IF NOT EXISTS bk_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,t TEXT,r INTEGER)')
    sql.exec('CREATE TABLE IF NOT EXISTS bk_head(id INTEGER PRIMARY KEY,k TEXT,ts INTEGER,h TEXT)')
    const schema = read("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'bk_*' ORDER BY name")
    const h = digest(JSON.stringify(schema))
    const head = read('SELECT * FROM bk_head WHERE id=1')[0]
    const full = options.full || !head || head.h!==h || now-head.ts>=604800000 ||
      (options.sunday && Math.floor((now+19800000+345600000)/604800000)!==Math.floor((head.ts+19800000+345600000)/604800000))
    const cut = read('SELECT max(seq) n FROM bk_changes')[0].n
    if(!full && !cut) return {}
    const data = {}
    for(const {name} of schema.filter(x=>x.type==='table' && x.name!=='sessions')){
      const table = quote(name)
      if(full && !options.exportOnly) for(const op of ['INSERT','UPDATE','DELETE']){
        const record = ref=>"INSERT INTO bk_changes(t,r) VALUES('"+name.replaceAll("'","''")+"',"+ref+".rowid);"
        sql.exec('CREATE TRIGGER IF NOT EXISTS '+quote('bk_'+op+name)+' AFTER '+op+' ON '+table+' BEGIN '+(op==='INSERT'?'':record('OLD'))+(op==='DELETE'?'':record('NEW'))+' END')
      }
      const ids = 'SELECT DISTINCT r FROM bk_changes WHERE t=?'
      const removed = full?[]:read('SELECT r FROM ('+ids+') AS dirty WHERE NOT EXISTS (SELECT 1 FROM '+table+' WHERE rowid=dirty.r)',name).map(x=>x.r)
      const rows = full?read('SELECT rowid AS __rid,* FROM '+table):read('SELECT rowid AS __rid,* FROM '+table+' WHERE rowid IN ('+ids+')',name)
      if(full || rows.length || removed.length) data[name]={removed,rows}
    }
    return {cut,batch:{now,h,base:full?now:head.ts,previous:full?null:head.k,schema:full?schema:undefined,data}}
  })
  if(!batch) return
  const body=JSON.stringify(batch)
  const key='showroom/'+now+'-'+randomUUID()+'-'+digest(body)+'.json'
  if(!await bucket.put(key,body,batch)) throw Error('Backup write failed')
  if(options.exportOnly) return key
  storage.transactionSync(()=>{
    sql.exec('INSERT INTO bk_head VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET k=excluded.k,ts=excluded.ts,h=excluded.h',key,batch.base,batch.h)
    if(cut) sql.exec('DELETE FROM bk_changes WHERE seq<=?',cut)
  })
  return key
}
