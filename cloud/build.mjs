import fs from 'node:fs'
import crypto from 'node:crypto'
import mobile from '../mobile.js'
process.chdir(import.meta.dirname)
const source = fs.readFileSync('../server.js','utf8').replaceAll('\r','')
function section(start,end) {
  const i = source.indexOf(start), j = source.indexOf(end,i+1)
  if (i < 0 || j < 0) throw Error('Review server changes near '+start)
  return source.slice(i,j)
}
// Reuse the desktop routes without packaging local files or fixture endpoints.
let core = section('CREATE TABLE IF NOT EXISTS users','function tx(handler)')
core = 'db.exec(`'+core+ 'const tx = fn => storage.transactionSync(fn)\n'+
  section('const log =','function saveBackup()')+
  "add('POST','/operations/backup',[A],()=>bad('Local snapshots unavailable on Cloudflare',501))\n"+
  section("add('GET', '/operations'",'const server = http.createServer')+
  section("if (!one('SELECT 1 x FROM users'))", 'if (require.main === module && process.env.DB !==')
    .replaceAll('process.env.ADMIN_PW','env.ADMIN_PW')
core = core.replace(/^db.function.*$/m,'').replaceAll('phone_digits(mobile)',"replace(replace(replace(replace(replace(mobile,char(32),substr(mobile,1,0)),char(45),substr(mobile,1,0)),char(43),substr(mobile,1,0)),char(40),substr(mobile,1,0)),char(41),substr(mobile,1,0))")
core=core.replace('{local: false, stale: false, failed: false}', 'driveStatus(storage,env)')
const routes = section('    const send = (c, o)', '\n  })\n});\nif (!one')
const template = fs.readFileSync('adapter.mjs','utf8')
fs.writeFileSync('worker.mjs',template.replace('/*CORE*/',()=>core).replace('/*ROUTES*/',()=>routes)
  .replace('/*MOBILE*/',()=>JSON.stringify(mobile))
  .replace('/*PAGE*/',()=>JSON.stringify(fs.readFileSync('../index.html','utf8'))))
if (!fs.existsSync('wrangler.jsonc')) fs.writeFileSync('wrangler.jsonc',JSON.stringify({
 name:'showroom-'+crypto.randomBytes(5).toString('hex'),main:'worker.mjs',
 compatibility_date:'2025-12-01',compatibility_flags:['nodejs_compat'],workers_dev:true, triggers:{crons:['30 * * * *']},
 durable_objects:{bindings:[{name:'SHOP',class_name:'Shop'}]},
 migrations:[{tag:'v1',new_sqlite_classes:['Shop']}]
},null,2))
