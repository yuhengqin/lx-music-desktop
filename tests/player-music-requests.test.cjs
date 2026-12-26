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
stub('@renderer/store/list/action', { getListMusicsFromCache: () => songs, async updateListMusics() {} })
stub('@renderer/store/list/state', {})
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
