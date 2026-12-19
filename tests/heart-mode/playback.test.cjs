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
const raw = id => ({ id: String(id), songInfo: { id, name: 'T' + id, dt: 10000, privilege: { id, maxbr: 0 } } })
let list
let fail = false
let reply
let saves = []
const appSetting = require('vue').reactive({ 'player.togglePlayMethod': 'list', 'player.isSavePlayTime': true })
const account = { nickname: 'Test', ready: true }
const ipc = {
  netease: async cmd => ({ account, ...await reply(cmd) }),
  savePlayInfo: info => saves.push(info),
}
global.window = { lxData: {}, lx: { worker: {} }, app_event: bus, i18n: { t: k => k }, Audio }
global.document = { addEventListener() {}, hidden: false }
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
stub('@common/utils', { throttle: fn => fn })
stub('@common/utils/nodejs', {})
stub('@renderer/utils/music', {})
stub('@renderer/utils/index', { getRandom: () => 0, formatPlayTime: () => '00:10' })
stub('@renderer/utils/request', {})
stub('@renderer/utils/ipc', ipc)
stub('@renderer/core/music', {
  getMusicUrl: async () => { if (fail) throw new Error('offline'); return 'memory' },
  getPicPath: async () => '',
  getLyricInfo: async () => ({ rawlrcInfo: {} }),
})
stub('@renderer/plugins/i18n', { useI18n: () => k => k })
stub('@renderer/plugins/Dialog', { dialog() {} })
stub('@renderer/store/setting', { appSetting, setTogglePlayMode(mode) { appSetting['player.togglePlayMethod'] = mode } })
stub('@renderer/store/list/action', {
  getListMusicsFromCache: id => id === 'list' ? list : [],
  getListMusics: async id => id === 'cold' ? [track(89)] : [],
  addListMusics: async id => bus.myListUpdate([id]),
})
stub('@renderer/store/songList/action', { getListDetailAll: async () => [track(88)] })
stub('@renderer/store/list/state', { loveList: { id: 'love' } })
stub('@renderer/store/download/state', { downloadList: [] })
stub('@renderer/store/dislikeList', { dislikeRuleCount: { value: 0 }, dislikeInfo: { names: new Set(), musicNames: new Set(), singerNames: new Set() } })
stub('@renderer/core/dislikeList', { hasDislike: () => false })
window.lx.worker.main = require('@renderer/worker/main/list')
const state = require('@renderer/store/player/state')
const { playMusicInfo, playInfo, playedList, attempts } = state
const { session, exiting } = require('@renderer/store/heartMode/state')
const { startHeart, exitHeart } = require('@renderer/core/player/heartMode')
const { playList, playNext, playPrev, getNextPlayMusicInfo, collectMusic, stop } = require('@renderer/core/player')
const { addTempPlayList, setPlayMusicInfo } = require('@renderer/store/player/action')
require('@renderer/plugins/player').createAudio()
for (const hook of ['usePlayerEvent', 'useWatchList', 'usePlayProgress', 'usePlayEvent', 'usePreloadNextMusic']) {
  require('@renderer/core/useApp/usePlayer/' + hook).default()
}
bus.on('playerEnded', () => { void playNext(true) })
const playing = async () => { await flush(); audio.at(-1).fire('playing'); await flush() }
const normal = cmd => ({ tracks: cmd.op === 'seed' ? [raw(87)] : Array.from({ length: 15 }, (_, i) => raw(i + 10)) })
test.beforeEach(() => {
  stop()
  setPlayMusicInfo(null, null)
  appSetting['player.autoSkipOnError'] = false
  appSetting['player.togglePlayMethod'] = 'list'
  window.lx.isPlayedStop = false
  list = [1, 2, 3, 4].map(track)
  playedList.splice(0)
  reply = normal
  fail = false
})
test('空播连续播放、回退、收藏、预览、进度保护，退出无列表时停止', async () => {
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
  test(mode + ' 保持当前歌曲，插播 X 后退出，三次只读预览及恢复', async () => {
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
test('随机轮次耗尽和原列表删除时预览没有副作用', async () => {
  appSetting['player.togglePlayMethod'] = 'random'
  playList('list', 1)
  await playing()
  await startHeart()
  exitHeart()
  playedList.splice(0, playedList.length, ...list.map(musicInfo => ({ listId: 'list', musicInfo })))
  const original = exiting.value
  for (const deleted of [false, true]) {
    if (deleted) list = []
    for (let i = 0; i < 3; i++) {
      assert.equal(!!await getNextPlayMusicInfo(), !deleted)
      assert.equal(playedList.length, 4)
      assert.equal(exiting.value, original)
      assert.equal(playInfo.playerPlayIndex, 1)
    }
  }
  await playNext()
  assert.equal(playMusicInfo.musicInfo, null)
})
test('完整在线歌单、未缓存列表、下载歌曲及重新选种失败', async () => {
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
test('A 的迟到资源事件和超时不能影响 B，B 结束只切一次', async () => {
  await startHeart(track(55))
  await playing()
  const a = audio.at(-1)
  const id = attempts.current
  await playNext()
  await flush()
  const b = audio.at(-1)
  assert.notEqual(a, b)
  const events = []
  for (const name of ['playerPlaying', 'play', 'error', 'playerError', 'playerEnded']) bus.on(name, () => events.push(name))
  for (const name of ['playing', 'error', 'ended']) a.fire(name)
  await playNext(true, { errorAttempt: id })
  assert.deepEqual(events, [])
  assert.equal(session.value.history.length, 1)
  assert.equal(session.value.failures, 0)
  b.fire('playing')
  b.fire('ended')
  b.fire('ended')
  await flush()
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
    let resolve
    reply = cmd => cmd.op === 'cancel' ? {} : new Promise(r => { resolve = r })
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
    resolve(normal({ op: 'recommend' }))
    await pending
    assert.equal(session.value, null)
    assert.equal(playMusicInfo.musicInfo.id, 'wy_2')
  }
})
test('首批失败不打断原曲，当前歌单包含种子时不重播，直接点播退出', async () => {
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
  for (let i = 0; i < 2; i++) {
    audio.at(-1).fire('loadstart')
    t.mock.timers.tick(25001)
    await flush()
  }
  assert.equal(session.value.failures, 1)
  audio.at(-1).error = { code: 1 }
  audio.at(-1).fire('error')
  t.mock.timers.tick(5001)
  await flush()
  assert.equal(session.value.failures, 2)
  audio.at(-1).fire('waiting')
  t.mock.timers.tick(3001)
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
test('切回同一普通模式使正在取源的预加载失效', async () => {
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
  urls.getMusicUrl = async ({ musicInfo }) => { calls.push(musicInfo.id); return '' }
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
