const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const { effectScope, ref, watch, markRaw } = require('vue')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const flush = () => new Promise(resolve => setImmediate(resolve))
const song = (id, source = 'wy') => ({ id, source, name: id, meta: { _qualitys: { '128k': {} } } })
const queueRevision = ref(0)
let unmount, tick, next, audio, requests, saved, searches
global.window = { app_event: new EventEmitter(), lx: { apiInitPromise: [Promise.resolve(true)] } }
global.Audio = class extends EventTarget {
  constructor() {
    super()
    audio = this
    this.calls = []
  }

  set src(value) { this.url = value; this.calls.push(value) }
  get src() { return this.url }
  pause() { this.calls.push('pause') }
  removeAttribute(key) { this.calls.push(key); this.url = '' }
  load() { this.calls.push('load') }
}
const api = {
  getMusicUrl(info) {
    const request = { ...Promise.withResolvers(), info, cancelled: 0, cancelHttp() { this.cancelled++ } }
    requests.push(request)
    return request
  },
}
stub('@common/utils/vueTools', { watch, markRaw, onBeforeUnmount(fn) { unmount = fn } })
stub('@renderer/plugins/player', {
  getCurrentTime: () => 96,
  onTimeupdate(fn) { tick = fn; return () => { tick = null } },
})
stub('@renderer/store/player/playProgress', { playProgress: { maxPlayTime: 100 } })
stub('@renderer/store/player/state', { musicInfo: { id: 'current' }, tempPlayList: [] })
stub('@renderer/store/heartMode/state', { session: ref(null), exiting: ref(false) })
stub('@renderer/store/dislikeList', { dislikeInfo: {} })
stub('@renderer/core/player', { getNextPlayMusicInfo: async() => next })
stub('@renderer/core/player/playQueue', { queueRevision })
stub('@renderer/store/setting', { appSetting: {} })
stub('@renderer/store', {})
stub('@renderer/store/utils', { assertApiSupport: () => true })
stub('@renderer/store/list/action', {})
stub('@renderer/store/download/utils', { buildSavePath: () => '' })
stub('@renderer/utils/music', { getLocalFilePath: async() => '', getDownloadFilePath: async() => '' })
stub('@renderer/utils', { toOldMusicInfo: info => info, toNewMusicInfo: info => info })
stub('@renderer/utils/musicSdk/api-source', { apis: () => api })
stub('@renderer/utils/musicSdk', {
  wy: api,
  kg: api,
  findMusic() {
    const search = Promise.withResolvers()
    searches.push(search)
    return search.promise
  },
})
stub('@renderer/utils/ipc', {
  getMusicUrl: async() => '',
  saveMusicUrl(info, quality, url) { saved.push(url) },
})
const { getMusicUrl } = require('@renderer/core/music')
const { getOtherSource } = require('@renderer/core/music/utils')
const { withPlaybackSources } = require('@renderer/core/music/playbackSources')
const { requestMsg } = require('@renderer/utils/message')
const cancelled = { message: requestMsg.cancelRequest }

// 仅在测试中暴露媒体等待结果和当前任务，避免为断言扩展播放器接口。
const file = require.resolve('@renderer/core/useApp/usePlayer/usePreloadNextMusic')
const { outputText } = ts.transpileModule(readFileSync(file, 'utf8') + '\nexport { checkMusicUrl, preloadMusicInfo }', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
function setup(t) {
  requests = []
  searches = []
  saved = []
  audio = null
  next = { musicInfo: song('old') }
  const hook = {}
  require('node:vm').compileFunction(outputText, ['require', 'exports'], { filename: file })(require, hook)
  const scope = effectScope()
  scope.run(hook.default)
  const dispose = () => {
    unmount()
    scope.stop()
  }
  t.after(() => { if (scope.active) dispose() })
  return { ...hook, dispose }
}

const resets = {
  musicToggled: () => window.app_event.emit('musicToggled'),
  stop: () => window.app_event.emit('stop'),
  queueRevision: () => { queueRevision.value++ },
  unmount: hook => hook.dispose(),
}
for (const [event, reset] of Object.entries(resets)) {
  for (const stage of ['取源', '等待媒体', '刷新']) {
    test(event + ' 取消' + stage, async t => {
      const hook = setup(t)
      tick()
      await flush()
      if (stage !== '取源') {
        requests[0].resolve({ url: 'initial', type: '128k' })
        await flush()
        assert.equal(getEventListeners(audio, 'canplay').length, 1)
        if (stage === '刷新') {
          audio.dispatchEvent(new Event('error'))
          await flush()
          assert.equal(requests.length, 2)
        }
      }
      reset(hook)
      assert.deepEqual(hook.preloadMusicInfo, { isLoading: false, info: null, preProgress: 0 })
      if (stage !== '等待媒体') {
        assert.equal(requests.at(-1).cancelled, 1)
        requests.at(-1).resolve({ url: 'late', type: '128k' })
      }
      if (event === 'unmount') {
        assert.equal(tick, null)
        assert.deepEqual(window.app_event.eventNames(), [])
      } else {
        next = { musicInfo: song('new') }
        tick()
      }
      await flush()
      assert.equal(searches.length, 0)
      assert.equal(requests.length, (stage === '刷新' ? 2 : 1) + Number(event !== 'unmount'))
      assert.deepEqual(saved, stage === '取源' ? [] : ['initial'])
      if (stage === '取源') assert.equal(audio, null)
      else {
        assert.deepEqual(audio.calls, ['initial', 'pause', 'src', 'load'])
        for (const name of ['error', 'canplay']) assert.equal(getEventListeners(audio, name).length, 0)
      }
      if (event !== 'unmount') {
        assert.equal(hook.preloadMusicInfo.info, next)
        assert.equal(hook.preloadMusicInfo.isLoading, true)
      }
    })
  }
}

test('媒体等待明确以 cancelled 结束，就绪后仍能释放资源', async t => {
  const hook = setup(t)
  const controller = new AbortController()
  const pending = hook.checkMusicUrl('first', controller.signal)
  controller.abort()
  assert.equal(await pending, 'cancelled')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const ready = hook.checkMusicUrl('second', new AbortController().signal)
  audio.dispatchEvent(new Event('canplay'))
  assert.equal(await ready, 'ready')
  assert.equal(getEventListeners(audio, 'playing').length, 1)
  resets.stop()
  assert.deepEqual(audio.calls.slice(-4), ['second', 'pause', 'src', 'load'])
})

test('取消一方不影响共享换源搜索和后续加入的消费者', async t => {
  setup(t)
  const controller = new AbortController()
  const info = song('shared')
  const first = getOtherSource(info, false, undefined, controller.signal)
  const second = getOtherSource(info)
  controller.abort()
  await assert.rejects(first, cancelled)
  const third = getOtherSource(info)
  const songs = [song('other', 'kg')]
  searches[0].resolve(songs)
  assert.equal(searches.length, 1)
  assert.deepEqual(await second, songs)
  assert.deepEqual(await third, songs)
})

test('同录音候选取消后不通知换源、不尝试下一首', async t => {
  setup(t)
  const controller = new AbortController()
  const songs = [song('first'), song('other', 'kg')]
  const musicInfo = withPlaybackSources(songs[0], songs.map(song => ({ song, quality: '128k' })))
  const toggles = []
  const pending = getMusicUrl({ musicInfo, signal: controller.signal, onToggleSource: info => toggles.push(info) })
  await flush()
  requests[0].reject(new Error('offline'))
  controller.abort()
  await assert.rejects(pending, cancelled)
  assert.deepEqual(toggles, [])
  assert.equal(requests.length, 1)
})

for (const musicInfo of [song('local', 'local'), { progress: {}, metadata: { musicInfo: song('download') } }]) {
  test((musicInfo.id ?? 'download') + ' 文件缺失后取消在线取源', async t => {
    setup(t)
    const controller = new AbortController()
    const pending = getMusicUrl({ musicInfo, signal: controller.signal })
    await flush()
    controller.abort()
    requests[0].resolve({ url: 'late', type: '128k' })
    await assert.rejects(pending, cancelled)
    assert.equal(requests[0].cancelled, 1)
    assert.deepEqual(saved, [])
    assert.deepEqual(searches, [])
  })
}

test('取源已成功，提交缓存前取消仍不写入', async t => {
  setup(t)
  const utils = require('@renderer/core/music/utils')
  const controller = new AbortController()
  const result = Promise.withResolvers()
  const info = song('resolved')
  const resolve = t.mock.method(utils, 'handleGetOnlineMusicUrl', () => result.promise)
  const pending = getMusicUrl({ musicInfo: info, signal: controller.signal })
  await flush()
  assert.equal(resolve.mock.callCount(), 1)
  result.resolve({ musicInfo: info, quality: '128k', url: 'resolved', isFromCache: false })
  controller.abort()
  await pending
  assert.deepEqual(saved, [])
})
