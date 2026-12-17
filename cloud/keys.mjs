import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import './build.mjs'
const {name}=JSON.parse(fs.readFileSync('wrangler.jsonc','utf8'))
const directory=path.join(process.env.LOCALAPPDATA,'ShowroomCloud')
fs.mkdirSync(directory,{recursive:true})
const file=path.join(directory,name+'.json')
const random=()=>crypto.randomBytes(32).toString('base64url')
if (!fs.existsSync(file)) {
  console.log('Preparing a new cloud installation. Do not use this for an existing deployment with missing keys.')
  fs.writeFileSync(file,JSON.stringify({ADMIN_PW:random(),PEPPER:random()}),{flag:'wx',mode:0o600})
}
const {ADMIN_PW,PEPPER}=JSON.parse(fs.readFileSync(file))
if (!ADMIN_PW || !PEPPER) throw Error('Missing keys')
console.log('Store a private backup of this file. It is required for future deployments:',file)
console.log('Initial username: admin')
console.log('Initial password (keep private):',ADMIN_PW)
