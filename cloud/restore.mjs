import {DatabaseSync} from 'node:sqlite'
import {readFileSync,openSync,closeSync,unlinkSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {createDecipheriv,createHash} from 'node:crypto'
import {join,basename} from 'node:path'
import {pathToFileURL} from 'node:url'

export function restore(dir,key,out,keyFile){
  const secret=keyFile?Buffer.from(readFileSync(keyFile,'utf8').trim(),'base64url'):null
  if(key.endsWith('.enc')&&!secret) throw Error('Provide the recovery key file as the fourth argument')
  const seen=new Set()
  const chain=[]
  while(key){
    const file=basename(key).replace(/\.enc$/,'')
    if(seen.has(file)) throw Error('Circular backup chain')
    seen.add(file)
    let body
    if(secret){
      const name=file+'.enc'
      const raw=readFileSync(join(dir,name))
      const cipher=createDecipheriv('aes-256-gcm',secret,raw.subarray(0,12))
      cipher.setAAD(Buffer.from(name))
      cipher.setAuthTag(raw.subarray(-16))
      body=gunzipSync(Buffer.concat([cipher.update(raw.subarray(12,-16)),cipher.final()])).toString()
    }else body=readFileSync(join(dir,file),'utf8')
    if(!file.endsWith('-'+createHash('sha256').update(body).digest('hex')+'.json')) throw Error('Damaged backup')
    const batch=JSON.parse(body)
    chain.unshift(batch)
    key=batch.previous
  }
  closeSync(openSync(out,'wx',0o600))
  let db, committed=false
  try{
    db=new DatabaseSync(out)
    db.exec('PRAGMA foreign_keys=OFF; BEGIN')
    const schema=chain[0].schema
    for(const item of schema) if(item.type==='table') db.exec(item.sql)
    for(const batch of chain){
      for(const [name,{removed,rows}] of Object.entries(batch.data)){
        const table='"'+name.replaceAll('"','""')+'"'
        const del=db.prepare('DELETE FROM '+table+' WHERE rowid=?')
        for(const id of removed) del.run(id)
        if(!rows.length) continue
        const put=db.prepare('INSERT OR REPLACE INTO '+table+' (rowid,'+Object.keys(rows[0]).slice(1).map(k=>'"'+k.replaceAll('"','""')+'"').join(',')+') VALUES ('+Object.keys(rows[0]).map(()=>'?').join(',')+')')
        for(const row of rows) put.run(...Object.values(row))
      }
    }
    for(const item of schema) if(item.type!=='table') db.exec(item.sql)
    if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get()) throw Error('Restore validation failed')
    db.exec('COMMIT')
    committed=true
  } finally {
    db?.close()
    if(!committed) unlinkSync(out)
  }
}
if(pathToFileURL(process.argv[1]).href===import.meta.url) restore(...process.argv.slice(2))
