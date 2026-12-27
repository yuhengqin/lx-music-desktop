const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const vue = require('vue')
const { AppEvent } = require('@renderer/event/appEvent')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const flush = () => new Promise(resolve => setImmediate(resolve))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const bus = new AppEvent()
const elements = []
const inputs = new Map()
let contexts = 0
let switchSink
class Audio extends EventTarget {
  constructor() {
    super()
    elements.push(this)
  }

  calls = []
  currentTime = 0
  duration = 100
  defaultPlaybackRate = 1
  playbackRate = 1
  volume = 1
  muted = false
  sinkId = ''
  async setSinkId(id) {
    this.calls.push('sink:' + id)
    await switchSink?.(id)
    this.sinkId = id
  }

  set src(value) {
    this.url = value
    this.calls.push(value)
    if (latency && this.autoplay) queueMicrotask(() => this.fire('playing'))
  }
  get src() { return this.url }
  pause() { this.calls.push('pause') }
  removeAttribute(key) { this.calls.push(key); this.url = '' }
  load() { this.calls.push('load') }
  async play() {
    this.calls.push('play')
    if (this.fail) throw Error('play rejected')
    if (latency) queueMicrotask(() => this.fire('playing'))
  }

  fire(name) { this.dispatchEvent(new Event(name)) }
}
const node = () => ({
  connect(target) { this.target = target },
  disconnect() { this.target = null },
})
class AudioContext {
  constructor() { contexts++ }
  destination = { channelCount: 2 }
  createAnalyser = node
  createPanner = node
  createDynamicsCompressor = node
  createConvolver = node
  createBiquadFilter = () => ({ ...node(), frequency: {}, Q: {}, gain: {} })
  createGain = () => ({ ...node(), gain: { value: 1, cancelScheduledValues() {} } })
  createMediaElementSource(element) {
    assert.ok(!inputs.has(element))
    const source = node()
    inputs.set(element, source)
    return source
  }
}
global.window = { Audio, AudioContext, app_event: bus, key_event: new EventEmitter(), lx: {}, lxData: {}, i18n: { t: key => key } }
window.lx.apiInitPromise = [Promise.resolve(true), true]
global.document = new EventTarget()
const appSetting = vue.reactive({})
const account = vue.shallowRef({ revision: 0 })
const dislikeInfo = vue.shallowReactive({})
let songs, requests, starts, expiresAt, latency
stub('@common/utils/vueTools', { ...vue, onBeforeUnmount() {} })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/store/heartMode/account', { account })
stub('@renderer/store/dislikeList', { dislikeInfo })
stub('@renderer/core/dislikeList', { hasDislike: song => song.id === dislikeInfo.rules })
stub('@renderer/store/download/state', {})
stub('@renderer/store/list/state', {})
stub('@renderer/store/list/action', { getListMusicsFromCache: () => songs })
stub('@renderer/store/player/recentPlays', { saveRecentSource: () => ({}) })
stub('@renderer/plugins/i18n', { useI18n: () => window.i18n.t })
stub('@renderer/utils', { setTitle() {}, toOldMusicInfo: song => song, toNewMusicInfo: song => song })
const ipc = {
  savePlayInfo() {},
  async getMusicUrlCache() { return null },
  async saveMusicUrlCache() { return true },
}
stub('@renderer/utils/ipc', ipc)
stub('@renderer/utils/music', {})
stub('@renderer/store/download/utils', {})
stub('@renderer/store', { qualityList: vue.ref({ wy: ['128k', '320k'], kg: ['128k', '320k'] }) })
stub('@renderer/store/utils', { assertApiSupport: () => true })
stub('@renderer/utils/musicSdk/api-source', {})
const api = {
  getMusicUrl(song, type) {
    return { promise: Promise.resolve({ url: 'https://test/' + song.id, type, expiresAt }) }
  },
}
const sdk = { wy: api, kg: api, findMusic: async() => [] }
stub('@renderer/utils/musicSdk', sdk)
// 保留真实的多来源取址、缓存和预载交接。只隔离媒体、音源和 IPC。
const { getMusicUrl } = require('@renderer/core/music')
const { withPlaybackSources } = require('@renderer/core/music/playbackSources')
stub('@renderer/core/music', {
  async getMusicUrl(options) {
    requests.push(options.musicInfo.id)
    if (latency) await delay(latency)
    return getMusicUrl(options)
  },
  async getPicPath() { return null },
  async getLyricInfo() { return { rawlrcInfo: {} } },
})
const { session } = require('@renderer/store/heartMode/state')
const { createQueue, commitPlaying } = require('@renderer/core/player/heartQueue')
stub('@renderer/core/player/heartMode', {
  watchHeartAccount() {},
  cancelPreparation() {},
  replenish() {},
  exitHeart() { session.value = null },
  allowed: () => true,
  onHeartPlaying(attempt) { if (session.value) commitPlaying(session.value, attempt) },
})
stub('@renderer/core/player/heartResume', { watchHeartResume() {} })
stub('@renderer/core/player/utils', { setPowerSaveBlocker() {} })
const hooks = '@renderer/core/useApp/usePlayer/'
for (const hook of ['useMediaSessionInfo', 'useLyric', 'useVolume', 'useMaxOutputChannelCount', 'useSoundEffect', 'usePlaybackRate', 'useWatchList']) {
  stub(hooks + hook, () => {})
}
const media = require('@renderer/plugins/player')
const player = require('@renderer/core/player')
const { queuePlan, removeQueueRow } = require('@renderer/core/player/playQueue')
const { attempts, tempPlayList, playMusicInfo } = require('@renderer/store/player/state')
const { playProgress } = require('@renderer/store/player/playProgress')
const { bumpProviderRevision, getCurrentUrlProvider, musicRelease, releaseCacheKey } = require('@renderer/core/music/urlCache')
media.createAudio()
require(hooks + 'usePlayerEvent').default()
require(hooks + 'usePlayer').default()
bus.on('playbackStarted', ({ musicInfo }) => starts.push(musicInfo.id))
const song = id => ({ id, source: 'wy', meta: { _qualitys: { '128k': {}, '320k': {} } }, interval: '01:40' })
const track = musicInfo => ({ id: musicInfo.id, musicInfo })
const insert = () => tempPlayList.push({ musicInfo: song('temp'), isTempPlay: true, listId: null, playSource: 'temp' })
const latest = () => elements.at(-1)
async function start(mode = 'list', ids = ['a', 'b', 'c']) {
  latency = 0
  requests = []
  starts = []
  expiresAt = null
  switchSink = null
  songs = ids.map(song)
  dislikeInfo.rules = null
  Object.assign(appSetting, {
    'player.playQuality': '128k', 'common.apiSource': 'test', 'player.togglePlayMethod': 'list',
    'player.autoSkipOnError': true, 'player.mediaDeviceId': 'default',
  })
  bumpProviderRevision()
  await media.setMediaDeviceId('default')
  player.playList('list', 0)
  await flush()
  const a = latest()
  a.fire('loadeddata')
  a.fire('playing')
  if (mode === 'temp') insert()
  if (mode === 'heart') session.value = vue.shallowReactive(createQueue(track(songs[0]), songs.slice(1).map(track), {}, track(songs[0])))
  a.currentTime = 96
  return a
}
async function prepare(a) {
  const before = [...starts]
  const next = queuePlan().next.musicInfo.id
  a.fire('timeupdate')
  await flush()
  const b = latest()
  assert.notEqual(a, b)
  assert.equal(b.src, 'https://test/' + next)
  assert.deepEqual([b.muted, b.volume, b.autoplay, b.preload], [true, 0, false, 'auto'])
  b.fire('canplay')
  await flush()
  assert.equal(queuePlan().next.musicInfo.id, next)
  assert.deepEqual(starts, before)
  assert.ok(!b.calls.includes('play'))
  return b
}

function traceHandoff(t) {
  const events = []
  window.__lxPlayTrace = { opId: 42, record: mark => events.push(mark) }
  t.after(() => {
    delete window.__lxPlayTrace
    assert.doesNotMatch(JSON.stringify(events), /https?:|private-title|musicInfo|songId|providerId/)
  })
  return name => events.filter(e => e.name === name).map(e => [e.attempt, e.state])
}

async function advance(audio, time) {
  audio.currentTime = time
  audio.fire('timeupdate')
  await flush()
}

for (const stage of ['取址中', '缓冲中', '就绪']) {
  test('P3 setProgress 回拖立即释放' + stage + '的预载，重新拖入后走满 3 秒才再次预载', async t => {
    const a = await start()
    const lookup = t.mock.method(require('@renderer/core/music'), 'getMusicUrl')
    const pending = Promise.withResolvers()
    if (stage === '取址中') t.mock.method(api, 'getMusicUrl', () => pending, { times: 1 })
    await advance(a, 96)
    const signal = lookup.mock.calls[0].arguments[0].signal
    const old = latest()
    if (stage === '取址中') assert.equal(old, a)
    else {
      assert.equal(old.src, 'https://test/b')
      if (stage === '就绪') {
        old.fire('canplay')
        await flush()
      }
    }
    bus.setProgress(94)
    assert.equal(signal.aborted, false)
    if (old !== a) assert.equal(old.src, 'https://test/b')
    bus.setProgress(70)
    assert.equal(a.currentTime, 70)
    assert.equal(a.src, 'https://test/a')
    if (stage !== '就绪') assert.ok(signal.aborted)
    if (old !== a) assert.deepEqual(old.calls.slice(-3), ['pause', 'src', 'load'])
    bus.setProgress(92)
    await advance(a, 94.99)
    assert.equal(lookup.mock.callCount(), 1)
    await advance(a, 95)
    assert.equal(lookup.mock.callCount(), 2)
    const current = latest()
    assert.notEqual(current, old)
    assert.equal(current.src, 'https://test/b')
    pending.resolve({ url: 'https://test/late', type: '128k' })
    if (old !== a) old.fire('canplay')
    await flush()
    assert.equal(latest(), current)
    assert.equal(current.src, 'https://test/b')
    assert.deepEqual(starts, ['a'])
  })
}

for (const event of ['setProgress', 'timeupdate']) {
  test('P3 ' + event + ' 从 96 秒回拖到恰好剩余 10 秒时释放已就绪的备用媒体', async() => {
    const a = await start()
    const b = await prepare(a)
    assert.equal(playProgress.maxPlayTime, 100)
    if (event === 'setProgress') bus.setProgress(90)
    else await advance(a, 90)
    assert.equal(a.currentTime, 90)
    assert.equal(b.src, '')
    assert.equal(a.src, 'https://test/a')
  })
}

test('P3 直接推进媒体时钟保持固定窗口，回拖和短曲都释放备用媒体', async() => {
  const a = await start()
  await advance(a, 90)
  assert.deepEqual(requests, ['a'])
  await advance(a, 90.01)
  const b = latest()
  b.fire('canplay')
  await flush()
  assert.equal(b.src, 'https://test/b')
  await advance(a, 80)
  assert.equal(b.src, '')
  await advance(a, 91)
  const fresh = latest()
  assert.notEqual(fresh, b)
  assert.equal(fresh.src, 'https://test/b')
  bus.setProgress(8, 10)
  assert.equal(fresh.src, '')
  await advance(a, 9)
  assert.deepEqual(requests, ['a', 'b', 'b'])
  assert.equal(a.src, 'https://test/a')
})

test('P3 预载初试和刷新均失败后，重复 timeupdate 与回拖重入不再取址', async t => {
  const a = await start()
  const trace = traceHandoff(t)
  await advance(a, 93)
  for (let i = 0; i < 2; i++) {
    latest().fire('error')
    await flush()
  }
  for (const time of [94, 95, 96, 97]) await advance(a, time)
  bus.setProgress(60)
  for (const time of [91, 93, 95, 97]) await advance(a, time)
  assert.deepEqual(requests, ['a', 'b', 'b'])
  await player.playNext()
  await flush()
  assert.deepEqual(trace('preloadMiss'), [[attempts.current, 'media_failed']])
  assert.equal(latest().src, 'https://test/b')
})

test('P3 缓冲中接管后短时断流，等待当前资源恢复，不重取地址、不重复起播', async t => {
  const a = await start()
  const trace = traceHandoff(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await advance(a, 95)
  const b = latest()
  await player.playNext()
  const attempt = attempts.current
  b.fire('waiting')
  t.mock.timers.tick(1000)
  b.fire('waiting')
  t.mock.timers.tick(4000)
  t.mock.timers.tick(4900)
  b.fire('loadeddata')
  b.currentTime = 0.1
  b.fire('playing')
  await advance(b, 1)
  t.mock.timers.tick(25000)
  await flush()
  assert.deepEqual(trace('waiting'), [[attempt, undefined], [attempt, undefined]])
  assert.deepEqual(trace('preloadActivate'), [[attempt, 'buffering']])
  assert.equal(media.activeResourceAttemptId, attempt)
  assert.equal(latest(), b)
  assert.deepEqual(requests, ['a', 'b'])
  assert.deepEqual(starts, ['a', 'b'])
})

for (const [reason, change] of [
  ['not_triggered', null],
  ['queued', '排队'],
  ['queued', '曲尾未就绪'],
  ['expiring', '过期'],
  ['device_changed', '设备'],
  ['candidate_changed', '队列'],
  ['candidate_changed', '模式'],
  ['candidate_changed', '屏蔽'],
  ['candidate_changed', '发行'],
  ['media_failed', '媒体错误'],
  ['media_failed', '播放被拒'],
]) {
  test('P3 交接未命中只记录一次匿名原因 ' + reason + ' ' + (change ?? '未触发'), async t => {
    const a = await start()
    songs[1].name = 'private-title'
    const trace = traceHandoff(t)
    const gate = Promise.withResolvers()
    if (change === '排队') {
      t.mock.method(require('@renderer/core/player/action'), 'getNextPlayMusicInfo', () => gate.promise)
      await advance(a, 95)
    } else if (change === '曲尾未就绪') {
      await advance(a, 95)
    } else if (change) {
      if (change === '过期') {
        t.mock.timers.enable({ apis: ['Date'], now: 1000 })
        expiresAt = 1100
      }
      const b = await prepare(a)
      if (change === '过期') {
        t.mock.timers.tick(100)
        expiresAt = Date.now() + 60000 // 重新取址返回新的有效期
      }
      if (change === '设备') bus.playerDeviceChanged()
      if (change === '队列') removeQueueRow('list:b')
      if (change === '模式') appSetting['player.togglePlayMethod'] = 'listLoop'
      if (change === '屏蔽') dislikeInfo.rules = 'b'
      if (change === '发行') songs[1].meta.albumId = 'changed'
      if (change === '媒体错误') b.error = { code: 2 }
      if (change === '播放被拒') b.fail = true
    }
    assert.deepEqual(trace('preloadMiss'), [])
    if (change === '曲尾未就绪') a.fire('ended')
    else await player.playNext()
    gate.resolve({ musicInfo: songs[1] })
    await flush()
    assert.deepEqual(trace('preloadMiss'), [[attempts.current, reason]])
    const id = change === '队列' || change === '屏蔽' ? 'c' : 'b'
    assert.equal(latest().src, 'https://test/' + id)
  })
}

for (const stage of ['fetching', 'buffering', 'ready']) {
  test('P3 正式接管 ' + stage + ' 后回拖、队列和模式变化不会取消取址或释放正在播放的元素', async t => {
    const a = await start()
    const trace = traceHandoff(t)
    const lookup = t.mock.method(require('@renderer/core/music'), 'getMusicUrl')
    const pending = Promise.withResolvers()
    if (stage === 'fetching') t.mock.method(api, 'getMusicUrl', () => pending, { times: 1 })
    await advance(a, 95)
    const standby = latest()
    if (stage === 'ready') {
      standby.fire('canplay')
      await flush()
    }
    await player.playNext()
    const attempt = attempts.current
    assert.deepEqual(trace('preloadActivate'), [[attempt, stage]])
    bus.setProgress(20)
    insert()
    appSetting['player.togglePlayMethod'] = 'listLoop'
    dislikeInfo.rules = 'c'
    if (stage === 'fetching') {
      assert.equal(standby, a)
      assert.equal(lookup.mock.calls[0].arguments[0].signal.aborted, false)
      pending.resolve({ url: 'https://test/b', type: '128k' })
    }
    await flush()
    const b = latest()
    if (stage !== 'fetching') assert.equal(b, standby)
    b.fire('loadeddata')
    b.fire('playing')
    bus.setProgress(15)
    await advance(b, 16)
    assert.equal(b.src, 'https://test/b')
    assert.equal(media.activeResourceAttemptId, attempt)
    assert.deepEqual(trace('preloadMiss'), [])
    assert.deepEqual(requests, ['a', 'b'])
    assert.deepEqual(starts, ['a', 'b'])
  })
}

test('P3 备用实例实际输出漂移，重新绑定失败也不会从默认设备播放', async t => {
  const a = await start()
  const trace = traceHandoff(t)
  await media.setMediaDeviceId('usb')
  const b = await prepare(a)
  assert.equal(b.sinkId, 'usb')
  b.sinkId = ''
  switchSink = async() => { throw Error('offline') }
  await player.playNext()
  await flush()
  assert.deepEqual(trace('preloadMiss'), [[attempts.current, 'device_changed']])
  assert.equal(b.src, '')
  assert.ok(!b.calls.includes('play'))
  assert.deepEqual(latest().calls, ['sink:usb', 'sink:usb'])
  assert.equal(media.activeResourceAttemptId, null)
  assert.deepEqual(starts, ['a'])
})

test('P3 手动切歌时备用设备仍在绑定，迟到的绑定不能给旧元素加载地址', async t => {
  const a = await start()
  const trace = traceHandoff(t)
  await media.setMediaDeviceId('usb')
  const pending = Promise.withResolvers()
  switchSink = () => pending.promise
  await advance(a, 95)
  const old = latest()
  assert.deepEqual(old.calls, ['sink:usb'])
  switchSink = null
  await player.playNext()
  await flush()
  assert.deepEqual(trace('preloadMiss'), [[attempts.current, 'queued']])
  const current = latest()
  assert.equal(current.src, 'https://test/b')
  assert.equal(current.sinkId, 'usb')
  pending.resolve()
  await flush()
  assert.deepEqual(old.calls, ['sink:usb', 'pause', 'src', 'load'])
  assert.equal(latest(), current)
  current.currentTime = 1
  current.fire('playing')
  assert.deepEqual(starts, ['a', 'b'])
})

for (const mode of ['直接播放', '缓存命中', '预载', '在途接管', '暂停', '连续过期']) {
  test('等待输出设备时地址到期，禁止装载旧地址：' + mode, async t => {
    const a = await start()
    await media.setMediaDeviceId('headphones')
    const gate = Promise.withResolvers()
    let now = 10000
    t.mock.method(Date, 'now', () => now)
    t.after(async() => {
      switchSink = null
      gate.resolve()
      player.pause()
      await media.setMediaDeviceId('default')
    })
    const offset = elements.length
    const stale = 'https://test/expired'
    const fresh = 'https://test/fresh'
    const resolving = Promise.withResolvers()
    let count = 0
    t.mock.method(api, 'getMusicUrl', (_, type) => {
      const first = ++count === 1 && mode !== '缓存命中'
      const expired = first || mode === '连续过期'
      const result = { type, url: expired ? stale : fresh, expiresAt: now + (expired ? 100 : 1000) }
      return { promise: first && mode === '在途接管' ? resolving.promise.then(() => result) : Promise.resolve(result) }
    })
    if (mode === '缓存命中') t.mock.method(ipc, 'getMusicUrlCache', async key => ({ ...key, url: stale, expiresAt: now + 100 }))
    switchSink = async() => {
      await gate.promise
      now += 100
    }
    if (mode === '预载' || mode === '在途接管') await advance(a, 96)
    if (mode !== '预载') await player.playNext()
    resolving.resolve()
    await flush()
    const b = latest()
    assert.notEqual(a, b)
    assert.deepEqual(b.calls, ['sink:headphones'])
    if (mode === '暂停') player.pause()
    gate.resolve()
    await flush()
    assert.ok(!elements.slice(offset).some(element => element.calls.includes(stale)))
    assert.deepEqual(starts, ['a'])
    if (mode === '暂停' || mode === '预载') {
      assert.equal(count, 1)
      if (mode === '预载') assert.equal(b.src, '')
    } else if (mode === '连续过期') {
      assert.equal(count, 3)
      assert.ok(!latest().src)
    } else {
      assert.equal(latest().src, fresh)
      assert.equal(count, mode === '缓存命中' ? 1 : 2)
      latest().fire('playing')
      assert.deepEqual(starts, ['a', 'b'])
    }
  })
}

test('P3 直接推进时钟后连续 10 次手动接管，逐次核对成功取址、媒体和起播目标', async t => {
  const ids = Array.from({ length: 11 }, (_, index) => 'target-' + index)
  const source = t.mock.method(api, 'getMusicUrl')
  let current = await start('list', ids)
  assert.equal(current.src, 'https://test/' + ids[0])
  const trace = traceHandoff(t)
  const activations = []
  for (let index = 1; index < ids.length; index++) {
    const pending = Promise.withResolvers()
    source.mock.mockImplementation(() => pending)
    await advance(current, current.duration - 5)
    const expected = ids.slice(0, index + 1)
    assert.deepEqual(source.mock.calls.map(c => c.arguments[0].id), expected)
    await player.playNext()
    activations.push([attempts.current, 'fetching'])
    assert.deepEqual(trace('preloadActivate'), activations)
    assert.equal(current.src, '')
    const url = 'https://test/' + ids[index]
    pending.resolve({ url, type: '128k' })
    await flush()
    current = latest()
    assert.equal(current.src, url)
    current.currentTime = 1
    current.fire('loadeddata')
    current.fire('playing')
    assert.deepEqual(requests, expected)
    assert.deepEqual(starts, expected)
    assert.deepEqual(trace('preloadMiss'), [])
  }
  assert.equal(source.mock.callCount(), 11)
  assert.equal(trace('playbackStarted').length, 10)
})

for (const mode of ['list', 'temp', 'heart']) {
  test(mode + ' 自然结束直接交接，迟到事件不重复起播', async() => {
    const a = await start(mode)
    media.setVolume(0.4)
    media.setPlaybackRate(1.25)
    media.setPreservesPitch(false)
    const b = await prepare(a)
    if (session.value) assert.equal(session.value.history.length, 1)
    const id = mode === 'temp' ? 'temp' : 'b'
    b.currentTime = 3
    b.duration = 121
    a.fire('ended')
    await flush()
    assert.deepEqual(requests, ['a', id])
    assert.equal(latest(), b)
    assert.deepEqual(a.calls.slice(-3), ['pause', 'src', 'load'])
    assert.equal(b.calls.at(-1), 'play')
    assert.deepEqual([b.volume, b.muted, b.playbackRate, b.defaultPlaybackRate, b.preservesPitch, b.currentTime], [0.4, false, 1.25, 1.25, false, 0])
    assert.equal(playProgress.maxPlayTime, 121)
    assert.equal(playMusicInfo.playSource, mode)
    for (const event of ['playing', 'error', 'ended', 'pause']) a.fire(event)
    assert.deepEqual(starts, ['a'])
    if (session.value) assert.equal(session.value.history.length, 1)
    b.fire('playing')
    b.fire('playing')
    await flush()
    assert.deepEqual(starts, ['a', id])
    assert.equal(tempPlayList.length, 0)
    if (session.value) assert.equal(session.value.history.length, 2)
    assert.equal(contexts, 0)
  })
}

const invalidations = {
  '错误跳过': () => player.playNext(true, { errorAttempt: attempts.current }),
  '修改音质': () => { appSetting['player.playQuality'] = '320k' },
  '切换解析源': () => { appSetting['common.apiSource'] = 'other' },
  '解析源版本变化': () => { bumpProviderRevision() },
  '手动换源': () => { songs[1].meta.toggleMusicInfo = song('new') },
  '发行变化': () => { songs[1].source = 'kg' },
  '插播': insert,
  '移除下一首': () => { removeQueueRow('list:b') },
  '不喜欢': () => { dislikeInfo.rules = 'b' },
  '切换模式': () => { appSetting['player.togglePlayMethod'] = 'listLoop' },
  '心动换批': () => { session.value.queue = [track(songs[2])] },
  '心动退出': () => { session.value = null },
  '账号切换': () => { account.value = { ...account.value, resumeKey: 'other' } },
  '账号版本': () => { account.value = { ...account.value, revision: 2 } },
  '设备列表变化': () => { bus.playerDeviceChanged() },
  '设备设置变化': () => { appSetting['player.mediaDeviceId'] = 'usb' },
  '输出切换': () => media.setMediaDeviceId('usb'),
  '地址过期': () => {},
  '媒体异常': b => { b.error = { code: 2 } },
  '播放被拒': b => { b.fail = true },
}
for (const [name, invalidate] of Object.entries(invalidations)) {
  test(name + ' 后从正式选择重新取源', async t => {
    const a = await start(name.startsWith('心动') ? 'heart' : 'list')
    if (name === '地址过期') {
      t.mock.timers.enable({ apis: ['Date'], now: 1000 })
      expiresAt = Date.now() + 10
    }
    const b = await prepare(a)
    if (expiresAt) {
      t.mock.timers.tick(10)
      expiresAt = Date.now() + 60000
    }
    await invalidate(b)
    if (playMusicInfo.musicInfo.id === 'a') a.fire('ended')
    await flush()
    const id = ['移除下一首', '不喜欢', '心动换批'].includes(name) ? 'c' : name === '插播' ? 'temp' : 'b'
    const target = name === '手动换源' ? 'new' : id
    assert.deepEqual(requests, ['a', 'b', target])
    assert.deepEqual(b.calls.slice(-3), ['pause', 'src', 'load'])
    if (name !== '播放被拒') assert.ok(!b.calls.includes('play'))
    assert.notEqual(latest(), b)
    assert.equal(latest().src, 'https://test/' + target)
    if (name === '输出切换') assert.equal(latest().sinkId, 'usb')
    latest().fire('playing')
    assert.deepEqual(starts, ['a', id])
  })
}

test('自然结束后立即点播其他歌曲，旧选择不能覆盖点播结果', async() => {
  const a = await start()
  const b = await prepare(a)
  a.fire('ended')
  player.playList('list', 2)
  await flush()
  assert.deepEqual(requests, ['a', 'b', 'c'])
  assert.equal(b.src, '')
  assert.ok(!b.calls.includes('play'))
  b.fire('playing')
  latest().fire('playing')
  assert.deepEqual(starts, ['a', 'c'])
})

test('刷新当前歌曲与手动重播均不消费下一首', async() => {
  const a = await start()
  const b = await prepare(a)
  player.setMusicUrl(songs[0], true, { usePreload: true })
  await flush()
  latest().fire('playing')
  player.playList('list', 0)
  await flush()
  latest().fire('playing')
  assert.deepEqual(requests, ['a', 'b', 'a', 'a'])
  assert.deepEqual(starts, ['a', 'a'])
  assert.equal(b.src, '')
  assert.ok(!b.calls.includes('play'))
})

test('曲尾尚未就绪则取消等待，迟到的 canplay 不再交接', async() => {
  const a = await start()
  a.fire('timeupdate')
  await flush()
  const b = latest()
  a.fire('ended')
  await flush()
  b.fire('canplay')
  assert.equal(b.src, '')
  assert.deepEqual(requests, ['a', 'b', 'b'])
  assert.notEqual(latest(), b)
  latest().fire('playing')
  assert.deepEqual(starts, ['a', 'b'])
})

test('清空队列、迟到的 ended 不恢复预载', async() => {
  const a = await start()
  const b = await prepare(a)
  player.clearPlayQueue()
  a.fire('ended')
  await flush()
  assert.equal(playMusicInfo.musicInfo, null)
  assert.equal(b.src, '')
  assert.deepEqual(requests, ['a', 'b'])
  assert.deepEqual(starts, ['a'])
})

test('预载和刷新均失败，不打断当前歌曲、不推进心动队列', async() => {
  const a = await start('heart')
  const before = [...a.calls]
  a.fire('timeupdate')
  await flush()
  for (let i = 0; i < 2; i++) {
    const b = latest()
    b.fire('error')
    await flush()
    assert.equal(b.src, '')
  }
  assert.deepEqual(a.calls, before)
  assert.equal(queuePlan().next.musicInfo.id, 'b')
  assert.equal(session.value.history.length, 1)
  assert.deepEqual(starts, ['a'])
  a.fire('ended')
  await flush()
  assert.deepEqual(requests, ['a', 'b', 'b', 'b'])
  latest().fire('playing')
  assert.deepEqual(starts, ['a', 'b'])
})

test('自选设备在赋值 src 前生效，失败或取消均不外放，迟到结果不释放新预载', async() => {
  const a = await start()
  await media.setMediaDeviceId('usb')
  const controller = new AbortController()
  switchSink = async() => { throw Error('offline') }
  assert.equal((await media.prepareStandbyResource('bad', controller.signal)).status, 'failed')
  assert.deepEqual(latest().calls, ['sink:usb', 'pause', 'src', 'load'])
  const pending = Promise.withResolvers()
  switchSink = () => pending.promise
  const old = media.prepareStandbyResource('old', controller.signal)
  const cancelled = latest()
  controller.abort()
  assert.equal((await old).status, 'cancelled')
  switchSink = null
  const b = await prepare(a)
  pending.reject(Error('late'))
  await flush()
  assert.deepEqual(cancelled.calls, ['sink:usb', 'pause', 'src', 'load'])
  assert.deepEqual(b.calls, ['sink:usb', 'https://test/b'])
  a.fire('ended')
  await flush()
  assert.equal(b.sinkId, 'usb')
  assert.equal(b.calls.at(-1), 'play')
  b.fire('playing')
})

test('对比 ended 到 playing 的模拟耗时', async t => {
  const measure = async dual => {
    const a = await start()
    if (dual) await prepare(a)
    latency = 15
    const count = requests.length
    const playing = new Promise(resolve => {
      const started = () => {
        bus.off('playbackStarted', started)
        resolve(performance.now())
      }
      bus.on('playbackStarted', started)
    })
    const begin = performance.now()
    a.fire('ended')
    const elapsed = await playing - begin
    const b = latest()
    assert.notEqual(b, a)
    assert.equal(requests.length - count, dual ? 0 : 1)
    assert.equal(b.calls.includes('play'), dual)
    assert.deepEqual(starts, ['a', 'b'])
    return elapsed.toFixed(2)
  }
  t.diagnostic('模拟取源 15ms，ended → playing，单实例 getMusicUrl + setResource ' + await measure(false) +
    'ms，双实例 activateStandbyResource ' + await measure(true) + 'ms')
})

test('Web Audio 每个元素只建一次输入，通道增益独立切换', async() => {
  const a = await start()
  assert.equal(contexts, 0)
  media.getAudioContext()
  const b = await prepare(a)
  const inputA = inputs.get(a).target
  const inputB = inputs.get(b).target
  assert.equal(inputA.target, media.getAnalyser())
  assert.equal(inputB.target, inputA.target)
  assert.deepEqual([inputA.gain.value, inputB.gain.value], [1, 0])
  a.fire('ended')
  await flush()
  b.fire('playing')
  assert.deepEqual([inputA.gain.value, inputB.gain.value], [0, 1])
  assert.equal(inputs.get(a).target, null)
  assert.equal(inputs.get(b).target, inputB)
  assert.equal(inputs.size, 2)
  assert.equal(contexts, 1)
  b.currentTime = 96
  const c = await prepare(b)
  const inputC = inputs.get(c).target
  bus.playerDeviceChanged()
  assert.equal(inputs.get(c).target, null)
  assert.equal(inputC.gain.value, 0)
  assert.equal(inputs.get(b).target, inputB)
})

for (const ready of [false, true]) {
  test('手动下一首直接接管' + (ready ? '就绪' : '仍在缓冲') + '的备用实例', async() => {
    const a = await start()
    a.fire('timeupdate')
    await flush()
    const b = latest()
    if (ready) b.fire('canplay')
    await flush()
    await player.playNext()
    await flush()
    assert.deepEqual(requests, ['a', 'b'])
    assert.equal(latest(), b)
    assert.equal(b.calls.at(-1), 'play')
    a.fire('ended')
    if (!ready) b.fire('loadeddata')
    b.fire('playing')
    assert.deepEqual(starts, ['a', 'b'])
  })
}

for (const change of ['完成', '自然结束', '暂停', '切歌', '切源']) {
  test('下一首接管在途取址，' + change, async t => {
    const a = await start()
    const gate = Promise.withResolvers()
    const sdk = require('@renderer/core/music')
    const original = sdk.getMusicUrl
    let active
    t.mock.method(sdk, 'getMusicUrl', async opts => {
      if (active) return original(opts)
      active = opts.signal
      const url = await original(opts)
      await gate.promise
      return url
    })
    a.fire('timeupdate')
    await flush()
    if (change === '自然结束') { a.fire('ended'); await flush() } else await player.playNext()
    assert.equal(active.aborted, false)
    assert.equal(a.src, '')
    if (change === '暂停') player.pause()
    if (change === '切歌') await player.playNext()
    if (change === '切源') bumpProviderRevision()
    if (change === '暂停' || change === '切歌') assert.ok(active.aborted)
    gate.resolve('https://test/b')
    await flush()
    assert.deepEqual(requests, ['a', 'b', ...(change === '切歌' ? ['c'] : change === '切源' ? ['b'] : [])])
    if (change === '暂停') assert.equal(latest().src, '')
    else assert.equal(latest().src, 'https://test/' + (change === '切歌' ? 'c' : 'b'))
  })
}

for (const takeover of [false, true]) {
  test('P2 下载刷新抢先写入，迟到的预载不能' + (takeover ? '被在途接管' : '装载备用媒体'), async t => {
    const a = await start()
    const pending = Promise.withResolvers()
    const resolve = t.mock.method(api, 'getMusicUrl')
    resolve.mock.mockImplementationOnce(() => pending)
    const saves = t.mock.method(ipc, 'saveMusicUrlCache')
    const standby = t.mock.method(media, 'prepareStandbyResource')
    const load = t.mock.method(media, 'setResource')
    await advance(a, 96)
    assert.equal(resolve.mock.callCount(), 1)
    assert.equal(await getMusicUrl({ musicInfo: songs[1], quality: '128k', isRefresh: true }), 'https://test/b')
    if (takeover) await player.playNext()
    pending.resolve({ type: '128k', url: 'https://test/stale' })
    await flush()
    assert.equal(standby.mock.callCount(), 0)
    if (!takeover) {
      assert.equal(latest(), a)
      await player.playNext()
      await flush()
    }
    assert.deepEqual(saves.mock.calls.map(c => c.arguments[0].url), ['https://test/b'])
    assert.deepEqual(load.mock.calls.map(c => c.arguments[0]), ['https://test/b'])
    assert.deepEqual(requests, ['a', 'b', 'b'])
    assert.equal(resolve.mock.callCount(), 2)
    assert.ok(!elements.some(element => element.calls.includes('https://test/stale')))
    latest().fire('playing')
    assert.deepEqual(starts, ['a', 'b'])
  })
}

for (const reply of ['成功', '拒绝', '异常']) {
  test('P2b 接管保存中的预载后切源，旧保存' + reply + '，旧地址不装载也不接管备用媒体', async t => {
    const a = await start()
    const saving = Promise.withResolvers()
    const error = t.mock.method(console, 'error', () => {})
    const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise, { times: 1 })
    const standby = t.mock.method(media, 'prepareStandbyResource')
    const activate = t.mock.method(media, 'activateStandbyResource')
    const load = t.mock.method(media, 'setResource')
    t.mock.method(api, 'getMusicUrl', (song, type) => ({
      promise: Promise.resolve({ type, url: 'https://test/' + appSetting['common.apiSource'] + '/' + song.id }),
    }))
    a.fire('timeupdate')
    await flush()
    assert.equal(save.mock.calls[0].arguments[0].url, 'https://test/test/b')
    assert.equal(latest(), a)
    await player.playNext()
    await flush()
    assert.deepEqual(requests, ['a', 'b'])
    assert.equal(a.src, '')
    assert.equal(load.mock.callCount(), 0)
    assert.deepEqual(starts, ['a'])
    appSetting['common.apiSource'] = 'other'
    bumpProviderRevision()
    if (reply === '异常') saving.reject(Error('cache unavailable'))
    else saving.resolve(reply === '成功')
    await flush()
    assert.equal(error.mock.callCount(), Number(reply === '异常'))
    assert.equal(standby.mock.callCount(), 0)
    assert.equal(activate.mock.callCount(), 0)
    assert.deepEqual(load.mock.calls.map(c => c.arguments[0]), ['https://test/other/b'])
    assert.deepEqual(requests, ['a', 'b', 'b'])
    const b = latest()
    assert.equal(b.src, 'https://test/other/b')
    a.fire('playing')
    assert.deepEqual(starts, ['a'])
    b.fire('playing')
    b.fire('playing')
    assert.deepEqual(starts, ['a', 'b'])
  })
}

test('P2b 清缓存不打断已起播的当前曲，清理前的预载保存回复不能装载备用媒体', async t => {
  const { clearUrlCache, readUrlCache } = require('@renderer/core/music/urlCache')
  const a = await start()
  const current = { ...getCurrentUrlProvider(), musicId: 'a', source: 'wy', quality: '128k' }
  assert.equal(await readUrlCache(current), 'https://test/a')
  const before = [...a.calls]
  const attempt = media.activeResourceAttemptId
  const saving = Promise.withResolvers()
  const save = t.mock.method(ipc, 'saveMusicUrlCache', () => saving.promise)
  a.fire('timeupdate')
  await flush()
  assert.equal(save.mock.calls[0].arguments[0].musicId, 'b')
  clearUrlCache()
  saving.resolve(true)
  await flush()
  assert.equal(await readUrlCache(current), null)
  assert.equal(await readUrlCache({ ...current, musicId: 'b' }), null)
  assert.equal(latest(), a)
  assert.equal(media.activeResourceAttemptId, attempt)
  assert.equal(a.src, 'https://test/a')
  assert.deepEqual(a.calls, before)
  assert.deepEqual(starts, ['a'])
})

for (const mode of ['降档', '聚合换源降档', '模糊换源降档', '手动换源', '备用缓存', '首源缓存', '保存拒绝', '保存异常']) {
  test('P2 预载' + mode + '按实际键交接，不回读有效期，起播仍属于原曲', async t => {
    const a = await start()
    t.mock.timers.enable({ apis: ['Date'], now: 1000 })
    const target = songs[1]
    const backup = { ...song('alternate'), source: 'kg' }
    backup.meta.albumAudioId = 'release'
    const toggle = mode === '手动换源'
    const grouped = mode === '聚合换源降档' || mode === '备用缓存'
    const fallback = grouped || mode === '模糊换源降档'
    const cached = mode === '备用缓存' || mode === '首源缓存'
    const actual = toggle || fallback ? backup : target
    appSetting['player.playQuality'] = '320k'
    if (toggle) target.meta.toggleMusicInfo = backup
    if (grouped) songs[1] = withPlaybackSources(target, [{ song: target, quality: '320k' }, { song: backup, quality: '320k' }])
    const find = t.mock.method(sdk, 'findMusic', async() => [backup])
    const url = 'https://test/actual'
    const expiresAt = 1100
    const key = (song, quality) => ({ ...getCurrentUrlProvider(), musicId: song.id, source: song.source, quality })
    const actualKey = key(actual, mode.includes('降档') ? '128k' : '320k')
    let stored
    if (cached) {
      const { nextUrlRequestSeq, writeUrlCache } = require('@renderer/core/music/urlCache')
      stored = { ...actualKey, url, expiresAt, requestSeq: nextUrlRequestSeq(), resolvedAt: Date.now(), lastUsedAt: Date.now() }
      assert.equal(await writeUrlCache(stored, undefined, musicRelease(actual)), true)
      bumpProviderRevision(actualKey.providerId, actualKey.providerRevision)
    }
    const reads = t.mock.method(ipc, 'getMusicUrlCache', async query =>
      cached && query.musicId === actual.id ? releaseCacheKey(stored, musicRelease(actual)) : null)
    const saves = t.mock.method(ipc, 'saveMusicUrlCache', async() => {
      if (mode === '保存异常') throw Error('unavailable')
      return mode !== '保存拒绝'
    })
    const error = t.mock.method(console, 'error', () => {})
    const resolve = t.mock.method(api, 'getMusicUrl', song => {
      if (fallback && song.id === target.id) throw Error('missing')
      return { promise: Promise.resolve({ type: actualKey.quality, url, expiresAt }) }
    })
    const results = []
    const music = require('@renderer/core/music')
    const original = music.getMusicUrl
    t.mock.method(music, 'getMusicUrl', async opts => original({
      ...opts,
      onResolved(entry) {
        results.push(entry)
        opts.onResolved(entry)
      },
    }))
    a.fire('timeupdate')
    await flush()
    const b = latest()
    assert.notEqual(b, a)
    assert.equal(b.src, url)
    b.fire('canplay')
    await flush()
    assert.deepEqual(starts, ['a'])
    t.mock.timers.tick(99)
    a.fire('ended')
    await flush()
    assert.equal(latest(), b)
    assert.equal(b.calls.at(-1), 'play')
    b.fire('playing')
    b.fire('playing')
    assert.deepEqual(starts, ['a', 'b'])
    assert.deepEqual(requests, ['a', toggle ? backup.id : 'b'])
    assert.equal(find.mock.callCount(), Number(mode === '模糊换源降档'))
    assert.equal(resolve.mock.callCount(), Number(fallback) + Number(!cached))
    assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), (fallback ? [target, backup] : [actual]).map(s => releaseCacheKey(key(s, '320k'), musicRelease(s))))
    assert.deepEqual(results, [{ ...actualKey, release: musicRelease(actual), url, expiresAt }])
    assert.equal(saves.mock.callCount(), Number(!cached))
    if (!cached) {
      const { requestSeq, resolvedAt, lastUsedAt, ...saved } = saves.mock.calls[0].arguments[0]
      assert.deepEqual(saved, { ...releaseCacheKey(actualKey, musicRelease(actual)), url, expiresAt })
    }
    assert.equal(error.mock.callCount(), Number(mode === '保存异常'))
  })
}

for (const change of ['到期', '原曲发行改变', '备用发行改变', '备用音质改变', '清缓存']) {
  test('P2 换源降档预载后' + change + '，拒绝交接旧媒体', async t => {
    const a = await start()
    t.mock.timers.enable({ apis: ['Date'], now: 1000 })
    const alternate = { ...song('alternate'), source: 'kg' }
    const plan = [{ song: songs[1], quality: '320k' }, { song: alternate, quality: '320k' }]
    songs[1] = withPlaybackSources(songs[1], plan)
    const resolve = t.mock.method(api, 'getMusicUrl', info => {
      if (info.id === 'b') throw Error('missing')
      return { promise: Promise.resolve({ url: 'https://test/' + Date.now(), expiresAt: Date.now() + 100, type: '128k' }) }
    })
    const reads = t.mock.method(ipc, 'getMusicUrlCache')
    a.fire('timeupdate')
    await flush()
    const standby = latest()
    assert.equal(standby.src, 'https://test/1000')
    assert.equal(reads.mock.callCount(), 2)
    standby.fire('canplay')
    await flush()
    t.mock.timers.tick(change === '到期' ? 100 : 1)
    if (change === '原曲发行改变') songs[1].meta.albumId = 'other'
    if (change === '备用发行改变') alternate.meta.albumAudioId = 'new'
    if (change === '备用音质改变') plan[1].quality = 'flac'
    if (change === '清缓存') require('@renderer/core/music/urlCache').clearUrlCache()
    await player.playNext()
    await flush()
    assert.notEqual(latest(), standby)
    assert.equal(standby.src, '')
    assert.ok(!standby.calls.includes('play'))
    assert.equal(latest().src, 'https://test/' + Date.now())
    assert.equal(resolve.mock.callCount(), 4)
    assert.deepEqual(requests, ['a', 'b', 'b'])
  })
}

for (const field of ['无详情', 'url', 'providerRevision', 'musicId', 'source', 'release', 'quality', 'expiresAt']) {
  test('P2 预载无法核对 ' + field + '，不回读 SQLite，正式切歌重新取址', async t => {
    const a = await start()
    const music = require('@renderer/core/music')
    const original = music.getMusicUrl
    t.mock.method(music, 'getMusicUrl', async opts => original({
      ...opts,
      onResolved: field === '无详情' ? undefined : result => opts.onResolved({ ...result, [field]: undefined }),
    }), { times: 1 })
    const reads = t.mock.method(ipc, 'getMusicUrlCache')
    a.fire('timeupdate')
    await flush()
    assert.equal(latest(), a)
    assert.equal(reads.mock.callCount(), 1)
    await player.playNext()
    await flush()
    assert.deepEqual(requests, ['a', 'b', 'b'])
    assert.equal(latest().src, 'https://test/b')
    latest().fire('playing')
    assert.deepEqual(starts, ['a', 'b'])
  })
}

test('P2 备用源取址中接管后到期，正式重取，迟到结果不装载', async t => {
  const a = await start()
  const trace = traceHandoff(t)
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const alternate = { ...song('other'), source: 'kg' }
  songs[1] = withPlaybackSources(songs[1], [{ song: songs[1], quality: '320k' }, { song: alternate, quality: '320k' }])
  const pending = Promise.withResolvers()
  const resolve = t.mock.method(api, 'getMusicUrl', info => {
    if (info.id === 'b') throw Error('missing')
    return pending
  })
  const reads = t.mock.method(ipc, 'getMusicUrlCache')
  a.fire('timeupdate')
  await flush()
  assert.equal(resolve.mock.callCount(), 2)
  await player.playNext()
  resolve.mock.mockImplementation(() => ({ promise: Promise.resolve({ url: 'https://test/fresh', type: '320k' }) }))
  t.mock.timers.tick(100)
  pending.resolve({ url: 'https://test/expired', type: '128k', expiresAt: 1100 })
  await flush()
  assert.deepEqual(requests, ['a', 'b', 'b'])
  assert.equal(reads.mock.callCount(), 3)
  assert.equal(resolve.mock.callCount(), 3)
  assert.equal(latest().src, 'https://test/fresh')
  assert.deepEqual(trace('preloadMiss'), [[attempts.current, 'expiring']])
  assert.ok(!elements.some(element => element.calls.includes('https://test/expired')))
  latest().fire('playing')
  assert.deepEqual(starts, ['a', 'b'])
})
