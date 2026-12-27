import { ref } from 'vue'

// 采集器按操作挂载。正式选曲前（含预载）还没有播放器尝试号，以 0 表示。
type PlayMark =
  | 'playStart' | 'addListStart' | 'addListDone' | 'prepareStart' | 'prepareHit' | 'prepareMiss' | 'prepareError'
  | 'locateStart' | 'locateDone' | 'selectionDone' | 'urlStart' | 'urlSourceToggle' | 'urlDone' | 'setResource'
  | 'loadstart' | 'canplay' | 'waiting' | 'playbackStarted' | 'clockAdvance' | 'ended' | 'mediaError'
  | 'preloadStart' | 'preloadState' | 'preloadActivate' | 'preloadInvalidated' | 'preloadMiss' | 'outcome'
export type PreloadMiss = 'not_triggered' | 'queued' | 'expiring' | 'device_changed' | 'candidate_changed' | 'media_failed'
type PlayState =
  | 'online' | 'single' | 'playlist' | 'manual' | 'natural' | 'prepared' | 'direct' | 'refresh'
  | 'fetching' | 'buffering' | 'ready' | 'none' | 'standby' | 'device' | 'media' | 'released' | 'play-rejected'
  | 'success' | 'cancelled' | 'failed' | 'timeout' | PreloadMiss
declare global {
  interface Window {
    __lxPlayTrace?: {
      opId: number
      record: (mark: { opId: number, attempt: number, at: number, name: PlayMark, state?: PlayState }) => void
    }
  }
}

export const tracePlay = (name: PlayMark, attempt = 0, state?: PlayState, trace = window.__lxPlayTrace) => {
  if (!trace || trace !== window.__lxPlayTrace) return
  try {
    trace.record({ opId: trace.opId, attempt, at: performance.now(), name, state })
  } catch {
    // 诊断失败不能影响选曲、缓存或媒体事件。
  }
  return trace
}

interface HTMLAudioElementChrome extends HTMLAudioElement {
  setSinkId: (id: string) => Promise<void>
}
let audio: HTMLAudioElementChrome | null = null
let audioContext: AudioContext
let standbyAudio: HTMLAudioElementChrome | null = null
let standbySrc = ''
let standbyDeviceId = ''
let standbyReady = false
let standbyCleanup: (() => void) | null = null
const mediaInputs = new WeakMap<HTMLAudioElementChrome, { source: MediaElementAudioSourceNode, gain: GainNode }>()
let analyser: AnalyserNode
// https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext
// https://benzleung.gitbooks.io/web-audio-api-mini-guide/content/chapter5-1.html
export const freqs = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const
type Freqs = (typeof freqs)[number]
let biquads: Map<`hz${Freqs}`, BiquadFilterNode>
export const freqsPreset = [
  { name: 'pop', hz31: 6, hz62: 5, hz125: -3, hz250: -2, hz500: 5, hz1000: 4, hz2000: -4, hz4000: -3, hz8000: 6, hz16000: 4 },
  { name: 'dance', hz31: 4, hz62: 3, hz125: -4, hz250: -6, hz500: 0, hz1000: 0, hz2000: 3, hz4000: 4, hz8000: 4, hz16000: 5 },
  { name: 'rock', hz31: 7, hz62: 6, hz125: 2, hz250: 1, hz500: -3, hz1000: -4, hz2000: 2, hz4000: 1, hz8000: 4, hz16000: 5 },
  { name: 'classical', hz31: 6, hz62: 7, hz125: 1, hz250: 2, hz500: -1, hz1000: 1, hz2000: -4, hz4000: -6, hz8000: -7, hz16000: -8 },
  { name: 'vocal', hz31: -5, hz62: -6, hz125: -4, hz250: -3, hz500: 3, hz1000: 4, hz2000: 5, hz4000: 4, hz8000: -3, hz16000: -3 },
  { name: 'slow', hz31: 5, hz62: 4, hz125: 2, hz250: 0, hz500: -2, hz1000: 0, hz2000: 3, hz4000: 6, hz8000: 7, hz16000: 8 },
  { name: 'electronic', hz31: 6, hz62: 5, hz125: 0, hz250: -5, hz500: -4, hz1000: 0, hz2000: 6, hz4000: 8, hz8000: 8, hz16000: 7 },
  { name: 'subwoofer', hz31: 8, hz62: 7, hz125: 5, hz250: 4, hz500: 0, hz1000: 0, hz2000: 0, hz4000: 0, hz8000: 0, hz16000: 0 },
  { name: 'soft', hz31: -5, hz62: -5, hz125: -4, hz250: -4, hz500: 3, hz1000: 2, hz2000: 4, hz4000: 4, hz8000: 0, hz16000: 0 },
] as const
export const convolutions = [
  { name: 'telephone', mainGain: 0.0, sendGain: 3.0, source: 'filter-telephone.wav' }, // 电话
  { name: 's2_r4_bd', mainGain: 1.8, sendGain: 0.9, source: 's2_r4_bd.wav' }, // 教堂
  { name: 'bright_hall', mainGain: 0.8, sendGain: 2.4, source: 'bright-hall.wav' },
  { name: 'cinema_diningroom', mainGain: 0.6, sendGain: 2.3, source: 'cinema-diningroom.wav' },
  { name: 'dining_living_true_stereo', mainGain: 0.6, sendGain: 1.8, source: 'dining-living-true-stereo.wav' },
  { name: 'living_bedroom_leveled', mainGain: 0.6, sendGain: 2.1, source: 'living-bedroom-leveled.wav' },
  { name: 'spreader50_65ms', mainGain: 1, sendGain: 2.5, source: 'spreader50-65ms.wav' },
  // { name: 'spreader25_125ms', mainGain: 1, sendGain: 2.5, source: 'spreader25-125ms.wav' },
  // { name: 'backslap', mainGain: 1.8, sendGain: 0.8, source: 'backslap1.wav' },
  { name: 's3_r1_bd', mainGain: 1.8, sendGain: 0.8, source: 's3_r1_bd.wav' },
  { name: 'matrix_1', mainGain: 1.5, sendGain: 0.9, source: 'matrix-reverb1.wav' },
  { name: 'matrix_2', mainGain: 1.3, sendGain: 1, source: 'matrix-reverb2.wav' },
  { name: 'cardiod_35_10_spread', mainGain: 1.8, sendGain: 0.6, source: 'cardiod-35-10-spread.wav' },
  { name: 'tim_omni_35_10_magnetic', mainGain: 1, sendGain: 0.2, source: 'tim-omni-35-10-magnetic.wav' },
  // { name: 'spatialized', mainGain: 1.8, sendGain: 0.8, source: 'spatialized8.wav' },
  // { name: 'zing_long_stereo', mainGain: 0.8, sendGain: 1.8, source: 'zing-long-stereo.wav' },
  { name: 'feedback_spring', mainGain: 1.8, sendGain: 0.8, source: 'feedback-spring.wav' },
  // { name: 'tim_omni_rear_blend', mainGain: 1.8, sendGain: 0.8, source: 'tim-omni-rear-blend.wav' },
] as const
// 半音
// export const semitones = [-1.5, -1, -0.5, 0.5, 1, 1.5, 2, 2.5, 3, 3.5] as const

let convolver: ConvolverNode
let convolverSourceGainNode: GainNode
let convolverOutputGainNode: GainNode
let convolverDynamicsCompressor: DynamicsCompressorNode
let gainNode: GainNode
let panner: PannerNode
let pitchShifterNode: AudioWorkletNode
let pitchShifterNodePitchFactor: AudioParam
let pitchShifterNodeLoadStatus: 'none' | 'loading' | 'unconnect' | 'connected' = 'none'
let pitchShifterNodeTempValue = 1
let defaultChannelCount = 2
export const soundR = 0.5


const newAudio = () => {
  const element = new window.Audio() as HTMLAudioElementChrome
  element.controls = false
  element.autoplay = true
  element.preload = 'auto'
  element.crossOrigin = 'anonymous'

  // https://developer.chrome.com/blog/autoplay
  element.addEventListener('playing', () => {
    if (element === audio && audioContext?.state == 'suspended') {
      void audioContext.resume().catch((err) => {
        console.error('Resume audio context failed:', err)
        throw err
      })
    }
  })
  return element
}

export const createAudio = () => {
  audio ??= newAudio()
}

const initAnalyser = () => {
  analyser = audioContext.createAnalyser()
  analyser.fftSize = 256
}

const initBiquadFilter = () => {
  biquads = new Map()
  let i

  for (const item of freqs) {
    const filter = audioContext.createBiquadFilter()
    biquads.set(`hz${item}`, filter)
    filter.type = 'peaking'
    filter.frequency.value = item
    filter.Q.value = 1.4
    filter.gain.value = 0
  }

  for (i = 1; i < freqs.length; i++) {
    (biquads.get(`hz${freqs[i - 1]}`)!).connect(biquads.get(`hz${freqs[i]}`)!)
  }
}

const initConvolver = () => {
  convolverSourceGainNode = audioContext.createGain()
  convolverOutputGainNode = audioContext.createGain()
  convolverDynamicsCompressor = audioContext.createDynamicsCompressor()
  convolver = audioContext.createConvolver()
  convolver.connect(convolverOutputGainNode)
  convolverSourceGainNode.connect(convolverDynamicsCompressor)
  convolverOutputGainNode.connect(convolverDynamicsCompressor)
}

const initPanner = () => {
  panner = audioContext.createPanner()
}

const initGain = () => {
  gainNode = audioContext.createGain()
}

const getOrCreateMediaInput = (element: HTMLAudioElementChrome) => {
  const existing = mediaInputs.get(element)
  if (existing) return existing
  const source = audioContext.createMediaElementSource(element)
  const gain = audioContext.createGain()
  gain.gain.value = element === audio ? 1 : 0
  source.connect(gain)
  gain.connect(analyser)
  const input = { source, gain }
  mediaInputs.set(element, input)
  return input
}

const disconnectMediaInput = (element: HTMLAudioElementChrome) => {
  const input = mediaInputs.get(element)
  if (!input) return
  input.gain.gain.value = 0
  input.source.disconnect()
  input.gain.disconnect()
}

const initAdvancedAudioFeatures = () => {
  if (audioContext) return
  if (!audio) throw new Error('audio not defined')
  if (!canUseAdvancedAudio()) throw new Error('AudioContext.setSinkId is not supported')
  const options: AudioContextOptions & { sinkId?: string } = { latencyHint: 'playback' }
  if (canAudioContextSetSinkId()) options.sinkId = normalizeContextSinkId(outputDevice.id)
  audioContext = new window.AudioContext(options)
  defaultChannelCount = audioContext.destination.channelCount

  initAnalyser()
  initBiquadFilter()
  initConvolver()
  initPanner()
  getOrCreateMediaInput(audio)
  if (standbyAudio) getOrCreateMediaInput(standbyAudio)
  initGain()
  analyser.connect(biquads.get(`hz${freqs[0]}`)!)
  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.connect(convolverSourceGainNode)
  lastBiquadFilter.connect(convolver)
  convolverDynamicsCompressor.connect(panner)
  panner.connect(gainNode)
  gainNode.connect(audioContext.destination)

  // 音频输出设备改变时刷新 audio node 连接
  window.app_event.on('playerDeviceChanged', handleMediaListChange)
}

const handleMediaListChange = () => {
  if (!audio) return
  const { source, gain } = getOrCreateMediaInput(audio)
  source.disconnect()
  source.connect(gain)
}

export const getAudioContext = () => {
  initAdvancedAudioFeatures()
  return audioContext
}

let unsubMediaListChangeEvent: (() => void) | null = null
export const setMaxOutputChannelCount = (enable: boolean) => {
  if (enable) {
    initAdvancedAudioFeatures()
    audioContext.destination.channelCountMode = 'max'
    audioContext.destination.channelCount = audioContext.destination.maxChannelCount
    // navigator.mediaDevices.addEventListener('devicechange', handleMediaListChange)
    if (!unsubMediaListChangeEvent) {
      let handleMediaListChange = () => {
        setMaxOutputChannelCount(true)
      }
      window.app_event.on('playerDeviceChanged', handleMediaListChange)
      unsubMediaListChangeEvent = () => {
        window.app_event.off('playerDeviceChanged', handleMediaListChange)
        unsubMediaListChangeEvent = null
      }
    }
  } else {
    unsubMediaListChangeEvent?.()
    if (audioContext && audioContext.destination.channelCountMode != 'explicit') {
      audioContext.destination.channelCount = defaultChannelCount
      // audioContext.destination.channelInterpretation
      audioContext.destination.channelCountMode = 'explicit'
    }
  }
}

export const getAnalyser = (): AnalyserNode | null => {
  if (!canUseAdvancedAudio()) return null
  initAdvancedAudioFeatures()
  return analyser
}

export const getBiquadFilter = () => {
  initAdvancedAudioFeatures()
  return biquads
}

// let isConvolverConnected = false
export const setConvolver = (buffer: AudioBuffer | null, mainGain: number, sendGain: number) => {
  initAdvancedAudioFeatures()
  convolver.buffer = buffer
  // console.log(mainGain, sendGain)
  if (buffer) {
    convolverSourceGainNode.gain.value = mainGain
    convolverOutputGainNode.gain.value = sendGain
  } else {
    convolverSourceGainNode.gain.value = 1
    convolverOutputGainNode.gain.value = 0
  }
}

export const setConvolverMainGain = (gain: number) => {
  if (convolverSourceGainNode.gain.value == gain) return
  // console.log(gain)
  convolverSourceGainNode.gain.value = gain
}

export const setConvolverSendGain = (gain: number) => {
  if (convolverOutputGainNode.gain.value == gain) return
  // console.log(gain)
  convolverOutputGainNode.gain.value = gain
}

let pannerInfo = {
  x: 0,
  y: 0,
  z: 0,
  soundR: 0.5,
  rad: 0,
  speed: 1,
  intv: null as NodeJS.Timeout | null,
}
const setPannerXYZ = (nx: number, ny: number, nz: number) => {
  pannerInfo.x = nx
  pannerInfo.y = ny
  pannerInfo.z = nz
  // console.log(pannerInfo)
  panner.positionX.value = nx * pannerInfo.soundR
  panner.positionY.value = ny * pannerInfo.soundR
  panner.positionZ.value = nz * pannerInfo.soundR
}
export const setPannerSoundR = (r: number) => {
  pannerInfo.soundR = r
}

export const setPannerSpeed = (speed: number) => {
  pannerInfo.speed = speed
  if (pannerInfo.intv != null) startPanner()
}
export const isPannerRunning = () => pannerInfo.intv != null

export const stopPanner = () => {
  if (pannerInfo.intv != null) {
    clearInterval(pannerInfo.intv)
    pannerInfo.intv = null
    pannerInfo.rad = 0
  }
  if (panner) {
    panner.positionX.value = 0
    panner.positionY.value = 0
    panner.positionZ.value = 0
  }
}

export const startPanner = () => {
  if (isPannerRunning()) stopPanner()
  initAdvancedAudioFeatures()
  pannerInfo.intv = setInterval(() => {
    pannerInfo.rad += 1
    if (pannerInfo.rad > 360) pannerInfo.rad -= 360
    setPannerXYZ(Math.sin(pannerInfo.rad * Math.PI / 180), Math.cos(pannerInfo.rad * Math.PI / 180), Math.cos(pannerInfo.rad * Math.PI / 180))
  }, pannerInfo.speed * 10)
}

let isConnected = true
const connectNode = () => {
  if (isConnected) return
  console.log('connect Node')
  analyser?.connect(biquads.get(`hz${freqs[0]}`)!)
  isConnected = true
  if (pitchShifterNodeTempValue == 1 && pitchShifterNodeLoadStatus == 'connected') {
    disconnectPitchShifterNode()
  }
}
const disconnectNode = () => {
  if (!isConnected) return
  console.log('disconnect Node')
  analyser?.disconnect()
  isConnected = false
  if (pitchShifterNodeTempValue == 1 && pitchShifterNodeLoadStatus == 'connected') {
    disconnectPitchShifterNode()
  }
}
const connectPitchShifterNode = () => {
  console.log('connect Pitch Shifter Node')
  audio!.addEventListener('playing', connectNode)
  audio!.addEventListener('pause', disconnectNode)
  audio!.addEventListener('waiting', disconnectNode)
  audio!.addEventListener('emptied', disconnectNode)
  if (audio!.paused) disconnectNode()

  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.disconnect()
  lastBiquadFilter.connect(pitchShifterNode)

  pitchShifterNode.connect(convolver)
  pitchShifterNode.connect(convolverSourceGainNode)
  // convolverDynamicsCompressor.disconnect(panner)
  // convolverDynamicsCompressor.connect(pitchShifterNode)
  // pitchShifterNode.connect(panner)
  pitchShifterNodeLoadStatus = 'connected'
  pitchShifterNodePitchFactor.value = pitchShifterNodeTempValue
}
const disconnectPitchShifterNode = () => {
  console.log('disconnect Pitch Shifter Node')
  const lastBiquadFilter = (biquads.get(`hz${freqs.at(-1)!}`)!)
  lastBiquadFilter.disconnect()
  lastBiquadFilter.connect(convolver)
  lastBiquadFilter.connect(convolverSourceGainNode)
  pitchShifterNodeLoadStatus = 'unconnect'

  audio!.removeEventListener('playing', connectNode)
  audio!.removeEventListener('pause', disconnectNode)
  audio!.removeEventListener('waiting', disconnectNode)
  audio!.removeEventListener('emptied', disconnectNode)
  connectNode()
}
const loadPitchShifterNode = () => {
  pitchShifterNodeLoadStatus = 'loading'
  initAdvancedAudioFeatures()
  // source -> analyser -> biquadFilter -> audioWorklet(pitch shifter) -> [(convolver & convolverSource)->convolverDynamicsCompressor] -> panner -> gain
  void audioContext.audioWorklet.addModule(new URL(
    /* webpackChunkName: 'pitch_shifter.audioWorklet' */
    './pitch-shifter/phase-vocoder.js',
    import.meta.url,
  )).then(() => {
    console.log('pitch shifter audio worklet loaded')
    // https://github.com/olvb/phaze/issues/26#issuecomment-1574629971
    pitchShifterNode = new AudioWorkletNode(audioContext, 'phase-vocoder-processor', { outputChannelCount: [2] })
    let pitchFactorParam = pitchShifterNode.parameters.get('pitchFactor')
    if (!pitchFactorParam) return
    pitchShifterNodePitchFactor = pitchFactorParam
    pitchShifterNodeLoadStatus = 'unconnect'
    if (pitchShifterNodeTempValue == 1) return

    connectPitchShifterNode()
  })
}

export const setPitchShifter = (val: number) => {
  // console.log('setPitchShifter', val)
  pitchShifterNodeTempValue = val
  switch (pitchShifterNodeLoadStatus) {
    case 'loading':
      break
    case 'none':
      loadPitchShifterNode()
      break
    case 'connected':
      // a: 1 = 半音
      // value = 2 ** (a / 12)
      pitchShifterNodePitchFactor.value = val
      break
    case 'unconnect':
      connectPitchShifterNode()
      break
  }
}

export const hasInitedAdvancedAudioFeatures = (): boolean => audioContext != null

// 每次设置资源都使用独立的元素。旧元素排队中的 DOM 事件不能借用新资源的编号。
export let activeResourceAttemptId: number | null = null
const listeners = new Map<string, Set<(attempt: number) => void>>()
let outputDevice: { id: string, applied?: Promise<void> } = { id: '' }
let outputNeedsRepair = false
let lastValidDeviceId = ''
// 设备变化可能抢在手动重选前完成枚举，正在切换的目标和已确认的输出都要匹配。
export const needsOutputRepair = (id?: string) => outputNeedsRepair || (id != null && (outputDevice.id !== id || lastValidDeviceId !== id))
export const getActiveMediaDeviceId = (): string => lastValidDeviceId || 'default'
export const canAudioContextSetSinkId = (): boolean => typeof (window.AudioContext?.prototype as { setSinkId?: unknown } | undefined)?.setSinkId === 'function'
const normalizeContextSinkId = (id: string) => id === 'default' ? '' : id
// 旧环境创建音效链后只能从默认设备出声，切回默认设备成功前暂缓恢复音效。
const legacyCustomOutput = ref(false)
export const canUseAdvancedAudio = () => !legacyCustomOutput.value
const selectOutput = (id: string) => {
  outputDevice = { id }
  if (normalizeContextSinkId(id) && !canAudioContextSetSinkId()) legacyCustomOutput.value = true
}

let onOutputFailure: (() => void) | undefined
export const initMediaDevice = (id: string, onFailure: () => void) => {
  // 枚举完成前，音效初始化和第一首歌也必须使用已保存的设备。
  selectOutput(id)
  onOutputFailure = onFailure
  return () => { onOutputFailure = undefined }
}

type SinkContext = AudioContext & { sinkId: string, setSinkId: (id: string) => Promise<void> }
const applyOutputDevice = async(element: HTMLAudioElementChrome, isCurrentResource?: () => boolean, repairing = false): Promise<void> => {
  const target = outputDevice
  const context = audioContext && canAudioContextSetSinkId() ? audioContext as SinkContext : null
  const sink = context ?? element
  const id = context ? normalizeContextSinkId(target.id) : target.id
  // 仅新媒体元素继承设备时重试一次。
  const request = target.applied = sink.setSinkId(id).catch(async(err) => {
    if (context !== null || target !== outputDevice || !isCurrentResource?.()) throw err
    await sink.setSinkId(id)
  })
  try {
    await request
  } catch (err) {
    if (target === outputDevice && target.applied !== request) return target.applied
    if (target === outputDevice) {
      if (repairing) {
        // 发起纠正的是过期选择，它的调用方会忽略错误。这里失败的是当前输出端。
        if (context !== null || element === audio) {
          outputNeedsRepair = true
          onOutputFailure?.()
        }
      } else if (!isCurrentResource && lastValidDeviceId) {
        selectOutput(lastValidDeviceId)
        if (!normalizeContextSinkId(lastValidDeviceId)) legacyCustomOutput.value = false
      }
      throw err
    }
  }
  if (target === outputDevice && target.applied !== request) return target.applied
  if (target === outputDevice) {
    lastValidDeviceId = target.id
    outputNeedsRepair = false
    if (!normalizeContextSinkId(target.id)) legacyCustomOutput.value = false
    return
  }
  // 旧请求可能在新选择之后改变同一输出端，等待最新请求后纠正实际设备。
  let latest = target
  while (latest !== outputDevice) {
    if (!context && element !== audio) return
    latest = outputDevice
    try {
      await latest.applied
    } catch (err) {
      if (latest === outputDevice) throw err
    }
  }
  const expected = context ? normalizeContextSinkId(latest.id) : latest.id
  if (audio && (context !== null || element === audio) && sink.sinkId !== expected) await applyOutputDevice(audio, undefined, true)
}

export const ensureAdvancedAudioOutput = async(): Promise<void> => {
  if (audio && audioContext && canAudioContextSetSinkId()) await applyOutputDevice(audio, () => true)
}

export const getOutputDeviceId = () => normalizeContextSinkId(outputDevice.id)

const unload = (element: HTMLAudioElementChrome) => {
  element.pause()
  element.removeAttribute('src')
  element.load()
}

const clearStandby = () => {
  standbyAudio = null
  standbySrc = standbyDeviceId = ''
  standbyReady = false
  standbyCleanup?.()
  standbyCleanup = null
}

export const releaseStandbyResource = (reason: 'released' | 'device' | 'media' = 'released') => {
  const element = standbyAudio
  if (element) tracePlay('preloadInvalidated', 0, reason)
  clearStandby()
  if (!element) return
  disconnectMediaInput(element)
  unload(element)
}

type StandbyStatus = 'ready' | 'failed' | 'cancelled'
export const prepareStandbyResource = async(src: string, signal: AbortSignal, expiresAt: number | null = null): Promise<{ status: StandbyStatus, deviceId: string }> => {
  releaseStandbyResource()
  if (signal.aborted) return { status: 'cancelled', deviceId: '' }
  const element = standbyAudio = newAudio()
  const trace = tracePlay('preloadState', 0, 'buffering')
  element.autoplay = false
  element.muted = true
  element.volume = 0
  standbySrc = src
  const deviceId = standbyDeviceId = getOutputDeviceId()

  return new Promise(resolve => {
    const finish = (status: StandbyStatus) => {
      if (trace && status === 'ready') {
        tracePlay('canplay', 0, 'standby', trace)
        tracePlay('preloadState', 0, 'ready', trace)
      }
      element.removeEventListener('canplay', ready)
      element.removeEventListener('error', fail)
      signal.removeEventListener('abort', cancel)
      standbyCleanup = null
      standbyReady = status === 'ready'
      if (!standbyReady && element === standbyAudio) releaseStandbyResource(status === 'failed' ? 'media' : 'released')
      resolve({ status, deviceId })
    }
    const ready = () => { finish('ready') }
    const cancel = () => { finish('cancelled') }
    const fail = () => {
      if (element === standbyAudio) finish('failed')
    }
    standbyCleanup = cancel
    signal.addEventListener('abort', cancel, { once: true })
    element.addEventListener('canplay', ready)
    element.addEventListener('error', fail)
    const load = async() => {
      if (audioContext) getOrCreateMediaInput(element)
      else if (deviceId) await element.setSinkId(deviceId)
      if (element === standbyAudio && !signal.aborted) {
        if (expiresAt != null && expiresAt <= Date.now()) {
          finish('cancelled')
          return
        }
        if (trace) {
          tracePlay('setResource', 0, 'standby', trace)
          element.addEventListener('loadstart', () => { tracePlay('loadstart', 0, 'standby', trace) }, { once: true })
        }
        element.src = src
      }
    }
    void load().catch(fail)
  })
}

const replaceAudio = (previous: HTMLAudioElementChrome, element: HTMLAudioElementChrome, attempt: number) => {
  const rate = previous.playbackRate
  disconnectMediaInput(previous)
  setStop()
  audio = element
  element.volume = previous.volume
  element.muted = previous.muted
  element.loop = previous.loop
  element.defaultPlaybackRate = previous.defaultPlaybackRate
  element.playbackRate = rate
  element.preservesPitch = previous.preservesPitch
  if (audioContext) getOrCreateMediaInput(element).gain.gain.value = 1
  if (pitchShifterNodeLoadStatus === 'connected') {
    element.addEventListener('playing', connectNode)
    for (const name of ['pause', 'waiting', 'emptied']) element.addEventListener(name, disconnectNode)
  }
  activeResourceAttemptId = attempt
  for (const [name, callbacks] of listeners) {
    element.addEventListener(name, () => {
      if (attempt !== activeResourceAttemptId || element !== audio) return
      for (const callback of callbacks) callback(attempt)
    })
  }
}

export const activateStandbyResource = async(src: string, attempt: number, isCurrent: () => boolean, allowLoading = false, onMiss?: (reason: PreloadMiss) => void): Promise<boolean> => {
  if (!isCurrent()) return false
  if (!audio || !standbyAudio || standbySrc !== src) {
    onMiss?.('media_failed')
    return false
  }
  const element = standbyAudio
  if (outputNeedsRepair || standbyDeviceId !== getOutputDeviceId() || element.error != null ||
    (audioContext && normalizeContextSinkId((audioContext as SinkContext).sinkId ?? '') !== standbyDeviceId)) {
    onMiss?.(element.error != null ? 'media_failed' : 'device_changed')
    releaseStandbyResource(element.error != null ? 'media' : 'device')
    return false
  }
  if (!standbyReady && !(allowLoading && element.src)) {
    // 设置输出期间还没有 src，立即撤销，避免异步完成后才装载过期地址。
    releaseStandbyResource()
    onMiss?.('queued')
    return false
  }
  if (!audioContext && normalizeContextSinkId(element.sinkId ?? '') !== standbyDeviceId) {
    onMiss?.('device_changed')
    releaseStandbyResource('device')
    return false
  }
  const loaded = standbyReady || element.readyState >= 2
  const trace = tracePlay('preloadActivate', attempt, loaded ? 'ready' : 'buffering')
  clearStandby()
  replaceAudio(audio, element, attempt)
  if (element.currentTime !== 0) element.currentTime = 0
  // 已缓冲的资源补报时长，仍在加载时从正式接管开始计时。
  for (const callback of listeners.get(loaded ? 'loadeddata' : 'loadstart') ?? []) callback(attempt)
  if (!isCurrent() || element !== audio || activeResourceAttemptId !== attempt) return false
  try {
    await element.play()
    return true
  } catch {
    onMiss?.('media_failed')
    if (trace) tracePlay('preloadInvalidated', attempt, 'play-rejected', trace)
    return false
  }
}

export const setResource = async(src: string, attempt: number, isCurrent: () => boolean = () => true, expiresAt: number | null = null) => {
  if (!audio) return
  const element = newAudio()
  replaceAudio(audio, element, attempt)
  const valid = () => attempt === activeResourceAttemptId && element === audio && isCurrent()
  if (outputNeedsRepair || (outputDevice.id && outputDevice.id !== 'default')) {
    try {
      await applyOutputDevice(element, valid)
    } catch (err) {
      if (!valid()) return
      activeResourceAttemptId = null
      onOutputFailure?.()
      throw err
    }
  }
  if (valid()) {
    // 输出设备绑定可能跨过地址有效期。交给本次播放的有限刷新逻辑处理。
    if (expiresAt != null && expiresAt <= Date.now()) return 'expired' as const
    tracePlay('setResource', attempt, 'direct')
    element.src = src
  }
}

const ANTI_POP_RAMP_SECONDS = 0.02
let pauseRampTimer: ReturnType<typeof setTimeout> | undefined
let rampGeneration = 0

const cancelPauseRamp = () => {
  rampGeneration++
  clearTimeout(pauseRampTimer)
  pauseRampTimer = undefined
  if (gainNode) {
    const value = gainNode.gain.value
    gainNode.gain.cancelScheduledValues(audioContext.currentTime)
    gainNode.gain.value = value
  }
}

const rampGain = (value: number) => {
  const now = audioContext.currentTime
  gainNode.gain.setValueAtTime(gainNode.gain.value, now)
  gainNode.gain.linearRampToValueAtTime(value, now + ANTI_POP_RAMP_SECONDS)
}

const playAudio = () => {
  if (audioContext && gainNode) rampGain(1)
  void audio?.play()
}

export const setPlay = () => {
  cancelPauseRamp()
  if (!audio || !outputNeedsRepair) {
    playAudio()
    return
  }
  const element = audio
  const generation = rampGeneration
  // 纠正失败后重试播放也必须先确认输出，等待期间用户仍可暂停或切歌。
  void applyOutputDevice(element, undefined, true).then(() => {
    if (generation === rampGeneration && element === audio && !outputNeedsRepair) playAudio()
  }, (error: unknown) => { console.warn('Failed to restore audio output', error) })
}

export const setPause = (immediate = false) => {
  if (!audio) return
  cancelPauseRamp()
  if (immediate || audio.paused || !audioContext || !gainNode || audioContext.state !== 'running') {
    if (gainNode) gainNode.gain.value = 1
    audio.pause()
    return
  }
  const element = audio
  const generation = rampGeneration
  rampGain(0)
  pauseRampTimer = setTimeout(() => {
    if (generation !== rampGeneration || element !== audio) return
    pauseRampTimer = undefined
    element.pause()
  }, ANTI_POP_RAMP_SECONDS * 1000)
}

export const setStop = () => {
  cancelPauseRamp()
  if (gainNode) gainNode.gain.value = 1
  activeResourceAttemptId = null
  if (audio) {
    audio.removeEventListener('playing', connectNode)
    for (const name of ['pause', 'waiting', 'emptied']) audio.removeEventListener(name, disconnectNode)
    unload(audio)
  }
}

export const isEmpty = (): boolean => !audio?.src

export const setLoopPlay = (isLoop: boolean) => {
  if (audio) audio.loop = isLoop
}

export const getPlaybackRate = (): number => {
  return audio?.defaultPlaybackRate ?? 1
}

export const setPlaybackRate = (rate: number) => {
  if (!audio) return
  audio.defaultPlaybackRate = rate
  audio.playbackRate = rate
}

export const setPreservesPitch = (preservesPitch: boolean) => {
  if (!audio) return
  audio.preservesPitch = preservesPitch
}

export const getMute = (): boolean => {
  return audio?.muted ?? false
}

export const setMute = (isMute: boolean) => {
  if (audio) audio.muted = isMute
}

export const getCurrentTime = () => {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  return audio?.currentTime || 0
}

export const setCurrentTime = (time: number) => {
  if (audio) audio.currentTime = time
}

export const setMediaDeviceId = async(mediaDeviceId: string): Promise<void> => {
  if (!audio) return
  if (audioContext && !canAudioContextSetSinkId() && normalizeContextSinkId(mediaDeviceId)) {
    throw new Error('AudioContext.setSinkId is not supported')
  }
  // 切歌会创建新元素，必须在异步切换完成前就能继承目标设备。
  if (standbyAudio && standbyDeviceId !== normalizeContextSinkId(mediaDeviceId)) releaseStandbyResource('device')
  selectOutput(mediaDeviceId)
  await applyOutputDevice(audio)
}

export const setVolume = (volume: number) => {
  if (audio) audio.volume = volume
}

export const getDuration = () => {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  return audio?.duration || 0
}

// export const getPlaybackRate = () => {
//   return audio?.playbackRate ?? 1
// }

type Noop = () => void

const subscribe = (name: string) => (callback: (attempt: number) => void) => {
  let callbacks = listeners.get(name)
  if (!callbacks) listeners.set(name, callbacks = new Set())
  callbacks.add(callback)
  return () => { callbacks.delete(callback) }
}

export const onPlaying = subscribe('playing')
export const onEnded = subscribe('ended')
export const onPause = subscribe('pause')
export const onError = subscribe('error')
export const onLoadeddata = subscribe('loadeddata')
export const onLoadstart = subscribe('loadstart')
export const onCanplay = subscribe('canplay')
export const onEmptied = subscribe('emptied')
export const onTimeupdate = subscribe('timeupdate')
export const onWaiting = subscribe('waiting')

// 可见性改变
export const onVisibilityChange = (callback: Noop) => {
  document.addEventListener('visibilitychange', callback)
  return () => {
    document.removeEventListener('visibilitychange', callback)
  }
}


export const getErrorCode = () => {
  return audio?.error?.code
}
