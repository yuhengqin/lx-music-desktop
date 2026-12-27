const test = require('node:test')
const assert = require('node:assert/strict')
const { AppEvent } = require('@renderer/event/appEvent')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const flush = () => new Promise(resolve => setImmediate(resolve))
const bus = new AppEvent()
global.window = { lxData: {}, lx: {}, app_event: bus, i18n: { t: key => key } }
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
global.document = { hidden: false }
stub('@common/utils', { throttle: fn => fn })
stub('@renderer/utils/ipc', { savePlayInfo() {} })
stub('@renderer/plugins/i18n', { useI18n: () => window.i18n.t })
stub('@renderer/store/player/recentPlays', { saveRecentSource: () => ({}) })
stub('@renderer/store/list/action', {})
stub('@renderer/store/list/state', {})
stub('@renderer/core/dislikeList', {})
stub('@renderer/utils/index', { getRandom: () => 3 })
stub('@renderer/utils/message', { requestMsg: {} })
const appSetting = { 'player.togglePlayMethod': 'list', 'player.isSavePlayTime': true }
stub('@renderer/store/setting', { appSetting })
const session = { value: null }
stub('@renderer/store/heartMode/state', { session })
stub('@renderer/core/player/heartMode', {
  exitHeart() { session.value = null },
  onHeartPlaying() {},
  cancelPreparation() {},
  suspendHeart() {},
})
stub('@renderer/core/player/heartQueue', {})
stub('@renderer/core/player/playQueue', {
  queueRevision: { value: 0 },
  resetQueue() {},
  queueView: () => ({
    keys: ['temp'],
    indexOf: key => key === 'temp' ? 0 : -1,
    currentIndex: -1,
    items: new Map([['temp', { item: { listId: null, musicInfo: songs[0], isTempPlay: true } }]]),
  }),
})

const state = require('@renderer/store/player/state')
const { playMusicInfo, attempts, status, isPlay } = state
const { setProgress } = require('@renderer/store/player/playProgress')
const songs = ['a', 'b'].map(id => ({ id, source: 'wy', meta: {}, interval: '02:00' }))
stub('@renderer/store/player/action', {
  getList: () => songs,
  setPlayListId() {},
  setMusicInfo() {},
  clearPlayedList() {},
  clearTempPlayeList() {},
  setAllStatus(value) { status.value = value },
  setPlayMusicInfo(listId, musicInfo, isTempPlay = false, playSource = isTempPlay ? 'temp' : 'list') {
    Object.assign(playMusicInfo, { listId, musicInfo, isTempPlay, playSource })
    state.musicInfo.id = musicInfo?.id
    setProgress(0, 0)
    if (musicInfo) bus.musicToggled()
  },
})

let time, duration, reads, pauses, starts, refreshes, seeks, skips
const media = {
  activeResourceAttemptId: null,
  getErrorCode: () => 2,
  getCurrentTime() { reads++; return time },
  getDuration: () => duration,
  setCurrentTime(value) { seeks.push(value); time = value },
  isEmpty: () => media.activeResourceAttemptId == null,
  setStop() { media.activeResourceAttemptId = null; time = 0 },
  setPause() { pauses++ },
  setPlay() {},
  async setResource(url, attempt) { media.activeResourceAttemptId = attempt; time = 0 },
  onVisibilityChange() {},
}
const events = {}
for (const name of ['Playing', 'Pause', 'Ended', 'Error', 'Loadeddata', 'Loadstart', 'Canplay', 'Emptied', 'Waiting', 'Timeupdate']) {
  media['on' + name] = fn => { events[name] = fn }
}
const fire = (name, attempt = media.activeResourceAttemptId) => events[name](attempt)
stub('@renderer/plugins/player', media)
const music = {
  async getMusicUrl({ isRefresh }) {
    if (isRefresh) refreshes++
    return 'memory'
  },
  async getPicPath() { return null },
  async getLyricInfo() { return { rawlrcInfo: {} } },
}
stub('@renderer/core/music', music)
const player = require('@renderer/core/player/action')
stub('@renderer/core/player', { ...player, async playNext(...args) { skips.push(args) } })
for (const hook of ['usePlayerEvent', 'usePlayProgress', 'usePlayEvent']) {
  require('@renderer/core/useApp/usePlayer/' + hook).default()
}
bus.on('play', () => { isPlay.value = true })
bus.on('pause', () => { isPlay.value = false })
bus.on('error', () => { isPlay.value = false })
bus.on('playbackStarted', () => { starts++ })

test.beforeEach(t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  time = reads = pauses = starts = refreshes = 0
  duration = 120
  seeks = []
  skips = []
  appSetting['player.autoSkipOnError'] = true
})
const start = async(position = 60, mode = 'list') => {
  if (mode === 'heart') {
    session.value = {}
    player.playHeart({ track: { musicInfo: songs[0] }, isSeed: true })
  } else if (mode === 'temp') player.jumpQueue('temp')
  else player.playList('list', 0)
  await flush()
  assert.equal(playMusicInfo.playSource, mode)
  fire('Playing')
  time = position
  fire('Timeupdate')
  seeks.length = 0
}
// Node 的 tick 先移动时钟，再执行到期回调。按各阶段的边界推进嵌套定时器。
const tickBuffering = (t, elapsed) => {
  let previous = 0
  for (const deadline of [1000, 5000, 10000]) {
    t.mock.timers.tick(Math.min(elapsed, deadline) - previous)
    if (elapsed <= deadline) break
    previous = deadline
  }
}
const stall = async t => {
  fire('Waiting')
  tickBuffering(t, 10000)
  await flush()
}

for (const mode of ['list', 'temp', 'heart']) {
  test(mode + ' 在 60 秒断流，延迟提示、检查进展、原位恢复且不重复记播放', async t => {
    await start(60, mode)
    const old = attempts.current
    fire('Waiting')
    t.mock.timers.tick(999)
    assert.equal(status.value, '')
    t.mock.timers.tick(1)
    assert.equal(status.value, 'player__buffering')
    fire('Waiting')
    const before = reads
    t.mock.timers.tick(4000)
    assert.ok(reads > before)
    t.mock.timers.tick(4999)
    assert.deepEqual(seeks, [])
    assert.equal(attempts.current, old)
    t.mock.timers.tick(1)
    await flush()
    assert.equal(refreshes, 1)
    fire('Playing', old)
    assert.deepEqual(seeks, [])
    fire('Loadeddata')
    assert.deepEqual(seeks, [60])
    fire('Canplay')
    fire('Playing')
    assert.deepEqual(seeks, [60])
    assert.equal(status.value, '')
    assert.equal(starts, 1)
    assert.deepEqual(skips, [])
  })
}

for (const [position, length, ready] of [[0, 120, 'Playing'], [119.9, 120, 'Canplay'], [60, 0, 'Playing'], [60, NaN, 'Loadeddata'], [60, 55, 'Canplay']]) {
  test('恢复位置 ' + position + '，时长 ' + length + '，首次就绪事件 ' + ready, async t => {
    await start(position)
    await stall(t)
    duration = length
    fire(ready)
    if (length && position >= length) assert.ok(time < length && time > length - 1)
    else assert.equal(time, position)
    const count = seeks.length
    fire('Playing')
    assert.equal(seeks.length, count)
    assert.equal(refreshes, 1)
  })
}

for (const [delay, event] of [[500, 'Playing'], [3200, 'Playing'], [2000, 'Timeupdate'], [4900, null], [9900, null]]) {
  test(delay + 'ms 后原连接恢复，无额外定位 ' + event, async t => {
    await start()
    fire('Waiting')
    tickBuffering(t, delay)
    time++
    if (event) fire(event)
    else t.mock.timers.tick(100)
    assert.equal(isPlay.value, true)
    assert.equal(status.value, '')
    t.mock.timers.tick(120000)
    assert.deepEqual(seeks, [])
    assert.equal(refreshes, 0)
    assert.deepEqual(skips, [])
  })
}

test('P3 弱网夹具只统计有效 Range，重复字节按同曲区间并集计，跳过的预载不归给正式播放', async t => {
  t.mock.timers.reset()
  const fixture = require('./runtime-perf.cjs').createP1Fixture()
  const resolve = async songmid => (await fixture.handle('winMain_request_user_api', {
    data: { source: 'kw', action: 'musicUrl', info: { musicInfo: { songmid }, type: '128k' } },
  })).data.url
  const request = (url, range) => fixture.respond(new Request(url, { headers: { range } }))
  const job = fixture.begin({ sourceMs: 0, mediaMs: 0, skip: true }, 2)
  const skipped = await resolve(1)
  for (const range of ['0-99', '200-299', '50-249', '0-299']) {
    const response = await request(skipped, 'bytes=' + range)
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), 'bytes ' + range + '/320044')
  }
  assert.equal((await request(skipped, 'bytes=99-10')).status, 416)
  assert.equal((await request(skipped, 'bytes=invalid')).status, 416)
  const current = await resolve(2)
  const full = await fixture.respond(new Request(current))
  assert.equal(full.status, 200)
  assert.equal((await full.arrayBuffer()).byteLength, 320044)
  assert.ok(!job.mismatch)
  assert.deepEqual([job.mediaRequests, job.rangeRequests, job.resumeRangeRequests], [7, 4, 2])
  assert.deepEqual([job.responseBytes, job.duplicateBytes, job.skippedBytes], [320744, 400, 700])

  const interrupted = fixture.begin({ sourceMs: 0, mediaMs: 0, interrupt: true }, 3)
  const first = await resolve(3)
  assert.equal((await (await request(first, 'bytes=0-')).arrayBuffer()).byteLength, 16)
  assert.equal((await request(first, 'bytes=16-')).status, 503)
  await request(await resolve(3), 'bytes=0-43')
  assert.deepEqual([interrupted.rangeRequests, interrupted.resumeRangeRequests], [1, 0])
  assert.deepEqual([interrupted.responseBytes, interrupted.duplicateBytes, interrupted.skippedBytes], [60, 16, 0])
})

test('P3 弱网统计合并连续 waiting，未恢复的等待单列，不把失败当作零耗时', () => {
  const { p1Summary } = require('./runtime-perf.cjs')
  const row = {
    outcome: 'timeout', reason: 'deadline', requestCount: 1, retryCount: 0, toggleCount: 0, mediaRequests: 1,
    responseBytes: 10, rangeRequests: 1, resumeRangeRequests: 0, duplicateBytes: 2, skippedBytes: 0,
  }
  const summary = p1Summary([
    { ...row, opId: 1, waitingCount: 2, events: [
      { name: 'preloadMiss', state: 'queued', at: 1 },
      { name: 'waiting', at: 20 }, { name: 'waiting', at: 50 }, { name: 'playing', at: 320 },
    ] },
    { ...row, opId: 2, waitingCount: 1, events: [{ name: 'waiting', at: 30 }] },
  ])
  assert.deepEqual(summary.recoveryMs, [300])
  assert.deepEqual([summary.waitingCount, summary.recoveryP50Ms, summary.unresolvedWaits], [3, 300, 1])
  assert.deepEqual([summary.rangeRequests, summary.duplicateBytes, summary.skippedBytes], [2, 4, 0])
  assert.deepEqual(summary.preloadMisses, {
    not_triggered: 0, queued: 1, expiring: 0, device_changed: 0, candidate_changed: 0, media_failed: 0,
  })
})

test('缓冲中多次拖动和重复 waiting 以最新位置为准', async t => {
  await start()
  fire('Waiting')
  tickBuffering(t, 1500)
  bus.setProgress(95)
  bus.setProgress(32)
  fire('Timeupdate')
  fire('Waiting')
  t.mock.timers.tick(3500)
  t.mock.timers.tick(5000)
  await flush()
  fire('Playing')
  assert.deepEqual(seeks, [95, 32, 32])
  fire('Waiting')
  bus.setProgress(0)
  fire('Playing')
  t.mock.timers.tick(10000)
  assert.deepEqual(seeks, [95, 32, 32, 0])
  assert.equal(refreshes, 1)
})

for (const auto of [true, false]) {
  test('连续断流最多刷新两次，自动跳过 ' + auto, async t => {
    appSetting['player.autoSkipOnError'] = auto
    await start()
    for (let i = 0; i < 3; i++) {
      await stall(t)
      if (i < 2) {
        fire('Loadeddata')
        fire('Playing')
      }
    }
    assert.equal(refreshes, 2)
    assert.equal(status.value, 'player__error')
    assert.deepEqual(seeks, [60, 60])
    t.mock.timers.tick(4999)
    assert.deepEqual(skips, [])
    t.mock.timers.tick(1)
    assert.deepEqual(skips, auto ? [[true, { errorAttempt: attempts.current }]] : [])
    t.mock.timers.tick(120000)
    assert.equal(skips.length, Number(auto))
  })
}

test('加载超时、断流、媒体错误共用预算，waiting 替换加载计时器', async t => {
  player.playList('list', 0)
  await flush()
  fire('Loadstart')
  t.mock.timers.tick(25000)
  await flush()
  assert.equal(refreshes, 1)
  fire('Loadstart')
  t.mock.timers.tick(24000)
  fire('Waiting')
  fire('Loadstart')
  tickBuffering(t, 9999)
  await flush()
  assert.equal(refreshes, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(refreshes, 2)
  fire('Error')
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(refreshes, 2)
  assert.deepEqual(skips, [[true, { errorAttempt: attempts.current }]])
})

test('媒体错误后刷新失败不再嵌套重试', async t => {
  await start()
  t.mock.method(music, 'getMusicUrl', async({ isRefresh }) => {
    assert.ok(isRefresh)
    refreshes++
    throw new Error('offline')
  })
  fire('Error')
  await flush()
  assert.equal(refreshes, 2)
  t.mock.timers.tick(5000)
  assert.deepEqual(skips, [[true, { errorAttempt: attempts.current }]])
})

for (const refreshed of [false, true]) {
  test('用户暂停后拦截迟到的播放和错误，显式恢复 ' + refreshed, async t => {
    await start()
    if (refreshed) await stall(t)
    fire('Waiting')
    t.mock.timers.tick(1100)
    player.pause()
    fire('Loadeddata')
    fire('Playing')
    fire('Error')
    t.mock.timers.tick(120000)
    assert.equal(pauses, 2)
    assert.equal(isPlay.value, false)
    assert.equal(status.value, '')
    assert.deepEqual(seeks, [])
    assert.equal(refreshes, Number(refreshed))
    assert.deepEqual(skips, [])
    if (refreshed) player.togglePlay()
    else player.play()
    fire('Playing')
    assert.equal(isPlay.value, true)
    assert.equal(starts, 1)
    assert.deepEqual(seeks, refreshed ? [60] : [])
  })
}

for (const action of ['stop', 'clearPlayQueue', 'playList']) {
  test(action + ' 中止缓冲，丢弃旧资源事件', async t => {
    await start()
    const old = attempts.current
    fire('Waiting')
    player[action]('list', 1)
    await flush()
    fire('Playing', old)
    fire('Error', old)
    t.mock.timers.tick(120000)
    assert.equal(starts, 1)
    assert.equal(refreshes, 0)
    assert.deepEqual(skips, [])
    if (action === 'playList') {
      fire('Playing')
      assert.equal(starts, 2)
    }
  })
}

test('暂停取消在途取源，迟到的地址不能覆盖用户重新播放的资源', async t => {
  await start()
  const pending = Promise.withResolvers()
  const getUrl = t.mock.method(music, 'getMusicUrl', async() => pending.promise)
  const load = t.mock.method(media, 'setResource')
  await stall(t)
  assert.equal(getUrl.mock.callCount(), 1)
  player.pause()
  getUrl.mock.restore()
  player.play()
  await flush()
  pending.resolve('stale')
  await flush()
  assert.equal(load.mock.callCount(), 1)
  assert.equal(load.mock.calls[0].arguments[0], 'memory')
  fire('Playing')
  assert.deepEqual(seeks, [60])
  assert.equal(starts, 1)
})

test('最终等待期间主动暂停，旧资源与跳过计时器均失效', async t => {
  await start()
  for (let i = 0; i < 3; i++) {
    fire('Error')
    await flush()
  }
  assert.equal(refreshes, 2)
  assert.equal(status.value, 'player__error')
  t.mock.timers.tick(4999)
  player.pause()
  t.mock.timers.tick(120000)
  assert.deepEqual(skips, [])
})

test('同曲刷新换源只记一次起播，实际进展后下一次故障有独立预算', async t => {
  await start()
  t.mock.method(music, 'getMusicUrl', async({ onToggleSource }) => {
    refreshes++
    onToggleSource(songs[1])
    return 'other'
  })
  for (let i = 0; i < 3; i++) {
    fire('Error')
    await flush()
    fire('Playing')
    time++
    fire('Timeupdate')
  }
  assert.deepEqual(seeks, [60, 61, 62])
  assert.equal(starts, 1)
  assert.equal(refreshes, 3)
})

for (const refresh of [false, true]) {
  test('播放栏与快捷键可以在缓冲或刷新期间暂停 ' + refresh, async t => {
    await start()
    fire('Waiting')
    if (refresh) await stall(t)
    assert.equal(isPlay.value, false)
    player.togglePlay()
    assert.equal(pauses, 1)
    assert.equal(state.canPause.value, false)
    fire('Playing')
    fire('Error')
    t.mock.timers.tick(120000)
    await flush()
    assert.equal(isPlay.value, false)
    assert.equal(refreshes, Number(refresh))
    assert.deepEqual(skips, [])
    player.togglePlay()
    fire('Playing')
    assert.equal(isPlay.value, true)
  })
}

for (const waitForEnd of [false, true]) {
  test('定时停止打断首次取源，迟到结果不能阻塞重新播放 ' + waitForEnd, async t => {
    window.setInterval = () => 1
    window.clearInterval = () => {}
    appSetting['player.autoSkipOnError'] = false
    appSetting['player.waitPlayEndStop'] = waitForEnd
    const url = Promise.withResolvers()
    let calls = 0
    const get = t.mock.method(music, 'getMusicUrl', async() => ++calls === 1 ? url.promise : 'new')
    player.playList('list', 0)
    const { beginListPlayback } = require('@renderer/core/player/listPlayback')
    const queued = beginListPlayback()
    require('@renderer/core/player/timeoutStop').startTimeoutStop(1)
    t.mock.timers.tick(1000)
    assert.equal(queued(), false)
    assert.equal(beginListPlayback()(), true)
    url.resolve('late')
    await flush()
    assert.ok(media.isEmpty())
    player.togglePlay()
    await flush()
    assert.equal(get.mock.callCount(), 2)
    assert.ok(!media.isEmpty())
  })
}

test('断流耗尽预算时同步系统控件，关闭自动跳过时允许手动重试', async t => {
  await start()
  appSetting['player.autoSkipOnError'] = false
  const states = []
  const handleError = () => states.push(state.recovery.buffering)
  bus.on('error', handleError)
  t.after(() => bus.off('error', handleError))
  for (let i = 0; i < 3; i++) await stall(t)
  assert.equal(states.at(-1), false)
  assert.equal(state.canPause.value, false)
  assert.equal(status.value, 'player__error')
  player.togglePlay()
  await flush()
  assert.ok(!media.isEmpty())
})
