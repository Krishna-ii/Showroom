import {DatabaseSync} from 'node:sqlite'
import {backup} from './backup.mjs'
import {restore} from './restore.mjs'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {join,basename} from 'node:path'
import {tmpdir} from 'node:os'
const dir=mkdtempSync(join(tmpdir(),'shop-'))
const db=new DatabaseSync(':memory:')
const store={sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows}}},transactionSync(fn){db.exec('BEGIN');const result=fn();db.exec('COMMIT');return result}}
const bucket={put(k,b){writeFileSync(join(dir,basename(k)),b);return true}}
db.exec("CREATE TABLE products(no TEXT PRIMARY KEY,n INTEGER); INSERT INTO products VALUES('a',1),('b',2),('c',3)")
await backup(store,bucket)
assert.equal(await backup(store,bucket),undefined)
db.exec("UPDATE products SET n=9 WHERE no='a'; DELETE FROM products WHERE no='b'; INSERT INTO products VALUES('d',4)")
await assert.rejects(backup(store,{put(){throw Error('offline')}}),/offline/)
const key=await backup(store,bucket)
const out=join(dir,'restored.db')
restore(dir,key,out)
const query='SELECT rowid,* FROM products ORDER BY rowid'
assert.deepEqual(new DatabaseSync(out).prepare(query).all(),db.prepare(query).all())
console.log('PASS incremental restore and retry')

// An invalid snapshot must not leave a database that looks ready to use.
db.exec("CREATE TABLE children(parent TEXT REFERENCES products(no)); PRAGMA foreign_keys=OFF; INSERT INTO children VALUES('missing')")
const invalid=await backup(store,bucket)
const retry=join(dir,'retry.db')
assert.throws(()=>restore(dir,invalid,retry),/Restore validation failed/)
restore(dir,key,retry)
assert.throws(()=>restore(dir,key,retry),{code:'EEXIST'})
console.log('PASS failed restore can be retried without overwriting an existing file')
