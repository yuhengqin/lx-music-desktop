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
const account = { nickname: 'Test', ready: true, revision: 1 }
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
stub('@renderer/store/list/state', { loveList: { id: 'love' } })
stub('@renderer/store/download/state', { downloadList: [] })
const { action: dislikes } = require('@renderer/store/dislikeList')
stub('@renderer/core/dislikeList', dislikes)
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
test('顺序播放到末尾和单曲播放结束保留当前歌曲', async() => {
  for (const mode of ['list', 'none']) {
    appSetting['player.togglePlayMethod'] = mode
    playList('list', 3)
    await playing()
    const current = audio.at(-1)
    current.fire('ended')
    await flush()
    assert.equal(playMusicInfo.musicInfo.id, 'wy_4')
    assert.equal(audio.at(-1), current)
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
