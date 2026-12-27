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
stub('@renderer/plugins/Dialog', {})
stub('@renderer/plugins/i18n', { useI18n: () => window.i18n.t })
stub('@renderer/plugins/player', {
  tracePlay: require('@renderer/plugins/player').tracePlay,
  async setResource(url) { loaded.push(url) },
  isEmpty: () => true,
  getCurrentTime: () => 0,
  setStop() {},
  setPause() {},
  onTimeupdate() {},
  onVisibilityChange() {},
})
stub('@renderer/store', { userApi: {}, qualityList: vue.ref({}), apiSource: vue.ref('') })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/store/download/state', { downloadList: [] })
stub('@renderer/store/download/utils', { buildSavePath: () => '' })
stub('@renderer/store/list/action', { getListMusicsFromCache: () => songs, async updateListMusics() {}, async addListMusics() {} })
stub('@renderer/store/list/state', { defaultList: { id: 'default' } })
stub('@renderer/store/dislikeList', {})
stub('@renderer/core/dislikeList', {})
stub('@renderer/core/player/heartMode', { exitHeart() {} })
stub('@renderer/utils/ipc', ipc)
stub('@renderer/utils/music', { getLocalFilePath: async song => song.meta.filePath, getDownloadFilePath: async() => '' })
stub('@renderer/utils', { toOldMusicInfo: info => info, toNewMusicInfo: info => info })
const { apis } = require('@renderer/utils/musicSdk/api-source')
const wy = {
  getMusicUrl: (song, type) => apis('wy').getMusicUrl(song, type),
  getLyric: song => ({ promise: Promise.resolve({ lyric: '[00:01.00]' + song.id, tlyric: '', lxlyric: '', rlyric: '' }) }),
  getPic: async song => 'cover-' + song.id,
}
stub('@renderer/utils/musicSdk', { wy, findMusic: async() => [] })

// 保留选曲、初始化、用户音源请求、缓存读写和播放器重试，仅隔离设备与外部 I/O。
const player = require('@renderer/core/player')
const { getOtherSource } = require('@renderer/core/music/utils')
const state = require('@renderer/store/player/state')
const { setUserApi } = require('@renderer/core/apiSource')
require('@renderer/core/useApp/useInitUserApi').default()
require('@renderer/core/useApp/usePlayer/usePlayProgress').default()
require('@renderer/core/useApp/usePlayer/usePlayEvent').default()
const ready = () => apiStatus({
  params: {
    status: true,
    apiInfo: { id: appSetting['common.apiSource'], sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } },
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
