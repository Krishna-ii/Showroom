const {DatabaseSync} = require('node:sqlite')
const fs = require('node:fs'), path = require('node:path'), {randomUUID} = require('node:crypto')

function snapshot(target) {
  const source = path.resolve(process.env.DB || 'data.db')
  if (!fs.existsSync(source)) throw Error('Database file missing')
  const dir = path.join(path.dirname(source), 'backups')
  if (!target) fs.mkdirSync(dir, {recursive: true, mode: 0o700})
  const out = path.resolve(target || path.join(dir, 'showroom-' + new Date().toISOString().replaceAll(':', '-') + '.db'))
  if (fs.existsSync(out)) throw Error('Choose a new backup name')
  // Keep partial snapshots out of the list of usable database backups.
  const tmp = out + '.' + randomUUID() + '.partial'
  try {
    const db = new DatabaseSync(source, {readOnly: true})
    try {
      db.exec("VACUUM INTO '" + tmp.replaceAll("'", "''") + "'")
    } finally {
      db.close()
    }
    fs.chmodSync(tmp, 0o600)
    const copy = new DatabaseSync(tmp)
    try {
      copy.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; DELETE FROM sessions')
      if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('Integrity check failed')
      if (!copy.prepare('SELECT id FROM users WHERE active=1 AND role=?').get('admin')) throw Error('No active administrator in backup')
    } finally {
      copy.close()
    }
    fs.copyFileSync(tmp, out, fs.constants.COPYFILE_EXCL)
    console.log('Verified backup', out)
    return out
  } finally {
    fs.rmSync(tmp, {force: true})
  }
}

async function mirror(file, dir) {
  const io = fs.promises
  const target = path.join(dir, path.basename(file, '.db') + '-' + randomUUID() + '.db')
  const partial = target + '.' + randomUUID() + '.partial'
  async function digest(name) {
    const hash = require('node:crypto').createHash('sha256')
    for await(const block of fs.createReadStream(name)) hash.update(block)
    return hash.digest('hex')
  }
  try {
    await io.copyFile(file, partial, fs.constants.COPYFILE_EXCL)
    await io.chmod(partial, 0o600)
    if (await digest(file) !== await digest(partial)) throw Error('Backup copy mismatch')
    await io.rename(partial, target)
    return target
  } finally {
    await io.rm(partial, {force: true})
  }
}
module.exports = {snapshot, mirror}
if (require.main === module) snapshot(process.argv[2])
