import {backup} from './backup.mjs'
import {createHash,randomUUID} from 'node:crypto'

const api='https://www.googleapis.com/drive/v3/files'
const day=86400000

export async function seal(name,body,secret){
  const key=await crypto.subtle.importKey('raw',Buffer.from(secret,'base64url'),'AES-GCM',false,['encrypt'])
  const iv=crypto.getRandomValues(new Uint8Array(12))
  const stream=new Response(body).body.pipeThrough(new CompressionStream('gzip'))
  const data=await new Response(stream).arrayBuffer()
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:Buffer.from(name)},key,data)
  return Buffer.concat([Buffer.from(iv),Buffer.from(encrypted)])
}

export async function download(storage,secret){
  let result
  await backup(storage,{async put(key,body){
    const name=key.slice(9)+'.enc'
    result={name,content:(await seal(name,body,secret)).toString('base64')}
    return true
  }},Date.now(),{full:true,exportOnly:true})
  return result
}

// Keep every dependency of each selected hourly, daily and monthly point.
export function expired(files,now){
  const keep=new Set(), days=new Set(), months=new Set()
  const byName=new Map(files.map(f=>[f.name,f]))
  for(const f of [...files].sort((a,b)=>b.ts-a.ts)){
    const date=new Date(f.ts+19800000).toISOString()
    const d=date.slice(0,10),m=date.slice(0,7)
    if(now-f.ts<2*day || (now-f.ts<30*day && !days.has(d)) || (months.size<12 && !months.has(m))){
      for(let p=f;p&&!keep.has(p.name);){
        keep.add(p.name)
        if(!p.previous) break
        p=byName.get(p.previous)
        if(!p) throw Error('Incomplete chain')
      }
    }
    days.add(d)
    months.add(m)
  }
  return files.filter(f=>!keep.has(f.name)&&now-f.ts>2*day)
}

export async function sync(storage,config,manual=false){
  const {client_id,client_secret,refresh_token,folder,secret}=config
  const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',
    body:new URLSearchParams({client_id,client_secret,refresh_token,grant_type:'refresh_token'})})
  const {access_token}=await response.json()
  if(!access_token) throw Error('Reconnect Drive')
  async function request(url,init={}){
    const res=await fetch(url,{...init,headers:{...init.headers,Authorization:'Bearer '+access_token}})
    if(!res.ok) throw Error('Drive '+res.status)
    return res.json()
  }
  const files=[]
  let pageToken
  do {
    const query=new URLSearchParams({q:"'"+folder+"' in parents and trashed=false",pageSize:'1000',
      fields:'nextPageToken,files(id,name,size,appProperties)',...(pageToken?{pageToken}:{})})
    const page=await request(api+'?'+query)
    for(const f of page.files){
      if(f.appProperties?.shop!==folder || !/^\d{13}-[a-f0-9-]+\.json\.enc$/.test(f.name)) continue
      files.push({...f,ts:Number(f.name.slice(0,13)),previous:f.appProperties.prev?f.appProperties.prev+'.json.enc':''})
    }
    pageToken=page.nextPageToken
  }while(pageToken)
  const now=Date.now()
  const head=storage.sql.exec('SELECT k FROM bk_head WHERE id=1').toArray()[0]
  const names=new Map(files.map(f=>[f.name,f]))
  let chain=head?.k.slice(9)+'.enc',full=manual||!head
  const seen=new Set()
  while(!full&&chain){
    if(!names.has(chain)||seen.has(chain)){full=true;break}
    seen.add(chain)
    chain=names.get(chain).previous
  }
  await backup(storage,{async put(key,body,batch){
    const name=key.slice(9)+'.enc', previous=batch.previous?batch.previous.slice(9)+'.enc':''
    const bytes=await seal(name,body,secret)
    const boundary=randomUUID()
    const meta=JSON.stringify({name,parents:[folder],appProperties:{shop:folder,prev:previous.slice(0,-9)}})
    const payload=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Type: application/json\r\n\r\n'+meta+'\r\n--'+boundary+'\r\nContent-Type: application/octet-stream\r\n\r\n'),bytes,Buffer.from('\r\n--'+boundary+'--\r\n')])
    const saved=await request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,md5Checksum',{
      method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body:payload})
    if(!saved.id||saved.md5Checksum!==createHash('md5').update(bytes).digest('hex')) throw Error('Checksum failed')
    files.push({name,id:saved.id,previous,ts:now,size:bytes.length})
    return true
  }},now,{full,sunday:true})
  const gone=new Set()
  for(const f of expired(files,now).slice(0,15)){
    await request(api+'/'+f.id,{method:'PATCH',headers:{'Content-Type':'application/json'},body:'{"trashed":true}'})
    gone.add(f.id)
  }
  const kept=files.filter(f=>!gone.has(f.id)).sort((a,b)=>b.ts-a.ts)
  return {checked:now,bytes:kept.reduce((n,f)=>n+Number(f.size),0),
    history:kept.slice(0,12).map(f=>({time:f.ts,full:!f.previous}))}
}
