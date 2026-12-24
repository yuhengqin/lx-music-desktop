const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('typescript')
const vue = require('vue')
const music = require('@renderer/utils/music')
const { createLocalMusicInfos, clearLocalMusicInfoCache } = require('@renderer/worker/main/list')

function loadScript(file, modules, globals) {
  let source = fs.readFileSync(require.resolve(file), 'utf8')
  if (file.endsWith('.vue')) source = require('vue/compiler-sfc').parse(source).descriptor.script.content
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  const run = new Function('exports', 'require', ...Object.keys(globals), outputText)
  run(exports, id => modules[id] ?? require(id), ...Object.values(globals))
  return exports.default
}

test('主窗口频谱仅在可见且播放时运行一条动画循环', () => {
  const window = new EventTarget()
  const document = new EventTarget()
  const events = window.app_event = new EventEmitter()
  const frames = new Map()
  let id = 0
  window.requestAnimationFrame = fn => {
    frames.set(id, fn)
    return id++
  }
  window.cancelAnimationFrame = key => frames.delete(key)
  function visibility(hidden) {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  let mount, unmount
  let draws = 0
  const analyser = {
    frequencyBinCount: 128,
    getByteFrequencyData(data) {
      assert.equal(data.length, 128)
      draws++
    },
  }
  const component = loadScript('@renderer/components/common/AudioVisualizer.vue', {
    '@common/utils/vueTools': {
      ref: vue.shallowRef,
      onMounted(fn) { mount = fn },
      onBeforeUnmount(fn) { unmount = fn },
    },
    '@renderer/plugins/player': { getAnalyser: () => analyser },
    '@renderer/store/player/state': { isPlay: vue.ref(false) },
  }, { window, document, getComputedStyle: () => ({ getPropertyValue: () => 'red' }) })
  document.hidden = true
  const { dom_canvas } = component.setup()
  dom_canvas.value = { clientWidth: 500, clientHeight: 100, getContext: () => ({ clearRect() {}, fillRect() {} }) }
  mount()
  events.emit('play')
  assert.equal(frames.size, 0)
  assert.equal(draws, 0)
  visibility(false)
  visibility(false)
  events.emit('play')
  assert.equal(frames.size, 1)
  visibility(true)
  assert.equal(frames.size, 0)
  visibility(false)
  assert.equal(frames.size, 1)
  const [[key, callback]] = frames
  frames.delete(key)
  callback()
  assert.equal(draws, 1)
  assert.equal(frames.size, 1)
  for (const event of ['pause', 'stop', 'error']) {
    events.emit(event)
    assert.equal(frames.size, 0)
    visibility(true)
    visibility(false)
    assert.equal(frames.size, 0)
    events.emit('play')
    assert.equal(frames.size, 1)
  }
  unmount()
  assert.equal(frames.size, 0)
  assert.deepEqual(events.eventNames(), [])
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0)
  assert.equal(getEventListeners(window, 'resize').length, 0)
})

test('空间音效随播放和设置启停，隐藏窗口不影响定时器', async t => {
  const player = require('@renderer/plugins/player')
  const events = new EventEmitter()
  const document = new EventTarget()
  const node = () => ({ connect() {}, gain: {}, frequency: {}, Q: {} })
  const panner = { ...node(), positionX: {}, positionY: {}, positionZ: {} }
  const window = {
    app_event: events,
    Audio: EventTarget,
    AudioContext: class {
      destination = { channelCount: 2 }
      createAnalyser = node
      createBiquadFilter = node
      createGain = node
      createDynamicsCompressor = node
      createConvolver = node
      createMediaElementSource = node
      createPanner = () => panner
    },
  }
  const intervals = new Set()
  t.mock.method(global, 'setInterval', fn => {
    intervals.add(fn)
    return fn
  })
  t.mock.method(global, 'clearInterval', fn => intervals.delete(fn))
  const previous = global.window
  global.window = window
  t.after(() => {
    if (previous === undefined) delete global.window
    else global.window = previous
  })
  const enable = 'player.soundEffect.panner.enable'
  const appSetting = vue.reactive({
    [enable]: true,
    'player.soundEffect.panner.soundR': 5,
    'player.soundEffect.panner.speed': 5,
    'player.soundEffect.pitchShifter.playbackRate': 1,
  })
  for (const freq of player.freqs) appSetting['player.soundEffect.biquadFilter.hz' + freq] = 0
  let unmount
  const scope = vue.effectScope()
  const setup = loadScript('@renderer/core/useApp/usePlayer/useSoundEffect', {
    '@common/utils/vueTools': { watch: vue.watch, onBeforeUnmount(fn) { unmount = fn } },
    '@renderer/store/player/state': { isPlay: vue.ref(false) },
    '@renderer/store/setting': { appSetting },
  }, { window, document })
  function check(running) {
    assert.equal(player.isPannerRunning(), running)
    assert.equal(intervals.size, Number(running))
  }
  assert.doesNotThrow(() => player.stopPanner())
  scope.run(setup)
  check(false)
  player.createAudio()
  appSetting[enable] = false
  await vue.nextTick()
  events.emit('play')
  check(false)
  for (const event of ['pause', 'stop', 'error']) {
    appSetting[enable] = true
    await vue.nextTick()
    check(true)
    events.emit('play')
    check(true)
    document.hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    check(true)
    intervals.values().next().value()
    assert.notEqual(panner.positionX.value, 0)
    events.emit(event)
    check(false)
    assert.equal(panner.positionX.value, 0)
    for (const value of [false, true]) {
      appSetting[enable] = value
      await vue.nextTick()
      check(false)
    }
    events.emit('play')
    check(true)
    appSetting[enable] = false
    await vue.nextTick()
    check(false)
  }
  appSetting[enable] = true
  await vue.nextTick()
  check(true)
  unmount()
  scope.stop()
  check(false)
  for (const event of ['play', 'pause', 'stop', 'error']) assert.equal(events.listenerCount(event), 0)
})

// 单声道 8 kHz、16 位静音样本。
function wav(bytes = 16000) {
  const data = Buffer.alloc(44 + bytes)
  data.write('RIFF')
  data.writeUInt32LE(36 + bytes, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(8000, 24)
  data.writeUInt32LE(16000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(bytes, 40)
  return data
}

function fixtures(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-import-'))
  t.after(() => {
    clearLocalMusicInfoCache()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return Array.from({ length: 10 }, (_, index) => {
    const file = path.join(dir, index + '.wav')
    fs.writeFileSync(file, wav())
    return file
  })
}

test('本地导入限制并发，先完成的文件不改变顺序，重复项独立', async t => {
  const files = fixtures(t)
  const paths = [...files, files[1]]
  let active = 0
  let peak = 0
  let expected
  let release, releaseFirst
  let gate, first
  const parse = music.createLocalMusicInfo
  t.mock.method(music, 'createLocalMusicInfo', async file => {
    active++
    peak = Math.max(peak, active)
    if (active === expected) release()
    await gate
    if (file === files[0]) await first
    const info = await parse(file)
    if (file === files[1]) releaseFirst()
    active--
    return info
  })
  for (const [concurrency, limit] of [[2, 2], [0, 1], [20, 8], [undefined, 6]]) {
    clearLocalMusicInfoCache()
    peak = 0
    expected = limit
    first = new Promise(resolve => { releaseFirst = resolve })
    gate = new Promise(resolve => { release = resolve })
    if (expected === 1) releaseFirst()
    const result = await createLocalMusicInfos(paths, { concurrency })
    assert.deepEqual(result.map(item => item.id), paths)
    assert.equal(peak, expected)
    assert.notEqual(result[1], result.at(-1))
    assert.notEqual(result[1].meta, result.at(-1).meta)
  }
})

test('本地文件按修改时间和大小复用元数据，失败项隔离且可重试', async t => {
  const [a, b, bad, missing, thrown] = fixtures(t)
  fs.unlinkSync(missing)
  fs.writeFileSync(bad, 'invalid')
  const parse = music.createLocalMusicInfo
  const calls = []
  const error = new Error('读取失败')
  const log = t.mock.method(console, 'error', () => {})
  t.mock.method(music, 'createLocalMusicInfo', async file => {
    calls.push(file)
    if (file === thrown) throw error
    if (file === bad) return null
    return parse(file)
  })
  const input = [a, bad, missing, thrown, b]
  const first = await createLocalMusicInfos(input)
  assert.deepEqual(first.map(item => item.id), [a, b])
  assert.equal(log.mock.calls[0].arguments.at(-1), error)
  first[0].meta.filePath = 'changed'
  calls.length = 0
  const cached = await createLocalMusicInfos([a, b])
  assert.equal(cached[0].meta.filePath, a)
  assert.deepEqual(calls, [])
  await createLocalMusicInfos(input)
  assert.deepEqual(calls.sort(), [bad, thrown].sort())
  calls.length = 0
  fs.utimesSync(a, 100, 100)
  await createLocalMusicInfos([a, b])
  assert.deepEqual(calls, [a])
  fs.writeFileSync(a, wav(32000))
  fs.utimesSync(a, 100, 100)
  await createLocalMusicInfos([a, b])
  assert.deepEqual(calls, [a, a])
})

test('本地元数据缓存超过 2000 条时淘汰最久未访问的文件', async t => {
  t.after(clearLocalMusicInfoCache)
  const calls = []
  t.mock.method(require('@common/utils/nodejs'), 'getFileStats', async () => ({ size: 1, mtimeMs: 1 }))
  t.mock.method(music, 'createLocalMusicInfo', async file => {
    calls.push(file)
    return { id: file, meta: { filePath: file } }
  })
  const paths = Array.from({ length: 2000 }, (_, i) => String(i))
  await createLocalMusicInfos(paths, { concurrency: 1 })
  calls.length = 0
  await createLocalMusicInfos(['0', '2000', '0', '1'], { concurrency: 1 })
  assert.deepEqual(calls, ['2000', '1'])
})
