const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: flush } = require('node:timers/promises')
const vue = require('vue')
const { AppEvent } = require('@renderer/event/appEvent')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const bus = new AppEvent()
global.window = { app_event: bus, lxData: {}, lx: { apiInitPromise: [Promise.resolve(false), true] }, i18n: { t: key => key } }
window.lx.worker = { main: { getMusicFilePic: async() => '', getMusicFileLyric: async() => null } }
const appSetting = vue.reactive({ 'player.autoSkipOnError': false, 'player.togglePlayMethod': 'list', 'player.playQuality': '128k' })
const loaded = []
const records = []
let playing
const savedLyrics = new Map()
let songs, apiStatus
const ipc = {
  onUserApiStatus(fn) { apiStatus = fn },
  onShowUserApiUpdateAlert() {},
  async setUserApi() {},
  userApiRequestCancel() {},
  async sendUserApiRequest() { return { data: { url: appSetting['common.apiSource'] } } },
  async getMusicUrlCache() { return null },
  async saveMusicUrlCache() { return true },
  async recordRecentPlay({ musicInfo }) { records.push(musicInfo.id) },
  async getPlayerLyric(song) {
    const raw = savedLyrics.get(song.id) ?? { lyric: '' }
    return { ...raw, rawlrcInfo: raw }
  },
  async getLyricRaw(song) { return savedLyrics.get(song.id) ?? { lyric: '' } },
  async saveLyric(song, lyric) { savedLyrics.set(song.id, lyric) },
  savePlayInfo() {},
}
stub('@common/utils/vueTools', { ...vue, onBeforeUnmount() {} })
stub('@common/utils/electron', {})
stub('@renderer/plugins/Dialog', { dialog: assert.fail })
stub('@renderer/plugins/i18n', { useI18n: () => window.i18n.t })
const media = {
  ...require('@renderer/plugins/player'),
  async setResource(url, attempt) {
    loaded.push(url)
    media.activeResourceAttemptId = attempt
  },
  onPlaying(fn) { playing = fn },
  isEmpty: () => true,
  getCurrentTime: () => 0,
  setStop() { media.activeResourceAttemptId = -1 },
  setPause() {},
  onTimeupdate() {},
  onVisibilityChange() {},
}
stub('@renderer/plugins/player', media)
stub('@renderer/store', { userApi: {}, qualityList: vue.ref({}), apiSource: vue.ref('') })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/store/download/state', { downloadList: [] })
stub('@renderer/store/download/utils', { buildSavePath: () => '' })
stub('@renderer/store/list/action', { getListMusicsFromCache: () => songs, async updateListMusics() {}, async addListMusics() {} })
stub('@renderer/store/list/state', { defaultList: { id: 'default' } })
stub('@renderer/store/dislikeList', {})
stub('@renderer/core/dislikeList', {})
stub('@renderer/core/player/heartMode', { exitHeart() {}, onHeartPlaying() {} })
stub('@renderer/utils/ipc', ipc)
stub('@renderer/utils/music', { getLocalFilePath: async song => song.meta.filePath, getDownloadFilePath: async() => '' })
stub('@renderer/utils', { toOldMusicInfo: info => info, toNewMusicInfo: info => info })
const { apis } = require('@renderer/utils/musicSdk/api-source')
const wy = {
  getMusicUrl: (song, type) => apis('wy').getMusicUrl(song, type),
  getLyric: song => ({ promise: Promise.resolve({ lyric: '[00:01.00]' + song.id, tlyric: '', lxlyric: '', rlyric: '' }) }),
  getPic: async song => 'cover-' + song.id,
}
const kg = { ...wy, getMusicUrl: (song, type) => apis('kg').getMusicUrl(song, type) }
stub('@renderer/utils/musicSdk', { wy, kg, findMusic: async() => [] })

// 保留选曲、初始化、用户音源请求、缓存读写和播放器重试，仅隔离设备与外部 I/O。
const player = require('@renderer/core/player')
const urlCache = require('@renderer/core/music/urlCache')
const { getOtherSource } = require('@renderer/core/music/utils')
const state = require('@renderer/store/player/state')
const { setUserApi } = require('@renderer/core/apiSource')
require('@renderer/core/useApp/useInitUserApi').default()
require('@renderer/core/useApp/usePlayer/usePlayProgress').default()
require('@renderer/core/useApp/usePlayer/usePlayEvent').default()
require('@renderer/core/useApp/usePlayer/usePlayerEvent').default()
require('@renderer/store/player/recentPlays').useRecentPlays()
const support = { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] }
const ready = scriptRevision => apiStatus({
  params: {
    status: true,
    apiInfo: { id: appSetting['common.apiSource'], scriptRevision, sources: { wy: support, kg: support } },
  },
})
const changeSource = async(id, reply = true) => {
  appSetting['common.apiSource'] = id
  await setUserApi(id)
  if (reply) ready()
}

test.beforeEach(async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  songs = ['A', 'B'].map(id => ({ id, name: id, singer: '', source: 'wy', interval: '01:40', meta: { picUrl: '', _qualitys: { '128k': {} } } }))
  loaded.length = 0
  records.length = 0
  savedLyrics.clear()
  await changeSource('user_api_old')
})
test.afterEach(async() => {
  delete window.__lxPlayTrace
  player.pause()
  if (!window.lx.apiInitPromise[1]) window.lx.apiInitPromise[2](false)
  await flush()
})

test('关闭自动跳过，取址时切至一直未初始化的音源，有限重试后留在原曲并允许手动重试', async t => {
  const old = Promise.withResolvers()
  const requests = t.mock.method(ipc, 'sendUserApiRequest', () => old.promise, { times: 1 })
  player.playList('list', 0)
  await flush()
  assert.equal(requests.mock.callCount(), 1)
  await changeSource('user_api_new', false)
  await flush()
  assert.equal(state.recovery.refreshes, 1)
  t.mock.timers.tick(19999)
  await flush()
  assert.equal(state.recovery.refreshes, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(state.recovery.refreshes, 2)
  t.mock.timers.tick(20000)
  await flush()
  assert.equal(state.status.value, 'heart_noSource')
  assert.equal(state.playMusicInfo.musicInfo.id, 'A')
  assert.equal(state.recovery.refreshes, 2)
  ready()
  old.resolve({ data: { url: 'late' } })
  await flush()
  assert.deepEqual(loaded, [])
  assert.equal(requests.mock.callCount(), 1)
  player.play()
  await flush()
  assert.deepEqual(loaded, ['user_api_new'])
})

test('旧音源已解析、地址缓存写入仍在途时切源，只装载新音源的地址', async t => {
  const saving = Promise.withResolvers()
  const writes = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise, { times: 1 })
  player.playList('list', 0)
  await flush()
  assert.equal(writes.mock.calls[0].arguments[0].url, 'user_api_old')
  assert.deepEqual(loaded, [])
  await changeSource('user_api_new')
  saving.resolve(true)
  await flush()
  assert.deepEqual(loaded, ['user_api_new'])
  assert.equal(state.playMusicInfo.musicInfo.id, 'A')
})

test('读取旧缓存时切源，等待新音源初始化后再请求地址', async t => {
  const reading = Promise.withResolvers()
  const requests = t.mock.method(ipc, 'sendUserApiRequest')
  const reads = t.mock.method(ipc, 'getMusicUrlCache', () => reading.promise, { times: 1 })
  player.playList('list', 0)
  await flush()
  assert.equal(reads.mock.calls[0].arguments[0].providerId, 'user_api_old')
  await changeSource('user_api_new', false)
  reading.resolve(null)
  await flush()
  assert.equal(requests.mock.callCount(), 0)
  ready()
  await flush()
  assert.deepEqual(loaded, ['user_api_new'])
})

const delayFirstTrack = async t => {
  const lyric = Promise.withResolvers()
  const pic = Promise.withResolvers()
  t.mock.method(wy, 'getLyric', () => lyric, { times: 1 })
  t.mock.method(wy, 'getPic', () => pic.promise, { times: 1 })
  player.playList('list', 0)
  await flush()
  assert.equal(state.musicInfo.lrc, null)
  assert.equal(state.musicInfo.pic, '')
  return { lyric, pic }
}
const returnToFirstTrack = async() => {
  player.playList('list', 1)
  await flush()
  player.playList('list', 0)
  await flush()
}

for (const mode of ['在线', '下载回退', '本地匹配']) {
  test(mode + ' A→B→A，旧歌词和封面不覆盖当前播放、歌词缓存或歌单封面', async t => {
    const online = songs[0]
    if (mode === '下载回退') songs[0] = { id: 'download-A', progress: 100, metadata: { musicInfo: online } }
    if (mode === '本地匹配') {
      songs[0] = { ...online, id: 'local-A', source: 'local', meta: { picUrl: '', filePath: '/synthetic/A.mp3' } }
      t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async() => [online])
    }
    const first = await delayFirstTrack(t)
    await returnToFirstTrack()
    const current = () => ({
      lyric: state.musicInfo.lrc,
      raw: state.musicInfo.rawlrc,
      cover: state.musicInfo.pic,
      saved: savedLyrics.get('A')?.lyric,
      local: mode === '本地匹配' ? savedLyrics.get('local-A')?.lyric : undefined,
      listCover: songs[0].meta?.picUrl,
    })
    const expected = {
      lyric: '[00:01.00]A',
      raw: '[00:01.00]A',
      cover: 'cover-A',
      saved: '[00:01.00]A',
      local: mode === '本地匹配' ? '[00:01.00]A' : undefined,
      listCover: mode === '下载回退' ? undefined : 'cover-A',
    }
    assert.deepEqual(current(), expected)
    first.lyric.resolve({ lyric: '[00:01.00]old' })
    first.pic.resolve('cover-old')
    await flush()
    assert.deepEqual(current(), expected)
  })
}

test('同路径换歌时歌词和封面共用新查询，旧匹配迟到不会污染显示、缓存或歌单', async t => {
  const [oldMatch, newMatch] = songs
  const file = '/synthetic/replaced.mp3'
  songs[0] = { ...oldMatch, id: file, source: 'local', meta: { filePath: file, picUrl: '', albumName: '专辑' } }
  const old = Promise.withResolvers()
  const search = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async info => info.name === 'A' ? old.promise : [newMatch])
  const updates = t.mock.method(require('@renderer/store/list/action'), 'updateListMusics')
  player.playList('list', 0)
  await flush()
  assert.equal(search.mock.callCount(), 1)
  songs[0] = { ...songs[0], name: 'B', meta: { ...songs[0].meta } }
  player.playList('list', 0)
  await flush()
  old.resolve([oldMatch])
  await flush()
  assert.deepEqual({
    lyric: state.musicInfo.lrc,
    raw: state.musicInfo.rawlrc,
    cover: state.musicInfo.pic,
    local: savedLyrics.get(file)?.lyric,
    listCover: songs[0].meta.picUrl,
  }, {
    lyric: '[00:01.00]B',
    raw: '[00:01.00]B',
    cover: 'cover-B',
    local: '[00:01.00]B',
    listCover: 'cover-B',
  })
  assert.equal(savedLyrics.has('A'), false)
  assert.equal(updates.mock.callCount(), 1)
  assert.deepEqual(search.mock.calls.map(call => call.arguments[0].name), ['A', 'B'])
})

test('同一对象的歌手、专辑或时长变更会重新匹配，未变的查询仍复用在途和已完成结果', async t => {
  const file = '/synthetic/metadata.mp3'
  const song = { ...songs[0], id: file, source: 'local', meta: { filePath: file, albumName: '首版' } }
  const search = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async({ singer, albumName, interval }) => [
    { ...songs[0], id: [singer, albumName, interval].join('/') },
  ])
  const check = async(expected, count) => {
    const [first, shared] = await Promise.all([getOtherSource(song), getOtherSource({ ...song })])
    assert.equal(first[0].id, expected)
    assert.deepEqual(shared, first)
    assert.deepEqual(await getOtherSource(song), first)
    assert.equal(search.mock.callCount(), count)
  }
  await check('/首版/01:40', 1)
  song.singer = '歌手'
  await check('歌手/首版/01:40', 2)
  song.meta.albumName = '再版'
  await check('歌手/再版/01:40', 3)
  song.interval = '03:12'
  await check('歌手/再版/03:12', 4)
})

test('原地更换专辑后旧匹配最后返回，仍能命中新专辑的有效缓存', async t => {
  const file = '/synthetic/album.mp3'
  const song = { ...songs[0], id: file, source: 'local', meta: { filePath: file, albumName: '首版' } }
  const old = Promise.withResolvers()
  const search = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async info => info.albumName === '首版' ? old.promise : [songs[1]])
  const first = getOtherSource(song)
  song.meta.albumName = '再版'
  const current = getOtherSource(song)
  await flush()
  old.resolve([songs[0]])
  assert.deepEqual(await first, [songs[0]])
  assert.deepEqual(await current, [songs[1]])
  assert.deepEqual(await getOtherSource(song), [songs[1]])
  assert.equal(search.mock.callCount(), 2)
})

test('A→B→A，旧歌词请求失败不覆盖新一轮播放状态', async t => {
  const first = await delayFirstTrack(t)
  await returnToFirstTrack()
  bus.playerPlaying()
  assert.equal(state.status.value, '')
  first.lyric.reject(new Error('old request failed'))
  first.pic.reject(new Error('old cover failed'))
  await flush()
  assert.equal(state.status.value, '')
  assert.equal(state.musicInfo.lrc, '[00:01.00]A')
})

test('A→B→A，新歌词失败时保留当前错误，不能用旧歌词填充', async t => {
  const first = await delayFirstTrack(t)
  const getLyric = wy.getLyric
  t.mock.method(wy, 'getLyric', song => song.id === 'A' ? { promise: Promise.reject(new Error('failed')) } : getLyric(song))
  await returnToFirstTrack()
  assert.equal(state.status.value, 'lyric__load_error')
  first.lyric.resolve({ lyric: '[00:01.00]old' })
  first.pic.resolve('cover-old')
  await flush()
  assert.equal(state.status.value, 'lyric__load_error')
  assert.equal(state.musicInfo.lrc, null)
  assert.equal(savedLyrics.has('A'), false)
})

test('同一首歌刷新取址再暂停，仍能接收选曲时请求的歌词和封面', async t => {
  const current = await delayFirstTrack(t)
  bus.playerError(undefined, state.attempts.current)
  await flush()
  assert.equal(state.recovery.refreshes, 1)
  player.pause()
  current.lyric.resolve({ lyric: '[00:01.00]current' })
  current.pic.resolve('cover-current')
  await flush()
  assert.equal(state.musicInfo.lrc, '[00:01.00]current')
  assert.equal(state.musicInfo.pic, 'cover-current')
})

const { p1Timing, p1Summary, createP1Fixture } = require('./runtime-perf.cjs')
const useOnlinePlay = require('@renderer/components/material/OnlineList/usePlay').default
function traceSelection(t, opId) {
  const events = []
  window.__lxPlayTrace = { opId, record: event => events.push(event) }
  t.mock.method(require('@renderer/store/list/playlistQuery'), 'queryPlaylist', async({ id }) => {
    const index = songs.findIndex(song => song.id === id)
    return { index, total: songs.length, track: songs[index], revision: '1' }
  })
  return events
}

function confirmPlayback(expected) {
  assert.deepEqual(records, [])
  playing(state.attempts.current)
  playing(state.attempts.current)
  assert.deepEqual(records, [expected])
}

const cacheEntry = (key, url = 'cached', expiresAt = null) => ({
  ...key, url, expiresAt, requestSeq: urlCache.nextUrlRequestSeq(), resolvedAt: Date.now(), lastUsedAt: Date.now(),
})
const currentKey = () => ({ musicId: 'A', source: 'wy', quality: '128k', ...urlCache.getCurrentUrlProvider() })

// 用已确认的写入建立发行归属，模拟 SQLite 只返回实际落盘的字段。
async function seedCache(song, entry, memory = false) {
  assert.equal(await urlCache.writeUrlCache(entry, undefined, urlCache.musicRelease(song)), true)
  if (!memory) urlCache.bumpProviderRevision(entry.providerId, entry.providerRevision)
  return urlCache.releaseCacheKey(entry, urlCache.musicRelease(song))
}

for (const memory of [false, true]) {
  test('P2 点播复用' + (memory ? '内存' : 'SQLite') + '命中，只启动一次地址查询，起播只记录一次', async t => {
    const events = traceSelection(t, 11)
    const stored = await seedCache(songs[0], cacheEntry(currentKey()), memory)
    const lookups = t.mock.method(urlCache, 'startUrlRequest')
    const reads = t.mock.method(ipc, 'getMusicUrlCache', async() => ({ ...stored }))
    const requests = t.mock.method(ipc, 'sendUserApiRequest')
    const saves = t.mock.method(ipc, 'saveMusicUrlCache')
    const write = Promise.withResolvers()
    t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
    useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
    await flush()
    assert.deepEqual(loaded, [])
    write.resolve()
    await flush()
    assert.deepEqual(loaded, ['cached'])
    assert.equal(lookups.mock.callCount(), 1)
    assert.equal(reads.mock.callCount(), Number(!memory))
    assert.equal(requests.mock.callCount(), 0)
    assert.equal(saves.mock.callCount(), 0)
    assert.deepEqual(events.slice(-2).map(e => e.name), ['prepareHit', 'urlDone'])
    confirmPlayback('A')
  })
}

for (const different of [false, true]) {
  test('P2 点播准备拒绝未标记发行的旧地址，' + (different ? '按最终原曲重新解析' : '仅解析一次'), async t => {
    const events = traceSelection(t, 22)
    const original = songs[0]
    original.meta.albumId = 'original'
    const candidate = different ? { ...original, meta: { ...original.meta, albumId: 'other' } } : original
    const stored = cacheEntry(currentKey(), 'https://test/original')
    const write = Promise.withResolvers()
    t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
    const reads = t.mock.method(ipc, 'getMusicUrlCache', async() => stored)
    const saves = t.mock.method(ipc, 'saveMusicUrlCache')
    const requests = t.mock.method(ipc, 'sendUserApiRequest')
    useOnlinePlay({ list: [candidate] }, assert.fail).actions.play(0)
    await flush()
    assert.equal(reads.mock.callCount(), 1)
    assert.deepEqual(loaded, [])
    write.resolve()
    await flush()
    assert.deepEqual(loaded, ['user_api_old'])
    assert.equal(events.some(e => e.name === 'prepareHit'), !different)
    assert.equal(events.some(e => e.name === 'urlStart' && e.state === 'direct'), different)
    assert.equal(reads.mock.callCount(), different ? 2 : 1)
    assert.equal(requests.mock.callCount(), different ? 2 : 1)
    assert.equal(saves.mock.callCount(), 1)
    assert.equal(saves.mock.calls[0].arguments[0].providerRevision,
      urlCache.releaseCacheKey(currentKey(), urlCache.musicRelease(original)).providerRevision)
    confirmPlayback('A')
  })
}

test('P2 点播确认前同键刷新已成功，放弃迟到的首源准备并使用新地址', async t => {
  const events = traceSelection(t, 24)
  const write = Promise.withResolvers()
  t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
  const saves = t.mock.method(ipc, 'saveMusicUrlCache')
  const requests = t.mock.method(ipc, 'sendUserApiRequest', async() => ({ data: { url: 'old' } }))
  useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
  await flush()
  assert.equal(requests.mock.callCount(), 1)
  requests.mock.mockImplementation(async() => ({ data: { url: 'fresh' } }))
  await require('@renderer/core/music').getMusicUrl({ musicInfo: songs[0], isRefresh: true })
  write.resolve()
  await flush()
  assert.deepEqual(loaded, ['fresh'])
  assert.equal(requests.mock.callCount(), 2)
  assert.deepEqual(saves.mock.calls.map(c => c.arguments[0].url), ['fresh'])
  assert.ok(events.some(e => e.name === 'prepareMiss'))
  confirmPlayback('A')
})

for (const saved of [false, true]) {
  test('点播保存先抛错，同曲刷新随后保存' + (saved ? '成功，改播新地址' : '失败，沿用点播地址') + '且不再取址', async t => {
    const events = traceSelection(t, 25)
    const clickSave = Promise.withResolvers()
    const refreshSave = Promise.withResolvers()
    const errors = t.mock.method(console, 'error', () => {})
    const saves = t.mock.method(ipc, 'saveMusicUrlCache', entry => entry.url === 'click' ? clickSave.promise : refreshSave.promise)
    const requests = t.mock.method(ipc, 'sendUserApiRequest', async() => { throw Error('source offline') })
    requests.mock.mockImplementationOnce(async() => ({ data: { url: 'click' } }))
    requests.mock.mockImplementationOnce(async() => ({ data: { url: 'fresh' } }), 1)
    useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
    await flush()
    const refresh = require('@renderer/core/music').getMusicUrl({ musicInfo: songs[0], isRefresh: true })
    await flush()
    assert.deepEqual(saves.mock.calls.map(c => c.arguments[0].url), ['click', 'fresh'])
    clickSave.reject(Error('click cache unavailable'))
    await flush()
    const requestsBeforeReply = requests.mock.callCount()
    assert.deepEqual(loaded, [])
    if (saved) refreshSave.resolve(true)
    else refreshSave.reject(Error('refresh cache unavailable'))
    assert.equal(await refresh, 'fresh')
    await flush()
    assert.equal(requestsBeforeReply, 2)
    assert.equal(requests.mock.callCount(), 2)
    assert.equal(errors.mock.callCount(), saved ? 1 : 2)
    assert.deepEqual(loaded, [saved ? 'fresh' : 'click'])
    assert.ok(events.some(e => e.name === (saved ? 'prepareMiss' : 'prepareHit')))
    confirmPlayback('A')
  })
}

test('P2 清缓存时旧 SQLite 读取尚未返回，只由正式路径发起一次新请求', async t => {
  const events = traceSelection(t, 18)
  const read = Promise.withResolvers()
  const write = Promise.withResolvers()
  const key = currentKey()
  t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
  const reads = t.mock.method(ipc, 'getMusicUrlCache', () => read.promise, { times: 1 })
  const requests = t.mock.method(ipc, 'sendUserApiRequest')
  useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
  await flush()
  assert.equal(reads.mock.callCount(), 1)
  urlCache.clearUrlCache()
  read.resolve(cacheEntry(key, 'old'))
  await flush()
  assert.equal(requests.mock.callCount(), 0)
  write.resolve()
  await flush()
  assert.equal(requests.mock.callCount(), 1)
  assert.deepEqual(loaded, ['user_api_old'])
  assert.ok(events.some(e => e.name === 'urlStart' && e.state === 'direct'))
  confirmPlayback('A')
})

for (const reason of ['过期', '清缓存', '切源', '同脚本重载', '账号版本', '刷新覆盖', '同 ID 不同发行', '音质变化']) {
  test('P2 准备命中后' + reason + '，按最终选择正式取址', async t => {
    const events = traceSelection(t, 12)
    const account = require('@renderer/store/heartMode/account').account
    const now = Date.now()
    t.mock.method(Date, 'now', () => now)
    if (reason === '音质变化') {
      songs[0].meta._qualitys['320k'] = {}
      require('@renderer/store').qualityList.value.wy = ['128k', '320k']
    }
    await seedCache(songs[0], cacheEntry(currentKey(), 'old', now + 100), true)
    const write = Promise.withResolvers()
    t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
    useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
    await flush()
    assert.deepEqual(loaded, [])
    if (reason === '过期') Date.now.mock.mockImplementation(() => now + 100)
    if (reason === '清缓存') urlCache.clearUrlCache()
    if (reason === '切源') await changeSource('user_api_new')
    if (reason === '同脚本重载') {
      const { providerId, providerRevision } = urlCache.getCurrentUrlProvider()
      urlCache.bumpProviderRevision(providerId, providerRevision)
    }
    if (reason === '账号版本') {
      account.value = { ...account.value, revision: account.value.revision + 1 }
      t.mock.method(require('@renderer/core/music'), 'getMusicUrl', async() => 'current-account')
    }
    if (reason === '刷新覆盖') await urlCache.writeUrlCache(cacheEntry(currentKey(), 'fresh'), undefined, urlCache.musicRelease(songs[0]))
    if (reason === '同 ID 不同发行') songs[0] = { ...songs[0], meta: { ...songs[0].meta, albumId: 'another' } }
    if (reason === '音质变化') {
      appSetting['player.playQuality'] = '320k'
      t.after(() => { appSetting['player.playQuality'] = '128k' })
    }
    write.resolve()
    await flush()
    assert.ok(events.some(e => e.name === 'urlStart' && e.state === 'direct'))
    assert.deepEqual(loaded, [reason === '刷新覆盖' ? 'fresh' : reason === '账号版本' ? 'current-account' : appSetting['common.apiSource']])
    confirmPlayback('A')
  })
}

for (const mode of ['无分组', '单平台', '手选发行']) {
  for (const failure of ['缺失', '超时']) {
    test('P2 ' + mode + '首源' + failure + '，写入确认后只尝试一次备用来源', async t => {
      const events = traceSelection(t, 13)
      const write = Promise.withResolvers()
      const primary = Promise.withResolvers()
      t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
      const song = songs[0]
      const other = { ...songs[1], source: 'kg' }
      const playback = [{ song, quality: '128k', allowSearchFallback: mode === '单平台' }]
      if (mode === '手选发行') playback.push({ song: other, quality: '128k' })
      const sourceGroups = mode === '无分组' ? undefined : new Map([[song.id, { playback }]])
      const find = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async() => [song, other])
      const reads = t.mock.method(ipc, 'getMusicUrlCache')
      const first = t.mock.method(wy, 'getMusicUrl', () => {
        if (failure === '缺失') throw Error('missing')
        return primary
      })
      const second = t.mock.method(kg, 'getMusicUrl', () => ({ promise: Promise.resolve({ url: 'other', type: '128k' }) }))
      const saves = t.mock.method(ipc, 'saveMusicUrlCache')
      useOnlinePlay({ list: songs, sourceGroups }, assert.fail).actions.play(0)
      await flush()
      assert.equal(first.mock.callCount(), Number(mode !== '单平台'))
      assert.equal(find.mock.callCount(), 0)
      assert.equal(second.mock.callCount(), 0)
      assert.deepEqual(loaded, [])
      write.resolve()
      await flush()
      if (failure === '超时') primary.reject(Error('timeout'))
      await flush()
      assert.deepEqual(loaded, ['other'])
      assert.equal(first.mock.callCount(), 1)
      assert.equal(second.mock.callCount(), 1)
      assert.equal(find.mock.callCount(), Number(mode !== '手选发行'))
      assert.deepEqual(reads.mock.calls.map(c => c.arguments[0].musicId), ['A', 'B'])
      assert.deepEqual(saves.mock.calls.map(c => c.arguments[0].musicId), ['B'])
      assert.ok(events.some(e => e.name === 'urlSourceToggle'))
      assert.deepEqual(events.filter(e => e.name === 'urlSourceToggle').map(e => e.state), [mode === '单平台' ? 'direct' : 'prepared'])
      confirmPlayback('A')
    })
  }
}

for (const direct of [false, true]) {
  test('P3 ' + (direct ? '直接取址' : '无分组点播') + '查找备用源时先提示，选中备用歌曲才计一次换源', async t => {
    const events = traceSelection(t, 23)
    const search = Promise.withResolvers()
    t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', () => search.promise)
    const first = t.mock.method(wy, 'getMusicUrl', () => { throw Error('missing') })
    const backup = t.mock.method(kg, 'getMusicUrl', () => ({ promise: Promise.resolve({ type: '128k', url: 'other' }) }))
    if (direct) await player.playListById('list', 'A')
    else useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
    await flush()
    const toggles = () => events.filter(event => event.name === 'urlSourceToggle')
    assert.equal(state.status.value, 'toggle_source_try')
    assert.equal(toggles().length, 0)
    search.resolve([{ ...songs[1], source: 'kg' }])
    await flush()
    assert.equal(first.mock.callCount(), 1)
    assert.equal(backup.mock.callCount(), 1)
    assert.deepEqual(toggles().map(e => [e.attempt, e.state]), [[state.attempts.current, direct ? 'direct' : 'prepared']])
    assert.deepEqual(loaded, ['other'])
  })
}

for (const action of ['写入失败', '暂停', 'A→B→C']) {
  test('P2 预取后' + action + '，取消或失败的点播不装载、不记录最近播放', async t => {
    traceSelection(t, 14)
    songs.push({ ...songs[1], id: 'C', name: 'C' })
    const writes = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
    t.mock.method(require('@renderer/store/list/action'), 'addListMusics', (_, [song]) => writes[songs.indexOf(song)].promise)
    const dialog = t.mock.method(require('@renderer/plugins/Dialog'), 'dialog', () => {})
    const saves = t.mock.method(ipc, 'saveMusicUrlCache')
    t.mock.method(ipc, 'sendUserApiRequest', async({ data }) => ({ data: { url: data.info.musicInfo.id } }))
    const { actions } = useOnlinePlay({ list: songs }, assert.fail)
    actions.play(0)
    await flush()
    if (action === '写入失败') {
      t.mock.method(console, 'error', () => {})
      writes[0].reject(Error('write failed'))
    } else if (action === '暂停') {
      player.pause()
      writes[0].resolve()
    } else {
      actions.play(1)
      await flush()
      actions.play(2)
      await flush()
      writes[2].resolve()
      await flush()
      writes[1].resolve()
      writes[0].resolve()
    }
    await flush()
    const expected = action === 'A→B→C' ? ['C'] : []
    assert.deepEqual(loaded, expected)
    assert.deepEqual(saves.mock.calls.map(c => c.arguments[0].musicId), expected)
    assert.equal(dialog.mock.callCount(), Number(action === '写入失败'))
    if (expected.length) confirmPlayback('C')
    else assert.deepEqual(records, [])
  })
}

test('P2 跨平台手选既定发行和音质，缓存命中不请求默认平台或模糊搜索', async t => {
  const events = traceSelection(t, 15)
  const { resolveGroup } = require('@renderer/store/search/music/groups')
  const manual = songs[1] = { ...songs[1], source: 'kg', meta: { albumAudioId: 'release', _qualitys: { '128k': {}, '320k': {} } } }
  const group = resolveGroup(songs, { wy: ['128k'], kg: ['128k', '320k'] }, '128k', 'kg:320k')
  assert.equal(group.selected.song, manual)
  const find = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic')
  const requests = t.mock.method(ipc, 'sendUserApiRequest')
  const stored = await seedCache(manual, cacheEntry({ ...currentKey(), musicId: 'B', source: 'kg', quality: '320k' }, 'manual'))
  const reads = t.mock.method(ipc, 'getMusicUrlCache', async() => ({ ...stored }))
  useOnlinePlay({ list: songs, sourceGroups: new Map([[manual.id, group]]) }, assert.fail).playRelease(manual)
  await flush()
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [urlCache.releaseCacheKey({
    ...currentKey(), musicId: 'B', source: 'kg', quality: '320k',
  }, urlCache.musicRelease(manual))])
  assert.equal(requests.mock.callCount(), 0)
  assert.equal(find.mock.callCount(), 0)
  assert.deepEqual(loaded, ['manual'])
  assert.equal(events.at(-2).name, 'prepareHit')
  confirmPlayback('B')
})

test('连续返回过期地址时有限刷新，不得装载或记为起播', async t => {
  const getUrl = t.mock.method(wy, 'getMusicUrl', () => ({
    promise: Promise.resolve({ url: 'expired', type: '128k', expiresAt: Date.now() - 1 }),
  }))
  player.playList('list', 0)
  await flush()
  assert.equal(getUrl.mock.callCount(), 1 + state.MAX_FAULT_REFRESHES)
  assert.deepEqual(loaded, [])
  assert.deepEqual(records, [])
})

for (const mode of ['普通播放', '无分组换源', '指定发行换源']) {
  test('保存应答到达时地址已过期，只装载重新取得的地址 ' + mode, async t => {
    traceSelection(t, 98)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const other = { ...songs[1], source: 'kg' }
    t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async() => [other])
    const gate = Promise.withResolvers()
    const save = t.mock.method(ipc, 'saveMusicUrlCache', () => gate.promise, { times: 1 })
    let requests = 0
    const resolve = () => ({ promise: Promise.resolve(++requests === 1
      ? { url: 'expired', type: '128k', expiresAt: now + 100 }
      : { url: 'fresh', type: '128k', expiresAt: now + 1000 }) })
    t.mock.method(wy, 'getMusicUrl', () => {
      if (mode !== '普通播放') throw Error('missing')
      return resolve()
    })
    t.mock.method(kg, 'getMusicUrl', resolve)
    if (mode === '普通播放') player.playList('list', 0)
    else {
      const playback = [{ song: songs[0], quality: '128k' }, { song: other, quality: '128k' }]
      const sourceGroups = mode === '指定发行换源' ? new Map([[songs[0].id, { playback }]]) : undefined
      useOnlinePlay({ list: songs, sourceGroups }, assert.fail).actions.play(0)
    }
    await flush()
    assert.equal(save.mock.calls[0].arguments[0].expiresAt, now + 100)
    assert.deepEqual(loaded, [])
    now += 100
    gate.resolve(true)
    await flush()
    assert.deepEqual(loaded, ['fresh'])
    assert.equal(requests, 2)
    confirmPlayback('A')
  })
}

for (const mode of ['成功', '拒绝', '异常', '切源', '暂停']) {
  test('P2 首源已准备，缓存保存应答前不装载，' + mode, async t => {
    const events = traceSelection(t, 16)
    const gate = Promise.withResolvers()
    const error = t.mock.method(console, 'error', () => {})
    const saves = t.mock.method(ipc, 'saveMusicUrlCache', () => gate.promise, { times: 1 })
    const requests = t.mock.method(ipc, 'sendUserApiRequest')
    useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
    await flush()
    const attempt = state.attempts.current
    assert.equal(saves.mock.callCount(), 1)
    assert.equal(saves.mock.calls[0].arguments[0].url, 'user_api_old')
    assert.deepEqual(loaded, [])
    assert.deepEqual(records, [])
    assert.equal(await urlCache.readUrlCache(currentKey()), null)
    if (mode === '切源') await changeSource('user_api_new')
    if (mode === '暂停') player.pause()
    if (mode === '异常') gate.reject(Error('cache unavailable'))
    else gate.resolve(mode !== '拒绝')
    await flush()
    assert.equal(error.mock.callCount(), Number(mode === '异常'))
    assert.equal(requests.mock.callCount(), mode === '切源' ? 2 : 1)
    assert.equal(state.playMusicInfo.musicInfo.id, 'A')
    if (mode !== '切源') assert.equal(state.attempts.current, attempt)
    assert.deepEqual(loaded, mode === '暂停' ? [] : [appSetting['common.apiSource']])
    if (mode === '暂停') assert.deepEqual(records, [])
    else confirmPlayback('A')
    assert.deepEqual(events.filter(e => e.name === 'playbackStarted').map(e => e.attempt), mode === '暂停' ? [] : [state.attempts.current])
    if (mode === '成功') assert.equal(await urlCache.readUrlCache(currentKey()), 'user_api_old')
    if (['拒绝', '异常', '暂停'].includes(mode)) assert.equal(await urlCache.readUrlCache(currentKey()), null)
  })
}

async function startPlaylistSave(t) {
  const saving = Promise.withResolvers()
  const error = t.mock.method(console, 'error', () => {})
  const saves = t.mock.method(ipc, 'saveMusicUrlCache')
  saves.mock.mockImplementationOnce(() => saving.promise)
  player.playList('list', 0)
  await flush()
  assert.deepEqual(saves.mock.calls.map(c => c.arguments[0].url), ['user_api_old'])
  assert.deepEqual(loaded, [])
  assert.deepEqual(records, [])
  return {
    attempt: state.attempts.current,
    saves,
    async reply(result) {
      if (result === '异常') saving.reject(Error('cache unavailable'))
      else saving.resolve(result === '成功')
      await flush()
      assert.equal(error.mock.callCount(), Number(result === '异常'))
    },
  }
}

for (const reply of ['成功', '拒绝', '异常']) {
  test('P2b 开启自动跳过，歌单地址保存' + reply + '，原曲只取址并装载一次', async t => {
    const autoSkip = appSetting['player.autoSkipOnError']
    appSetting['player.autoSkipOnError'] = true
    t.after(() => { appSetting['player.autoSkipOnError'] = autoSkip })
    const requests = t.mock.method(ipc, 'sendUserApiRequest')
    const pending = await startPlaylistSave(t)
    assert.equal(await urlCache.readUrlCache(currentKey()), null)
    await pending.reply(reply)
    // 在媒体报 playing 前走完错误跳歌的等待期，避免起播清掉误设的定时器。
    t.mock.timers.tick(5000)
    await flush()
    assert.equal(requests.mock.callCount(), 1)
    assert.equal(pending.saves.mock.callCount(), 1)
    assert.equal(state.attempts.current, pending.attempt)
    assert.equal(state.playMusicInfo.musicInfo.id, 'A')
    assert.deepEqual(loaded, ['user_api_old'])
    assert.equal(await urlCache.readUrlCache(currentKey()), reply === '成功' ? 'user_api_old' : null)
    confirmPlayback('A')
  })

  test('P2b 歌单取址保存中切源，旧保存' + reply + '，等新音源就绪后只装载并起播一次', async t => {
    const events = traceSelection(t, 19)
    const pending = await startPlaylistSave(t)
    await changeSource('user_api_new', false)
    await pending.reply(reply)
    assert.deepEqual(loaded, [])
    assert.deepEqual(records, [])
    ready()
    await flush()
    assert.deepEqual(pending.saves.mock.calls.map(c => c.arguments[0].url), ['user_api_old', 'user_api_new'])
    assert.deepEqual(loaded, ['user_api_new'])
    assert.notEqual(state.attempts.current, pending.attempt)
    playing(pending.attempt)
    confirmPlayback('A')
    assert.deepEqual(events.filter(e => e.name === 'playbackStarted').map(e => e.attempt), [state.attempts.current])
    assert.equal(await urlCache.readUrlCache(currentKey()), 'user_api_new')
  })
}

test('P2b 保存中 A→B→同一脚本 A，旧尝试取消，只有重取的地址能起播', async t => {
  const events = traceSelection(t, 20)
  const original = currentKey()
  const saving = Promise.withResolvers()
  const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise, { times: 1 })
  t.mock.method(ipc, 'sendUserApiRequest', async() => ({ data: { url: 'first-A' } }), { times: 1 })
  player.playList('list', 0)
  await flush()
  const first = state.attempts.current
  assert.equal(save.mock.calls[0].arguments[0].url, 'first-A')
  await changeSource('user_api_new')
  await changeSource('user_api_old', false)
  ready(original.providerRevision)
  assert.deepEqual(currentKey(), original)
  assert.deepEqual(loaded, [])
  saving.resolve(true)
  await flush()
  const current = state.attempts.current
  assert.notEqual(current, first)
  assert.deepEqual(events.filter(e => e.name === 'urlDone').map(e => [e.attempt, e.state]), [[first, 'cancelled'], [current, 'success']])
  assert.deepEqual(loaded, ['user_api_old'])
  assert.equal(await urlCache.readUrlCache(original), 'user_api_old')
  playing(first)
  confirmPlayback('A')
})

test('P2b 点播 A 保存未回复时改播 B，B 起播后迟到的 A 不抢播', async t => {
  traceSelection(t, 21)
  const keyA = currentKey()
  const saving = Promise.withResolvers()
  const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise, { times: 1 })
  t.mock.method(ipc, 'sendUserApiRequest', async({ data }) => ({ data: { url: data.info.musicInfo.id } }))
  const { actions } = useOnlinePlay({ list: songs }, assert.fail)
  actions.play(0)
  await flush()
  const first = state.attempts.current
  assert.equal(save.mock.calls[0].arguments[0].url, 'A')
  assert.deepEqual(loaded, [])
  actions.play(1)
  await flush()
  assert.deepEqual(loaded, ['B'])
  confirmPlayback('B')
  saving.resolve(true)
  await flush()
  playing(first)
  assert.deepEqual(loaded, ['B'])
  assert.deepEqual(records, ['B'])
  assert.equal(state.playMusicInfo.musicInfo.id, 'B')
  assert.equal(await urlCache.readUrlCache(keyA), null)
  assert.equal(await urlCache.readUrlCache({ ...keyA, musicId: 'B' }), 'B')
})

test('P2 全部来源失败不装载、不记录，手选发行不越界搜索', async t => {
  traceSelection(t, 17)
  const playback = songs.map(song => ({ song, quality: '128k' }))
  const find = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic')
  const requests = t.mock.method(ipc, 'sendUserApiRequest', async() => { throw Error('unavailable') })
  useOnlinePlay({ list: songs, sourceGroups: new Map([['A', { playback }]]) }, assert.fail).actions.play(0)
  await flush()
  assert.equal(find.mock.callCount(), 0)
  assert.deepEqual(requests.mock.calls.map(c => c.arguments[0].data.info.musicInfo.id), ['A', 'B', 'A', 'B', 'A', 'B'])
  assert.deepEqual(loaded, [])
  assert.deepEqual(records, [])
})

for (const single of [false, true]) {
  test('P1 在线列表' + (single ? '单平台等待写入后取址' : '首源与写入重叠，提交前不装载'), async t => {
    const events = traceSelection(t, 7)
    const write = Promise.withResolvers()
    t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
    const request = t.mock.method(ipc, 'sendUserApiRequest')
    const song = songs[0]
    song.name = 'private-title'
    const playback = [{ song, quality: '128k', allowSearchFallback: single }]
    const sourceGroups = new Map([[song.id, { playback }]])
    useOnlinePlay({ list: songs, sourceGroups }, assert.fail).actions.play(0)
    await flush()
    assert.deepEqual(loaded, [])
    assert.equal(request.mock.callCount(), single ? 0 : 1)
    assert.deepEqual(events.map(e => e.name), single
      ? ['playStart', 'addListStart']
      : ['playStart', 'prepareStart', 'urlStart', 'addListStart'])
    write.resolve()
    await flush()
    assert.deepEqual(loaded, ['user_api_old'])
    assert.equal(request.mock.callCount(), 1)
    assert.equal(events[0].state, single ? 'single' : 'online')
    assert.deepEqual(events.slice(-6).map(e => e.name), [
      'addListDone', 'locateStart', 'locateDone', 'selectionDone', single ? 'urlStart' : 'prepareHit', 'urlDone',
    ])
    assert.equal(events.at(-1).attempt, state.attempts.current)
    assert.ok(events.every((e, i) => e.opId === 7 && Number.isFinite(e.at) && (!i || e.at >= events[i - 1].at)))
    assert.doesNotMatch(JSON.stringify(events), /private-title|user_api_old|songId|musicInfo|providerId|requestKey/)
  })
}

test('P1 歌单点播不写列表，重试保留操作号，采集器异常不阻断播放', async t => {
  const events = traceSelection(t, 8)
  const writes = t.mock.method(require('@renderer/store/list/action'), 'addListMusics')
  await player.playListById('list', 'A')
  await flush()
  const first = state.attempts.current
  bus.playerError(undefined, first)
  await flush()
  assert.equal(writes.mock.callCount(), 0)
  assert.deepEqual(events.map(e => e.name), [
    'playStart', 'locateStart', 'locateDone', 'selectionDone', 'urlStart', 'urlDone',
    'selectionDone', 'urlStart', 'urlDone',
  ])
  assert.deepEqual(events.filter(e => e.name === 'urlStart').map(e => [e.opId, e.attempt, e.state]),
    [[8, first, 'direct'], [8, first + 1, 'refresh']])
  window.__lxPlayTrace.record = () => { throw new Error('diagnostic') }
  await player.playListById('list', 'B')
  await flush()
  assert.deepEqual(loaded, ['user_api_old', 'user_api_old', 'user_api_old'])
})

test('P1 暂停后旧准备应答不能记到下一操作', async t => {
  const events = traceSelection(t, 9)
  const write = Promise.withResolvers()
  t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
  useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
  await flush()
  player.pause()
  assert.equal(events.at(-1).state, 'cancelled')
  const next = []
  window.__lxPlayTrace = { opId: 10, record: e => next.push(e) }
  write.resolve()
  await flush()
  assert.deepEqual(next, [])
  assert.deepEqual(loaded, [])
})

test('P1 缓存保存按时间区间扣除并行写入、取址与点击前预载，重试分段不重复累计', () => {
  const events = [
    [0, 'urlCacheSaveStart'], [4, 'urlCacheSaveDone'],
    [10, 'playStart'], [11, 'selectionDone'], [11, 'urlStart'], [12, 'urlCacheSaveStart'],
    [14, 'addListStart'], [16, 'urlSourceStart'], [19, 'addListDone'], [21, 'urlSourceDone'],
    [25, 'urlCacheSaveDone'], [26, 'urlDone', 'success'], [30, 'mediaError'],
    [31, 'selectionDone', 'refresh'], [35, 'urlDone', 'success'], [40, 'playbackStarted'], [45, 'clockAdvance'],
  ].map(([at, name, state]) => ({ at, name, state }))
  const success = { clickAt: 9, events, opId: 1, outcome: 'success', requestCount: 2, retryCount: 1, toggleCount: 0, mediaRequests: 2, responseBytes: 44, waitingCount: 0 }
  assert.deepEqual(p1Timing(success), {
    totalMs: 31, stages: { selection: 2, url: 19, media: 10, handoff: 0 },
    saveMs: 17, saveWaitMs: 6, writeMs: 5, locateMs: 0, writeUrlOverlapMs: 5, writeSourceOverlapMs: 3,
  })
  const failures = ['cancelled', 'failed', 'timeout'].map((outcome, i) => ({ ...success, opId: i + 2, outcome, events: [] }))
  const result = p1Summary([success, ...failures])
  assert.deepEqual([result.samples, result.successCount, result.failureCount, result.successRate, result.cancelledCount, result.timeoutCount], [4, 1, 3, 0.25, 1, 1])
  assert.deepEqual([result.p50Ms, result.p95Ms, result.maxMs, result.requestCount, result.retryCount], [31, 31, 31, 8, 4])
  assert.deepEqual(result.bottlenecks, ['url', 'media', 'selection', 'handoff'])
  assert.equal(p1Summary(failures).p50Ms, null)
})

test('P1 协议仅应答合成媒体，首地址断流，刷新后返回有效 Range', async() => {
  const fixture = createP1Fixture()
  const job = fixture.begin({ sourceMs: 0, mediaMs: 0, interrupt: true }, 1)
  const resolve = () => fixture.handle('winMain_request_user_api', {
    data: { source: 'kw', action: 'musicUrl', info: { musicInfo: { songmid: 1 }, type: '128k' } },
  })
  const first = await resolve()
  const broken = await fixture.respond(new Request(first.data.url))
  assert.ok((await broken.arrayBuffer()).byteLength < Number(broken.headers.get('content-length')))
  const refresh = await resolve()
  const valid = await fixture.respond(new Request(refresh.data.url, { headers: { range: 'bytes=44-' } }))
  assert.equal(valid.status, 206)
  assert.equal(valid.headers.get('content-range'), 'bytes 44-320043/320044')
  assert.equal((await valid.arrayBuffer()).byteLength, 320000)
  assert.deepEqual([job.requests, job.mediaRequests, job.breaks], [2, 2, 1])
  assert.equal((await fixture.respond(new Request('https://other.invalid/'))).status, 404)
})

for (const refresh of ['已保存', '保存中', '被拒绝', '不同发行']) {
  test('首源准备失败后并发刷新' + refresh + '，只复用同发行已确认地址', async t => {
    traceSelection(t, 71)
    const write = Promise.withResolvers()
    const saving = Promise.withResolvers()
    t.mock.method(require('@renderer/store/list/action'), 'addListMusics', () => write.promise)
    const search = t.mock.method(require('@renderer/utils/musicSdk'), 'findMusic', async() => [{ ...songs[1], source: 'kg' }])
    const first = t.mock.method(wy, 'getMusicUrl')
    first.mock.mockImplementationOnce(() => { throw Error('missing') })
    t.mock.method(kg, 'getMusicUrl', () => ({ promise: Promise.resolve({ type: '128k', url: 'other' }) }))
    t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise, { times: 1 })
    useOnlinePlay({ list: songs }, assert.fail).actions.play(0)
    await flush()
    assert.equal(first.mock.callCount(), 1)
    const original = songs[0]
    const musicInfo = refresh === '不同发行' ? { ...original, meta: { ...original.meta, albumId: 'other' } } : original
    const pending = require('@renderer/core/music').getMusicUrl({ musicInfo, isRefresh: true })
    await flush()
    if (refresh !== '保存中') {
      saving.resolve(refresh !== '被拒绝')
      await pending
    }
    write.resolve()
    await flush()
    if (refresh === '保存中') {
      assert.deepEqual(loaded, [])
      saving.resolve(true)
      await pending
      await flush()
    }
    const hit = refresh === '已保存' || refresh === '保存中'
    assert.deepEqual(loaded, [hit ? 'user_api_old' : 'other'])
    assert.equal(first.mock.callCount(), 2)
    assert.equal(search.mock.callCount(), Number(!hit))
    confirmPlayback('A')
  })
}
