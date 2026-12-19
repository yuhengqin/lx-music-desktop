const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { sessionFile, extract } = require('@main/modules/netease/session')
const { createService } = require('@main/modules/netease')
const { qrUrl } = require('@main/modules/netease/auth')
const http = require('@common/utils/request')
const headers = ['MUSIC_U=sample==; Path=/; HttpOnly', '__csrf=test; Secure', 'unrelated=value']

test('安全存储恢复、重加密及 basic_text 降级', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const file = path.join(dir, 'test')
  const signal = new AbortController().signal
  let count = 0
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'kwallet',
    encryptStringAsync: async s => { count++; return Buffer.from(s) },
    decryptStringAsync: async b => ({ result: b.toString(), shouldReEncrypt: true }),
  }
  const session = sessionFile(file, storage, 'linux')
  const cookies = extract(headers)
  assert.deepEqual(cookies, { MUSIC_U: 'sample==', __csrf: 'test' })
  assert.equal(await session.save(cookies, signal), true)
  assert.deepEqual((await session.load(signal)).cookies, cookies)
  assert.equal(count, 2)
  storage.getSelectedStorageBackend = () => 'basic_text'
  assert.equal(await session.save(cookies, signal), false)
  assert.equal(fs.existsSync(file), false)
  storage.isAsyncEncryptionAvailable = async () => false
  assert.equal(await session.save(cookies, signal), false)
})

test('扫码过期、刷新、取消迟到响应、分页查找本人红心与注销', async () => {
  assert.equal(qrUrl('sample'), 'https://music.163.com/login?codekey=sample')
  let saved
  const service = createService({ load: async () => null, save: async c => { saved = c; return true }, clear: () => { saved = null } })
  const invoke = op => service({ op })
  let wait
  const replies = [{ unikey: 'a' }, { code: 800 }, { unikey: 'b' }, null, { unikey: 'c' }, { code: 801 }, { code: 802 }, { code: 803 },
    { profile: { userId: 9, nickname: 'Test' } },
    { playlist: [{ id: 1, specialType: 5, creator: { userId: 2 } }], more: true },
    { playlist: [{ id: 2, specialType: 5, creator: { userId: 9 } }] }]
  http.request = async (url, opts) => {
    assert.equal(opts.retryNum, 0)
    assert.equal(opts.maxRedirect, 0)
    const item = replies.shift() ?? await new Promise(resolve => { wait = resolve })
    return { statusCode: 200, raw: Buffer.from(JSON.stringify({ code: 200, ...item })), headers: { 'set-cookie': headers } }
  }
  assert.ok((await invoke('create')).qr.startsWith('data:image/png'))
  assert.equal((await invoke('poll')).code, 800)
  await invoke('create')
  const old = invoke('poll')
  await invoke('cancel')
  await invoke('create')
  wait({ code: 803 })
  assert.equal((await old).error, 'cancel')
  assert.equal(saved, undefined)
  for (const n of [801, 802, 803]) assert.equal((await invoke('poll')).code, n)
  assert.equal((await invoke('status')).account.ready, true)
  assert.equal(replies.length, 0)
  assert.ok(saved)
  assert.equal((await invoke('logout')).account.nickname, null)
  assert.equal(saved, null)
  assert.equal((await invoke('status')).account.ready, false)
})
