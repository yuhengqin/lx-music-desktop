const test = require('node:test')
const assert = require('node:assert/strict')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const flush = () => new Promise(resolve => setImmediate(resolve))
const audio = []
class Audio extends EventTarget {
  constructor() {
    super()
    audio.push(this)
  }

  load() {}
  pause() {}
  removeAttribute() { this.src = '' }
  fire(type) { this.dispatchEvent(new Event(type)) }
}
const { AppEvent } = require('@renderer/event/appEvent')
const bus = new AppEvent()
const track = id => ({ id: 'wy_' + id, name: 'T' + id, singer: '', source: 'wy', meta: { songId: id } })
const kuwo = () => ({ ...track(2), source: 'kw', id: 'kw_2', singer: 'Artist', interval: '03:51' })
const raw = id => ({ id: String(id), songInfo: { id, name: 'T' + id, dt: 10000, privilege: { id, maxbr: 0 } } })
let list
let fail = false
let reply
let saves = []
const appSetting = require('vue').reactive({ 'player.togglePlayMethod': 'list', 'player.isSavePlayTime': true })
const account = { nickname: 'Test', ready: true, revision: 1, persistent: true, resumeKey: 'account-A' }
let savedQueue
let savedProgress
const ipc = {
  netease: async cmd => ({ account, ...await reply(cmd) }),
  savePlayInfo: info => saves.push(info),
  saveHeartQueue: info => { savedQueue = structuredClone(info) },
  saveHeartProgress: info => { savedProgress = structuredClone(info) },
  getHeartProgress: async() => structuredClone(savedProgress),
  clearHeartResume: () => { savedQueue = savedProgress = null },
}
global.window = { lxData: {}, lx: { worker: {} }, app_event: bus, i18n: { t: k => k }, Audio }
global.document = { addEventListener() {}, hidden: false }
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
stub('@common/utils/vueRouter', { useRouter() {} })
stub('@renderer/utils/searchNavigation', {})
stub('@common/utils', { throttle: fn => fn })
stub('@common/utils/nodejs', {})
stub('@renderer/utils/music', {})
stub('@renderer/utils/index', { getRandom: () => 0, formatPlayTime: () => '00:10' })
stub('@renderer/utils/request', {})
stub('@renderer/utils/ipc', ipc)
const sources = { getOtherSource: async() => [] }
stub('@renderer/core/music/utils', sources)
stub('@renderer/core/music', {
  getMusicUrl: async() => { if (fail) throw new Error('offline'); return 'memory' },
  getPicPath: async() => '',
  getLyricInfo: async() => ({ rawlrcInfo: {} }),
})
stub('@renderer/plugins/i18n', { useI18n: () => k => k })
stub('@renderer/plugins/Dialog', { dialog() {} })
stub('@renderer/store/setting', { appSetting, setTogglePlayMode(mode) { appSetting['player.togglePlayMethod'] = mode } })
stub('@renderer/store/list/action', {
  getListMusicsFromCache: id => id === 'list' ? list : [],
  getListMusics: async id => id === 'cold' ? [track(89)] : [],
  addListMusics: async id => bus.myListUpdate([id]),
})
stub('@renderer/store/songList/action', { getListDetailAll: async() => [track(88)] })
stub('@renderer/store/list/state', { loveList: { id: 'love' }, tempListMeta: { id: '', downloads: new Map() } })
stub('@renderer/store/download/state', { downloadList: [] })
stub('@renderer/store/download/action', { getDownloadList: async() => require('@renderer/store/download/state').downloadList })
const { action: dislikes } = require('@renderer/store/dislikeList')
stub('@renderer/core/dislikeList', dislikes)
stub('@renderer/store/list/playlistQuery', {
  isStalePlaylistError: error => error.message === 'PLAYLIST_STALE',
  async queryPlaylist({ type, listId, id, offset, limit }) {
    const songs = listId === 'list' ? list : [track(89)]
    const index = songs.findIndex(song => song.id === id)
    if (type === 'page') return { revision: '1', rows: songs.slice(offset, offset + limit).map(song => ({ ...song, ...song.meta })), total: songs.length }
    if (type === 'ids') return { revision: '1', ids: songs.map(song => song.id), blockedIds: songs.filter(dislikes.hasDislike).map(song => song.id) }
    return { revision: '1', index, track: songs[index] ?? null }
  },
})
window.lx.worker.main = require('@renderer/worker/main/list')
const state = require('@renderer/store/player/state')
const { playMusicInfo, playInfo, playedList, attempts } = state
const { session, exiting } = require('@renderer/store/heartMode/state')
const { startHeart, exitHeart, replenish } = require('@renderer/core/player/heartMode')
const { playList, playNext, playPrev, getNextPlayMusicInfo, collectMusic, dislikeMusic, jumpHeart, stop } = require('@renderer/core/player')
const { addTempPlayList, setPlayMusicInfo } = require('@renderer/store/player/action')
require('@renderer/plugins/player').createAudio()
for (const hook of ['usePlayerEvent', 'useWatchList', 'usePlayProgress', 'usePlayEvent', 'usePreloadNextMusic']) {
  require('@renderer/core/useApp/usePlayer/' + hook).default()
}
bus.on('playerEnded', () => playNext(true))
const playing = async() => { await flush(); audio.at(-1).fire('playing'); await flush() }
const normal = cmd => ({ tracks: cmd.op === 'seed' ? [raw(87)] : Array.from({ length: 15 }, (_, i) => raw(i + 10)) })
test.beforeEach(() => {
  stop()
  setPlayMusicInfo(null, null)
  appSetting['player.autoSkipOnError'] = false
  appSetting['player.togglePlayMethod'] = 'list'
  window.lx.isPlayedStop = false
  list = [1, 2, 3, 4].map(track)
  playedList.splice(0)
  dislikes.clearDislikeInfo()
  require('@renderer/store/heartMode/account').account.value = account
  reply = normal
  fail = false
})
test('只有真实起播才产生一次记录，排除预览、失败、过期事件、缓冲和换源重试，重播仍发出新事件', async t => {
  const starts = []
  const record = row => starts.push(row)
  bus.on('playbackStarted', record)
  t.after(() => bus.off('playbackStarted', record))
  playList('list', 0, { time: 20, maxTime: 90 })
  await getNextPlayMusicInfo()
  fail = true
  playList('list', 1)
  await flush()
  fail = false
  playList('list', 2)
  await flush()
  const previous = audio.at(-1)
  playList('list', 0)
  await flush()
  previous.fire('playing')
  assert.deepEqual(starts, [])
  await playing()
  audio.at(-1).fire('pause')
  await playing()
  audio.at(-1).fire('waiting')
  await playing()
  require('@renderer/core/player').setMusicUrl(list[0], true)
  await playing()
  assert.equal(starts.length, 1)
  assert.ok(starts[0].playedAt > 0)
  appSetting['player.togglePlayMethod'] = 'singleLoop'
  await playNext(true)
  await playing()
  addTempPlayList([{ listId: 'download', musicInfo: { id: 'download_3', progress: 100, metadata: { musicInfo: list[2] } } }])
  await playNext()
  await playing()
  await startHeart(track(22))
  await playing()
  assert.deepEqual(starts.map(row => row.musicInfo.id), ['wy_1', 'wy_1', 'wy_3', 'wy_22'])
  assert.equal(starts[2].downloadId, 'download_3')
})
test('顶栏恢复登录期间开启心动模式，复用同一次账号检查', async() => {
  const { account: current, checkAccount, accountBusy } = require('@renderer/store/heartMode/account')
  current.value = { nickname: null, ready: false, persistent: false, revision: 0 }
  const status = Promise.withResolvers()
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    return cmd.op === 'status' ? status.promise : normal(cmd)
  }
  const restoring = checkAccount()
  const starting = startHeart(track(40))
  assert.equal(accountBusy.value, true)
  status.resolve({})
  await Promise.all([restoring, starting])
  assert.deepEqual(calls, ['status', 'recommend'])
  assert.equal(accountBusy.value, false)
  assert.equal(session.value.seed.id, '40')
})
test('取消启动检查后重新查询账号，旧响应不会覆盖新账号或提前结束检查', async() => {
  const { account: current, checkAccount, accountBusy, call } = require('@renderer/store/heartMode/account')
  const old = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  const checks = [old, fresh]
  reply = cmd => cmd.op === 'status' ? checks.shift().promise : {}
  const first = checkAccount()
  await call({ op: 'cancel' })
  const second = checkAccount()
  old.resolve({ account: { ...account, nickname: 'old' } })
  assert.equal((await first).error, 'cancel')
  assert.equal(accountBusy.value, true)
  assert.equal(current.value.nickname, 'Test')
  fresh.resolve({ account: { ...account, nickname: 'new' } })
  await second
  assert.equal(accountBusy.value, false)
  assert.equal(current.value.nickname, 'new')
})
test('空播连续播放、回退、收藏、预览、进度保护，退出无列表时停止', async() => {
  await startHeart()
  await playing()
  assert.equal(playInfo.playerListId, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_87')
  saves = []
  for (let i = 0; i < 3; i++) assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_10')
  await playNext()
  await playing()
  await playNext()
  await playing()
  collectMusic()
  bus.setProgress(5, 10)
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_11')
  assert.deepEqual(saves, [])
  await playPrev()
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_10')
  await playNext()
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_11')
  exitHeart()
  assert.equal(await getNextPlayMusicInfo(), null)
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo, null)
})
for (const [mode, expected] of Object.entries({ list: 3, listLoop: 3, random: 3, singleLoop: 2, none: null })) {
  test(mode + ' 保持当前歌曲，插播 X 后退出，三次只读预览及恢复', async() => {
    appSetting['player.togglePlayMethod'] = mode
    playList('list', 1)
    await playing()
    const before = audio.at(-1)
    if (mode === 'random') {
      playedList.splice(0, playedList.length, ...[1, 2, 99, 3].map(id => ({ listId: 'list', musicInfo: track(id), playSource: 'list', isTempPlay: false })))
    }
    await startHeart()
    assert.equal(session.value.history.length, 1)
    assert.equal(audio.at(-1), before)
    for (let i = 0; i < 3; i++) { await playNext(); await playing() }
    addTempPlayList([{ listId: null, musicInfo: track(70), isTop: true }])
    assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_70')
    await playNext()
    await playing()
    assert.equal(session.value.history.length, 4)
    require('@renderer/utils/compositions/useNextTogglePlay').default().toggleNextPlayMode(mode)
    const snapshot = () => JSON.stringify([playedList, playInfo, exiting.value, playMusicInfo])
    const saved = snapshot()
    for (let i = 0; i < 3; i++) {
      assert.equal((await getNextPlayMusicInfo())?.musicInfo.id ?? null, expected ? 'wy_' + expected : null)
      assert.equal(snapshot(), saved)
    }
    await playNext(true)
    await flush()
    assert.equal(exiting.value, null)
    assert.equal(playMusicInfo.musicInfo?.id ?? null, expected ? 'wy_' + expected : null)
  })
}
test('随机轮次耗尽时三次预览都不清理历史，实际切歌才开始下一轮', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 1)
  await playing()
  await startHeart()
  await playNext()
  await playing()
  exitHeart()
  // 原曲必须是最后一条随机历史，否则只会沿历史前进。
  playedList.splice(0, playedList.length, ...[1, 3, 4, 2].map(id => ({ listId: 'list', musicInfo: track(id) })))
  const snapshot = () => JSON.stringify([playedList, playInfo, exiting.value, playMusicInfo])
  const before = snapshot()
  for (let i = 0; i < 3; i++) {
    assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_1')
    assert.equal(snapshot(), before)
  }
  await playNext(true)
  assert.equal(exiting.value, null)
  assert.deepEqual(playedList.map(p => p.musicInfo.id), ['wy_1'])
})
test('心动退出时原末曲已删除，先预览并恢复后续随机历史', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 3)
  await playing()
  playedList.splice(0, playedList.length, ...[1, 4, 2].map(id => ({ listId: 'list', musicInfo: track(id) })))
  await startHeart()
  list.pop()
  bus.myListUpdate(['list'])
  exitHeart()
  const snapshot = () => JSON.stringify([playedList, playInfo, exiting.value, playMusicInfo, attempts.current])
  const before = snapshot()
  for (let i = 0; i < 3; i++) {
    assert.equal((await getNextPlayMusicInfo())?.musicInfo.id, 'wy_2')
    assert.equal(snapshot(), before)
  }
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  assert.equal(exiting.value, null)
  assert.deepEqual(playedList.map(p => p.musicInfo.id), ['wy_1', 'wy_2'])
})
test('心动退出时原末曲已删除且随机历史没有后继，不能误播本轮其他歌曲', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 3)
  await playing()
  await startHeart()
  list.pop()
  bus.myListUpdate(['list'])
  exitHeart()
  assert.equal((await getNextPlayMusicInfo())?.musicInfo.id, undefined)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
  await playNext(true)
  assert.equal(exiting.value, null)
  assert.equal(playMusicInfo.musicInfo, null)
})
test('原列表删除后预览不停止，实际切歌才结束退出状态', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 1)
  await playing()
  await startHeart()
  exitHeart()
  list = []
  const snapshot = () => JSON.stringify([playedList, playInfo, exiting.value, playMusicInfo, attempts.current])
  const before = snapshot()
  for (let i = 0; i < 3; i++) {
    assert.equal(await getNextPlayMusicInfo(), null)
    assert.equal(snapshot(), before)
  }
  await playNext(true)
  assert.equal(exiting.value, null)
  assert.equal(playMusicInfo.musicInfo, null)
})
for (const [mode, automatic] of [
  ['listLoop', 1], ['random', 1], ['list', null], ['singleLoop', 4], ['none', null],
]) {
  test(mode + ' 普通播放保留手动切换、末曲自然结束与插播行为', async() => {
    appSetting['player.togglePlayMethod'] = mode
    playList('list', 3)
    await playing()
    const original = attempts.current
    const next = await getNextPlayMusicInfo()
    assert.equal(next?.musicInfo.id ?? null, automatic && 'wy_' + automatic)
    await playNext(true)
    await flush()
    assert.equal(attempts.current === original, automatic === null)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + (automatic ?? 4))
    assert.equal(playMusicInfo.playSource, 'list')
    if (mode === 'random') {
      await playPrev()
      assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
    } else {
      playList('list', 3)
      await playNext()
      assert.equal(playMusicInfo.musicInfo.id, 'wy_1')
      await playPrev()
      assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
    }
    await playing()
    addTempPlayList([{ listId: null, musicInfo: track(70) }])
    assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_70')
    await playNext(true)
    await playing()
    assert.equal(playMusicInfo.playSource, 'temp')
    const inserted = attempts.current
    await playNext(true)
    assert.equal(attempts.current === inserted, automatic === null)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + (automatic ?? 70))
    assert.equal(session.value, null)
    assert.equal(exiting.value, null)
  })
}
test('普通随机回退后删除当前歌曲，沿原历史前进并跳过已删除的项', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 1)
  await playing()
  playedList.splice(0, playedList.length, ...[3, 2, 4].map(id => ({ listId: 'list', musicInfo: track(id) })))
  list.splice(1, 1)
  bus.myListUpdate(['list'])
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
  await playPrev()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
  list.splice(0)
  bus.myListUpdate(['list'])
  await flush()
  assert.equal(playMusicInfo.musicInfo, null)
  assert.equal(playedList.length, 0)
})
test('随机播放同时删除当前和相邻历史时，按剩余列表开始新一轮', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 1)
  await playing()
  playedList.splice(0, playedList.length, ...[3, 2, 4, 1].map(id => ({ listId: 'list', musicInfo: track(id) })))
  list = [track(1), track(3)]
  bus.myListUpdate(['list'])
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_1')
  await playNext()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
})
for (const inserted of [false, true]) {
  test('心动准备期间重排，列表监听尚未执行时按原曲恢复' + (inserted ? '（插播中）' : ''), async() => {
    playList('list', 1)
    await playing()
    if (inserted) {
      addTempPlayList([{ listId: null, musicInfo: track(70) }])
      await playNext()
      await playing()
    }
    const pending = Promise.withResolvers()
    reply = () => pending.promise
    const preparing = startHeart()
    await flush()
    list = [2, 1, 3].map(track)
    pending.resolve(normal({ op: 'recommend' }))
    await preparing
    bus.myListUpdate(['list'])
    assert.equal(session.value.original.musicId, 'wy_2')
    assert.equal(session.value.original.index, 0)
    assert.equal(session.value.seed.id, inserted ? '70' : '2')
    exitHeart()
    assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_1')
    await playNext(true)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_1')
  })
}
test('在线当前页、完整歌单与本地列表都跳过已不喜欢的当前曲目', async t => {
  const songs = [track(1), track(2)]
  t.mock.method(require('@renderer/store/songList/action'), 'getListDetailAll', async() => songs)
  list = songs
  dislikes.addDislikeInfo([{ name: 'T1' }])
  for (const target of [{ online: 'id', page: songs }, { online: 'id', page: [track(2)] }, { local: 'list' }]) {
    playList('list', 0)
    await playing()
    await startHeart(target)
    assert.equal(session.value.seed.id, '2')
    assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  }
})
test('完整在线歌单、未缓存列表、下载歌曲及重新选种失败', async() => {
  await startHeart({ online: 'id', page: [track(1)] })
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_88')
  await startHeart({ local: 'cold' })
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_89')
  const download = { id: 'download', isComplate: true, progress: 1, metadata: { musicInfo: track(44) } }
  await startHeart(download)
  await playing()
  assert.equal(playMusicInfo.musicInfo, download)
  const old = session.value
  reply = () => ({ error: 'network' })
  await startHeart(track(12))
  assert.equal(session.value, old)
  assert.equal(playMusicInfo.musicInfo, download)
})
test('A 的迟到资源事件和超时不能影响 B，B 结束只切一次', async t => {
  appSetting['player.autoSkipOnError'] = true
  let late
  const schedule = setTimeout
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 25000) late = callback
    return schedule(callback, ms, ...args)
  })
  await startHeart(track(55))
  await flush()
  audio.at(-1).fire('loadstart')
  await playing()
  const a = audio.at(-1)
  const id = attempts.current
  await playNext()
  await flush()
  const b = audio.at(-1)
  assert.notEqual(a, b)
  const events = []
  for (const name of ['playerPlaying', 'play', 'error', 'playerError', 'playerEnded']) {
    const listen = () => events.push(name)
    bus.on(name, listen)
    t.after(() => bus.off(name, listen))
  }
  const snapshot = () => JSON.stringify([attempts, state.status.value, playMusicInfo, session.value])
  const before = snapshot()
  for (const name of ['playing', 'error', 'ended']) a.fire(name)
  late()
  await playNext(true, { errorAttempt: id })
  assert.deepEqual(events, [])
  assert.equal(snapshot(), before)
  assert.equal(session.value.history.length, 1)
  assert.equal(session.value.failures, 0)
  b.fire('playing')
  b.fire('ended')
  b.fire('ended')
  await flush()
  assert.deepEqual(events, ['playerPlaying', 'play', 'playerEnded'])
  assert.equal(playMusicInfo.musicInfo.id, 'wy_11')
  assert.equal(session.value.history.length, 2)
})
test('URL 获取连续失败三次暂停自动跳过，手动成功重置', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  appSetting['player.autoSkipOnError'] = true
  fail = true
  await startHeart(track(22))
  await flush()
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(5001)
    await flush()
  }
  assert.equal(session.value.failures, 3)
  assert.equal(session.value.history.length, 0)
  assert.equal(state.status.value, 'heart_source')
  fail = false
  await playNext()
  await playing()
  assert.equal(session.value.failures, 0)
})
test('准备中点播与定时停止使旧响应失效', async t => {
  for (const direct of [true, false]) {
    const request = Promise.withResolvers()
    reply = cmd => cmd.op === 'cancel' ? {} : request.promise
    const pending = startHeart(track(8))
    await flush()
    if (direct) playList('list', 1)
    else {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
      window.setInterval = setInterval
      window.clearInterval = clearInterval
      require('@renderer/core/player').startTimeoutStop(1)
      t.mock.timers.tick(1001)
    }
    request.resolve(normal({ op: 'recommend' }))
    await pending
    assert.equal(session.value, null)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  }
})
test('首批失败不打断原曲，当前歌单包含种子时不重播，直接点播退出', async() => {
  playList('list', 1)
  await playing()
  const before = attempts.current
  reply = () => ({ error: 'network' })
  await startHeart(track(51))
  assert.equal(session.value, null)
  assert.equal(attempts.current, before)
  reply = normal
  await startHeart({ online: '17', page: [track(2)] })
  assert.equal(attempts.current, before)
  assert.equal(session.value.seed.id, '2')
  playList('list', 3)
  assert.equal(session.value, null)
  assert.equal(exiting.value, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
})
test('资源加载超时、音频错误与缓冲超时共用连续失败计数', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  appSetting['player.autoSkipOnError'] = true
  await startHeart(track(40))
  await flush()
  for (let i = 0; i < 3; i++) {
    audio.at(-1).fire('loadstart')
    t.mock.timers.tick(25000)
    await flush()
    assert.equal(session.value.failures, 0)
  }
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(session.value.failures, 1)
  audio.at(-1).error = { code: 1 }
  audio.at(-1).fire('error')
  t.mock.timers.tick(5001)
  await flush()
  assert.equal(session.value.failures, 2)
  for (let i = 0; i < 3; i++) {
    audio.at(-1).fire('waiting')
    t.mock.timers.tick(1000)
    t.mock.timers.tick(4000)
    t.mock.timers.tick(5000)
    await flush()
    assert.equal(session.value.failures, 2)
  }
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(session.value.failures, 3)
  assert.equal(session.value.history.length, 0)
  assert.equal(state.status.value, 'heart_source')
})
test('关闭自动跳过时，音频失败留在当前曲目并可回上一首', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await startHeart(track(40))
  await playing()
  await playNext()
  await flush()
  audio.at(-1).error = { code: 1 }
  audio.at(-1).fire('error')
  t.mock.timers.tick(101000)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_10')
  assert.equal(session.value.failures, 0)
  await playPrev()
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_40')
})
test('空播按游标继续取种，过滤只在本机发生，找到有效歌曲后立即停止', async() => {
  dislikes.addDislikeInfo([{ name: 'T20' }])
  const calls = []
  reply = cmd => {
    if (cmd.op === 'status') return {}
    calls.push(cmd)
    if (cmd.op === 'seed') {
      return cmd.cursor === 8
        ? { tracks: [raw(21), raw(22)], cursor: 9 }
        : { tracks: [raw(20), { id: '1' }], cursor: 8 }
    }
    return normal(cmd)
  }
  await startHeart()
  assert.deepEqual(calls, [{ op: 'seed' }, { op: 'seed', cursor: 8 }, { op: 'recommend', id: '21' }])
  assert.equal(session.value.seed.id, '21')
  await playing()
})
test('空播准备中取消时不再用迟到的游标请求下一批', async() => {
  const calls = []
  let finish
  reply = cmd => {
    if (cmd.op === 'status') return {}
    calls.push(cmd.op)
    if (cmd.op === 'seed') return new Promise(resolve => { finish = resolve })
    return {}
  }
  const pending = startHeart()
  await flush()
  playList('list', 1)
  finish({ tracks: [], cursor: 1 })
  await pending
  assert.deepEqual(calls, ['seed', 'cancel'])
  assert.equal(session.value, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
})
test('最后十首被过滤后预览不发请求，切歌只补一轮，回退跳过被过滤的历史', async() => {
  const calls = []
  reply = cmd => {
    if (cmd.op !== 'recommend') return {}
    calls.push(cmd.id)
    if (calls.length === 1) return { tracks: Array.from({ length: 11 }, (_, i) => raw(i + 10)) }
    return { tracks: [raw(cmd.id === '10' ? 30 : 10)] }
  }
  await startHeart(track(40))
  await playing()
  await playNext()
  await playing()
  assert.equal(session.value.queue.length, 10)
  dislikes.addDislikeInfo(session.value.queue.map(t => ({ name: t.musicInfo.name })))
  for (let i = 0; i < 3; i++) assert.equal(await getNextPlayMusicInfo(), null)
  assert.deepEqual(calls, ['40'])
  await playNext(true)
  await playing()
  assert.deepEqual(calls, ['40', '40', '10'])
  assert.equal(playMusicInfo.musicInfo.id, 'wy_30')
  dislikes.addDislikeInfo([{ name: 'T10' }])
  await playPrev()
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_40')
  assert.deepEqual(calls, ['40', '40', '10'])
})
test('等量替换不喜欢规则，待播顺序、剩余数、预加载和实际切歌同步更新', async t => {
  const { computed } = require('vue')
  const { allowed } = require('@renderer/core/player/heartMode')
  const { upcoming } = require('@renderer/core/player/heartQueue')
  await startHeart(track(40))
  await playing()
  const rows = computed(() => upcoming(session.value, allowed).map(track => track.id))
  const remaining = computed(() => session.value.queue.filter(allowed).length)
  const current = audio.at(-1)
  require('@renderer/store/player/playProgress').playProgress.maxPlayTime = 40
  current.currentTime = 35
  const urls = []
  const preload = t.mock.method(require('@renderer/core/music'), 'getMusicUrl', async({ musicInfo }) => {
    urls.push(musicInfo.id)
    return ''
  })
  const check = async(rule, next, count) => {
    dislikes.overwirteDislikeInfo(rule)
    assert.equal(rows.value[0], next)
    assert.equal(remaining.value, count)
    assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_' + next)
    current.fire('timeupdate')
    await flush()
  }
  await check('t10', '11', 14)
  await check('t11', '10', 14)
  assert.deepEqual(urls, ['wy_11', 'wy_10'])
  await check('t99', '10', 15)
  await check('t10', '11', 14)
  assert.equal(urls.at(-1), 'wy_11')
  preload.mock.restore()
  await playNext(true)
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_11')
  assert.equal(session.value.history.at(-1).id, '11')
})
test('切回同一普通模式使正在取源的预加载失效', async() => {
  const urls = require('@renderer/core/music')
  const saved = urls.getMusicUrl
  const calls = []
  playList('list', 1)
  await playing()
  await startHeart()
  const current = audio.at(-1)
  const { playProgress } = require('@renderer/store/player/playProgress')
  playProgress.maxPlayTime = 40
  current.currentTime = 35
  urls.getMusicUrl = async({ musicInfo }) => { calls.push(musicInfo.id); return '' }
  try {
    current.fire('timeupdate')
    await flush()
    require('@renderer/utils/compositions/useNextTogglePlay').default().toggleNextPlayMode('list')
    current.fire('timeupdate')
    await flush()
    assert.deepEqual(calls, ['wy_10', 'wy_3'])
    assert.equal(playInfo.playerPlayIndex, 1)
    assert.ok(exiting.value)
  } finally {
    urls.getMusicUrl = saved
  }
})
test('待播推荐经添加弹窗的 ref 后仍能随列表 IPC 克隆', async() => {
  await startHeart()
  const { musicInfo } = session.value.queue[0]
  const selected = require('vue').ref(musicInfo)
  const payload = structuredClone({ id: 'default', musicInfos: [selected.value] })
  assert.deepEqual(payload.musicInfos, [musicInfo])
})
test('空播推荐遇到登录失效，扫码换号后重新从新账号取种', async() => {
  const other = { ...account, nickname: 'B', revision: 2 }
  const calls = []
  reply = cmd => {
    calls.push(cmd.id ?? cmd.op)
    if (cmd.op === 'seed') return calls.length === 1 ? { tracks: [raw(87)] } : { account: other, tracks: [raw(88)] }
    if (cmd.op === 'create') return { code: 803, account: other }
    if (calls.length === 2) return { error: 'login', account: { ...account, nickname: null, ready: false } }
    return { account: other, ...normal(cmd) }
  }
  await startHeart()
  assert.deepEqual(calls, ['seed', '87', 'create', 'seed', '88'])
  assert.equal(session.value.owner, other.revision)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_88')
})
test('已有心动会话时扫码换号，旧队列立即隔离，新账号仅重试一次指定种子', async t => {
  t.after(require('@renderer/core/player/heartMode').watchHeartAccount())
  playList('list', 1)
  await playing()
  await startHeart()
  const original = session.value.original
  const other = { ...account, nickname: 'B', revision: 2 }
  const pending = Promise.withResolvers()
  const calls = []
  reply = cmd => {
    calls.push(cmd.id ?? cmd.op)
    if (cmd.op === 'create') return { code: 803, account: other }
    if (calls.length === 1) return { error: 'login', account: { ...account, nickname: null, ready: false } }
    return pending.promise
  }
  const starting = startHeart(track(51))
  await flush()
  assert.deepEqual(calls, ['51', 'create', '51'])
  assert.equal(session.value, null)
  assert.equal(exiting.value, original)
  pending.resolve({ account: other, tracks: [raw(60)] })
  await starting
  assert.equal(session.value.owner, other.revision)
  assert.equal(session.value.original, original)
  assert.equal(session.value.seed.id, '51')
  assert.deepEqual(session.value.queue.map(t => t.id), ['60'])
  assert.equal(playMusicInfo.musicInfo.id, 'wy_51')
})
test('重新取种期间点播其他歌曲，不再发起推荐', async() => {
  const seed = Promise.withResolvers()
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    if (cmd.op === 'create') return { code: 803, account: { ...account, revision: 2 } }
    if (cmd.op === 'seed') return calls.length === 1 ? normal(cmd) : seed.promise
    if (cmd.op === 'recommend') return { error: 'login' }
    return {}
  }
  const starting = startHeart()
  await flush()
  playList('list', 2)
  seed.resolve({ tracks: [raw(88)] })
  await starting
  assert.deepEqual(calls, ['seed', 'recommend', 'create', 'seed', 'cancel'])
  assert.equal(session.value, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
})

const endDuringRefill = async() => {
  playList('list', 0)
  await playing()
  await startHeart()
  const pending = Promise.withResolvers()
  reply = cmd => cmd.op === 'recommend' ? pending.promise : {}
  jumpHeart(session.value.queue.at(-1))
  await playing()
  assert.ok(session.value.loading)
  audio.at(-1).fire('ended')
  return pending
}

const mockTempList = (t, gate) => {
  const actions = require('@renderer/store/list/action')
  const cache = actions.getListMusicsFromCache
  let temp = []
  t.mock.method(actions, 'getListMusicsFromCache', id => id === 'temp' ? temp : cache(id))
  actions.setTempList = t.mock.fn(async(_id, songs, _downloads, selection) => {
    await gate.promise
    if (!selection.isCurrent()) return false
    temp = songs
    selection.start()
    return true
  })
  t.after(() => { delete actions.setTempList })
  return actions.setTempList
}

test('心动末曲已结束并等待补充时点播歌单，先返回的推荐不能抢播', async t => {
  const refill = await endDuringRefill()
  const gate = Promise.withResolvers()
  mockTempList(t, gate)
  const opening = require('@renderer/core/player/listPlayback').playTempList({ id: 'new', list: [track(90)], index: 0 })
  refill.resolve({ tracks: [raw(51)] })
  await flush()
  const beforeWrite = playMusicInfo.musicInfo.id
  gate.resolve()
  await opening
  assert.equal(beforeWrite, 'wy_24')
  assert.equal(playMusicInfo.musicInfo.id, 'wy_90')
  assert.equal(session.value, null)
})

test('心动末曲结束后先得到推荐，新点播加载失败才继续原推荐', async() => {
  const refill = await endDuringRefill()
  const first = Promise.withResolvers()
  const opening = require('@renderer/core/player/listPlayback').playTempList({ id: 'new', list: first.promise, index: 0 })
  refill.resolve({ tracks: [raw(51)] })
  await flush()
  const beforePage = playMusicInfo.musicInfo.id
  first.reject(new Error('page failed'))
  await assert.rejects(opening, /page failed/)
  await flush()
  assert.equal(beforePage, 'wy_24')
  assert.equal(playMusicInfo.musicInfo.id, 'wy_51')
})

for (const refillFirst of [true, false]) {
  for (const result of ['空', '失败', '命中']) {
    test('心动末曲已结束，searchPlay ' + result + '，' + (refillFirst ? '推荐' : '搜索') + '先返回', async t => {
      const refill = await endDuringRefill()
      const search = Promise.withResolvers()
      t.mock.method(sources, 'getOtherSource', () => search.promise)
      const musicAction = require('@renderer/core/useApp/useDeeplink/useMusicAction').default()
      const opening = musicAction('searchPlay', { paths: ['T90'] })
      if (refillFirst) {
        refill.resolve({ tracks: [raw(51)] })
        await flush()
        assert.equal(playMusicInfo.musicInfo.id, 'wy_24')
      }
      if (result === '失败') {
        search.reject(new Error('search failed'))
        await assert.rejects(opening, /search failed/)
      } else {
        search.resolve(result === '空' ? [] : [track(90)])
        await opening
      }
      if (!refillFirst) refill.resolve({ tracks: [raw(51)] })
      await flush()
      assert.equal(playMusicInfo.musicInfo.id, result === '命中' ? 'wy_90' : 'wy_51')
      assert.deepEqual(session.value.queue.map(song => song.id), result === '命中' ? ['51'] : [])
    })
  }
}

test('心动补充期间发起本地列表点播，等待列表可读时不自动切到推荐', async() => {
  const refill = await endDuringRefill()
  const isCurrent = require('@renderer/core/player/listPlayback').beginListPlayback()
  refill.resolve({ tracks: [raw(51)] })
  await flush()
  if (isCurrent()) playList('list', 2)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
  assert.equal(session.value, null)
})

for (const pause of [true, false]) {
  test('主动心动选种等待推荐时' + (pause ? '暂停后仍停在原曲' : '点播 90，旧种子不得抢播'), async t => {
    playList('list', 0)
    await playing()
    const recommendation = Promise.withResolvers()
    reply = cmd => cmd.op === 'recommend' ? recommendation.promise : {}
    const starting = startHeart(track(51))
    await flush()
    const gate = Promise.withResolvers()
    mockTempList(t, gate)
    let opening
    if (pause) require('@renderer/core/player').pause()
    else opening = require('@renderer/core/player/listPlayback').playTempList({ id: 'new', list: [track(90)], index: 0 })
    recommendation.resolve(normal({ op: 'recommend' }))
    await starting
    const beforeWrite = playMusicInfo.musicInfo.id
    gate.resolve()
    await opening
    assert.equal(beforeWrite, 'wy_1')
    assert.equal(session.value, null)
    assert.equal(state.recovery.paused, pause)
    assert.equal(playMusicInfo.musicInfo.id, pause ? 'wy_1' : 'wy_90')
  })
}

for (const cancel of [true, false]) {
  test('末首结束后重新选种' + (cancel ? '取消' : '失败') + '，重新补充并仅切歌一次，丢弃迟到结果', async() => {
    const old = await endDuringRefill()
    const previous = session.value
    const seed = Promise.withResolvers()
    const calls = []
    reply = cmd => {
      if (cmd.op !== 'recommend') return {}
      calls.push(cmd.id)
      return cmd.id === '51' ? seed.promise : { tracks: [raw(60), raw(61)] }
    }
    const starting = startHeart(track(51))
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_24')
    if (cancel) require('@renderer/core/player/heartMode').cancelPreparation()
    else seed.resolve({ error: 'network' })
    await flush()
    assert.deepEqual(calls, ['51', '1'])
    assert.equal(session.value, previous)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_60')
    const attempt = attempts.current
    old.resolve({ tracks: [raw(50)] })
    if (cancel) seed.resolve({ tracks: [raw(52)] })
    await starting
    await flush()
    assert.equal(attempts.current, attempt)
    assert.deepEqual(session.value.queue.map(t => t.id), ['61'])
  })
}
test('末首结束后重新选种和恢复补充均失败，只恢复原列表一次', async() => {
  const old = await endDuringRefill()
  const calls = []
  reply = cmd => {
    if (cmd.op !== 'recommend') return {}
    calls.push(cmd.id)
    return { error: 'network' }
  }
  await startHeart(track(51))
  await flush()
  assert.deepEqual(calls, ['51', '1'])
  assert.equal(session.value, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  const attempt = attempts.current
  old.resolve({ tracks: [raw(50)] })
  await flush()
  assert.equal(attempts.current, attempt)
})
test('末首结束后换号重试失败，恢复原列表且不用新账号补充旧队列', async t => {
  t.after(require('@renderer/core/player/heartMode').watchHeartAccount())
  const old = await endDuringRefill()
  const other = { ...account, nickname: 'B', revision: 2 }
  const calls = []
  reply = cmd => {
    if (cmd.op === 'cancel') return {}
    calls.push(cmd.id ?? cmd.op)
    if (cmd.op === 'create') return { code: 803, account: other }
    if (calls.length === 1) return { error: 'login', account: { ...account, nickname: null, ready: false } }
    return { error: 'network', account: other }
  }
  await startHeart(track(51))
  old.resolve({ tracks: [raw(50)] })
  await flush()
  assert.deepEqual(calls, ['51', 'create', '51'])
  assert.equal(session.value, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
})
for (const [seed, expected] of [[24, 60], [51, 51]]) {
  test('末首结束后重新选中' + (seed === 24 ? '已结束的原曲，继续新推荐' : '其他种子，只播放指定歌曲'), async() => {
    const old = await endDuringRefill()
    reply = () => ({ tracks: Array.from({ length: 12 }, (_, i) => raw(60 + i)) })
    await startHeart(track(seed))
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + expected)
    const attempt = attempts.current
    old.resolve({ tracks: [raw(50)] })
    await flush()
    assert.equal(attempts.current, attempt)
    assert.equal(session.value.queue[0].id, seed === 24 ? '61' : '60')
  })
}
test('末首结束等待补充时注销，立即恢复原列表，迟到推荐不再次切歌', async() => {
  const pending = await endDuringRefill()
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    return { account: { ...account, nickname: null, ready: false } }
  }
  await require('@renderer/core/player/heartMode').logout()
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  assert.equal(session.value, null)
  assert.equal(exiting.value, null)
  const attempt = attempts.current
  pending.resolve({ tracks: [raw(50)] })
  await flush()
  assert.equal(attempts.current, attempt)
  assert.equal(calls.includes('logout'), true)
  assert.equal(calls.includes('recommend'), false)
})
test('末首结束等待补充时退出，立即恢复原列表，旧请求迟到不再次切歌', async() => {
  const pending = await endDuringRefill()
  exitHeart()
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  assert.equal(exiting.value, null)
  pending.resolve({ tracks: [raw(50)] })
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
})
for (const direct of [true, false]) {
  test('末首结束等待补充时优先尊重' + (direct ? '新点播' : '定时停止'), async t => {
    const pending = await endDuringRefill()
    exitHeart()
    if (direct) playList('list', 2)
    else {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
      window.setInterval = setInterval
      window.clearInterval = clearInterval
      require('@renderer/core/player').startTimeoutStop(1)
      t.mock.timers.tick(1001)
    }
    pending.resolve({ tracks: [raw(50)] })
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, direct ? 'wy_3' : 'wy_24')
  })
}
for (const oldFirst of [true, false]) {
  test('末首结束后换一批，只消费新批次一次，' + (oldFirst ? '旧请求' : '新请求') + '先返回', async() => {
    const old = await endDuringRefill()
    const replacement = Promise.withResolvers()
    reply = cmd => cmd.op === 'recommend' ? replacement.promise : {}
    const replacing = replenish(true)
    if (oldFirst) {
      old.resolve({ tracks: [raw(50)] })
      await flush()
      assert.equal(playMusicInfo.musicInfo.id, 'wy_24')
      assert.ok(session.value?.replacing)
    }
    replacement.resolve({ tracks: Array.from({ length: 12 }, (_, i) => raw(60 + i)) })
    await replacing
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_60')
    if (!oldFirst) old.resolve({ tracks: [raw(50)] })
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_60')
    assert.equal(session.value.queue[0].id, '61')
  })
}
test('普通列表循环中仅剩一首，标记不喜欢后停止并清空', async() => {
  appSetting['player.togglePlayMethod'] = 'listLoop'
  list = [track(1)]
  playList('list', 0)
  await playing()
  await dislikeMusic()
  assert.equal(playMusicInfo.musicInfo, null)
  assert.equal(playInfo.playerListId, null)
  assert.equal(audio.at(-1).src, '')
})
test('顺序播放到末尾和单曲播放结束保留当前歌曲，手动重播仍记一次', async t => {
  const starts = []
  const record = row => starts.push(row.musicInfo.id)
  bus.on('playbackStarted', record)
  t.after(() => bus.off('playbackStarted', record))
  for (const mode of ['list', 'none']) {
    starts.length = 0
    appSetting['player.togglePlayMethod'] = mode
    playList('list', 3)
    await playing()
    const current = audio.at(-1)
    current.fire('ended')
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
    assert.equal(audio.at(-1), current)
    await playing()
    assert.deepEqual(starts, ['wy_4', 'wy_4'])
  }
})
test('普通插播期间删除原列表尾曲，插播正常播完再从第一首继续', async() => {
  appSetting['player.togglePlayMethod'] = 'listLoop'
  playList('list', 3)
  await playing()
  addTempPlayList([{ listId: null, musicInfo: track(70), isTop: true }])
  await playNext()
  await playing()
  list.pop()
  bus.myListUpdate(['list'])
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_70')
  assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_1')
  audio.at(-1).fire('ended')
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_1')
})
test('退出后无原列表，清空系统媒体信息并忽略迟到封面', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let cover
  global.Image = class { constructor() { cover = this } }
  global.Audio = class { async play() {} }
  window.MediaMetadata = class { constructor(data) { Object.assign(this, data) } }
  navigator.mediaSession = { setActionHandler() {}, setPositionState() {} }
  t.after(() => {
    delete global.Image
    delete global.Audio
    delete window.MediaMetadata
    delete navigator.mediaSession
  })
  stub('@renderer/assets/medias/Silence02s.mp3', 'silence')
  t.mock.method(require('@common/utils/vueTools'), 'onBeforeUnmount', callback => t.after(callback))
  require('@renderer/core/useApp/usePlayer/useMediaSessionInfo').default()
  await startHeart()
  await playing()
  state.musicInfo.pic = 'file:///cover.png'
  bus.picUpdated()
  assert.equal(navigator.mediaSession.metadata.title, 'T87')
  exitHeart()
  await playNext(true)
  t.mock.timers.tick(1)
  assert.equal(navigator.mediaSession.playbackState, 'none')
  assert.equal(navigator.mediaSession.metadata, null)
  cover.onload()
  assert.equal(navigator.mediaSession.metadata, null)
})

for (const [mode, expected] of [['none', 2], ['list', 3], ['singleLoop', 2]]) {
  test('随机播放曲尾提交前切到 ' + mode + '，按新模式处理且不恢复旧历史', async t => {
    t.mock.method(require('@renderer/utils/index'), 'getRandom', (_, length) => length - 1)
    appSetting['player.togglePlayMethod'] = 'random'
    playList('list', 1)
    await playing()
    const current = audio.at(-1)
    current.fire('ended')
    assert.deepEqual(playedList.map(item => item.musicInfo.id), ['wy_2'])
    require('@renderer/utils/compositions/useNextTogglePlay').default().toggleNextPlayMode(mode)
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + expected)
    assert.deepEqual([...playedList], [])
    assert.equal(audio.at(-1) === current, mode === 'none')
  })
}

test('普通随机插播回退先走历史，无上项时沿用过滤后的列表位置', async t => {
  t.mock.method(require('@renderer/utils/index'), 'getRandom', (_, length) => length - 1)
  appSetting['player.togglePlayMethod'] = 'random'
  for (const [start, expected] of [[1, 2], [2, 1], [4, 1]]) {
    playedList.splice(0)
    playList('list', start - 1)
    await playing()
    addTempPlayList([{ listId: null, musicInfo: track(70) }])
    await playNext()
    await playing()
    await playPrev()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + expected)
    assert.equal(playInfo.playerPlayIndex, expected - 1)
    await playing()
    addTempPlayList([{ listId: null, musicInfo: track(71) }])
    await playNext()
    await playing()
    await playPrev()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + start)
  }
})

test('系统停止保留歌曲时同步外部状态，再次播放恢复 playing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const handlers = {}
  global.Audio = class { async play() {} }
  window.MediaMetadata = class {}
  navigator.mediaSession = {
    setActionHandler(name, fn) { handlers[name] = fn },
    setPositionState() {},
  }
  const updates = []
  ipc.onPlayerAction = () => () => {}
  ipc.sendPlayerStatus = update => { if (update.status) updates.push(update) }
  const lists = require('@renderer/store/list/action')
  lists.checkListExistMusic = async() => false
  const scope = require('vue').effectScope()
  t.after(() => {
    scope.stop()
    delete lists.checkListExistMusic
    delete ipc.onPlayerAction
    delete ipc.sendPlayerStatus
    delete global.Audio
    delete window.MediaMetadata
    delete navigator.mediaSession
  })
  stub('@renderer/assets/medias/Silence02s.mp3', 'silence')
  t.mock.method(require('@common/utils/vueTools'), 'onBeforeUnmount', callback => t.after(callback))
  scope.run(require('@renderer/core/useApp/usePlayer/useMediaSessionInfo').default)
  scope.run(require('@renderer/core/useApp/usePlayer/usePlayStatus').default)
  playList('list', 1)
  await playing()
  assert.equal(updates.at(-1).status, 'playing')
  handlers.stop()
  t.mock.timers.tick(1)
  await flush()
  assert.equal(navigator.mediaSession.playbackState, 'none')
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  assert.deepEqual(updates.at(-1), { status: 'stoped', name: 'T2' })
  handlers.play()
  await playing()
  assert.equal(navigator.mediaSession.playbackState, 'playing')
  assert.equal(updates.at(-1).status, 'playing')
  list = []
  await playNext()
  t.mock.timers.tick(1)
  assert.equal(playMusicInfo.musicInfo, null)
  assert.deepEqual(updates.at(-1), {
    status: 'stoped',
    collect: false,
    name: '',
    singer: '',
    albumName: '',
    picUrl: '',
    progress: 0,
    duration: 0,
    lyric: '',
    tlyric: '',
    rlyric: '',
    lxlyric: '',
    lyricLineText: '',
    lyricLineAllText: '',
  })
})

const withHeadset = async(t, apply) => {
  const { setMediaDeviceId } = require('@renderer/plugins/player')
  Audio.prototype.setSinkId = async function(id) {
    if (id === 'headset') await apply(this)
    this.sinkId = id
  }
  t.after(async() => {
    await setMediaDeviceId('default')
    delete Audio.prototype.setSinkId
  })
  await setMediaDeviceId('headset')
}

test('输出设备就绪时已重新取源，旧元素不能加载或自动播放旧地址', async t => {
  const pending = Promise.withResolvers()
  const next = Promise.withResolvers()
  const urls = require('@renderer/core/music')
  const initial = audio.at(-1)
  await withHeadset(t, async element => {
    if (element !== initial) await pending.promise
  })
  playList('list', 0)
  await flush()
  const old = audio.at(-1)
  const attempt = attempts.current
  t.mock.method(urls, 'getMusicUrl', async() => next.promise)
  require('@renderer/core/player').play()
  await flush()
  assert.ok(attempts.current > attempt)
  pending.resolve()
  await flush()
  assert.ok(!old.src)
  next.resolve('new-url')
  await flush()
  assert.equal(audio.at(-1).src, 'new-url')
  assert.equal(audio.at(-1).sinkId, 'headset')
  assert.ok(!old.src)
})

for (const heart of [false, true]) {
  test((heart ? '心动' : '普通') + '切歌时新元素切换输出失败一次，加载前恢复原设备并沿用到下一首', async t => {
    let failures = 0
    await withHeadset(t, async() => {
      if (failures > 0) {
        failures--
        throw new Error('temporary failure')
      }
    })
    playList('list', 1)
    await playing()
    if (heart) await startHeart()
    failures = 1
    await playNext()
    await flush()
    assert.equal(audio.at(-1).sinkId, 'headset')
    assert.equal(audio.at(-1).src, 'memory')
    await playing()
    await playNext()
    await flush()
    assert.equal(audio.at(-1).sinkId, 'headset')
    assert.equal(audio.at(-1).src, 'memory')
    assert.equal(playMusicInfo.playSource, heart ? 'heart' : 'list')
  })
}

test('输出设备持续失败时提示且不从默认设备出声，恢复后重试当前心动歌曲', async t => {
  let offline = false
  let calls = 0
  await withHeadset(t, async() => {
    if (offline) {
      calls++
      throw new Error('unavailable')
    }
  })
  offline = true
  appSetting['player.autoSkipOnError'] = true
  await startHeart(track(45))
  await flush()
  assert.ok(!audio.at(-1).src)
  assert.equal(calls, 2)
  assert.equal(state.status.value, 'media_device__output_failed')
  assert.equal(session.value.failures, 0)
  offline = false
  require('@renderer/core/player').play()
  await playing()
  assert.equal(audio.at(-1).sinkId, 'headset')
  assert.equal(audio.at(-1).src, 'memory')
  assert.equal(state.status.value, '')
  assert.equal(playMusicInfo.musicInfo.id, 'wy_45')
  assert.equal(session.value.history.length, 1)
})

test('提交前切出再切回随机模式时，预览和曲尾都不能沿用已清空的历史', async() => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 1)
  await playing()
  const current = playedList[0]
  playedList.unshift({ ...current, musicInfo: list[0] })
  const preview = getNextPlayMusicInfo()
  const ended = playNext(true)
  appSetting['player.togglePlayMethod'] = 'list'
  appSetting['player.togglePlayMethod'] = 'random'
  assert.equal(await preview, null)
  await ended
  assert.equal(playMusicInfo.musicInfo.id, 'wy_1')
  assert.deepEqual(playedList.map(item => item.musicInfo.id), ['wy_2', 'wy_1'])
})

const { queuePlan, moveQueueRow, removeQueueRow } = require('@renderer/core/player/playQueue')
const { jumpQueue, clearPlayQueue } = require('@renderer/core/player')
const ids = () => queuePlan().rows.map(row => row.item.musicInfo.id)
const nextId = async() => (await getNextPlayMusicInfo())?.musicInfo.id
const insert = (...songs) => addTempPlayList(songs.map(musicInfo => ({ musicInfo, listId: null })))

test('普通队列移动、移除和跳播只改变会话，原列表重新点播重建队列', async() => {
  const snapshot = structuredClone(list)
  playList('list', 1)
  await playing()
  const attempt = attempts.current
  moveQueueRow('list:wy_4', 'list:wy_3')
  assert.deepEqual(ids(), ['wy_1', 'wy_2', 'wy_4', 'wy_3'])
  moveQueueRow('list:wy_1')
  removeQueueRow('list:wy_4')
  assert.deepEqual(ids(), ['wy_2', 'wy_1', 'wy_3'])
  assert.equal(await nextId(), 'wy_1')
  assert.equal(attempts.current, attempt)
  jumpQueue('list:wy_3')
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
  assert.equal(playInfo.playIndex, 2)
  await playPrev()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_1')
  list = [list[2], list[1], list[3], list[0], track(5)]
  bus.myListUpdate(['list'])
  assert.equal(await nextId(), 'wy_3')
  assert.deepEqual(ids(), ['wy_2', 'wy_1', 'wy_3', 'wy_5'])
  playList('list', 1)
  assert.deepEqual(ids(), list.map(m => m.id))
  assert.equal(await nextId(), 'wy_4')
  assert.deepEqual([list[3], list[1], list[0], list[2]], snapshot)
})

test('同一对象多次插播可分别删除、与主队列交错拖动并真实消费', async() => {
  playList('list', 0)
  await playing()
  const song = list[1]
  insert(song, song, track(70))
  const [first, second, last] = queuePlan().pending
  assert.notEqual(first.key, second.key)
  removeQueueRow(second.key)
  moveQueueRow(last.key, first.key)
  moveQueueRow(first.key, 'list:wy_3', true)
  moveQueueRow('list:wy_4')
  assert.deepEqual(ids(), ['wy_1', 'wy_4', 'wy_70', 'wy_2', 'wy_3', 'wy_2'])
  for (const [id, temp] of [[4, false], [70, true], [2, false], [3, false], [2, true]]) {
    assert.equal(await nextId(), 'wy_' + id)
    await playNext(true)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + id)
    assert.equal(playMusicInfo.isTempPlay, temp)
  }
  assert.equal(state.tempPlayList.length, 0)
  assert.equal(await nextId(), undefined)
})

for (const heart of [false, true]) {
  test((heart ? '心动' : '普通') + '队列跳播按面板顺序跳过插播，保留已移到后面的插播', async() => {
    playList('list', 0)
    await playing()
    if (heart) await startHeart()
    insert(track(71))
    moveQueueRow(queuePlan().pending[0].key, heart ? 'heart:11' : 'list:wy_3', true)
    insert(track(72), track(73))
    const expected = heart ? ['wy_10', 'wy_11', 'wy_71'] : ['wy_2', 'wy_3', 'wy_71']
    assert.deepEqual(ids().slice(1, 6), ['wy_72', 'wy_73', ...expected])
    jumpQueue(queuePlan().pending[1].key)
    await playing()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_73')
    for (const id of expected) {
      assert.equal(await nextId(), id)
      await playNext(true)
      await playing()
      assert.equal(playMusicInfo.musicInfo.id, id)
    }
    assert.equal(state.tempPlayList.length, 0)
  })
}

test('拖动按面板的可见歌曲定位，跳过已过滤歌曲', () => {
  list = [1, 2, 3, 4, 5, 6].map(track)
  playList('list', 0)
  dislikes.overwirteDislikeInfo('T2')
  moveQueueRow('list:wy_6', 'list:wy_4', true)
  assert.deepEqual(ids(), ['wy_1', 'wy_3', 'wy_4', 'wy_6', 'wy_5'])
})

test('随机整轮只在切入或实际换轮时洗牌，预览、手动、自动和跨轮回退保持一致', async t => {
  const random = t.mock.method(require('@renderer/utils/index'), 'getRandom', (_, length) => length - 1)
  playList('list', 1)
  appSetting['player.togglePlayMethod'] = 'random'
  const first = ids()
  const draws = random.mock.callCount()
  assert.equal(first[0], 'wy_2')
  assert.deepEqual(first.slice().sort(), list.map(m => m.id))
  for (let index = 1; index < first.length; index++) {
    assert.deepEqual(ids(), first)
    assert.equal(await nextId(), first[index])
    assert.equal(await nextId(), first[index])
    await playNext(index % 2 === 0)
    assert.equal(playMusicInfo.musicInfo.id, first[index])
  }
  const next = await nextId()
  assert.equal(random.mock.callCount(), draws)
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo.id, next)
  assert.notEqual(next, first.at(-1))
  const second = ids()
  await playPrev()
  assert.equal(playMusicInfo.musicInfo.id, first.at(-1))
  assert.deepEqual(ids(), first)
  await playNext()
  assert.deepEqual(ids(), second)
  assert.equal(playMusicInfo.musicInfo.id, next)
})

test('随机调整下一首、跳播和模式切换保留移除结果与插播，不伪造跳过的历史', async() => {
  playList('list', 0)
  appSetting['player.togglePlayMethod'] = 'random'
  jumpQueue('list:wy_4')
  assert.deepEqual(playedList.map(p => p.musicInfo.id), ['wy_1', 'wy_4'])
  await playPrev()
  moveQueueRow('list:wy_3')
  assert.deepEqual(ids(), ['wy_1', 'wy_3', 'wy_4', 'wy_2'])
  await playNext()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
  removeQueueRow('list:wy_2')
  insert(track(80))
  appSetting['player.togglePlayMethod'] = 'list'
  assert.deepEqual(ids(), ['wy_1', 'wy_3', 'wy_80', 'wy_4'])
  await playNext()
  assert.equal(await nextId(), 'wy_4')
})

test('下载队列只包含已完成记录，忽略失效菜单，调整队列不修改下载记录', async t => {
  const { downloadList } = require('@renderer/store/download/state')
  t.after(() => downloadList.splice(0))
  downloadList.push(...list.map((m, i) => ({ id: 'd' + i, progress: 100, isComplate: i !== 1, metadata: { musicInfo: m } })))
  const snapshot = structuredClone(downloadList)
  playList('download', 0)
  assert.deepEqual(ids(), ['d0', 'd2', 'd3'])
  moveQueueRow('list:d3')
  removeQueueRow('list:d2')
  jumpQueue('list:d2')
  assert.equal(await nextId(), 'd3')
  await playNext()
  assert.equal(playInfo.playIndex, 3)
  clearPlayQueue()
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo, null)
  assert.deepEqual(ids(), [])
  assert.deepEqual(downloadList, snapshot)
})

for (const mode of ['listLoop', 'singleLoop', 'random', 'none', 'list']) {
  test(mode + ' 清空单曲立即停止，丢弃旧曲尾和进度，重新点播恢复', async() => {
    appSetting['player.togglePlayMethod'] = mode
    list = [track(1)]
    playList('list', 0)
    await playing()
    const current = audio.at(-1)
    bus.setProgress(5, 40)
    const next = playNext(true)
    clearPlayQueue()
    current.fire('ended')
    await next
    await flush()
    assert.equal(current.src, '')
    assert.deepEqual(ids(), [])
    assert.equal(await nextId(), undefined)
    assert.equal(playMusicInfo.musicInfo, null)
    assert.equal(playInfo.playerListId, null)
    assert.equal(playInfo.playIndex, -1)
    assert.equal(playedList.length, 0)
    assert.equal(require('@renderer/store/player/playProgress').playProgress.nowPlayTime, 0)
    assert.equal(saves.at(-1), null)
    playList('list', 0)
    assert.equal(await nextId(), ['list', 'none'].includes(mode) ? undefined : 'wy_1')
    assert.equal(saves.at(-1).listId, 'list')
  })
}

test('清空时取消取源、预加载与插播，旧结果不再触发播放', async t => {
  playList('list', 0)
  await playing()
  const current = audio.at(-1)
  require('@renderer/store/player/playProgress').playProgress.maxPlayTime = 40
  current.currentTime = 35
  const pending = Promise.withResolvers()
  const calls = []
  t.mock.method(require('@renderer/core/music'), 'getMusicUrl', async({ musicInfo }) => {
    calls.push(musicInfo.id)
    return pending.promise
  })
  current.fire('timeupdate')
  await flush()
  insert(track(70), track(71))
  await playNext()
  await flush()
  assert.deepEqual(calls, ['wy_2', 'wy_70'])
  assert.deepEqual(ids().slice(0, 3), ['wy_1', 'wy_70', 'wy_71'])
  const count = audio.length
  clearPlayQueue()
  pending.resolve('stale')
  await flush()
  assert.deepEqual(ids(), [])
  assert.equal(audio.length, count)
  assert.equal(require('@renderer/plugins/player').isEmpty(), true)
  assert.equal(saves.at(-1), null)
})

test('清空不影响心动模式，退出心动后清空不再恢复原列表', async() => {
  playList('list', 1)
  await playing()
  await startHeart()
  const before = ids()
  clearPlayQueue()
  assert.deepEqual(ids(), before)
  assert.ok(session.value)
  exitHeart()
  clearPlayQueue()
  await playNext()
  assert.equal(exiting.value, null)
  assert.deepEqual(ids(), [])
})

test('普通编辑期间预加载失效，曲尾提交使用最新顺序', async t => {
  playList('list', 0)
  await playing()
  const current = audio.at(-1)
  require('@renderer/store/player/playProgress').playProgress.maxPlayTime = 40
  current.currentTime = 35
  const pending = Promise.withResolvers()
  const calls = []
  const mock = t.mock.method(require('@renderer/core/music'), 'getMusicUrl', async({ musicInfo }) => {
    calls.push(musicInfo.id)
    return calls.length === 1 ? pending.promise : ''
  })
  current.fire('timeupdate')
  await flush()
  moveQueueRow('list:wy_4')
  current.fire('timeupdate')
  await flush()
  pending.resolve('stale')
  await flush()
  assert.deepEqual(calls, ['wy_2', 'wy_4'])
  mock.mock.restore()
  current.fire('ended')
  removeQueueRow('list:wy_4')
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
})

test('心动调整前进历史与新候选、插播、移除、换批和退出不损坏普通编辑', async() => {
  const { remaining } = require('@renderer/core/player/heartQueue')
  playList('list', 0)
  await playing()
  moveQueueRow('list:wy_4')
  removeQueueRow('list:wy_2')
  await startHeart()
  const s = session.value
  await playNext()
  await playing()
  await playNext()
  await playing()
  await playPrev()
  await playing()
  assert.equal(remaining(s, () => true), 13)
  insert(track(71), track(72))
  moveQueueRow('heart:14')
  assert.equal(await nextId(), 'wy_14')
  assert.equal(remaining(s, () => true), 13)
  removeQueueRow('heart:12')
  assert.equal(remaining(s, () => true), 12)
  await playNext()
  await playing()
  assert.deepEqual(s.history.map(t => t.id), ['1', '10', '14'])
  reply = () => ({ tracks: [raw(80), raw(81)] })
  await replenish(true)
  assert.deepEqual(ids(), ['wy_14', 'wy_71', 'wy_72', 'wy_11', 'wy_80', 'wy_81'])
  assert.equal(remaining(s, () => true), 2)
  removeQueueRow('heart:11')
  jumpQueue(queuePlan().pending[1].key)
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_72')
  assert.equal(await nextId(), 'wy_80')
  exitHeart()
  assert.deepEqual(ids(), ['wy_1', 'wy_72', 'wy_4', 'wy_3'])
  await playNext()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
  assert.equal(playInfo.playIndex, 3)
})

test('插播期间切入随机，原曲保留在本轮已播区，插播不进历史', async() => {
  playList('list', 1)
  insert(track(71))
  await playNext()
  appSetting['player.togglePlayMethod'] = 'random'
  const order = ids()
  assert.deepEqual(order.slice(0, 2), ['wy_2', 'wy_71'])
  await playNext()
  assert.deepEqual(ids(), order.filter(id => id !== 'wy_71'))
  assert.deepEqual(playedList.map(p => p.musicInfo.id), ['wy_2', order[2]])
})

test('移除插播前的指定歌曲时保持其余相对位置，插播中可把原曲放到下一首', async() => {
  playList('list', 0)
  insert(track(70))
  moveQueueRow(queuePlan().pending[0].key, 'list:wy_3', true)
  removeQueueRow('list:wy_3')
  assert.deepEqual(ids(), ['wy_1', 'wy_2', 'wy_70', 'wy_4'])
  await playNext()
  await playNext()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_70')
  moveQueueRow('list:wy_2')
  assert.deepEqual(ids(), ['wy_1', 'wy_70', 'wy_2', 'wy_4'])
  assert.equal(await nextId(), 'wy_2')
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
})

const { playProgress } = require('@renderer/store/player/playProgress')
const { account: currentAccount } = require('@renderer/store/heartMode/account')
const restartHeart = async() => {
  const resume = require('@renderer/core/player/heartResume')
  await flush()
  const data = structuredClone(savedQueue)
  const progress = structuredClone(savedProgress)
  assert.ok(data)
  stop()
  setPlayMusicInfo(null, null)
  state.tempPlayList.splice(0)
  await flush()
  currentAccount.value = { ...account, revision: 42 }
  ipc.saveHeartProgress(progress)
  return resume.restoreHeart(data)
}
const watchResume = t => {
  savedQueue = savedProgress = null
  const unwatch = require('@renderer/core/player/heartResume').watchHeartResume()
  t.after(() => {
    unwatch()
    appSetting['player.isSavePlayTime'] = true
  })
}

for (const matched of [true, false]) {
  test('酷我曲目开启心动，' + (matched ? '匹配网易云同曲' : '无有效匹配改用红心') + '，续播、回退和退出保留原曲', async t => {
    watchResume(t)
    const current = list[1] = kuwo()
    const calls = []
    t.mock.method(sources, 'getOtherSource', async(song, refresh, target) => {
      assert.equal(song, current)
      assert.equal(target, 'wy')
      return [kuwo(), track(0), ...(matched ? [track(42)] : [])]
    })
    reply = cmd => { calls.push(cmd.id ?? cmd.op); return normal(cmd) }
    playList('list', 1)
    await playing()
    bus.setProgress(5, 10)
    const attempt = attempts.current
    await startHeart()
    assert.deepEqual(calls, matched ? ['42'] : ['seed', '87'])
    assert.equal(session.value.seed.id, matched ? '42' : '87')
    assert.equal(playMusicInfo.musicInfo, current)
    assert.equal(attempts.current, attempt)
    assert.equal(playProgress.nowPlayTime, 5)
    assert.equal(await nextId(), 'wy_10')
    assert.equal(await restartHeart(), true)
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'kw_2')
    assert.equal(playProgress.nowPlayTime, 5)
    assert.equal(await nextId(), 'wy_10')
    await playNext(true)
    await playing()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_10')
    await playPrev()
    await playing()
    assert.equal(playMusicInfo.musicInfo.id, 'kw_2')
    assert.equal(await nextId(), 'wy_10')
    exitHeart()
    await playNext(true)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
  })
}

test('已指定网易云换源时直接用其 ID，原曲和红心状态仍按原平台识别', async t => {
  const match = t.mock.method(sources, 'getOtherSource')
  const current = list[1] = kuwo()
  current.meta.toggleMusicInfo = track(43)
  playList('list', 1)
  await playing()
  await startHeart()
  assert.equal(match.mock.callCount(), 0)
  assert.equal(session.value.seed.id, '43')
  assert.equal(playMusicInfo.musicInfo, current)
  assert.equal(require('@renderer/utils/musicSdk/wy/heartMode').seedId(current), null)
})

test('下载的酷我歌曲匹配超时后从红心选种，换号重选，换批不会拿酷我 ID 重试', async t => {
  const current = list[1] = { id: 'download', isComplate: true, progress: 1, metadata: { musicInfo: kuwo() } }
  const match = t.mock.method(sources, 'getOtherSource', async() => { throw new Error('find music timeout') })
  const calls = []
  const other = { ...account, revision: 2 }
  reply = cmd => {
    calls.push(cmd.id ?? cmd.op)
    if (cmd.op === 'seed') return calls.length === 1 ? normal(cmd) : { account: other, tracks: [raw(88)] }
    if (cmd.op === 'create') return { code: 803, account: other }
    if (cmd.id === '87') return { error: 'login', account: { ...account, nickname: null, ready: false } }
    return { account: other, ...normal(cmd) }
  }
  playList('list', 1)
  await startHeart()
  await playing()
  assert.equal(playMusicInfo.musicInfo, current)
  assert.equal(session.value.history[0].musicInfo, current)
  assert.equal(await nextId(), 'wy_10')
  await replenish(true)
  assert.deepEqual(calls, ['seed', '87', 'create', 'seed', '88', '88'])
  assert.equal(match.mock.callCount(), 1)
})

test('跨平台匹配期间切歌，迟到的空结果不再触发红心请求', async t => {
  const pending = Promise.withResolvers()
  const match = t.mock.method(sources, 'getOtherSource', async() => pending.promise)
  const calls = []
  reply = cmd => { calls.push(cmd.op); return normal(cmd) }
  list[1] = kuwo()
  playList('list', 1)
  await playing()
  const starting = startHeart()
  await flush()
  assert.equal(match.mock.callCount(), 1)
  await playNext()
  pending.resolve([])
  await starting
  assert.deepEqual(calls, ['cancel'])
  assert.equal(session.value, null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
})

test('跨平台匹配与红心取种均无结果时保留普通播放，显式红心入口仍播放选中的种子', async t => {
  const dialog = t.mock.method(require('@renderer/plugins/Dialog'), 'dialog')
  const current = list[1] = kuwo()
  playList('list', 1)
  await playing()
  reply = () => ({ tracks: [] })
  await startHeart()
  assert.equal(dialog.mock.calls[0].arguments[0], 'heart_noSeed')
  assert.equal(playMusicInfo.musicInfo, current)
  assert.equal(playMusicInfo.playSource, 'list')
  assert.equal(session.value, null)
  assert.equal(await nextId(), 'wy_3')
  reply = normal
  await startHeart(null)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_87')
})

test('心动断点续播从空播恢复队列编辑、播放进度、回退历史和去重记录', async t => {
  watchResume(t)
  await startHeart()
  await playing()
  await playNext()
  await playing()
  await playNext()
  await playing()
  await playPrev()
  await playing()
  moveQueueRow('heart:15', 'heart:12')
  removeQueueRow('heart:14')
  insert(track(70), track(70))
  moveQueueRow(queuePlan().pending[0].key, 'heart:12', true)
  bus.setProgress(4.5, 10)
  const order = ids()
  const seen = [...session.value.seen]
  const history = session.value.history.map(t => t.id)
  saves = []
  reply = () => assert.fail('恢复队列时不应请求推荐')
  assert.equal(await restartHeart(), true)
  await flush()
  assert.deepEqual(ids(), order)
  assert.equal(playProgress.nowPlayTime, 4.5)
  assert.equal(playProgress.maxPlayTime, 10)
  assert.equal(session.value.owner, 42)
  assert.equal(session.value.historyIndex, 1)
  assert.deepEqual([...session.value.seen], seen)
  require('@renderer/core/player').play()
  await playing()
  assert.deepEqual(session.value.history.map(t => t.id), history)
  assert.equal(audio.at(-1).currentTime, 4.5)
  assert.deepEqual(saves, [])
  exitHeart()
  await flush()
  assert.equal(savedQueue, null)
  assert.equal(savedProgress, null)
})

test('心动断点续播保留插播中的当前曲和原歌单位置，关闭进度记忆从零开始', async t => {
  watchResume(t)
  playList('list', 1)
  await playing()
  await startHeart()
  insert(track(70))
  await playNext()
  await playing()
  bus.setProgress(6, 10)
  list = [track(2), track(3), track(4), track(1)]
  appSetting['player.isSavePlayTime'] = false
  assert.equal(await restartHeart(), true)
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_70')
  assert.equal(playMusicInfo.isTempPlay, true)
  assert.equal(playInfo.playerPlayIndex, 0)
  assert.equal(playProgress.nowPlayTime, 0)
  assert.equal(await nextId(), 'wy_10')
  exitHeart()
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
})

test('心动断点续播保留刚切到但还未起播的歌曲，成功后只入一次历史', async t => {
  watchResume(t)
  await startHeart()
  await playing()
  await playNext()
  assert.equal(await restartHeart(), true)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_10')
  assert.deepEqual(session.value.history.map(t => t.id), ['87'])
  require('@renderer/core/player').play()
  await playing()
  await playing()
  assert.deepEqual(session.value.history.map(t => t.id), ['87', '10'])
  playList('list', 2)
  await flush()
  assert.equal(savedQueue, null)
})

test('心动断点续播拒绝其他账号、无效队列、损坏的历史和未知版本', async t => {
  watchResume(t)
  await startHeart()
  await playing()
  const snapshot = structuredClone(savedQueue)
  stop()
  setPlayMusicInfo(null, null)
  await flush()
  const other = { musicInfo: kuwo(), id: null }
  for (const patch of [
    { owner: 'account-B' }, { queue: [null] }, { historyIndex: 888 }, { version: 999 },
    { seed: other }, { queue: [other] }, { history: [snapshot.seed, other] },
  ]) {
    assert.equal(await require('@renderer/core/player/heartResume').restoreHeart({ ...snapshot, ...patch }), false)
    assert.equal(session.value, null)
    assert.equal(playMusicInfo.musicInfo, null)
  }
})

test('账号验证期间的新点播优先，迟到的恢复不会覆盖普通歌曲或在下次启动复活', async t => {
  watchResume(t)
  await startHeart()
  await playing()
  const data = savedQueue
  stop()
  setPlayMusicInfo(null, null)
  await flush()
  ipc.saveHeartQueue(data)
  const pending = Promise.withResolvers()
  currentAccount.value = { nickname: null, ready: false, persistent: false, revision: 0 }
  reply = cmd => cmd.op === 'status' ? pending.promise : normal(cmd)
  const restore = require('@renderer/core/player/heartResume').restoreHeart(data)
  assert.equal(require('@renderer/store/heartMode/state').preparing.value, true)
  playList('list', 2)
  await playing()
  pending.resolve({})
  assert.equal(await restore, false)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_3')
  assert.equal(session.value, null)
  assert.equal(savedQueue, null)
})

test('从最近播放进入心动，重启退出后沿用下载任务，仅关联仍对应原曲的已完成下载', async t => {
  watchResume(t)
  const { tempListMeta } = require('@renderer/store/list/state')
  const { RECENT_VIEW } = require('@renderer/store/player/recentPlays')
  const downloads = require('@renderer/store/download/state').downloadList
  const actions = require('@renderer/store/list/action')
  t.mock.method(actions, 'getListMusicsFromCache', id => id === 'temp' ? list : [])
  t.after(() => {
    downloads.splice(0)
    Object.assign(tempListMeta, { id: '', downloads: new Map() })
  })
  tempListMeta.id = RECENT_VIEW
  for (const music of list.slice(1)) {
    const task = { id: 'd_' + music.id, isComplate: true, progress: 100, metadata: { musicInfo: music } }
    downloads.push(task)
    tempListMeta.downloads.set(music.id, task)
  }
  playList('temp', 0)
  await playing()
  await startHeart()
  await flush()
  assert.equal(savedQueue.recentDownloads.length, 3)
  Object.assign(tempListMeta, { id: '', downloads: new Map() })
  downloads[1].isComplate = false
  downloads[2].metadata.musicInfo = track(91)
  assert.equal(await restartHeart(), true)
  exitHeart()
  assert.equal(tempListMeta.id, RECENT_VIEW)
  assert.deepEqual(ids(), ['wy_1', 'd_wy_2', 'wy_3', 'wy_4'])
  await playNext()
  assert.equal(playMusicInfo.musicInfo.id, 'd_wy_2')
})

test('下载种子按任务 ID 恢复，记录不含下载地址，注销后清除心动记录', async t => {
  watchResume(t)
  const downloads = require('@renderer/store/download/state').downloadList
  t.after(() => downloads.splice(0))
  downloads.push({
    id: 'download_100',
    progress: 100,
    isComplate: true,
    metadata: { musicInfo: track(100), filePath: '/old', url: 'temporary-url' },
  })
  playList('download', 0)
  await playing()
  await startHeart()
  await flush()
  assert.doesNotMatch(JSON.stringify(savedQueue), /temporary-url|\/old/)
  downloads[0].metadata.filePath = '/new'
  assert.equal(await restartHeart(), true)
  assert.equal(playMusicInfo.musicInfo.metadata.filePath, '/new')
  await require('@renderer/core/player/heartMode').logout()
  await flush()
  assert.equal(savedQueue, null)
  assert.equal(savedProgress, null)
})

test('进度不属于本次队列时从头开始，暂停恢复后拖到零也从头播放', async t => {
  watchResume(t)
  await startHeart()
  await playing()
  bus.setProgress(5, 10)
  await flush()
  savedProgress.key = 'previous'
  assert.equal(await restartHeart(), true)
  assert.equal(playProgress.nowPlayTime, 0)
  bus.setProgress(5, 10)
  assert.equal(await restartHeart(), true)
  assert.equal(playProgress.nowPlayTime, 5)
  bus.setProgress(0)
  require('@renderer/core/player').play()
  await playing()
  assert.equal(audio.at(-1).currentTime ?? 0, 0)
})

test('启动时断网不展示旧队列，主动改播普通列表后不再恢复旧会话', async t => {
  watchResume(t)
  await startHeart()
  await playing()
  const data = savedQueue
  stop()
  setPlayMusicInfo(null, null)
  await flush()
  ipc.saveHeartQueue(data)
  currentAccount.value = { nickname: null, ready: false, persistent: true, revision: 0 }
  reply = () => ({ account: currentAccount.value, error: 'network' })
  assert.equal(await require('@renderer/core/player/heartResume').restoreHeart(data), false)
  assert.equal(session.value, null)
  assert.deepEqual(savedQueue, data)
  playList('list', 1)
  await playing()
  assert.equal(savedQueue, null)
})

for (const inWrite of [false, true]) {
  test('保留当前曲开启心动，迟到的普通歌单不能退出会话，等待写入 ' + inWrite, async t => {
    playList('list', 1)
    await playing()
    const { playTempList } = require('@renderer/core/player/listPlayback')
    const gate = Promise.withResolvers()
    const other = [track(50)]
    const setTempList = mockTempList(t, gate)
    const opening = playTempList({ id: 'old', list: inWrite ? other : gate.promise, index: 0 })
    const attempt = attempts.current
    await startHeart()
    const current = session.value
    assert.equal(current.seed.id, '2')
    assert.equal(attempts.current, attempt)
    gate.resolve(other)
    await opening
    assert.equal(session.value, current)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
    assert.equal(setTempList.mock.callCount(), Number(inWrite))
    // 新会话之后主动点歌仍可退出。
    await playTempList({ id: 'new', list: other, index: 0 })
    assert.equal(session.value, null)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_50')
  })
}

test('历史 A B C 快速回退两次选中 A，B 的迟到事件不提交，前进和新候选失败回退仍正确', async() => {
  await startHeart(track(40))
  await playing()
  for (let i = 0; i < 2; i++) {
    await playNext()
    await playing()
  }
  const s = session.value
  assert.deepEqual(s.history.map(t => t.id), ['40', '10', '11'])
  await playPrev()
  await flush()
  const stale = audio.at(-1)
  assert.equal(playMusicInfo.musicInfo.id, 'wy_10')
  await playPrev()
  stale.fire('playing')
  assert.equal(playMusicInfo.musicInfo.id, 'wy_40')
  assert.equal(s.historyIndex, 2)
  assert.equal((await getNextPlayMusicInfo()).musicInfo.id, 'wy_10')
  await playing()
  assert.equal(s.historyIndex, 0)
  for (const id of [10, 11]) {
    await playNext()
    await playing()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + id)
  }
  fail = true
  await playNext()
  await flush()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_12')
  fail = false
  await playPrev()
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_11')
  assert.deepEqual(s.history.map(t => t.id), ['40', '10', '11'])
})

const expiredAccount = { nickname: null, ready: false, persistent: false, revision: account.revision }
test('等待在线歌单时外部扫码已换号，旧选种不使用新账号请求推荐', async t => {
  const songs = Promise.withResolvers()
  t.mock.method(require('@renderer/store/songList/action'), 'getListDetailAll', () => songs.promise)
  const other = { ...account, revision: 2 }
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    return cmd.op === 'create' ? { code: 803, account: other } : { account: other, ...normal(cmd) }
  }
  const starting = startHeart({ online: '17', page: [] })
  currentAccount.value = expiredAccount
  assert.equal(await require('@renderer/store/heartMode/account').openLogin(), true)
  songs.resolve([track(51)])
  await starting
  assert.deepEqual(calls, ['create'])
  assert.equal(session.value, null)
})

test('在线选种期间红心同步发现登录失效，迟到种子不能打断新扫码轮询', async t => {
  const { openLogin, loginOpen, closeLogin } = require('@renderer/store/heartMode/account')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(require('@renderer/core/player/heartMode').watchHeartAccount())
  t.after(() => { closeLogin() })
  const songs = Promise.withResolvers()
  const poll = Promise.withResolvers()
  t.mock.method(require('@renderer/store/songList/action'), 'getListDetailAll', () => songs.promise)
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    if (cmd.op === 'create') return { qr: 'local-test', account: expiredAccount }
    if (cmd.op === 'poll') return poll.promise
    return { error: 'login', account: expiredAccount }
  }
  const starting = startHeart({ online: '17', page: [] })
  await require('@renderer/store/heartMode/likes').loadLikes()
  assert.equal(currentAccount.value.ready, false)
  const login = openLogin()
  await flush()
  t.mock.timers.tick(1800)
  await flush()
  assert.deepEqual(calls, ['likes', 'create', 'poll'])
  songs.resolve([track(51)])
  await starting
  poll.resolve({ code: 803, account: { ...account, revision: 2 } })
  await flush()
  assert.equal(loginOpen.value, false)
  assert.equal(await login, true)
  assert.equal(currentAccount.value.revision, 2)
  assert.deepEqual(calls, ['likes', 'create', 'poll'])
  assert.equal(session.value, null)
})

test('红心同步发现登录过期，停止在途补充，迟到的结果不复活账号，缓存耗尽才回原列表', async t => {
  t.after(require('@renderer/core/player/heartMode').watchHeartAccount())
  playList('list', 0)
  await playing()
  await startHeart()
  const s = session.value
  s.queue = s.queue.slice(0, 2)
  const pending = Promise.withResolvers()
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    if (cmd.op === 'likes') return { error: 'login', account: expiredAccount }
    return pending.promise
  }
  const filling = replenish()
  assert.ok(s.loading)
  await require('@renderer/store/heartMode/likes').loadLikes()
  assert.equal(currentAccount.value.ready, false)
  pending.resolve({ tracks: [raw(51)] })
  await filling
  assert.equal(currentAccount.value.ready, false)
  assert.equal(s.loading, null)
  assert.equal(s.status, 'exhausted')
  assert.equal(s.error, 'login')
  assert.deepEqual(s.queue.map(t => t.id), ['10', '11'])
  for (const id of [10, 11, 2]) {
    await playNext(true)
    await playing()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_' + id)
  }
  assert.equal(session.value, null)
  assert.deepEqual(calls, ['recommend', 'likes'])
})

test('歌单扫码重新登录时继续消费缓存，不打断在途轮询，同账号成功后仅手动换批一次', async t => {
  const { loginOpen, scan, closeLogin } = require('@renderer/store/heartMode/account')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(require('@renderer/core/player/heartMode').watchHeartAccount())
  t.after(() => { closeLogin() })
  await startHeart(track(40))
  await playing()
  const s = session.value
  s.queue = s.queue.slice(0, 3)
  currentAccount.value = expiredAccount
  const poll = Promise.withResolvers()
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    if (cmd.op === 'create') return { qr: 'local-test', account: expiredAccount }
    if (cmd.op === 'poll') return calls.length === 2 ? poll.promise : { code: 803 }
    if (cmd.op === 'recommend') return { tracks: [raw(51)] }
    return {}
  }
  const replacing = replenish(true)
  await flush()
  t.mock.timers.tick(1800)
  await flush()
  assert.deepEqual(calls, ['create', 'poll'])
  await playNext(true)
  await playing()
  assert.equal(playMusicInfo.musicInfo.id, 'wy_10')
  poll.resolve({ code: 802, account: expiredAccount })
  await flush()
  assert.equal(scan.value, 'confirm')
  t.mock.timers.tick(1800)
  await flush()
  assert.equal(loginOpen.value, false)
  await replacing
  assert.deepEqual(calls, ['create', 'poll', 'poll', 'recommend'])
  assert.equal(s.status, 'active')
  assert.equal(s.error, null)
  assert.deepEqual(s.queue.map(t => t.id), ['51'])
})

test('心动选种扫码期间原曲结束，不取消轮询，扫码成功后仅播放新种子', async t => {
  const { loginOpen, closeLogin } = require('@renderer/store/heartMode/account')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => { closeLogin() })
  playList('list', 0)
  await playing()
  currentAccount.value = expiredAccount
  const calls = []
  reply = cmd => {
    calls.push(cmd.op)
    if (cmd.op === 'status') return { account: expiredAccount }
    if (cmd.op === 'create') return { account: expiredAccount, qr: 'local-test' }
    if (cmd.op === 'poll') return { code: 803 }
    return normal(cmd)
  }
  const starting = startHeart(track(40))
  await flush()
  assert.equal(loginOpen.value, true)
  audio.at(-1).fire('ended')
  await flush()
  assert.equal(loginOpen.value, true)
  t.mock.timers.tick(1800)
  await flush()
  assert.equal(loginOpen.value, false)
  await starting
  assert.deepEqual(calls, ['status', 'create', 'poll', 'recommend'])
  assert.equal(playMusicInfo.musicInfo.id, 'wy_40')
})

for (const pause of [false, true]) {
  test('恢复心动时账号校验迟到，尊重已发起的' + (pause ? '暂停' : '异步歌单点播'), async t => {
    watchResume(t)
    await startHeart()
    await playing()
    const data = savedQueue
    stop()
    setPlayMusicInfo(null, null)
    await flush()
    ipc.saveHeartQueue(data)
    const status = Promise.withResolvers()
    currentAccount.value = { nickname: null, ready: false, persistent: false, revision: 0 }
    reply = () => status.promise
    const restoring = require('@renderer/core/player/heartResume').restoreHeart(data)
    const isCurrent = pause ? null : require('@renderer/core/player/listPlayback').beginListPlayback()
    if (pause) require('@renderer/core/player').pause()
    status.resolve({})
    assert.equal(await restoring, false)
    assert.equal(session.value, null)
    if (pause) {
      assert.equal(state.recovery.paused, true)
      assert.deepEqual(savedQueue, data)
    } else {
      assert.equal(isCurrent(), true)
      playList('list', 1)
      assert.equal(savedQueue, null)
    }
  })
}

test('原歌单整张删除时仍可恢复心动断点，退出后不再访问已删除来源', async t => {
  watchResume(t)
  playList('list', 1)
  await playing()
  await startHeart()
  await playing()
  const query = t.mock.method(require('@renderer/store/list/playlistQuery'), 'queryPlaylist', async() => {
    throw new Error('PLAYLIST_NOT_FOUND')
  })
  assert.equal(await restartHeart(), true)
  assert.equal(session.value.original.listId, null)
  exitHeart()
  await playNext(true)
  assert.equal(playMusicInfo.musicInfo, null)
  assert.equal(query.mock.callCount(), 1)
})
