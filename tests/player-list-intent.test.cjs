const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: flush } = require('node:timers/promises')
const { PLAYER_EVENT_NAME: channels } = require('@common/ipcNames')
const { AppEvent } = require('@renderer/event/appEvent')
const vue = require('vue')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const songs = (...ids) => ids.map(id => ({ id, name: id, singer: '', source: 'wy', interval: '01:40', meta: {} }))
const bus = new AppEvent()
global.window = { app_event: bus, lxData: {}, lx: { apiInitPromise: [Promise.resolve(true), true] }, i18n: { t: key => key } }

const appSetting = vue.reactive({ 'player.isSavePlayTime': true, 'player.autoSkipOnError': false })
const listeners = new Map()
const downloads = []
const loaded = []
const userApi = {}
let reply, saved, onLink, apiStatus
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
stub('@common/utils/vueRouter', { useRouter() {}, useRoute() {} })
stub('@common/utils', { throttle: require('@common/utils/common').throttle, log: { error: assert.fail } })
stub('@common/utils/electron', {})
stub('@renderer/utils', { getRandom: () => 0 })
stub('@renderer/utils/searchNavigation', {})
stub('@renderer/utils/musicSdk', { init() {} })
stub('@renderer/plugins/Dialog', { dialog: assert.fail })
stub('@renderer/plugins/i18n', { useI18n: () => window.i18n.t })
stub('@renderer/store', { userApi, qualityList: vue.ref({}) })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/utils/data', {})
stub('@renderer/store/download/state', { downloadList: downloads })
stub('@renderer/store/download/action', { getDownloadList: async() => downloads })
// 使用内存 SQLite 和渲染端列表缓存，模拟主进程已写入、覆盖通知已送达但应答仍在途。
const db = new (require('better-sqlite3'))(':memory:')
test.after(() => db.close())
for (const schema of require('@main/worker/dbService/tables').default.values()) db.exec(schema)
stub('@main/worker/dbService/db', { getDB: () => db })
const storage = require('@main/worker/dbService/modules/list')
const { queryMusicInfoByListId } = require('@main/worker/dbService/modules/list/dbHelper')
const persistedIds = () => queryMusicInfoByListId('temp').map(row => row.id)
storage.setMusicListCacheLimit(1)
stub('@common/rendererIpc', {
  rendererOn: (name, fn) => listeners.set(name, fn),
  async rendererInvoke(name, params) {
    if (name === channels.list_get) return []
    if (name === channels.list_query) {
      const { listId, type, id, offset, limit } = params
      const rows = lists.get(listId) ?? []
      const index = rows.findIndex(song => song.id === id)
      return { type, revision: '1', index, track: rows[index] ?? null, rows: rows.slice(offset, offset + limit), total: rows.length }
    }
    if (name === channels.list_music_get) return structuredClone(storage.getListMusics(params))
    if (name === channels.list_source_data_get) return structuredClone(storage.getSourceListData(params))
    assert.equal(name, channels.list_music_overwrite)
    storage.musicOverwrite(params.listId, structuredClone(params.musicInfos))
    listeners.get(name)({ params: structuredClone(params) })
    await reply?.promise
  },
})
const { allMusicList: lists, tempListMeta, defaultList } = require('@renderer/store/list/state')
Object.assign(defaultList, { id: 'list', name: 'MyList' })
const list = require('@renderer/store/list/action')
list.registerAction(ids => bus.myListUpdate(ids))
const online = { getListDetailAll: async() => [], getListDetail: async() => ({ list: songs('first') }) }
stub('@renderer/store/songList/action', online)
stub('@renderer/store/dislikeList', { dislikeInfo: {} })
stub('@renderer/core/dislikeList', { registerRemoteDislikeAction() {}, initDislikeInfo() {} })
stub('@renderer/core/player/heartMode', { exitHeart() {}, cancelPreparation() {} })
stub('@renderer/core/player/heartResume', {})
stub('@renderer/core/apiSource', { setUserApi: async() => {} })
const source = { getOtherSource: async() => [] }
stub('@renderer/core/music/utils', source)
const ipc = {
  savePlayInfo(info) { saved = structuredClone(info) },
  getPlayInfo: async() => structuredClone(saved),
  getHeartQueue: async() => null,
  onDeeplink(fn) { onLink = fn },
  clearEnvParamsDeeplink() {},
  focusWindow() {},
  onUserApiStatus(fn) { apiStatus = fn },
  onShowUserApiUpdateAlert() {},
  getUserApiList: async() => [],
  userApiRequestCancel() {},
  sendUserApiRequest: async() => ({ data: { url: 'new' } }),
}
stub('@renderer/utils/ipc', ipc)
stub('@renderer/plugins/player', {
  async setResource(url) { loaded.push(url) },
  releaseStandbyResource() {},
  isEmpty: () => true,
  getPlaybackRate: () => 1,
  onTimeupdate() {},
  onVisibilityChange() {},
  setPause() {},
  setStop() {},
})
const music = {
  getMusicUrl: async({ musicInfo }) => musicInfo.id,
  getLyricInfo: async() => ({ rawlrcInfo: {} }),
  getPicPath: async() => '',
}
stub('@renderer/core/music', music)

const state = require('@renderer/store/player/state')
const { playMusicInfo, attempts, playedList } = state
const { playProgress, flushPlayProgress } = require('@renderer/store/player/playProgress')
const { setPlayMusicInfo } = require('@renderer/store/player/action')
const { playList, play, playNext, getNextPlayMusicInfo, pause, stop } = require('@renderer/core/player')
const { playTempList } = require('@renderer/core/player/listPlayback')
const initData = require('@renderer/core/useApp/useDataInit').default()
const useDeeplink = require('@renderer/core/useApp/useDeeplink').default
for (const hook of ['useWatchList', 'usePlayProgress', 'usePlayEvent']) {
  require('@renderer/core/useApp/usePlayer/' + hook).default()
}

const resetPlayer = async() => {
  setPlayMusicInfo(null, null)
  state.clearRecoveryTimer()
  attempts.current = 0
  state.recovery.paused = false
  loaded.length = 0
  await flush()
}
test.beforeEach(async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await resetPlayer()
  saved = reply = null
  appSetting['player.togglePlayMethod'] = 'list'
  appSetting['player.startupAutoPlay'] = false
  lists.clear()
  storage.musicOverwrite('temp', [])
  lists.set('list', songs('A', 'B', 'C'))
  downloads.length = 0
  Object.assign(tempListMeta, { id: '', downloads: new Map() })
})

test('临时列表先通知，写入应答晚于列表变更节流时只起播指定曲', async t => {
  await playTempList({ id: 'old', list: songs('A'), index: 0 })
  await flush()
  reply = Promise.withResolvers()
  const pending = playTempList({ id: 'new', list: songs('B', 'C'), index: 1 })
  await flush()
  t.mock.timers.tick(150)
  await flush()
  reply.resolve()
  await pending
  await flush()
  assert.deepEqual(loaded, ['A', 'C'])
  assert.equal(playMusicInfo.musicInfo.id, 'C')
  // 新列表真正移除当前曲仍需切歌。
  lists.set('temp', songs('B', 'D'))
  bus.myListUpdate(['temp'])
  t.mock.timers.tick(100)
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'D')
})

test('暂停 B 后删除前一首，重启按歌曲恢复进度，兼容列表再次重排', async t => {
  playList('list', 1)
  bus.setProgress(37, 100)
  pause()
  await flush()
  lists.get('list').shift()
  bus.myListUpdate(['list'])
  t.mock.timers.tick(100)
  await flush()
  assert.equal(saved.index, 0)
  assert.equal(saved.musicId, 'B')
  await resetPlayer()
  lists.get('list').reverse()
  await initData()
  assert.equal(playMusicInfo.musicInfo.id, 'B')
  assert.equal(state.playInfo.playIndex, 1)
  assert.equal(playProgress.nowPlayTime, 37)
  assert.deepEqual(loaded, [])
})

test('仅有旧下标的进度仍可恢复，有 ID 但原曲已删除则不套用到别的歌', async() => {
  saved = { listId: 'list', index: 1, time: 20, maxTime: 90 }
  await initData()
  assert.equal(playMusicInfo.musicInfo.id, 'B')
  assert.equal(playProgress.nowPlayTime, 20)
  await resetPlayer()
  saved = { listId: 'list', index: 1, musicId: 'deleted', time: 20, maxTime: 90 }
  await initData()
  assert.equal(playMusicInfo.musicInfo, null)
})

test('最近播放按原曲、下载列表按任务恢复，同一原曲的多个下载不混用', async() => {
  const [song] = songs('B')
  for (const id of ['file1', 'file2']) downloads.push({ id, progress: 100, isComplate: true, metadata: { musicInfo: song } })
  playList('download', 1)
  await flush()
  assert.equal(saved.musicId, 'file2')
  await resetPlayer()
  downloads.reverse()
  await initData()
  assert.equal(playMusicInfo.musicInfo.id, 'file2')
  await playTempList({ id: 'recent-plays', list: [song], index: 0, downloads: new Map([['B', downloads[0]]]) })
  await flush()
  assert.equal(saved.musicId, 'B')
  await resetPlayer()
  downloads.length = 0
  await initData()
  assert.equal(playMusicInfo.musicInfo.id, 'B')
})

test('随机模式同一临时歌单保留历史，换到另一歌单时即使曲目重叠也重建历史', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  const play = (id, index) => playTempList({ id, list: songs('A', 'B', 'C'), index })
  await play('first', 0)
  await play('first', 1)
  assert.deepEqual(playedList.map(item => item.musicInfo.id), ['A', 'B'])
  await play('other', 2)
  assert.deepEqual(playedList.map(item => item.musicInfo.id), ['C'])
})

test('红心列表同账号保留随机历史，同名账号切换后重叠歌曲重新参与随机', async() => {
  const { compileScript, parse } = require('vue/compiler-sfc')
  const ts = require('typescript')
  const filename = require.resolve('@renderer/views/List/NeteaseLikes.vue')
  const { descriptor } = parse(require('node:fs').readFileSync(filename, 'utf8'), { filename })
  const { outputText } = ts.transpileModule(compileScript(descriptor, { id: 'likes' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const account = vue.shallowRef({ nickname: 'Test', revision: 1, ready: true })
  const likedSongs = vue.shallowRef(songs('A', 'B', 'C'))
  const imports = {
    '@common/utils/vueTools': { ...vue, onMounted() {}, onBeforeUnmount() {} },
    '@renderer/store/heartMode/account': { account },
    '@renderer/store/heartMode/likes': { LIKES_VIEW: 'netease-likes', likedSongs },
    '@renderer/components/common/ListActions.vue': {},
    '@renderer/utils/refreshView': { useRefreshHandler() {} },
  }
  const exports = {}
  const setup = require('node:vm').compileFunction(outputText, ['exports', 'require'])
  setup(exports, id => imports[id] ?? require(id))
  const view = exports.default.setup({}, { expose() {} })
  appSetting['player.togglePlayMethod'] = 'random'
  await view.play(0)
  await view.play(1)
  assert.deepEqual(playedList.map(item => item.musicInfo.id), ['A', 'B'])
  account.value = { ...account.value, revision: 2 }
  likedSongs.value = songs('A', 'B', 'C')
  await view.play(2)
  assert.deepEqual(playedList.map(item => item.musicInfo.id), ['C'])
  assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'A')
})

test('自定义源在正式取址时切换，取消旧请求后新源接管同一首，迟到结果无效', async t => {
  const old = Promise.withResolvers()
  appSetting['common.apiSource'] = 'user_api_old'
  apiStatus({ params: { status: true, apiInfo: { id: 'user_api_old', sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } } } })
  const cancel = t.mock.method(ipc, 'userApiRequestCancel')
  t.mock.method(ipc, 'sendUserApiRequest', () => old.promise, { times: 1 })
  t.mock.method(music, 'getMusicUrl', async({ musicInfo }) => (await userApi.apis.wy.getMusicUrl(musicInfo, '128k').promise).url)
  playList('list', 1)
  await flush()
  appSetting['common.apiSource'] = 'user_api_new'
  await flush()
  old.resolve({ data: { url: 'old' } })
  await flush()
  assert.equal(cancel.mock.callCount(), 1)
  assert.deepEqual(loaded, ['new'])
  assert.equal(playMusicInfo.musicInfo.id, 'B')
})

for (const beforeInit of [false, true]) {
  test('冷启动歌单加载完成前的暂停协议生效，暂停早于初始化 ' + beforeInit, async t => {
    const first = Promise.withResolvers()
    t.mock.method(online, 'getListDetail', async() => first.promise, { times: 1 })
    const initLink = useDeeplink()
    const stop = () => onLink({ params: 'lxmusic://player/pause' })
    if (beforeInit) await stop()
    const opening = initLink({ deeplink: 'lxmusic://songlist/play/wy/123/2' })
    if (!beforeInit) await stop()
    first.resolve({ list: songs('A', 'B') })
    await opening
    await flush()
    assert.deepEqual(loaded, [])
    assert.equal(state.recovery.paused, true)
    await onLink({ params: 'lxmusic://songlist/play/wy/456' })
    await flush()
    assert.deepEqual(loaded, ['first'])
  })
}

test('启动恢复已安排自动播放时，新歌单和随后暂停协议优先', async t => {
  appSetting['player.startupAutoPlay'] = true
  saved = { listId: 'list', index: 1, time: 20, maxTime: 90 }
  await initData()
  const first = Promise.withResolvers()
  t.mock.method(online, 'getListDetail', async() => first.promise)
  const opening = useDeeplink()({ deeplink: 'lxmusic://songlist/play/wy/123' })
  t.mock.timers.tick(1)
  await flush()
  await onLink({ params: 'lxmusic://player/pause' })
  first.resolve({ list: songs('X', 'Y') })
  await opening
  await flush()
  assert.deepEqual(loaded, [])
})

test('暂停不会截断已起播临时歌单的分页补全，也不会重新起播', async t => {
  const full = Promise.withResolvers()
  const pending = playTempList({ id: 'pages', list: songs('A'), index: 0, loadAll: () => full.promise })
  await flush()
  pause()
  full.resolve(songs('A', 'B', 'C'))
  await pending
  t.mock.timers.tick(100)
  await flush()
  assert.deepEqual(lists.get('temp'), songs('A', 'B', 'C'))
  assert.deepEqual(loaded, ['A'])
  assert.equal(state.recovery.paused, true)
})

test('歌单首页 A 后通过 searchPlay 插播 B，分页补齐后回到 C', async t => {
  const full = Promise.withResolvers()
  t.mock.method(source, 'getOtherSource', async() => songs('B'))
  const pending = playTempList({ id: 'pages', list: songs('A'), index: 0, loadAll: () => full.promise })
  await flush()
  await useDeeplink()({ deeplink: 'lxmusic://music/searchPlay/B' })
  await flush()
  assert.deepEqual(loaded, ['A', 'B'])
  full.resolve(songs('A', 'C', 'D'))
  await pending
  t.mock.timers.tick(100)
  await playNext(true)
  await flush()
  assert.deepEqual(loaded, ['A', 'B', 'C'])
  assert.deepEqual(persistedIds(), ['A', 'C', 'D'])
})

for (const result of ['命中', '空', '失败']) {
  test('先 searchPlay 再结束原曲，搜索' + result + '后才决定下一首', async t => {
    playList('list', 0)
    await flush()
    const search = Promise.withResolvers()
    t.mock.method(source, 'getOtherSource', () => search.promise)
    const dialog = t.mock.method(require('@renderer/plugins/Dialog'), 'dialog', () => {})
    const focus = t.mock.method(ipc, 'focusWindow')
    const opening = useDeeplink()({ deeplink: 'lxmusic://music/searchPlay/X' })
    const ended = playNext(true, { naturalEnd: true })
    await flush()
    const beforeSearch = loaded.slice()
    if (result === '失败') search.reject(new Error('search failed'))
    else search.resolve(result === '命中' ? songs('X') : [])
    await Promise.all([opening, ended])
    await flush()
    assert.deepEqual(beforeSearch, ['A'])
    assert.deepEqual(loaded, ['A', result === '命中' ? 'X' : 'B'])
    assert.equal(dialog.mock.callCount(), Number(result === '失败'))
    assert.equal(focus.mock.callCount(), dialog.mock.callCount())
    if (result === '失败') assert.equal(dialog.mock.calls[0].arguments[0].message, 'deep_link__handle_error_tip')
  })
}

test('曲尾等待期间连续 searchPlay，旧搜索命中不抢播也不提前结束新搜索的等待', async t => {
  playList('list', 0)
  await flush()
  const old = Promise.withResolvers()
  const latest = Promise.withResolvers()
  t.mock.method(source, 'getOtherSource', ({ name }) => (name === 'X' ? old : latest).promise)
  const first = useDeeplink()({ deeplink: 'lxmusic://music/searchPlay/X' })
  const ended = playNext(true, { naturalEnd: true })
  const second = onLink({ params: 'lxmusic://music/searchPlay/Y' })
  old.resolve(songs('X'))
  await first
  await flush()
  assert.deepEqual(loaded, ['A'])
  latest.resolve([])
  await Promise.all([second, ended])
  await flush()
  assert.deepEqual(loaded, ['A', 'B'])
})

for (const result of ['空', '加载失败', '写入失败', '暂停取消', '成功']) {
  test('新临时歌单' + result + '，只有起播才取代原队列的补页', async() => {
    const full = Promise.withResolvers()
    const first = playTempList({ id: 'pages', list: songs('A'), index: 0, loadAll: () => full.promise })
    await flush()
    if (result === '空' || result === '加载失败') {
      const list = result === '空' ? [] : Promise.reject(new Error('page failed'))
      const second = playTempList({ id: 'new', list, index: 0 })
      if (result === '空') await second
      else await assert.rejects(second, /page failed/)
      full.resolve(songs('A', 'C', 'D'))
    } else {
      const gate = reply = Promise.withResolvers()
      const second = playTempList({ id: 'new', list: songs('X', 'Y'), index: 0 })
      await flush()
      reply = null
      assert.deepEqual(persistedIds(), ['X', 'Y'])
      full.resolve(songs('A', 'C', 'D'))
      await flush()
      if (result === '写入失败') {
        gate.reject(new Error('write failed'))
        await assert.rejects(second, /write failed/)
      } else {
        if (result === '暂停取消') pause()
        gate.resolve()
        await second
      }
    }
    await first
    await flush()
    const replaced = result === '成功'
    assert.deepEqual(persistedIds(), replaced ? ['X', 'Y'] : ['A', 'C', 'D'])
    assert.equal(tempListMeta.id, replaced ? 'new' : 'pages')
    assert.equal((await getNextPlayMusicInfo())?.musicInfo.id, replaced ? 'Y' : 'C')
    assert.deepEqual(loaded, replaced ? ['A', 'X'] : ['A'])
  })
}

test('首页仍有下一首时直接切歌，到达页尾后补页失败才按列表循环回绕', async() => {
  appSetting['player.togglePlayMethod'] = 'listLoop'
  const full = Promise.withResolvers()
  const opening = playTempList({ id: 'pages', list: songs('A', 'C'), index: 0, loadAll: () => full.promise })
  await flush()
  await playNext(true, { naturalEnd: true })
  await flush()
  assert.deepEqual(loaded, ['A', 'C'])
  const ended = playNext(true, { naturalEnd: true })
  await flush()
  assert.deepEqual(loaded, ['A', 'C'])
  full.reject(new Error('page failed'))
  await assert.rejects(opening, /page failed/)
  await ended
  await flush()
  assert.deepEqual(loaded, ['A', 'C', 'A'])
})

for (const action of ['顺序播放', '列表循环', '暂停', '停止', '新点播']) {
  test('首页 A 后插播 B 先结束，完整歌单迟到时尊重' + action, async t => {
    if (action === '列表循环') appSetting['player.togglePlayMethod'] = 'listLoop'
    const full = Promise.withResolvers()
    t.mock.method(source, 'getOtherSource', async() => songs('B'))
    const opening = playTempList({ id: 'pages', list: songs('A'), index: 0, loadAll: () => full.promise })
    await flush()
    await useDeeplink()({ deeplink: 'lxmusic://music/searchPlay/B' })
    await flush()
    const ended = playNext(true, { naturalEnd: true })
    await flush()
    const beforePage = loaded.slice()
    if (action === '暂停') pause()
    if (action === '停止') stop()
    if (action === '新点播') await playTempList({ id: 'new', list: songs('X', 'Y'), index: 0 })
    full.resolve(songs('A', 'C', 'D'))
    await Promise.all([opening, ended])
    t.mock.timers.tick(100)
    await flush()
    assert.deepEqual(beforePage, ['A', 'B'])
    if (action === '暂停' || action === '停止') {
      assert.deepEqual(loaded, ['A', 'B'])
      assert.equal(state.recovery.paused, true)
    } else if (action === '新点播') {
      assert.deepEqual(loaded, ['A', 'B', 'X'])
      assert.deepEqual(persistedIds(), ['X', 'Y'])
    } else {
      assert.deepEqual(loaded, ['A', 'B', 'C'])
      assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'D')
    }
  })
}

const registerMediaSession = t => {
  const handlers = {}
  global.Audio = class { async play() {} }
  window.MediaMetadata = class {}
  navigator.mediaSession = {
    setActionHandler(name, fn) { handlers[name] = fn },
    setPositionState() {},
  }
  t.after(() => {
    delete global.Audio
    delete window.MediaMetadata
    delete navigator.mediaSession
  })
  stub('@renderer/assets/medias/Silence02s.mp3', 'silence')
  t.mock.method(require('@common/utils/vueTools'), 'onBeforeUnmount', callback => t.after(callback), { times: 1 })
  require('@renderer/core/useApp/usePlayer/useMediaSessionInfo').default()
  return handlers
}

const playLaterLink = 'lxmusic://music/searchPlay?data=' + encodeURIComponent(JSON.stringify({ name: 'X', playLater: true }))
const startPlayLaterSearch = t => {
  const search = Promise.withResolvers()
  t.mock.method(source, 'getOtherSource', () => search.promise)
  const pending = useDeeplink()({ deeplink: playLaterLink })
  return async() => {
    search.resolve(songs('X'))
    await pending
    await flush()
  }
}

for (const hasSong of [false, true]) {
  test('playLater 搜索完成前暂停，' + (hasSong ? '保留插播且不打断当前曲目' : '空播时不得起播'), async t => {
    if (hasSong) playList('list', 0)
    const finishSearch = startPlayLaterSearch(t)
    await onLink({ params: 'lxmusic://player/pause' })
    await finishSearch()
    assert.equal(playMusicInfo.musicInfo?.id ?? null, hasSong ? 'A' : null)
    assert.equal(state.recovery.paused, true)
    assert.equal(loaded.includes('X'), false)
    if (hasSong) {
      await playNext()
      assert.equal(playMusicInfo.musicInfo.id, 'X')
    }
  })
}

test('空播时 MediaSession 暂停阻止 playLater 搜索结果自动起播，重新点播仍有效', async t => {
  const handlers = registerMediaSession(t)
  const finishSearch = startPlayLaterSearch(t)
  handlers.pause()
  await finishSearch()
  assert.deepEqual([...loaded], [])
  assert.equal(state.recovery.paused, true)
  assert.equal(playMusicInfo.musicInfo, null)
  assert.equal(state.tempPlayList.length, 0)
  await onLink({ params: playLaterLink })
  await flush()
  assert.deepEqual(loaded, ['X'])
})

test('有曲时 MediaSession 暂停后 playLater 只追加，继续时仍播放原曲', async t => {
  const handlers = registerMediaSession(t)
  playList('list', 0)
  await flush()
  const finishSearch = startPlayLaterSearch(t)
  handlers.pause()
  await finishSearch()
  assert.deepEqual(loaded, ['A'])
  assert.equal(state.recovery.paused, true)
  assert.deepEqual(state.tempPlayList.map(item => item.musicInfo.id), ['X'])
  handlers.play()
  await flush()
  assert.equal(state.recovery.paused, false)
  assert.equal(playMusicInfo.musicInfo.id, 'A')
  // 模拟的播放器未保留媒体资源，继续播放时应重新加载 A。
  assert.deepEqual(loaded, ['A', 'A'])
  await playNext()
  assert.equal(playMusicInfo.musicInfo.id, 'X')
})

test('启动参数的本地歌单和搜索点播同样尊重后到的暂停协议', async t => {
  const pending = Promise.withResolvers()
  t.mock.method(require('@renderer/store/list/playlistQuery'), 'queryPlaylist', () => pending.promise, { times: 1 })
  const initLink = useDeeplink()
  require('@renderer/core/useApp/useHandleEnvParams').default()({ cmdParams: { play: 'type=songList&source=myList&name=MyList&index=2' } })
  await initLink({ deeplink: 'lxmusic://player/pause' })
  pending.resolve({ rows: [lists.get('list')[1]], total: 3, revision: '1' })
  await flush()
  assert.deepEqual(loaded, [])
  const search = Promise.withResolvers()
  t.mock.method(source, 'getOtherSource', () => search.promise)
  const playing = onLink({ params: 'lxmusic://music/searchPlay/B' })
  await onLink({ params: 'lxmusic://player/pause' })
  search.resolve(songs('B'))
  await playing
  await flush()
  assert.deepEqual(loaded, [])
})

test('当前取址连续取消有重试上限，关闭自动跳过时明确提示并留在原曲', async t => {
  const { requestMsg } = require('@renderer/utils/message')
  const get = t.mock.method(music, 'getMusicUrl', async() => { throw new Error(requestMsg.cancelRequest) })
  playList('list', 0)
  await flush()
  t.mock.timers.tick(120000)
  assert.equal(get.mock.callCount(), 3)
  assert.equal(state.status.value, 'heart_noSource')
  assert.equal(playMusicInfo.musicInfo.id, 'A')
})

test('A 取址被取消后重试，写入中的 B 仍接管播放，A 的迟到结果无效', async t => {
  const first = Promise.withResolvers()
  const retry = Promise.withResolvers()
  t.mock.method(music, 'getMusicUrl', async({ musicInfo, isRefresh }) =>
    musicInfo.id === 'A' ? (isRefresh ? retry : first).promise : musicInfo.id)
  playList('list', 0)
  const attempt = attempts.current
  reply = Promise.withResolvers()
  const opening = playTempList({ id: 'online', list: songs('X', 'B'), index: 1 })
  await flush()
  assert.deepEqual(persistedIds(), ['X', 'B'])
  first.reject(new Error(require('@renderer/utils/message').requestMsg.cancelRequest))
  await flush()
  assert.ok(attempts.current > attempt)
  reply.resolve()
  await opening
  retry.resolve('late-A')
  await flush()
  assert.deepEqual(loaded, ['B'])
  assert.equal(playMusicInfo.musicInfo.id, 'B')
})

test('重新点播同一首 A 后再重试，先前已失效的 B 不能重新生效', async() => {
  playList('list', 0)
  reply = Promise.withResolvers()
  const opening = playTempList({ id: 'online', list: songs('B'), index: 0 })
  await flush()
  playList('list', 0)
  bus.playerError(undefined, attempts.current)
  reply.resolve()
  await opening
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'A')
  assert.deepEqual(loaded, ['A', 'A'])
})

test('临时列表覆盖通知后暂停，恢复播放、下一首和重启仍用原队列和下载任务', async t => {
  const original = songs('A', 'B')
  const tasks = new Map()
  for (const song of original) {
    const task = { id: 'file-' + song.id, isComplate: true, progress: 100, metadata: { musicInfo: song } }
    tasks.set(song.id, task)
    downloads.push(task)
  }
  await playTempList({ id: 'recent-plays', list: original, index: 0, downloads: tasks })
  await flush()
  reply = Promise.withResolvers()
  const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 0 })
  await flush()
  assert.deepEqual(persistedIds(), ['X', 'Y'])
  bus.setProgress(37, 100)
  pause()
  const next = await getNextPlayMusicInfo()
  reply.resolve()
  await opening
  t.mock.timers.tick(150)
  await flush()
  assert.deepEqual(loaded, ['file-A'])
  assert.equal(next?.musicInfo.id, 'file-B')
  assert.equal(tempListMeta.id, 'recent-plays')
  assert.equal(tempListMeta.downloads, tasks)
  assert.deepEqual(saved.recentDownloads, [['A', 'file-A'], ['B', 'file-B']])
  assert.deepEqual(persistedIds(), ['A', 'B'])
  play()
  await flush()
  assert.deepEqual(loaded, ['file-A', 'file-A'])
  await resetPlayer()
  lists.clear()
  storage.getListMusics('other') // 淘汰数据库工作线程中的临时列表，强制从 SQLite 读取。
  Object.assign(tempListMeta, { id: '', downloads: new Map() })
  await initData()
  assert.equal(playMusicInfo.musicInfo?.id, 'file-A')
  assert.equal(playProgress.nowPlayTime, 37)
  await playNext()
  await flush()
  assert.deepEqual(loaded, ['file-B'])
})

test('暂停后立即退出，原临时列表重新写入前不能确认续播保存成功', async t => {
  const original = songs('A', 'B')
  await playTempList({ id: 'original', list: original, index: 0 })
  await flush()
  const gate = reply = Promise.withResolvers()
  const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 0 })
  await flush()
  assert.deepEqual(persistedIds(), ['X', 'Y'])
  pause()
  ipc.commitPlayInfo = async info => { saved = structuredClone(info); return true }
  t.after(() => { delete ipc.commitPlayInfo })
  let confirmed = false
  const quitting = flushPlayProgress().then(ok => { confirmed = ok })
  await flush()
  const early = confirmed
  const beforeReply = persistedIds()
  gate.resolve()
  await Promise.all([opening, quitting])
  assert.deepEqual(beforeReply, ['A', 'B'])
  assert.equal(early, false)
  assert.equal(confirmed, true)
  assert.equal(saved.musicId, 'A')
  assert.deepEqual(persistedIds(), ['A', 'B'])
})

test('取消后恢复写入失败，退出不能确认成功，原队列仍可用且下一次点播不受阻', async t => {
  await playTempList({ id: 'original', list: songs('A', 'B'), index: 0 })
  reply = Promise.withResolvers()
  const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 0 })
  await flush()
  t.mock.method(storage, 'musicOverwrite', () => { throw new Error('restore failed') }, { times: 1 })
  ipc.commitPlayInfo = async() => true
  t.after(() => { delete ipc.commitPlayInfo })
  pause()
  const quitting = flushPlayProgress()
  const rejected = assert.rejects(opening, /restore failed/)
  reply.resolve()
  await rejected
  assert.equal(await quitting, false)
  assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'B')
  await playTempList({ id: 'next', list: songs('U', 'V'), index: 1 })
  assert.deepEqual(persistedIds(), ['U', 'V'])
  assert.equal(playMusicInfo.musicInfo.id, 'V')
  assert.equal(await flushPlayProgress(), true)
})

test('退出等待临时队列期间普通 A 切 B，恢复失败也要提交 B 的最新进度', async t => {
  ipc.commitPlayInfo = async info => { saved = structuredClone(info); return true }
  t.after(() => { delete ipc.commitPlayInfo })
  playList('list', 0)
  bus.setProgress(12, 100)
  reply = Promise.withResolvers()
  const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })
  await flush()
  // 退出会立即发起恢复，单独拦住恢复写入，让 A 切 B 发生在恢复失败前。
  const renderer = require('@common/rendererIpc')
  const invoke = renderer.rendererInvoke
  t.mock.method(renderer, 'rendererInvoke', async(name, params) => {
    if (name === channels.list_music_overwrite) await reply.promise
    return invoke(name, params)
  })
  const quitting = flushPlayProgress()
  await flush()
  assert.equal(saved.musicId, 'A')
  t.mock.method(storage, 'musicOverwrite', () => { throw new Error('restore failed') }, { times: 1 })
  playList('list', 1)
  bus.setProgress(48, 100)
  await flush()
  reply.resolve()
  await assert.rejects(opening, err => err instanceof AggregateError && err.errors.some(error => error.message === 'restore failed'))
  assert.equal(await quitting, false)
  assert.equal(saved.musicId, 'B')
  assert.equal(saved.time, 48)
  await resetPlayer()
  await initData()
  assert.equal(playMusicInfo.musicInfo?.id, 'B')
  assert.equal(playProgress.nowPlayTime, 48)
  assert.equal(await flushPlayProgress(), true)
})

const holdOverwrites = (count = 1) => {
  const notify = listeners.get(channels.list_music_overwrite)
  const held = []
  listeners.set(channels.list_music_overwrite, event => {
    held.push(event)
    if (held.length === count) listeners.set(channels.list_music_overwrite, notify)
  })
  return () => held.forEach(notify)
}

const prepareTempResume = async t => {
  ipc.commitPlayInfo = async info => { saved = structuredClone(info); return true }
  t.after(() => { delete ipc.commitPlayInfo })
  await playTempList({ id: 'original', list: songs('A', 'B'), index: 0 })
  bus.setProgress(37, 100)
  await flush()
}

const checkTempRestart = async(ids = ['A', 'B']) => {
  assert.equal(saved.musicId, 'A')
  assert.deepEqual(persistedIds(), ids)
  await resetPlayer()
  lists.clear()
  storage.getListMusics('other')
  Object.assign(tempListMeta, { id: '', downloads: new Map() })
  await initData()
  assert.equal(playMusicInfo.musicInfo?.id, 'A')
  assert.equal(playProgress.nowPlayTime, 37)
  assert.equal((await getNextPlayMusicInfo())?.musicInfo.id, 'B')
  assert.equal(await flushPlayProgress(), true)
}

const quitBeforeDeadline = async t => {
  const quitting = flushPlayProgress()
  await flush()
  t.mock.timers.tick(1999)
  return Promise.race([quitting, flush()])
}

test('覆盖通知先到但应答悬挂，未暂停退出仍恢复原队列，迟到应答不能抢播', async t => {
  await prepareTempResume(t)
  const late = reply = Promise.withResolvers()
  const opening = Promise.allSettled([playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })])
  await flush()
  reply = null // 只阻塞第一次覆盖的回复，恢复请求可正常应答。
  assert.deepEqual(persistedIds(), ['X', 'Y'])
  assert.deepEqual(lists.get('temp'), songs('A', 'B'))
  const confirmed = await quitBeforeDeadline(t)
  const beforeReply = persistedIds()
  late.resolve()
  const [result] = await opening
  await flush()
  assert.deepEqual(beforeReply, ['A', 'B'])
  assert.equal(confirmed, false)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason.message, /reply|response/i)
  assert.deepEqual(loaded, ['A'])
  assert.equal(tempListMeta.id, 'original')
  await checkTempRestart()
})

test('首个点播丢通知，第二个排队后暂停退出，后项取消不能掩盖整批失败', async t => {
  await prepareTempResume(t)
  const late = holdOverwrites()
  const first = assert.rejects(playTempList({ id: 'first', list: songs('X', 'Y'), index: 0 }), /Missing cache update/)
  await flush()
  assert.deepEqual(persistedIds(), ['X', 'Y'])
  const second = playTempList({ id: 'second', list: songs('U', 'V'), index: 1 })
  pause()
  const confirmed = await quitBeforeDeadline(t)
  await Promise.all([first, second])
  late()
  assert.equal(confirmed, false)
  assert.deepEqual(loaded, ['A'])
  await checkTempRestart()
})

for (const changed of [false, true]) {
  test('已起播歌单补页通知丢失，退出及时核对' + (changed ? '并保护其他来源的队列' : '并保留完整分页和进度'), async t => {
    ipc.commitPlayInfo = async info => { saved = structuredClone(info); return true }
    t.after(() => { delete ipc.commitPlayInfo })
    const full = Promise.withResolvers()
    const opening = Promise.allSettled([playTempList({ id: 'pages', list: songs('A'), index: 0, loadAll: () => full.promise })])
    await flush()
    bus.setProgress(37, 100)
    const late = holdOverwrites()
    full.resolve(songs('A', 'B', 'C'))
    await flush()
    assert.deepEqual(persistedIds(), ['A', 'B', 'C'])
    assert.deepEqual(lists.get('temp'), songs('A'))
    if (changed) storage.musicOverwrite('temp', songs('A', 'C', 'B'))
    const confirmed = await quitBeforeDeadline(t)
    assert.equal(confirmed, !changed)
    const [result] = await opening
    assert.equal(saved.time, 37)
    assert.deepEqual(loaded, ['A'])
    if (changed) {
      assert.equal(result.status, 'rejected')
      assert.deepEqual(persistedIds(), ['A', 'C', 'B'])
    } else {
      assert.equal(result.status, 'fulfilled')
      assert.deepEqual(lists.get('temp'), songs('A', 'B', 'C'))
      await checkTempRestart(['A', 'B', 'C'])
    }
    await playTempList({ id: 'next', list: songs('U', 'V'), index: 1 })
    late()
    await flush()
    assert.deepEqual(lists.get('temp'), songs('U', 'V'))
    assert.equal(playMusicInfo.musicInfo.id, 'V')
  })
}

test('覆盖已落库但通知超时，未暂停也要恢复原队列，退出重启仍从原曲续播', async t => {
  await prepareTempResume(t)
  const late = holdOverwrites()
  const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })
  await flush()
  assert.deepEqual(persistedIds(), ['X', 'Y'])
  t.mock.timers.tick(10_000)
  await assert.rejects(opening, /Missing cache update/)
  late()
  assert.deepEqual(persistedIds(), ['A', 'B'])
  assert.equal(await flushPlayProgress(), true)
  await checkTempRestart()
})

for (const applied of [false, true]) {
  test('暂停后恢复写入' + (applied ? '应答' : '落库') + '失败已结束，退出核对并报告失败，重启续播原曲', async t => {
    await prepareTempResume(t)
    reply = Promise.withResolvers()
    const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })
    await flush()
    const write = storage.musicOverwrite
    t.mock.method(storage, 'musicOverwrite', (...args) => {
      if (applied) write(...args)
      throw new Error('restore failed')
    }, { times: 1 })
    pause()
    reply.resolve()
    await assert.rejects(opening, /restore failed/)
    assert.equal(list.pendingTempWrite, undefined)
    assert.deepEqual(persistedIds(), applied ? ['A', 'B'] : ['X', 'Y'])
    assert.equal(await flushPlayProgress(), false)
    await checkTempRestart()
  })
}

for (const paused of [true, false]) {
  test((paused ? '覆盖和恢复通知均丢失，暂停' : '覆盖通知丢失，未暂停') + '立即退出，主进程两秒期限前恢复并报告失败', async t => {
    await prepareTempResume(t)
    const late = holdOverwrites(paused ? 2 : 1)
    const opening = assert.rejects(playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 }), /Missing cache update/)
    await flush()
    assert.deepEqual(persistedIds(), ['X', 'Y'])
    if (paused) pause()
    const confirmed = await quitBeforeDeadline(t)
    assert.deepEqual(persistedIds(), ['A', 'B'])
    assert.equal(confirmed, false)
    await opening
    await checkTempRestart()
    await playTempList({ id: 'next', list: songs('U', 'V'), index: 1 })
    late()
    await flush()
    assert.deepEqual(lists.get('temp'), songs('U', 'V'))
    assert.equal(playMusicInfo.musicInfo.id, 'V')
    assert.equal(await flushPlayProgress(), true)
  })
}

test('点播已落库但覆盖通知丢失，暂停后仍恢复原队列并报告通知超时', async t => {
  await playTempList({ id: 'original', list: songs('A', 'B'), index: 0 })
  const late = holdOverwrites()
  const opening = playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })
  await flush()
  assert.deepEqual(persistedIds(), ['X', 'Y'])
  pause()
  t.mock.timers.tick(10_000)
  await assert.rejects(opening, /Missing cache update/)
  late()
  assert.deepEqual(persistedIds(), ['A', 'B'])
  assert.deepEqual(lists.get('temp'), songs('A', 'B'))
  assert.deepEqual(loaded, ['A'])
})

for (const cancel of [true, false]) {
  test('连续点播只交接最终有效的临时队列，第二次点播后暂停 ' + cancel, async() => {
    await playTempList({ id: 'original', list: songs('A', 'B'), index: 0 })
    const gate = reply = Promise.withResolvers()
    const first = playTempList({ id: 'first', list: songs('X', 'Y'), index: 0 })
    await flush()
    assert.deepEqual(persistedIds(), ['X', 'Y'])
    reply = null
    const second = playTempList({ id: 'second', list: songs('U', 'V'), index: 0 })
    if (cancel) pause()
    gate.resolve()
    await Promise.all([first, second])
    await flush()
    assert.deepEqual(loaded, cancel ? ['A'] : ['A', 'U'])
    assert.deepEqual(persistedIds(), cancel ? ['A', 'B'] : ['U', 'V'])
    assert.equal(tempListMeta.id, cancel ? 'original' : 'second')
    await playNext()
    assert.equal(playMusicInfo.musicInfo.id, cancel ? 'B' : 'V')
  })
}

for (const fail of [false, true]) {
  test('旧曲自然结束时等待新歌单首页，加载' + (fail ? '失败才沿用原队列' : '成功只播放指定曲'), async() => {
    playList('list', 0)
    await flush()
    const first = Promise.withResolvers()
    const opening = playTempList({ id: 'online', list: first.promise, index: 1 })
    const ended = playNext(true, { naturalEnd: true })
    await flush()
    const beforePage = loaded.slice()
    if (fail) {
      first.reject(new Error('page failed'))
      await assert.rejects(opening, /page failed/)
    } else {
      first.resolve(songs('X', 'Y'))
      await opening
    }
    await ended
    await flush()
    assert.deepEqual(beforePage, ['A'])
    assert.deepEqual(loaded, ['A', fail ? 'B' : 'Y'])
  })
}

test('原曲结束后提交下一首前点播其他歌单，只起播新歌单的指定曲', async() => {
  playList('list', 0)
  await flush()
  const ended = playNext(true, { naturalEnd: true })
  await playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })
  await ended
  await flush()
  assert.deepEqual(loaded, ['A', 'Y'])
})

test('曲尾等待首页时再次点播，最后一次失败回到原队列，不等待已取消的首页', async() => {
  playList('list', 0)
  await flush()
  const first = Promise.withResolvers()
  const old = playTempList({ id: 'old', list: first.promise, index: 0 })
  const ended = playNext(true, { naturalEnd: true })
  const second = Promise.withResolvers()
  const newest = playTempList({ id: 'new', list: second.promise, index: 0 })
  await flush()
  second.resolve([])
  await newest
  await flush()
  const beforeLatePage = loaded.slice()
  first.resolve(songs('X'))
  await Promise.all([ended, old])
  assert.deepEqual(beforeLatePage, ['A', 'B'])
  assert.deepEqual(loaded, ['A', 'B'])
})

test('写入应答期间旧曲自然结束，成功交接时不抢播，写入失败时沿用原队列', async t => {
  for (const fail of [false, true]) {
    playList('list', 0)
    await flush()
    loaded.length = 0
    reply = Promise.withResolvers()
    if (fail) t.mock.method(list, 'setTempList', () => reply.promise, { times: 1 })
    const pending = playTempList({ id: 'online', list: songs('X', 'Y'), index: 1 })
    const ended = require('@renderer/core/player').playNext(true, { naturalEnd: true })
    await flush()
    if (fail) {
      reply.reject(new Error('write failed'))
      await assert.rejects(pending, /write failed/)
    } else {
      reply.resolve()
      await pending
    }
    await ended
    await flush()
    assert.deepEqual(loaded, [fail ? 'B' : 'Y'])
  }
})
