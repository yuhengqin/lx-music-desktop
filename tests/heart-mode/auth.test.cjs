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
    isAsyncEncryptionAvailable: async() => true,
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
  storage.isAsyncEncryptionAvailable = async() => false
  assert.equal(await session.save(cookies, signal), false)
})

test('扫码过期、刷新、取消迟到响应、分页查找本人红心与注销', async() => {
  assert.equal(qrUrl('sample'), 'https://music.163.com/login?codekey=sample')
  let saved
  const service = createService({ load: async() => null, save: async c => { saved = c; return true }, clear: () => { saved = null } })
  const invoke = op => service({ op })
  let wait
  const replies = [{ unikey: 'a' }, { code: 800 }, { unikey: 'b' }, null, { unikey: 'c' }, { code: 801 }, { code: 802 }, { code: 803 },
    { profile: { userId: 9, nickname: 'Test' } },
    { playlist: [{ id: 1, specialType: 5, creator: { userId: 2 } }], more: true },
    { playlist: [{ id: 2, specialType: 5, creator: { userId: 9 } }] }]
  http.request = async(url, opts) => {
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
test('恢复账号时只传递网易云头像，注销清除头像，异常地址不影响登录', async t => {
  let avatarUrl
  t.mock.method(http, 'request', async url => {
    const data = url.endsWith('account/get') ? { profile: { nickname: 'Test', userId: 9, avatarUrl } }
      : { playlist: [{ id: 5, creator: { userId: 9 }, specialType: 5 }] }
    return { statusCode: 200, headers: {}, raw: Buffer.from(JSON.stringify({ code: 200, ...data })) }
  })
  const service = createService({ load: async() => ({ cookies: extract(headers), persistent: true }), clear() {} })
  avatarUrl = 'http://p1.music.126.net/a==/1.jpg?param=200y200#foo'
  const { account } = await service({ op: 'status' })
  assert.equal(account.avatarUrl, 'https://p1.music.126.net/a==/1.jpg?param=64y64')
  assert.equal((await service({ op: 'logout' })).account.avatarUrl, undefined)
  for (avatarUrl of [undefined, 42, 'invalid', 'file:///tmp/1.jpg', 'https://p1.music.126.net.example.org/1.jpg', 'https://p1.music.126.net@localhost/1.jpg']) {
    const { account } = await service({ op: 'refresh' })
    assert.ok(account.ready)
    assert.equal(account.avatarUrl, undefined)
  }
})
test('拒绝任意地址与无效种子参数，恢复后更换账号不复用旧歌单', async() => {
  const service = createService({ load: async() => ({ cookies: extract(headers), persistent: true }), clear() {}, save: async() => false })
  let uid = 17
  const calls = []
  http.request = async url => {
    calls.push(url)
    const item = url.endsWith('account/get') ? { profile: { nickname: 'Test', userId: uid } }
      : url.endsWith('playlist') ? { playlist: [{ id: 6, creator: { userId: 17 }, specialType: 5 }] }
        : url.endsWith('unikey') ? { unikey: 'sample' } : { code: 803 }
    return { statusCode: 200, headers: { 'set-cookie': headers[0] }, raw: Buffer.from(JSON.stringify({ code: 200, ...item })) }
  }
  for (const cmd of [{ op: 'https://example.com/' }, { op: 'recommend', id: 'wy_2' }, { op: 'recommend', id: 1 }]) {
    assert.equal((await service(cmd)).error, 'invalid')
  }
  assert.equal(calls.length, 0)
  const saved = await service({ op: 'status' })
  assert.ok(saved.account.ready && saved.account.persistent)
  uid++
  await service({ op: 'create' })
  const result = await service({ op: 'poll' })
  assert.equal(result.error, 'liked')
  assert.notEqual(result.account.revision, saved.account.revision)
  assert.equal(result.account.ready, false)
  assert.equal((await service({ op: 'recommend', id: '1' })).error, 'liked')
})
test('803 后仍在识别红心歌单时取消，不保存迟到的账号', async() => {
  let writes = 0
  const service = createService({ load: async() => null, save: async() => { writes++; return true }, clear() {} })
  let finish
  http.request = async url => {
    const item = url.endsWith('unikey') ? { unikey: 'sample' }
      : url.endsWith('login') ? { code: 803 }
        : url.endsWith('get') ? { profile: { nickname: 'Test', userId: 1 } }
          : await new Promise(resolve => { finish = resolve })
    return { statusCode: 200, headers: { 'set-cookie': headers }, raw: Buffer.from(JSON.stringify({ code: 200, ...item })) }
  }
  await service({ op: 'create' })
  const old = service({ op: 'poll' })
  await new Promise(resolve => setImmediate(resolve))
  await service({ op: 'cancel' })
  finish({ playlist: [] })
  assert.equal((await old).error, 'cancel')
  assert.equal(writes, 0)
  assert.equal((await service({ op: 'status' })).account.nickname, null)
})
test('注销清理失败后不再读取旧凭据，重试清理可以恢复', async() => {
  let saved = { cookies: extract(headers), persistent: true }
  let reads = 0
  let blocked = true
  const service = createService({
    load: async() => { reads++; return saved },
    clear() {
      if (blocked) throw new Error('denied')
      saved = null
    },
  })
  http.request = async url => {
    const item = url.endsWith('account/get') ? { profile: { userId: 9, nickname: 'Test' } }
      : { playlist: [{ id: 5, creator: { userId: 9 }, specialType: 5 }] }
    return { statusCode: 200, headers: {}, raw: Buffer.from(JSON.stringify({ code: 200, ...item })) }
  }
  assert.ok((await service({ op: 'status' })).account.ready)
  for (const op of ['logout', 'status', 'refresh']) {
    const result = await service({ op })
    assert.equal(result.error, 'storage')
    assert.equal(result.account.nickname, null)
    assert.equal(result.account.ready, false)
    assert.ok(result.account.clearPending)
  }
  assert.equal(reads, 1)
  blocked = false
  assert.equal((await service({ op: 'logout' })).error, undefined)
  assert.equal(saved, null)
  const result = await service({ op: 'status' })
  assert.equal(result.account.nickname, null)
  assert.ok(!result.account.clearPending)
  assert.equal(result.error, undefined)
})
test('本机文件暂时无法删除时，重启也不解密旧凭据，重试可清除残留', async t => {
  t.mock.method(http, 'request', async() => { throw new Error('offline') })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-logout-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const file = path.join(dir, 'test')
  fs.writeFileSync(file, 'sample')
  let decryptions = 0
  const storage = {
    isAsyncEncryptionAvailable: async() => true,
    decryptStringAsync: async() => { decryptions++; return { result: JSON.stringify(extract(headers)) } },
  }
  const service = () => createService(sessionFile(file, storage, 'darwin'))
  const remove = fs.rmSync
  const blocked = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === file) throw new Error('denied')
    return remove(target, options)
  })
  assert.equal((await service()({ op: 'logout' })).error, 'storage')
  blocked.mock.restore()
  const restarted = service()
  const result = await restarted({ op: 'status' })
  assert.ok(result.account.clearPending)
  assert.equal(decryptions, 0)
  assert.equal((await restarted({ op: 'logout' })).error, undefined)
  assert.deepEqual(fs.readdirSync(dir), [])
  assert.equal((await service()({ op: 'status' })).error, undefined)
})
test('账号返回异常保留凭据，明确未登录才清除', async() => {
  for (const expired of [{ profile: null }, { code: 301 }]) {
    let cleared = 0
    const service = createService({
      load: async() => ({ cookies: extract(headers), persistent: true }),
      clear: () => { cleared++ },
    })
    let body
    http.request = async url => {
      const item = url.endsWith('account/get') ? body : { playlist: [{ id: 5, creator: { userId: 9 }, specialType: 5 }] }
      return { statusCode: 200, headers: {}, raw: Buffer.from(JSON.stringify({ code: 200, ...item })) }
    }
    for (body of [{}, { profile: { userId: 0, nickname: 'Test' } }, { profile: { userId: 'bad' } }, { profile: { userId: 9 } }]) {
      assert.equal((await service({ op: 'status' })).error, 'invalid')
      assert.equal((await service({ op: 'seed' })).error, 'login')
      assert.equal(cleared, 0)
    }
    body = { profile: { userId: 9, nickname: 'Test' } }
    assert.ok((await service({ op: 'status' })).account.ready)
    body = expired
    assert.equal((await service({ op: 'refresh' })).error, 'login')
    assert.equal(cleared, 1)
  }
})
test('扫码未返回登录凭据或新授权无效时不清除原账号', async() => {
  let cleared = 0
  const service = createService({ load: async() => ({ cookies: extract(headers), persistent: true }), clear: () => { cleared++ } })
  const replies = [
    { profile: { userId: 9, nickname: 'Test' } },
    { playlist: [{ id: 5, creator: { userId: 9 }, specialType: 5 }] },
    { unikey: 'a' }, { code: 803 }, { unikey: 'b' }, { code: 803 }, { code: 301 },
  ]
  http.request = async() => {
    const item = replies.shift()
    const headers = replies.length === 1 ? { 'set-cookie': ['MUSIC_U=candidate; Path=/'] } : {}
    return { statusCode: 200, headers, raw: Buffer.from(JSON.stringify({ code: 200, ...item })) }
  }
  const before = await service({ op: 'status' })
  for (const error of ['invalid', 'login']) {
    await service({ op: 'create' })
    const result = await service({ op: 'poll' })
    assert.equal(result.error, error)
    assert.deepEqual(result.account, before.account)
    assert.equal(cleared, 0)
  }
})

test('红心缓存只接受当前持久登录，保留按序详情与已确认的增删，损坏或换号可恢复', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-cache-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const file = path.join(dir, 'test')
  const cache = file + '.likes'
  const storage = {
    isAsyncEncryptionAvailable: async() => true,
    encryptStringAsync: async value => Buffer.from(value).reverse(),
    decryptStringAsync: async bytes => ({ result: bytes.reverse().toString(), shouldReEncrypt: false }),
  }
  const session = sessionFile(file, storage, 'darwin')
  const signal = new AbortController().signal
  await session.save(extract(headers), signal)
  let ids = [5, 4]
  let failed = false
  let owner = 9
  t.mock.method(http, 'request', async url => {
    if (failed) throw new Error('offline')
    const body = url.endsWith('account/get') ? { profile: { nickname: 'Test', userId: owner } }
      : url.endsWith('/playlist') ? { playlist: [{ id: 8, creator: { userId: owner }, specialType: 5 }] }
        : url.endsWith('playlist/detail') ? { playlist: {
          id: 8, creator: { userId: owner }, specialType: 5, trackIds: ids.map(id => ({ id })),
          tracks: ids.map(id => ({ id, name: 'Song ' + id, alia: id === 5 ? ['伴奏'] : undefined, dt: 3000, privilege: { id, maxbr: 0 } })),
        } } : {}
    return { statusCode: 200, headers: {}, raw: Buffer.from(JSON.stringify({ code: 200, ...body })) }
  })
  const service = createService(session)
  const restore = () => createService(sessionFile(file, storage, 'darwin'))({ op: 'cachedLikes' }).then(r => r.cachedLikes)
  const { account } = await service({ op: 'status' })
  const read = details => service({ op: 'likes', revision: 1, details })
  const change = (id, like) => service({ op: 'setLike', revision: 1, id, like })
  assert.equal((await read(true)).error, undefined)
  assert.equal(fs.readFileSync(cache).includes('Song 5'), false)
  const first = await restore()
  assert.equal(first.owner, account.resumeKey)
  assert.deepEqual(first.likedIds, ['5', '4'])
  assert.equal(first.tracks[0].songInfo.name, 'Song 5')
  assert.deepEqual(first.tracks.map(track => track.songInfo.alia), [['伴奏'], []])
  ids = [4, 5, 6]
  await read(false)
  assert.deepEqual((await restore()).tracks.map(t => t.id), ['4', '5'])
  assert.equal((await change('4', false)).error, undefined)
  assert.equal((await change('3', true)).error, undefined)
  failed = true
  assert.equal((await change('5', false)).error, 'network')
  assert.equal((await read(false)).error, 'network')
  const saved = await restore()
  assert.deepEqual(saved.likedIds, ['3', '5', '6'])
  assert.deepEqual(saved.tracks.map(t => t.id), ['5'])
  fs.writeFileSync(file + '.logout', '')
  assert.equal(await restore(), undefined)
  fs.rmSync(file + '.logout')
  const original = fs.readFileSync(file)
  fs.writeFileSync(file, 'different session')
  assert.equal(await restore(), undefined)
  fs.writeFileSync(file, original)
  fs.writeFileSync(cache, 'bad cache')
  assert.equal(await restore(), undefined)
  assert.equal((await session.load(signal)).persistent, true)
  failed = false
  ids = []
  assert.equal((await read(true)).error, undefined)
  assert.deepEqual((await restore()).likedIds, [])
  owner++
  await service({ op: 'refresh' })
  assert.equal(await restore(), undefined)
  assert.equal(fs.existsSync(cache), false)
})

test('加密期间退出登录，迟到的红心缓存不能写回', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-cache-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const file = path.join(dir, 'test')
  fs.writeFileSync(file, JSON.stringify(extract(headers)))
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const session = sessionFile(file, {
    isAsyncEncryptionAvailable: async() => true,
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
    encryptStringAsync: async() => { entered.resolve(); return pending.promise },
  }, 'darwin')
  const controller = new AbortController()
  await session.load(controller.signal)
  const saving = session.saveLikes({ owner: 'a'.repeat(64), likedIds: ['1'] }, controller.signal)
  await entered.promise
  controller.abort()
  session.clear()
  pending.resolve(Buffer.from('late'))
  await saving
  assert.deepEqual(fs.readdirSync(dir), [])
})
