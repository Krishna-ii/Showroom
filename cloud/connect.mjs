import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {randomBytes,createHash} from 'node:crypto'
import {spawn,execFile} from 'node:child_process'
import {createInterface} from 'node:readline/promises'

process.chdir(import.meta.dirname)
const {name}=JSON.parse(readFileSync('wrangler.jsonc','utf8'))
if(!name || name!==process.env.SHOWROOM_WORKER) throw Error('Unexpected deployment target')
const dir=join(process.env.LOCALAPPDATA,'ShowroomCloud')
mkdirSync(dir,{recursive:true})
const keyFile=join(dir,name+'.recovery-key')
const rl=createInterface({input:process.stdin,output:process.stdout})
console.log('Use a Google Desktop OAuth client with Drive API enabled. See DRIVE.md.')
const file=(await rl.question('Drag your Google client JSON here and press Enter: ')).trim().replace(/^"|"$/g,'')
const {client_id,client_secret}=JSON.parse(readFileSync(file,'utf8')).installed||{}
if(!client_id||!client_secret) throw Error('Desktop OAuth client required')
const random=()=>randomBytes(32).toString('base64url')
const state=random(),verifier=random()
const server=createServer()
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const redirect_uri='http://127.0.0.1:'+server.address().port+'/'
const url='https://accounts.google.com/o/oauth2/v2/auth?'+new URLSearchParams({
  client_id,redirect_uri,state,response_type:'code',access_type:'offline',prompt:'consent',
  scope:'https://www.googleapis.com/auth/drive.file',
  code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'
})
const code=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Google sign-in timed out')),300000)
  server.on('request',(req,res)=>{
    const params=new URL(req.url,redirect_uri).searchParams
    if(params.get('state')!==state){res.writeHead(400);res.end();return}
    clearTimeout(timer)
    res.end('Return to Showroom setup to check the result.')
    if(params.get('code')) resolve(params.get('code'))
    else reject(Error('Drive access declined'))
  })
  console.log('Authorize the intended Google account in your browser. If needed open',url)
  execFile('rundll32.exe',['url.dll,FileProtocolHandler',url],()=>{})
}).finally(()=>server.close())
const token=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({
  client_id,client_secret,redirect_uri,code,code_verifier:verifier,grant_type:'authorization_code'
})})
const {refresh_token,access_token}=await token.json()
if(!refresh_token) throw Error('No refresh token received')
const headers={Authorization:'Bearer '+access_token,'Content-Type':'application/json'}
const api='https://www.googleapis.com/drive/v3/files'
const query=new URLSearchParams({q:"trashed=false and 'root' in parents and mimeType='application/vnd.google-apps.folder' and appProperties has { key='showroom' and value='"+name+"' }",fields:'files(id,shared)'})
const list=await (await fetch(api+'?'+query,{headers})).json()
if(!list.files||list.files.length>1||list.files[0]?.shared) throw Error('Check Drive API access and private backup folder')
let folder=list.files[0]?.id
if(folder&&!existsSync(keyFile)) throw Error('Restore your existing recovery key to '+keyFile+' before reconnecting.')
if(!folder){
  const created=await fetch(api,{method:'POST',headers,body:JSON.stringify({name:'Showroom Backups',mimeType:'application/vnd.google-apps.folder',appProperties:{showroom:name}})})
  folder=(await created.json()).id
  if(!folder) throw Error('Could not create private folder')
}
if(!existsSync(keyFile)) writeFileSync(keyFile,random(),{flag:'wx',mode:0o600})
const secret=readFileSync(keyFile,'utf8').trim()
if(Buffer.from(secret,'base64url').length!==32) throw Error('Invalid key')
console.log('Copy this recovery key file to secure offline storage now. Never upload it to Drive:',keyFile)
if(await rl.question('Type SAVED after copying the key to enable backups on '+name+': ')!=='SAVED') process.exit(1)
rl.close()
const child=spawn('cmd.exe',['/d','/c','npx.cmd --yes wrangler@4 secret put DRIVE_CONFIG'],{stdio:['pipe','inherit','inherit']})
child.stdin.end(JSON.stringify({client_id,client_secret,refresh_token,folder,secret}))
process.exitCode=await new Promise(resolve=>child.on('close',code=>resolve(code??1)))
