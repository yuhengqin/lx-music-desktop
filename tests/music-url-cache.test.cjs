const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { init, close, getDB } = require('@main/worker/dbService/db')
const urls = require('@main/worker/dbService/modules/music_url')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const appSetting = { 'common.apiSource': 'user_api_a', 'player.playQuality': '128k' }
const song = (id, source = 'wy') => ({ id, name: '同名曲', source, meta: { _qualitys: { '128k': {}, '320k': {} } } })
const api = { getMusicUrl: (info, type) => ({ promise: Promise.resolve({ type, url: info.id + type }) }) }
// 保留渲染端、主进程和 SQLite 的真实读写路径，只替换 Electron 传输。
const handles = new Map()
let sender = { id: 1, mainFrame: {} }
const ipcRenderer = { invoke: (name, params) => handles.get(name)({ sender, senderFrame: sender.mainFrame }, params) }
stub('electron', { ipcMain: { handle: (name, fn) => handles.set(name, fn) }, ipcRenderer })
stub('@main/modules/winMain/main', { getWebContents: () => sender })
global.lx = { worker: { dbService: urls } }
require('@main/modules/winMain/rendererEvent/music').default()
global.window = { lx: { apiInitPromise: [Promise.resolve(true)] } }
stub('@common/utils/vueTools', { markRaw: value => value })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/store', {})
stub('@renderer/store/utils', { assertApiSupport: () => true })
stub('@renderer/store/list/action', {})
stub('@renderer/store/download/utils', {})
stub('@renderer/store/heartMode/account', { account: { value: { revision: 0 } } })
stub('@renderer/plugins/player', {})
stub('@renderer/utils', { toOldMusicInfo: info => info, toNewMusicInfo: info => info })
stub('@renderer/utils/musicSdk/api-source', { apis: () => api })
stub('@renderer/utils/musicSdk', { wy: api, kg: api, findMusic: async() => [song('other', 'kg')] })
const ipc = require('@renderer/utils/ipc')
stub('@renderer/utils/music', { getLocalFilePath: async() => '' })
const { getMusicUrl } = require('@renderer/core/music/online')
const { prepareOnlineClick } = require('@renderer/core/player/prepareClick')
const local = require('@renderer/core/music/local')
const { requestMsg } = require('@renderer/utils/message')
const { musicRelease, releaseCacheKey, getCurrentUrlProvider, bumpProviderRevision, createUrlRequest, nextUrlRequestSeq, readUrlCache, writeUrlCache } = require('@renderer/core/music/urlCache')
const key = (musicId, quality = '128k', source = 'wy') => ({ musicId, source, quality, ...getCurrentUrlProvider() })
const scoped = (value, track = song(value.musicId, value.source)) => releaseCacheKey(value, musicRelease(track))
const diskKey = (...args) => scoped(key(...args))
const entry = (requestSeq, url) => ({ ...key('track'), requestSeq, url, resolvedAt: 10, expiresAt: null, lastUsedAt: 10 })
const play = (id, opts) => getMusicUrl({ musicInfo: song(id), isRefresh: false, ...opts })
const flush = () => new Promise(resolve => setImmediate(resolve))
let dir
test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-url-'))
  init(dir)
  appSetting['common.apiSource'] = 'user_api_a'
  bumpProviderRevision()
})
test.afterEach(() => {
  close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('旧预加载迟到，内存和 SQLite 均拒绝覆盖先完成的正式刷新', async t => {
  const pending = Promise.withResolvers()
  const requests = t.mock.method(api, 'getMusicUrl', () => pending)
  const reads = t.mock.method(ipc, 'getMusicUrlCache')
  const saves = t.mock.method(ipc, 'saveMusicUrlCache')
  const handoffs = []
  const preload = play('track', { onResolved: result => handoffs.push(result) })
  await flush()
  assert.equal(requests.mock.callCount(), 1)
  requests.mock.mockImplementation(() => ({ promise: Promise.resolve({ type: '128k', url: 'new' }) }))
  assert.equal(await play('track', { isRefresh: true }), 'new')
  pending.resolve({ type: '128k', url: 'old' })
  await preload
  assert.deepEqual(handoffs, [])
  assert.equal(saves.mock.callCount(), 1)
  assert.equal(saves.mock.calls[0].arguments[0].requestSeq, 2)
  assert.equal(await play('track'), 'new')
  assert.equal(reads.mock.callCount(), 1)
  assert.equal(await ipc.saveMusicUrlCache(scoped({ ...entry(1, 'old'), resolvedAt: Date.now() + 1000 })), false)
  assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'new')
})

// 分别阻塞请求到达主进程和 SQLite 已提交后的回复，保留真实的写入判定。
function delayFirstSave(t, delayReply) {
  const gate = Promise.withResolvers()
  const save = ipc.saveMusicUrlCache
  t.mock.method(ipc, 'saveMusicUrlCache', async value => {
    if (!delayReply) await gate.promise
    const accepted = await save(value)
    if (delayReply) await gate.promise
    return accepted
  }, { times: 1 })
  return gate.resolve
}

for (const delayReply of [false, true]) {
  test('P2 预载的旧' + (delayReply ? '写入回复' : '写入请求') + '迟到，已确认的新地址阻止旧地址交接', async t => {
    const release = delayFirstSave(t, delayReply)
    const handoffs = []
    const preload = play('track', { onResolved: result => handoffs.push(result) })
    await flush()
    assert.equal(urls.getMusicUrlCache(diskKey('track'))?.url ?? null, delayReply ? 'track128k' : null)
    t.mock.method(api, 'getMusicUrl', () => ({ promise: Promise.resolve({ type: '128k', url: 'fresh' }) }))
    assert.equal(await play('track', { isRefresh: true }), 'fresh')
    release()
    await preload
    assert.deepEqual(handoffs, [])
    assert.equal(await play('track'), 'fresh')
    assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'fresh')
  })

  test('P2b 新地址先确认，' + (delayReply ? '旧写成功回复' : '旧写请求') + '迟到不覆盖内存和 SQLite', async t => {
    const release = delayFirstSave(t, delayReply)
    const reads = t.mock.method(ipc, 'getMusicUrlCache')
    const old = writeUrlCache(entry(nextUrlRequestSeq(), 'old'))
    await flush()
    assert.equal(urls.getMusicUrlCache(key('track'))?.url ?? null, delayReply ? 'old' : null)
    assert.equal(await writeUrlCache(entry(nextUrlRequestSeq(), 'new')), true)
    assert.equal(await readUrlCache(key('track')), 'new')
    release()
    assert.equal(await old, false)
    assert.equal(await readUrlCache(key('track')), 'new')
    assert.equal(reads.mock.callCount(), 0)
    assert.equal(urls.getMusicUrlCache(key('track')).url, 'new')
  })
}

test('P2 其他音质写入成功、同键刷新保存失败，都不取代原预载', async t => {
  const pending = Promise.withResolvers()
  const handoffs = []
  t.mock.method(api, 'getMusicUrl', () => pending, { times: 1 })
  const preload = play('track', { onResolved: result => handoffs.push(result.url) })
  await flush()
  assert.equal(await play('track', { quality: '320k', isRefresh: true }), 'track320k')
  t.mock.method(ipc, 'saveMusicUrlCache', async() => false, { times: 1 })
  assert.equal(await play('track', { isRefresh: true }), 'track128k')
  pending.resolve({ type: '128k', url: 'https://test/valid' })
  await preload
  assert.deepEqual(handoffs, ['https://test/valid'])
  assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'https://test/valid')
  assert.equal(urls.getMusicUrlCache(diskKey('track', '320k')).url, 'track320k')
})

for (const state of ['写入应答未返回', '已被内存淘汰']) {
  test('P2 同键新地址已落盘但' + state + '，迟到的旧预载仍不能交接', async t => {
    const pending = Promise.withResolvers()
    const handoffs = []
    t.mock.method(api, 'getMusicUrl', () => pending, { times: 1 })
    const preload = play('track', { onResolved: result => handoffs.push(result) })
    await flush()
    const reply = state === '写入应答未返回' && delayFirstSave(t, true)
    const refresh = play('track', { isRefresh: true })
    await flush()
    assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'track128k')
    if (!reply) {
      await refresh
      for (let i = 0; i < 200; i++) await writeUrlCache({ ...entry(nextUrlRequestSeq(), 'other'), musicId: String(i) })
    }
    pending.resolve({ type: '128k', url: 'https://test/late' })
    await flush()
    if (reply) reply()
    await Promise.all([preload, refresh])
    assert.deepEqual(handoffs, [])
    assert.equal(await readUrlCache(key('track'), musicRelease(song('track'))), 'track128k')
    assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'track128k')
  })
}

for (const inTransit of [false, true]) {
  test('写入和清理回复均未消费时，' + (inTransit ? '已发出的旧写入' : '迟到的旧解析') + '不能恢复已清理的地址', async t => {
    const delayedWrite = Promise.withResolvers()
    const saved = Promise.withResolvers()
    const cleared = Promise.withResolvers()
    const invoke = ipcRenderer.invoke
    t.mock.method(ipcRenderer, 'invoke', async(name, params) => {
      if (params?.url === 'old') await delayedWrite.promise
      const result = await invoke(name, params)
      if (params?.url === 'new') await saved.promise
      if (name === 'winMain_clear_music_url') await cleared.promise
      return result
    })
    const first = createUrlRequest(true)
    const second = createUrlRequest(true)
    const result = { musicInfo: song('track'), quality: '128k', isFromCache: false }
    const finishOld = () => first.finish({ ...result, url: 'old' })
    const oldWrite = inTransit ? finishOld() : null
    const newWrite = second.finish({ ...result, url: 'new' })
    await flush()
    assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'new')

    const clearing = ipc.clearMusicUrl()
    await flush()
    assert.equal(urls.musicUrlCount(), 0)
    delayedWrite.resolve()
    await (oldWrite ?? finishOld())
    assert.equal(urls.getMusicUrlCache(diskKey('track')), null)
    assert.equal(await readUrlCache(key('track'), musicRelease(song('track'))), null)
    const replies = [[saved, newWrite], [cleared, clearing]]
    if (inTransit) replies.reverse()
    for (const [reply, pending] of replies) {
      reply.resolve()
      await pending
      assert.equal(await readUrlCache(key('track'), musicRelease(song('track'))), null)
    }
    await createUrlRequest(true).finish({ ...result, url: 'fresh' })
    assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'fresh')
    assert.equal(await readUrlCache(key('track'), musicRelease(song('track'))), 'fresh')
  })
}

test('清理覆盖尚未落库的最后一个请求，重开窗口可从序号 1 写入且旧窗口不能清理', async t => {
  const last = nextUrlRequestSeq()
  await ipc.clearMusicUrl()
  assert.equal(await ipc.saveMusicUrlCache(entry(last, 'late')), false)
  assert.equal(urls.musicUrlCount(), 0)

  const previous = sender
  sender = { id: previous.id + 1, mainFrame: {} }
  t.after(() => { sender = previous })
  assert.equal(await ipc.saveMusicUrlCache(entry(1, 'fresh')), true)
  const clear = handles.get('winMain_clear_music_url')
  await assert.rejects(clear({ sender: previous, senderFrame: previous.mainFrame }, last))
  assert.equal(urls.getMusicUrlCache(key('track')).url, 'fresh')
})

test('P2b 清缓存后重建窗口，旧回复和旧窗口写入不能恢复已清条目或污染新会话，重开磁盘库仍有效', async t => {
  const release = delayFirstSave(t, true)
  const old = writeUrlCache(entry(nextUrlRequestSeq(), 'old'))
  await flush()
  assert.equal(urls.getMusicUrlCache(key('track')).url, 'old')
  await ipc.clearMusicUrl()
  assert.equal(urls.musicUrlCount(), 0)
  release()
  assert.equal(await old, false)
  assert.equal(await readUrlCache(key('track')), null)

  const previous = sender
  sender = { id: previous.id + 1, mainFrame: {} }
  t.after(() => { sender = previous })
  const fresh = { ...entry(1, 'fresh'), musicId: 'current' }
  assert.equal(await ipc.saveMusicUrlCache(fresh), true)
  const save = handles.get('winMain_save_music_url_cache')
  const stale = { sender: previous, senderFrame: previous.mainFrame }
  assert.equal(await save(stale, entry(nextUrlRequestSeq(), 'late')), false)
  assert.equal(await save(stale, { ...fresh, requestSeq: nextUrlRequestSeq(), url: 'late' }), false)

  assert.equal(init(dir), true)
  bumpProviderRevision(fresh.providerId, fresh.providerRevision)
  assert.equal(urls.musicUrlCount(), 1)
  assert.equal(await readUrlCache(key('track')), null)
  assert.equal(await readUrlCache(key('current')), 'fresh')
})

test('显式写入的序号也计入清理范围，后续解析继续使用新序号', async() => {
  const newer = nextUrlRequestSeq() + 2
  assert.equal(await writeUrlCache(entry(newer, 'new')), true)
  await ipc.clearMusicUrl()
  assert.equal(await writeUrlCache(entry(newer - 1, 'old')), false)
  assert.equal(await readUrlCache(key('track')), null)
  await play('track', { isRefresh: true })
  assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'track128k')
})

test('同曲不同音质、发行和平台独立，未知有效期为 null', async() => {
  assert.equal(await play('a'), 'a128k')
  assert.equal(await play('a', { quality: '320k' }), 'a320k')
  assert.equal(await play('b'), 'b128k')
  assert.equal(await readUrlCache(key('a', '128k', 'kg')), null)
  assert.equal(urls.getMusicUrlCache(diskKey('a')).expiresAt, null)
  assert.equal(urls.musicUrlCount(), 3)
})

test('换源后降档仅缓存实际曲目和音质，备用源命中后不再解析', async t => {
  const requests = t.mock.method(api, 'getMusicUrl', info => {
    if (info.source === 'wy') throw new Error('offline')
    return { promise: Promise.resolve({ type: '128k', url: 'fallback' }) }
  })
  assert.equal(await play('a', { quality: '320k' }), 'fallback')
  assert.equal(await readUrlCache(key('a', '320k')), null)
  assert.equal(await readUrlCache(key('other', '320k', 'kg')), null)
  assert.equal(urls.getMusicUrlCache(diskKey('other', '128k', 'kg')).url, 'fallback')
  assert.equal(await play('a'), 'fallback')
  assert.equal(requests.mock.callCount(), 3)
  assert.equal(urls.musicUrlCount(), 1)
})

test('P2 换源降档的解析、内存及磁盘命中均返回实际发行和有效期，不另查 SQLite', async t => {
  const backup = song('other', 'kg')
  backup.meta.albumAudioId = 'release-2'
  const expiresAt = Date.now() + 60000
  const url = 'https://test/backup'
  t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async() => [backup])
  const resolve = t.mock.method(api, 'getMusicUrl', info => {
    if (info.source === 'wy') throw Error('missing')
    return { promise: Promise.resolve({ type: '128k', url, expiresAt }) }
  })
  const { providerId, providerRevision } = getCurrentUrlProvider()
  const actual = key('other', '128k', 'kg')
  const reads = t.mock.method(ipc, 'getMusicUrlCache')
  const saves = t.mock.method(ipc, 'saveMusicUrlCache')
  const results = []
  const onResolved = entry => results.push(entry)
  assert.equal(await play('a', { quality: '320k', onResolved }), url)
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [diskKey('a', '320k'), scoped(key('other', '320k', 'kg'), backup)])
  assert.equal(saves.mock.callCount(), 1)
  assert.equal(urls.getMusicUrlCache(diskKey('a', '320k')), null)
  assert.equal(urls.getMusicUrlCache(scoped(key('other', '320k', 'kg'), backup)), null)
  assert.equal(urls.getMusicUrlCache(scoped(actual, backup)).expiresAt, expiresAt)
  assert.equal(await play('a', { onResolved }), url)
  assert.equal(reads.mock.callCount(), 3)
  assert.equal(await getMusicUrl({ musicInfo: backup, isRefresh: false, onResolved }), url)
  assert.equal(reads.mock.callCount(), 3)
  bumpProviderRevision(providerId, providerRevision)
  assert.equal(await play('a', { onResolved }), url)
  assert.deepEqual(reads.mock.calls.slice(3).map(c => c.arguments[0]), [diskKey('a'), scoped(actual, backup)])
  assert.equal(resolve.mock.callCount(), 4)
  assert.equal(saves.mock.callCount(), 1)
  assert.deepEqual(results, Array(4).fill({ ...actual, release: musicRelease(backup), url, expiresAt }))
})

test('P2 同一 ID 的不同发行分别解析，补封面不影响命中', async t => {
  const resolve = t.mock.method(api, 'getMusicUrl', info => ({
    promise: Promise.resolve({ type: '128k', url: 'https://test/' + info.meta.albumId }),
  }))
  const track = song('edition')
  track.meta.albumId = 'old'
  const playEdition = () => getMusicUrl({ musicInfo: track, isRefresh: false })
  assert.equal(await playEdition(), 'https://test/old')
  track.meta.picUrl = 'cover'
  assert.equal(await playEdition(), 'https://test/old')
  track.meta.albumId = 'new'
  assert.equal(await playEdition(), 'https://test/new')
  assert.equal(await playEdition(), 'https://test/new')
  assert.equal(resolve.mock.callCount(), 2)
})

test('P2 同脚本重载后，同 ID 的另一专辑不能用旧专辑地址交接', async t => {
  const original = song('track')
  original.meta.albumId = 'original'
  const other = { ...original, meta: { ...original.meta, albumId: 'other' } }
  const resolve = t.mock.method(api, 'getMusicUrl', info => ({
    promise: Promise.resolve({ type: '128k', url: 'https://test/' + info.meta.albumId }),
  }))
  const { providerId, providerRevision } = getCurrentUrlProvider()
  assert.equal(await play('track', { musicInfo: original }), 'https://test/original')
  bumpProviderRevision(providerId, providerRevision)
  const results = []
  const url = await play('track', { musicInfo: other, onResolved: result => results.push(result) })
  assert.deepEqual(results.map(r => [r.url, r.release]), [['https://test/other', musicRelease(other)]])
  assert.equal(url, 'https://test/other')
  assert.equal(resolve.mock.callCount(), 2)
  assert.equal(urls.getMusicUrlCache(scoped(key('track'), other)).url, url)
})

test('同脚本重载后，未知发行的旧写入不能替换已验证发行的地址', async t => {
  const { providerId, providerRevision } = getCurrentUrlProvider()
  await play('track')
  assert.equal(await ipc.saveMusicUrlCache(entry(nextUrlRequestSeq(), 'unknown')), true)
  bumpProviderRevision(providerId, providerRevision)
  const resolve = t.mock.method(api, 'getMusicUrl')
  const handoffs = []
  await play('track', { onResolved: result => handoffs.push(result.url) })
  assert.deepEqual(handoffs, ['track128k'])
  assert.equal(resolve.mock.callCount(), 0)
})

test('旧磁盘地址没有发行凭据，首次正式点播重新解析并按发行保存', async t => {
  assert.equal(await ipc.saveMusicUrlCache(entry(nextUrlRequestSeq(), 'unknown')), true)
  const resolve = t.mock.method(api, 'getMusicUrl', resolveEdition)
  const track = edition('B')
  assert.equal(await play('track', { musicInfo: track }), 'https://test/B')
  assert.equal(await play('track', { musicInfo: track }), 'https://test/B')
  assert.equal(resolve.mock.callCount(), 1)
  assert.equal(urls.getMusicUrlCache(scoped(key('track'), track)).url, 'https://test/B')
})

const edition = (albumId, source) => {
  const track = song('track', source)
  track.meta.albumId = albumId
  return track
}
const resolveEdition = (info, type) => ({ promise: Promise.resolve({ type, url: 'https://test/' + info.meta.albumId }) })

for (const cold of ['淘汰', '重启']) {
  test('地址内存' + cold + '后先播放同 ID 专辑 B，不能把 A 的磁盘地址交给 B 或预载', async t => {
    const { clearUrlCache } = require('@renderer/core/music/urlCache')
    const resolve = t.mock.method(api, 'getMusicUrl', resolveEdition)
    assert.equal(await play('track', { musicInfo: edition('A') }), 'https://test/A')
    if (cold === '淘汰') {
      for (let i = 0; i < 200; i++) await writeUrlCache({ ...entry(nextUrlRequestSeq(), 'other'), musicId: String(i) })
    } else {
      clearUrlCache()
      assert.equal(init(dir), true)
    }
    const target = edition('B')
    const handoffs = []
    assert.equal(await play('track', { musicInfo: target }), 'https://test/B')
    clearUrlCache()
    assert.equal(await play('track', { musicInfo: target, onResolved: r => handoffs.push([r.url, r.release]) }), 'https://test/B')
    assert.deepEqual(handoffs, [['https://test/B', musicRelease(target)]])
    assert.deepEqual(resolve.mock.calls.map(c => c.arguments[0].meta.albumId), ['A', 'B'])
  })
}

for (const replaced of [false, true]) {
  test('命中地址等待未知发行的同键写入失败，' + (replaced ? '条目已被另一专辑替换则拒绝交接' : '条目未变仍能交接'), async t => {
    const selected = edition('A')
    t.mock.method(api, 'getMusicUrl', resolveEdition)
    assert.equal(await play('track', { musicInfo: selected }), 'https://test/A')
    const done = Promise.withResolvers()
    const prepared = prepareOnlineClick(selected, done.promise)
    await flush()
    const gate = Promise.withResolvers()
    t.mock.method(ipc, 'saveMusicUrlCache', () => gate.promise, { times: 1 })
    const refresh = writeUrlCache(entry(nextUrlRequestSeq(), 'unconfirmed'))
    const accepted = []
    const consume = prepared.consume(selected, () => true).then(url => accepted.push(url))
    done.resolve()
    await flush()
    assert.deepEqual(accepted, [])
    if (replaced) assert.equal(await play('track', { musicInfo: edition('B'), isRefresh: true }), 'https://test/B')
    gate.resolve(false)
    assert.equal(await refresh, false)
    await consume
    assert.deepEqual(accepted, [replaced ? null : 'https://test/A'])
  })
}

for (const cached of [false, true]) {
  test('P1 点播专辑 A ' + (cached ? '命中缓存' : '解析成功') + '后，同键专辑 B 的下载刷新已落盘未应答，仍交接 A', async t => {
    const resolve = t.mock.method(api, 'getMusicUrl', resolveEdition)
    const selected = edition('A')
    if (cached) assert.equal(await play('track', { musicInfo: selected }), 'https://test/A')
    const done = Promise.withResolvers()
    const prepared = prepareOnlineClick(selected, done.promise)
    await flush()
    assert.equal(resolve.mock.callCount(), 1)
    assert.equal(urls.getMusicUrlCache(scoped(key('track'), selected))?.url ?? null, cached ? 'https://test/A' : null)

    const reply = delayFirstSave(t, true)
    const refresh = getMusicUrl({ musicInfo: edition('B'), quality: '128k', isRefresh: true, allowToggleSource: false })
    await flush()
    try {
      assert.equal(urls.getMusicUrlCache(scoped(key('track'), edition('B'))).url, 'https://test/B')
      assert.equal(await prepared.consume(selected, () => true), 'https://test/A')
    } finally {
      done.resolve()
      reply()
      await refresh
    }
    assert.equal(await readUrlCache(key('track'), musicRelease(edition('B'))), 'https://test/B')
    assert.equal(urls.getMusicUrlCache(scoped(key('track'), edition('B'))).url, 'https://test/B')
  })
}

test('P1 同键专辑 B 写入后被内存淘汰，专辑 A 的迟到解析和保存回复均不能覆盖 B', async t => {
  const result = { musicInfo: edition('A'), quality: '128k', url: 'https://test/A', isFromCache: false }
  const reply = delayFirstSave(t, true)
  const saving = writeUrlCache(entry(nextUrlRequestSeq(), result.url), undefined, musicRelease(result.musicInfo))
  await flush()
  assert.equal(urls.getMusicUrlCache(scoped(key('track'), result.musicInfo)).url, result.url)
  // 第二次 A 取址开始后，只有 B 的写入序号更新。
  const request = createUrlRequest(true)
  t.mock.method(api, 'getMusicUrl', resolveEdition)
  assert.equal(await play('track', { musicInfo: edition('B'), isRefresh: true }), 'https://test/B')
  for (let i = 0; i < 200; i++) await writeUrlCache({ ...entry(nextUrlRequestSeq(), 'other'), musicId: String(i) })
  reply()
  assert.equal(await saving, false)
  const saves = t.mock.method(ipc, 'saveMusicUrlCache')
  await request.finish(result)
  assert.equal(saves.mock.callCount(), 0)
  assert.equal(await request.handoffRelease(result), musicRelease(result.musicInfo))
  assert.equal(await readUrlCache(key('track'), musicRelease(edition('B'))), 'https://test/B')
  assert.equal(urls.getMusicUrlCache(scoped(key('track'), edition('B'))).url, 'https://test/B')
})

test('P1 正式播放从 SQLite 命中的专辑 A 后，同 ID 同音质的专辑 B 必须重新解析', async t => {
  assert.equal(await ipc.saveMusicUrlCache(scoped(entry(nextUrlRequestSeq(), 'https://test/A'), edition('A'))), true)
  const resolve = t.mock.method(api, 'getMusicUrl', resolveEdition)
  assert.equal(await play('track', { musicInfo: edition('A') }), 'https://test/A')
  assert.equal(resolve.mock.callCount(), 0)
  assert.equal(await play('track', { musicInfo: edition('B') }), 'https://test/B')
  assert.equal(await play('track', { musicInfo: edition('B') }), 'https://test/B')
  assert.deepEqual(resolve.mock.calls.map(c => c.arguments[0].meta.albumId), ['B'])
  assert.equal(urls.getMusicUrlCache(scoped(key('track'), edition('B'))).url, 'https://test/B')
})

test('P1 重开库正式播放专辑 A，同脚本重载并预载 A 后点播同 ID 同音质的专辑 B 仍重新解析', async t => {
  const { providerId, providerRevision } = getCurrentUrlProvider()
  assert.equal(urls.saveMusicUrlCache(scoped(entry(10000, 'https://test/A'), edition('A'))), true)
  assert.equal(init(dir), true)
  const resolve = t.mock.method(api, 'getMusicUrl', resolveEdition)
  const reads = t.mock.method(ipc, 'getMusicUrlCache')
  assert.equal(await play('track', { musicInfo: edition('A') }), 'https://test/A')
  bumpProviderRevision(providerId, providerRevision)
  const handoffs = []
  assert.equal(await play('track', { musicInfo: edition('A'), onResolved: result => handoffs.push(result.url) }), 'https://test/A')
  assert.equal(reads.mock.callCount(), 2)
  assert.equal(resolve.mock.callCount(), 0)
  assert.equal(await play('track', { musicInfo: edition('B') }), 'https://test/B')
  assert.deepEqual(handoffs, ['https://test/A'])
  assert.deepEqual(resolve.mock.calls.map(c => c.arguments[0].meta.albumId), ['B'])
  assert.equal(urls.getMusicUrlCache(scoped(key('track'), edition('B'))).url, 'https://test/B')
})

for (const albumId of ['A', 'B']) {
  test('预载和点播准备专辑 ' + albumId + ' 不能认领未知发行，按实际解析的专辑交接', async t => {
    assert.equal(await ipc.saveMusicUrlCache(entry(nextUrlRequestSeq(), 'unknown')), true)
    const resolve = t.mock.method(api, 'getMusicUrl', resolveEdition)
    const candidate = edition(albumId)
    const handoffs = []
    await play('track', { musicInfo: candidate, onResolved: result => handoffs.push([result.url, result.release]) })
    const prepared = prepareOnlineClick(candidate, Promise.resolve())
    assert.equal(await prepared.consume(candidate, () => true), 'https://test/' + albumId)
    assert.deepEqual(handoffs, [['https://test/' + albumId, musicRelease(candidate)]])
    const other = edition(albumId === 'A' ? 'B' : 'A')
    assert.equal(await play('track', { musicInfo: other }), 'https://test/' + other.meta.albumId)
    assert.equal(resolve.mock.callCount(), 2)
  })
}

test('P1 点播首源失败后，确认换源时正式消费的 SQLite 地址也按专辑隔离', async t => {
  assert.equal(await ipc.saveMusicUrlCache(scoped({ ...entry(nextUrlRequestSeq(), 'https://test/A'), source: 'kg' }, edition('A', 'kg'))), true)
  t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async() => [edition('A', 'kg')])
  const resolve = t.mock.method(api, 'getMusicUrl', (info, type) => {
    if (info.source === 'wy') throw Error('offline')
    return resolveEdition(info, type)
  })
  const primary = song('primary')
  const prepared = prepareOnlineClick(primary, Promise.resolve())
  assert.equal(await prepared.consume(primary, () => true), 'https://test/A')
  assert.equal(await play('track', { musicInfo: edition('B', 'kg') }), 'https://test/B')
  assert.deepEqual(resolve.mock.calls.map(c => c.arguments[0].source), ['wy', 'kg'])
})

test('本地文件缺失时复用在线解析结果，过期后重新解析', async t => {
  let now = 100
  t.mock.method(Date, 'now', () => now)
  const requests = t.mock.method(api, 'getMusicUrl', () => ({ promise: Promise.resolve({ url: String(now), expiresAt: now + 100 }) }))
  const resolve = () => local.getMusicUrl({ musicInfo: song('file', 'local'), isRefresh: false })
  assert.equal(await resolve(), '100')
  now = 199
  assert.equal(await resolve(), '100')
  now = 200
  assert.equal(urls.getMusicUrlCache(diskKey('file', '128k', 'local')), null)
  assert.equal(await resolve(), '200')
  assert.equal(requests.mock.callCount(), 2)
})

test('切换解析源和同 ID 重载均隔离旧缓存并拒绝在途写入', async t => {
  await play('a')
  const previous = key('a')
  appSetting['common.apiSource'] = 'user_api_b'
  assert.equal(await readUrlCache(key('a')), null)
  assert.equal(await readUrlCache(previous), null)
  await play('a')
  const current = key('a')
  const pending = Promise.withResolvers()
  t.mock.method(api, 'getMusicUrl', () => pending)
  const refresh = play('a', { isRefresh: true })
  await flush()
  bumpProviderRevision('user_api_b')
  pending.resolve({ type: '128k', url: 'late' })
  await assert.rejects(refresh, { message: requestMsg.cancelRequest })
  assert.notEqual(current.providerRevision, key('a').providerRevision)
  assert.equal(await readUrlCache(key('a')), null)
  assert.equal(urls.getMusicUrlCache(scoped(current)).url, 'a128k')
})

test('地址写入未回复时从 A 切到 B 再加载相同脚本 A，取消旧播放，保留同版本磁盘命中', async t => {
  bumpProviderRevision('user_api_a', 'script-a')
  await play('cached')
  const saving = Promise.withResolvers()
  const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise, { times: 1 })
  const pending = play('track', { isRefresh: true })
  await flush()
  assert.equal(save.mock.calls[0].arguments[0].url, 'track128k')

  appSetting['common.apiSource'] = 'user_api_b'
  bumpProviderRevision('user_api_b', 'script-b')
  appSetting['common.apiSource'] = 'user_api_a'
  bumpProviderRevision('user_api_a', 'script-a')
  saving.resolve(true)
  await assert.rejects(pending, { message: requestMsg.cancelRequest })
  assert.equal(await readUrlCache(key('track'), musicRelease(song('track'))), null)
  assert.equal(await readUrlCache(key('cached'), musicRelease(song('cached'))), 'cached128k')
  t.mock.method(api, 'getMusicUrl', () => ({ promise: Promise.resolve({ type: '128k', url: 'fresh' }) }))
  assert.equal(await play('track'), 'fresh')
  assert.equal(urls.getMusicUrlCache(diskKey('track')).url, 'fresh')
})

test('普通清缓存不取消已经解析的播放地址，也不让迟到的写入回填缓存', async t => {
  bumpProviderRevision('user_api_a', 'script-a')
  const saving = Promise.withResolvers()
  const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise)
  const pending = play('track', { isRefresh: true })
  await flush()
  assert.equal(save.mock.callCount(), 1)
  await ipc.clearMusicUrl()
  saving.resolve(true)
  assert.equal(await pending, 'track128k')
  assert.equal(await readUrlCache(key('track'), musicRelease(song('track'))), null)
})

test('本地文件走在线取址时切换音源，旧地址不能继续播放或触发模糊换源', async t => {
  const saving = Promise.withResolvers()
  const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise)
  const switched = []
  const pending = local.getMusicUrl({ musicInfo: song('file', 'local'), isRefresh: false, onToggleSource: () => switched.push(true) })
  await flush()
  assert.equal(save.mock.callCount(), 1)
  appSetting['common.apiSource'] = 'user_api_b'
  saving.resolve(true)
  await assert.rejects(pending, { message: requestMsg.cancelRequest })
  assert.deepEqual(switched, [])
})

test('取消后迟到的响应不提交', async t => {
  const pending = Promise.withResolvers()
  t.mock.method(api, 'getMusicUrl', () => pending)
  const controller = new AbortController()
  const preload = play('a', { signal: controller.signal })
  await flush()
  controller.abort()
  pending.resolve({ type: '128k', url: 'late' })
  await assert.rejects(preload)
  assert.equal(urls.musicUrlCount(), 0)
  assert.equal(await readUrlCache(key('a')), null)
})

test('旧地址不参与命中，统计和清理覆盖两张表', () => {
  urls.musicUrlSave([{ id: 'track_128k', url: 'legacy' }])
  assert.equal(urls.getMusicUrl('track_128k'), 'legacy')
  assert.equal(urls.getMusicUrlCache(key('track')), null)
  assert.equal(urls.saveMusicUrlCache(entry(9, 'new')), true)
  assert.equal(urls.musicUrlCount(), 2)
  urls.musicUrlClear()
  assert.equal(urls.musicUrlCount(), 0)
  assert.equal(urls.getMusicUrl('track_128k'), null)
  assert.equal(urls.getMusicUrlCache(key('track')), null)
})

test('清理地址后释放旧序号，清理事务回滚则继续拒绝旧写', () => {
  const save = (seq, url) => urls.saveMusicUrlCache(entry(seq, url), 1)
  assert.equal(save(99, 'old'), true)
  const db = getDB()
  db.exec("CREATE TRIGGER fail_clear BEFORE DELETE ON music_url_cache BEGIN SELECT RAISE(ABORT, 'failed'); END")
  assert.throws(() => urls.musicUrlClear({ session: 1, clearedThrough: 100 }), /failed/)
  assert.equal(save(2, 'late'), false)
  assert.equal(save(100, 'next'), true)
  db.exec('DROP TRIGGER fail_clear')
  urls.musicUrlClear()
  assert.equal(save(2, 'fresh'), true)
  assert.equal(save(1, 'late'), false)
  assert.equal(urls.getMusicUrlCache(key('track')).url, 'fresh')
})

test('新窗口按自己的序号写入，旧窗口迟到不能切回先前会话', () => {
  assert.equal(urls.saveMusicUrlCache(entry(100, 'old'), 1), true)
  assert.equal(urls.saveMusicUrlCache(entry(2, 'fresh'), 2), true)
  assert.equal(urls.saveMusicUrlCache(entry(101, 'late'), 1), false)
  assert.equal(urls.saveMusicUrlCache(entry(1, 'older'), 2), false)
  assert.equal(urls.getMusicUrlCache(key('track')).url, 'fresh')
})

test('重开磁盘库后允许新会话从序号 1 写入，命中更新使用时间', async() => {
  assert.equal(urls.saveMusicUrlCache(entry(99, 'old')), true)
  init(dir)
  assert.equal(await readUrlCache(key('track')), 'old')
  assert.equal(await writeUrlCache({ ...entry(1, 'new'), resolvedAt: 20 }), true)
  assert.equal(urls.getMusicUrlCache({ ...key('track'), now: 30 }).url, 'new')
  assert.equal(getDB().prepare('SELECT lastUsedAt FROM music_url_cache').pluck().get(), 30)
})

test('内存仅保留最近使用的 200 条，淘汰后从 SQLite 回填', async t => {
  const reads = t.mock.method(ipc, 'getMusicUrlCache')
  for (let i = 0; i < 200; i++) await writeUrlCache({ ...entry(i + 1, String(i)), musicId: String(i) })
  assert.equal(await readUrlCache(key('0')), '0')
  await writeUrlCache(entry(201, 'last'))
  assert.equal(await readUrlCache(key('0')), '0')
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(await readUrlCache(key('1')), '1')
  assert.equal(await readUrlCache(key('1')), '1')
  assert.equal(reads.mock.callCount(), 1)
})

for (const version of ['4', '5']) {
  test('v' + version + ' 磁盘库已有缓存表时升级到 v7 保留新旧地址', () => {
    const db = getDB()
    urls.musicUrlSave([{ id: 'track_128k', url: 'legacy' }])
    urls.saveMusicUrlCache(entry(10, 'cached'))
    db.prepare("UPDATE db_info SET field_value = ? WHERE field_name = 'version'").run(version)
    if (version === '4') db.exec('DROP INDEX idx_music_url_id; DROP INDEX idx_lyric_lookup; DROP INDEX idx_music_list_lookup')
    assert.equal(init(dir), true)
    assert.equal(getDB().prepare("SELECT field_value FROM db_info WHERE field_name = 'version'").pluck().get(), '7')
    assert.equal(urls.getMusicUrl('track_128k'), 'legacy')
    assert.equal(urls.getMusicUrlCache(key('track')).url, 'cached')
  })
}

test('首播等待音源初始化后按实际支持的音质读取上次缓存', async t => {
  const ready = Promise.withResolvers()
  const original = window.lx.apiInitPromise
  const store = require('@renderer/store')
  window.lx.apiInitPromise = [ready.promise, false]
  store.qualityList = { value: {} }
  appSetting['player.playQuality'] = '320k'
  t.after(() => {
    window.lx.apiInitPromise = original
    delete store.qualityList
    appSetting['player.playQuality'] = '128k'
  })
  const target = song('track')
  const pending = getMusicUrl({ musicInfo: target, isRefresh: false })
  bumpProviderRevision('user_api_a', 'stable')
  store.qualityList.value = { wy: ['128k', '320k'] }
  for (const quality of ['128k', '320k']) urls.saveMusicUrlCache(scoped({ ...entry(1, quality), quality }, target))
  ready.resolve(true)
  assert.equal(await pending, '320k')
})
