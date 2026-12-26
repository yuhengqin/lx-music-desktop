const test = require('node:test')
const assert = require('node:assert/strict')
const { AppEvent } = require('@renderer/event/appEvent')
const { effectScope, reactive } = require('vue')
const flush = () => new Promise(resolve => setImmediate(resolve))
const key = 'player.mediaDeviceId'
const stub = (name, exports) => { require.cache[require.resolve(name)] = { exports, loaded: true } }
const load = id => {
  delete require.cache[require.resolve(id)]
  return require(id)
}

function setup(t, supported = true) {
  const state = { contexts: 0, saved: [], alerts: [], pauses: 0, devices: ['default', 'usb', 'bt', 'aux'] }
  class Sink extends EventTarget {
    calls = []
    async setSinkId(id) {
      this.calls.push(id)
      await state.switch?.(id)
      this.sinkId = id
    }
  }
  class Audio extends Sink {
    constructor() {
      super()
      state.audio = this
    }

    sinkId = 'default'
    src = ''
    pauses = 0
    play() { this.paused = false }
    pause() { this.paused = true; this.pauses++ }
    load() {}
    removeAttribute() { this.src = '' }
  }
  const node = () => ({ connect() {}, disconnect() {} })
  class AudioContext extends Sink {
    constructor(options) {
      super()
      state.contexts++
      this.sinkId = options.sinkId
    }

    state = 'running'
    currentTime = 1
    destination = { channelCount: 2, maxChannelCount: 6 }
    createAnalyser = node
    createMediaElementSource = node
    createConvolver = node
    createDynamicsCompressor = node
    createPanner = () => ({ ...node(), positionX: {}, positionY: {}, positionZ: {} })
    createBiquadFilter = () => ({ ...node(), frequency: {}, Q: {}, gain: {} })
    createGain() {
      state.gain = {
        value: 1,
        events: [],
        cancelScheduledValues(time) { this.events.push(['cancel', time]) },
        setValueAtTime(value, time) { this.events.push(['start', value, time]) },
        linearRampToValueAtTime(value, time) { this.events.push(['end', value, time]) },
      }
      return { ...node(), gain: state.gain }
    }
  }
  if (!supported) AudioContext.prototype.setSinkId = undefined
  global.window = { Audio, AudioContext, lx: {}, app_event: new AppEvent(), i18n: { t: key => key } }
  const player = state.player = load('@renderer/plugins/player')
  player.createAudio()
  state.watch = async(id = 'usb', stop = true, effects) => {
    const scope = effectScope()
    const appSetting = state.settings = reactive({ [key]: id, 'player.isMediaDeviceRemovedStopPlay': stop, ...effects })
    stub('@common/utils/vueTools', { ...require('vue'), onBeforeUnmount() {} })
    stub('@renderer/core/player/action', { pause() { state.pauses++; player.setPause() } })
    stub('@renderer/plugins/Dialog', { dialog: async({ message }) => { state.alerts.push(message); await state.dialog } })
    stub('@renderer/store/setting', {
      appSetting,
      saveMediaDeviceId(id) {
        state.saved.push(id)
        appSetting[key] = id
      },
    })
    navigator.mediaDevices = {
      enumerateDevices: async() => {
        state.enumerations = (state.enumerations ?? 0) + 1
        return state.devices.map(deviceId => ({ kind: 'audiooutput', deviceId, label: deviceId }))
      },
      addEventListener(name, callback) { state.change = callback },
    }
    t.after(() => { scope.stop(); delete navigator.mediaDevices })
    scope.run(load('@renderer/core/useApp/usePlayer/useMediaDevice').default)
    if (effects) {
      stub('@renderer/store/player/state', { isPlay: { value: false } })
      scope.run(load('@renderer/core/useApp/usePlayer/useMaxOutputChannelCount').default)
      scope.run(load('@renderer/core/useApp/usePlayer/useSoundEffect').default)
      t.after(() => player.stopPanner())
    }
    await flush()
    state.saved.length = 0
  }
  return state
}

test('首次启用音效继承自选设备，切歌和切换输出均使用音频上下文', async t => {
  const s = setup(t)
  const p = s.player
  assert.equal(p.canAudioContextSetSinkId(), true)
  await p.setMediaDeviceId('usb')
  p.getBiquadFilter()
  const context = p.getAudioContext()
  assert.equal(context.sinkId, 'usb')
  await p.setMediaDeviceId('bt')
  await p.setResource('song', 1)
  await p.ensureAdvancedAudioOutput()
  assert.deepEqual(context.calls, ['bt', 'bt', 'bt'])
  assert.deepEqual(s.audio.calls, [])
  s.switch = () => { throw new Error('failed') }
  await assert.rejects(p.setMediaDeviceId('aux'), /failed/)
  assert.equal(p.getActiveMediaDeviceId(), 'bt')
  assert.equal(context.sinkId, 'bt')
  s.switch = null
  await p.setMediaDeviceId('default')
  assert.equal(context.sinkId, '')
})

test('不支持上下文输出选择时，拒绝会泄漏到默认设备的初始化和切换', async t => {
  const s = setup(t, false)
  const p = s.player
  assert.equal(p.canAudioContextSetSinkId(), false)
  await p.setMediaDeviceId('usb')
  assert.throws(p.getAudioContext, /AudioContext.setSinkId is not supported/)
  assert.equal(s.contexts, 0)
  assert.equal(s.audio.sinkId, 'usb')
  await p.setMediaDeviceId('default')
  p.getAudioContext()
  await assert.rejects(p.setMediaDeviceId('bt'), /AudioContext.setSinkId is not supported/)
})

async function failLateCorrection(s, advanced = false) {
  await s.watch('aux')
  const sink = advanced ? s.player.getAudioContext() : s.audio
  s.player.setPlay()
  const late = Promise.withResolvers()
  s.switch = id => id === 'bt' ? late.promise : undefined
  s.settings[key] = 'bt'
  await flush()
  s.settings[key] = 'usb'
  await flush()
  assert.equal(sink.sinkId, 'usb')
  s.switch = () => { throw new Error('USB disconnected') }
  late.resolve()
  await flush()
  assert.equal(sink.sinkId, 'bt')
  assert.equal(s.audio.paused, true)
  assert.equal(s.pauses, 1)
  assert.deepEqual(s.alerts, ['media_device__output_failed'])
  assert.deepEqual(s.saved, ['usb'])
  assert.equal(s.settings[key], 'usb')
  assert.equal(s.player.getOutputDeviceId(), 'usb')
  return sink
}

for (const advanced of [false, true]) {
  for (const fail of [false, true]) {
    test((advanced ? '音效链' : '媒体元素') + '重选 USB 时设备变动先完成枚举，蓝牙迟到后' + (fail ? '纠正失败则暂停提示' : '仍从 USB 播放'), async t => {
      const s = setup(t)
      await s.watch('usb')
      const sink = advanced ? s.player.getAudioContext() : s.audio
      s.player.setPlay()
      const bluetooth = Promise.withResolvers()
      s.switch = id => id === 'bt' ? bluetooth.promise : undefined
      s.settings[key] = 'bt'
      await flush()
      assert.equal(sink.calls.at(-1), 'bt')

      const devices = await navigator.mediaDevices.enumerateDevices()
      const manual = Promise.withResolvers()
      t.mock.method(navigator.mediaDevices, 'enumerateDevices', () => manual.promise, { times: 1 })
      s.settings[key] = 'usb'
      await flush()
      s.change()
      await flush()
      manual.resolve(devices)
      await flush()
      if (fail) s.switch = () => { throw new Error('USB disconnected') }
      bluetooth.resolve()
      await flush()

      if (!fail) assert.equal(sink.sinkId, 'usb')
      assert.equal(s.audio.paused, fail)
      assert.deepEqual(s.alerts, fail ? ['media_device__output_failed'] : [])
      assert.equal(s.settings[key], 'usb')
      assert.equal(s.player.getOutputDeviceId(), 'usb')
      assert.ok(!s.saved.includes('bt'))
    })
  }

  test((advanced ? '音效链' : '媒体元素') + '蓝牙迟到后无法纠正到 USB，立即暂停提示，重试需确认输出并尊重暂停', async t => {
    const s = setup(t)
    const sink = await failLateCorrection(s, advanced)
    const retry = Promise.withResolvers()
    s.switch = () => retry.promise
    s.player.setPlay()
    assert.equal(s.audio.paused, true)
    if (advanced) s.player.setPause(true)
    retry.resolve()
    await flush()
    assert.equal(sink.sinkId, 'usb')
    assert.equal(s.audio.paused, advanced)
  })
}

test('纠正失败后同名设备重新接入也会重试，成功后可继续播放', async t => {
  const s = setup(t)
  await failLateCorrection(s)
  s.switch = null
  s.change()
  await flush()
  assert.equal(s.audio.sinkId, 'usb')
  s.player.setPlay()
  assert.equal(s.audio.paused, false)
})

test('输出重试尚未起播时，系统媒体暂停阻止设备恢复后自动出声', async t => {
  const s = setup(t)
  const sink = await failLateCorrection(s, true)
  const handlers = {}
  global.Audio = class { async play() {} }
  navigator.mediaSession = { setActionHandler(name, fn) { handlers[name] = fn } }
  t.after(() => {
    delete global.Audio
    delete navigator.mediaSession
  })
  window.lxData = {}
  const state = load('@renderer/store/player/state')
  state.playMusicInfo.musicInfo = { id: 'track' }
  stub('@renderer/assets/medias/Silence02s.mp3', 'silence')
  stub('@renderer/store/player/playProgress', {})
  stub('@renderer/core/player', { ...require('@renderer/core/player/action'), play: s.player.setPlay })
  load('@renderer/core/useApp/usePlayer/useMediaSessionInfo').default()

  const retry = Promise.withResolvers()
  s.switch = () => retry.promise
  handlers.play()
  assert.equal(state.canPause.value, false)
  assert.equal(s.audio.paused, true)
  handlers.pause()
  retry.resolve()
  await flush()
  assert.equal(sink.sinkId, 'usb')
  assert.equal(s.audio.paused, true)
  handlers.play()
  assert.equal(s.audio.paused, false)
})

test('旧环境启动时先保留 USB，切换到默认设备成功后恢复暂缓的音效', async t => {
  const s = setup(t, false)
  const p = s.player
  const effects = {
    ...Object.fromEntries(p.freqs.map(freq => ['player.soundEffect.biquadFilter.hz' + freq, 0])),
    'player.soundEffect.biquadFilter.hz31': 3,
    'player.soundEffect.panner.enable': true,
    'player.soundEffect.panner.soundR': 5,
    'player.soundEffect.panner.speed': 5,
    'player.soundEffect.pitchShifter.playbackRate': 1.5,
    'player.soundEffect.convolution.fileName': 'bright-hall.wav',
    'player.isMaxOutputChannelCount': true,
  }
  await s.watch('usb', true, effects)
  await p.setResource('song', 1)
  window.app_event.emit('play')
  assert.equal(s.audio.sinkId, 'usb')
  assert.equal(s.audio.src, 'song')
  assert.equal(p.getAnalyser(), null)
  assert.equal(p.isPannerRunning(), false)
  assert.equal(s.contexts, 0)
  assert.equal(s.settings[key], 'usb')
  for (const [key, value] of Object.entries(effects)) assert.equal(s.settings[key], value)
  s.settings['player.soundEffect.biquadFilter.hz31'] = 5
  s.settings['player.soundEffect.convolution.mainGain'] = 15
  s.settings['player.soundEffect.convolution.fileName'] = ''
  s.settings['player.soundEffect.pitchShifter.playbackRate'] = 1
  const pending = Promise.withResolvers()
  s.switch = id => id === 'default' ? pending.promise : undefined
  s.settings[key] = 'default'
  await flush()
  assert.equal(s.contexts, 0)
  pending.resolve()
  await flush()
  assert.equal(s.audio.sinkId, 'default')
  assert.equal(s.contexts, 1)
  assert.equal(p.getAudioContext().destination.channelCount, 6)
  assert.equal(p.getBiquadFilter().get('hz31').gain.value, 5)
  assert.equal(p.isPannerRunning(), true)
  assert.deepEqual(s.alerts, [])
})

test('手动选择失败恢复有效设备，不保存默认设备，原设备不可用则暂停', async t => {
  const s = setup(t)
  await s.watch()
  s.switch = id => { if (id === 'bt') throw new Error('failed') }
  s.settings[key] = 'bt'
  await flush()
  assert.equal(s.settings[key], 'usb')
  assert.equal(s.audio.sinkId, 'usb')
  assert.deepEqual(s.saved, [])
  assert.deepEqual(s.alerts, ['media_device__output_failed'])
  assert.equal(s.pauses, 0)
  s.devices = ['default', 'bt']
  s.settings[key] = 'bt'
  await flush()
  assert.equal(s.pauses, 1)
  assert.deepEqual(s.saved, [])
})

test('启动时缺少已选设备，保留设置并暂停提示', async t => {
  const s = setup(t)
  await s.watch('missing')
  assert.equal(s.settings[key], 'missing')
  assert.deepEqual(s.audio.calls, [])
  assert.equal(s.pauses, 1)
  assert.deepEqual(s.alerts, ['media_device__output_failed'])
})

test('切歌继承失败时阻止加载并暂停，同一弹窗期间不重复提示', async t => {
  const s = setup(t)
  await s.watch()
  const context = s.player.getAudioContext()
  const pending = Promise.withResolvers()
  s.dialog = pending.promise
  s.switch = () => { throw new Error('removed') }
  for (const attempt of [1, 2]) {
    await assert.rejects(s.player.setResource('song', attempt), /removed/)
    assert.equal(s.audio.src, '')
  }
  pending.resolve()
  assert.equal(s.settings[key], 'usb')
  assert.deepEqual(context.calls, ['usb', 'usb'])
  assert.deepEqual(s.saved, [])
  assert.equal(s.pauses, 2)
  assert.deepEqual(s.alerts, ['media_device__output_failed'])
})

for (const stop of [true, false]) {
  test('设备移除时' + (stop ? '立即暂停并保留原选择' : '按偏好允许切换到可用设备'), async t => {
    const s = setup(t)
    await s.watch('usb', stop)
    const context = s.player.getAudioContext()
    s.player.setPlay()
    s.devices = ['default', 'bt']
    s.change()
    await flush()
    assert.equal(s.audio.paused, stop)
    assert.equal(Boolean(window.lx.isPlayedStop), stop)
    assert.equal(s.settings[key], stop ? 'usb' : 'default')
    assert.equal(context.sinkId, stop ? 'usb' : '')
    assert.deepEqual(s.saved, stop ? [] : ['default'])
    assert.ok(!s.gain.events.some(([name, value]) => name === 'end' && value === 0))
  })
}

test('上下文切换与切歌并发，旧请求成功或失败都不能覆盖最新输出', async t => {
  const s = setup(t)
  await s.watch()
  const context = s.player.getAudioContext()
  for (const next of ['aux', 'usb']) {
    const pending = Promise.withResolvers()
    s.switch = id => id === 'bt' ? pending.promise : undefined
    s.settings[key] = 'bt'
    await flush()
    const loading = s.player.setResource('song', 1)
    s.settings[key] = next
    await flush()
    if (next === 'aux') pending.resolve()
    else pending.reject(new Error('stale'))
    await loading
    await flush()
    assert.equal(s.audio.src, 'song')
    assert.equal(context.sinkId, next)
    assert.equal(s.player.getActiveMediaDeviceId(), next)
    assert.equal(s.settings[key], next)
    assert.deepEqual(s.saved.splice(0), [next])
    assert.deepEqual(s.alerts, [])
  }
})

test('普通播放不创建上下文，软暂停渐变 20ms，恢复、立即暂停和停止取消旧计时', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup(t)
  const p = s.player
  await p.setResource('song', 1)
  p.setPlay()
  p.setPause()
  assert.equal(s.audio.pauses, 1)
  assert.equal(s.contexts, 0)
  const context = p.getAudioContext()
  assert.equal(context.sinkId, '')
  p.setPlay()
  p.setPause()
  assert.deepEqual(s.gain.events.slice(-2), [['start', 1, 1], ['end', 0, 1.02]])
  t.mock.timers.tick(19)
  assert.equal(s.audio.pauses, 1)
  t.mock.timers.tick(1)
  assert.equal(s.audio.pauses, 2)
  p.setPlay()
  p.setPause()
  s.gain.value = 0.4
  p.setPlay()
  assert.deepEqual(s.gain.events.slice(-2), [['start', 0.4, 1], ['end', 1, 1.02]])
  t.mock.timers.tick(20)
  assert.equal(s.audio.pauses, 2)
  for (const stop of [() => p.setPause(true), p.setStop]) {
    p.setPlay()
    p.setPause()
    const count = s.audio.pauses
    stop()
    assert.equal(s.audio.pauses, count + 1)
    assert.equal(s.gain.value, 1)
    t.mock.timers.tick(20)
    assert.equal(s.audio.pauses, count + 1)
  }
})

test('默认设备先浏览不枚举也不监听，首曲沿用已有输出，后续切歌不重复枚举', async t => {
  const s = setup(t)
  await s.watch('default', false)
  assert.equal(s.change, undefined)
  assert.equal(s.enumerations, undefined)
  await s.player.setResource('song', 1)
  assert.equal(s.audio.sinkId, 'default')
  const count = s.audio.calls.length
  let recorded = 0
  window.app_event.on('playbackStarted', () => { recorded++ })
  window.app_event.playbackStarted({})
  assert.equal(recorded, 1)
  await flush()
  assert.equal(typeof s.change, 'function')
  assert.equal(s.audio.calls.length, count)
  window.app_event.emit('playbackStarted')
  await flush()
  assert.equal(s.enumerations, 1)
})

test('首播前启用拔出暂停立即监听，默认设备丢失时暂停', async t => {
  const s = setup(t)
  await s.watch('default', false)
  s.settings['player.isMediaDeviceRemovedStopPlay'] = true
  await flush()
  assert.equal(s.enumerations, 1)
  s.devices = ['usb']
  s.change()
  await flush()
  assert.equal(s.pauses, 1)
})

test('首播前手动选择输出失败可回到系统默认设备', async t => {
  const s = setup(t)
  await s.watch('default', false)
  s.settings[key] = 'missing'
  await flush()
  assert.equal(s.settings[key], 'default')
  assert.equal(s.audio.sinkId, 'default')
  assert.equal(typeof s.change, 'function')
  assert.deepEqual(s.alerts, ['media_device__output_failed'])
  window.app_event.emit('playbackStarted')
  await flush()
  assert.equal(s.enumerations, 1)
})
