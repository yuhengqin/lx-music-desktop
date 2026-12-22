const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const modulePath = require.resolve('@main/modules/sync/client/data')
const reload = () => {
  delete require.cache[modulePath]
  return require(modulePath)
}
const keyInfo = id => ({ clientId: id, key: 'fixture-key', serverName: id })

async function isolated(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-auth-test-'))
  global.lxDataPath = dir
  try { await run(path.join(dir, 'sync/client/syncAuthKey.json')) }
  finally {
    delete global.lxDataPath
    delete require.cache[modulePath]
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('初次授权与并发授权均完整保存，重启无需再次配对', async() => isolated(async file => {
  const auth = reload()
  assert.equal(await auth.getSyncAuthKey('first'), null)
  await Promise.all([auth.setSyncAuthKey('first', keyInfo('first')), auth.setSyncAuthKey('second', keyInfo('second'))])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { first: keyInfo('first'), second: keyInfo('second') })
  const restarted = reload()
  assert.deepEqual(await restarted.getSyncAuthKey('first'), keyInfo('first'))
  assert.deepEqual(await restarted.getSyncAuthKey('second'), keyInfo('second'))
}))

test('历史损坏的授权缓存保留原件并允许重新配对', async() => isolated(async file => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{}truncated-fixture')
  const auth = reload()
  assert.equal(await auth.getSyncAuthKey('first'), null)
  const backups = fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]), 'utf8'), '{}truncated-fixture')
  await auth.setSyncAuthKey('first', keyInfo('first'))
  assert.deepEqual(await reload().getSyncAuthKey('first'), keyInfo('first'))
}))
