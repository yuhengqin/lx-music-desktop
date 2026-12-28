import assert from 'node:assert/strict'
import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'

export function playerSource(read) {
  // 旧版仅用 ref 保存设备标志。无 Vue 观察者，保留其 .value 读写。
  const ts = read('index.ts')
  assert.ok(ts.startsWith("import { ref } from 'vue'"))
  return stripTypeScriptTypes(ts.replace("import { ref } from 'vue'", 'const ref = value => ({ value })'))
}

export function runtimeWave() {
  const wave = Buffer.alloc(320044)
  wave.write('RIFF')
  wave.writeUInt32LE(320036, 4)
  wave.write('WAVEfmt ', 8)
  for (const [i, n] of [16, 65537, 8000, 16000, 1048578].entries()) wave.writeUInt32LE(n, 16 + 4 * i)
  wave.write('data', 36)
  wave.writeUInt32LE(320000, 40)
  for (let i = 44; i < wave.length; i += 2) wave.writeInt16LE(Math.trunc(Math.sin(i * 0.1) * 300), i)
  return wave
}

export function dualTone() {
  return [440, 330].map(hz => Float32Array.from({ length: 96000 },
    (_, i) => 0.2 * Math.sin(2 * Math.PI * (i * hz % 48000) / 48000)))
}

export function vocoder(read, input) {
  let Processor
  const scope = vm.createContext({
    AudioWorkletProcessor: class { port = {} },
    registerProcessor(name, processor) {
      assert.equal(name, 'phase-vocoder-processor')
      Processor = processor
    },
  })
  // 仅去掉模块接线，三个原文件共用同一词法环境。process 内的窗、FFT、步长和排空均由旧实现决定。
  for (const file of ['fft', 'ola-processor', 'phase-vocoder']) {
    const source = read('pitch-shifter/' + file + '.js').replace(/^(?:import .*|export default .*)$/gm, '')
    vm.runInContext(source, scope, { filename: file + '.js' })
  }
  const processor = new Processor({ numberOfInputs: 1, numberOfOutputs: 1 })
  const pitchFactor = Float32Array.of(2 ** (7 / 12))
  const output = input.map(() => new Float32Array(320 * 512))
  for (let i = 0; i < output[0].length; i += 128) {
    const block = channel => channel.subarray(i, i + 128)
    const channels = i < input[0].length ? input.map(block) : []
    assert.equal(processor.process([channels], [output.map(block)], { pitchFactor }), true)
  }
  return output
}

// 同 Swift 端，按两次线性插值过零点间的完整周期数估频，残差包含幅相调制和谐波。
export function analyze(samples, expected) {
  let peak = 0, clips = 0, maxDelta = 0, energy = 0
  const active = []
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i]
    if (!Number.isFinite(x)) throw Error('非有限 PCM')
    peak = Math.max(peak, Math.abs(x))
    if (Math.abs(x) > 1) clips++
    if (i) maxDelta = Math.max(maxDelta, Math.abs(x - samples[i - 1]))
    energy += x * x
    if (i % 480 === 479) {
      if (energy > 480 * 0.032 * 0.032) active.push(i - 479)
      energy = 0
    }
  }
  const start = active[0], end = active.at(-1) + 480
  if (!(end - start >= 48000 && end < samples.length - 480)) throw Error('有效窗不足或尾音未排空')
  const mid = (start + end) / 2
  const center = samples.slice(mid - 24000, mid + 24000)
  const crossings = []
  for (let i = 1; i < center.length; i++) {
    if (center[i - 1] <= 0 && center[i] > 0) crossings.push(i - center[i] / (center[i] - center[i - 1]))
  }
  if (crossings.length < 2) throw Error('过零点不足')
  const hz = (crossings.length - 1) * 48000 / (crossings.at(-1) - crossings[0])
  const omega = 2 * Math.PI * hz / 48000
  let ss = 0, cc = 0, sc = 0, xs = 0, xc = 0
  for (const [i, x] of center.entries()) {
    const s = Math.sin(omega * i), c = Math.cos(omega * i)
    ss += s * s
    cc += c * c
    sc += s * c
    xs += x * s
    xc += x * c
  }
  const det = ss * cc - sc * sc
  const a = (xs * cc - xc * sc) / det, b = (xc * ss - xs * sc) / det
  let residual = 0, power = 0
  for (const [i, x] of center.entries()) {
    const fit = a * Math.sin(omega * i) + b * Math.cos(omega * i)
    residual += (x - fit) ** 2
    power += fit * fit
  }
  const fitSNRdB = 10 * Math.log10(power / residual)
  if (!Number.isFinite(fitSNRdB)) throw Error('拟合残差不可用')
  return { hz, errorHz: hz - expected, durationMs: (end - start) / 48, onsetMs: start / 48,
    peak, clips, maxDelta, activeRatio: active.length * 480 / (end - start), fitSNRdB }
}

export async function replay(source, wave) {
  const elements = []
  let stopped, started, active, starts = 0, ended = 0, overlap = 0, interruptions = 0
  class Audio extends EventTarget {
    constructor() {
      super()
      elements.push(this)
    }
    paused = true
    currentTime = 0
    volume = 1
    muted = false
    set src(url) {
      this.url = url
      queueMicrotask(() => this.dispatchEvent(new Event('canplay')))
    }
    get src() { return this.url }
    removeAttribute() { this.url = '' }
    load() {}
    pause() {
      if (!this.paused) stopped = performance.now()
      this.paused = true
    }
    async play() {
      if (elements.some(other => other !== this && !other.paused)) overlap++
      this.paused = false
      active = this
      await Promise.resolve()
      this.dispatchEvent(new Event('playing'))
    }
  }
  const { createPlayer } = await import('data:text/javascript;base64,' + Buffer.from(
    'export function createPlayer(window) {\n' + source.replace(/^export /gm, '') +
    '\nreturn { createAudio, onPlaying, onEnded, onWaiting, onError, prepareStandbyResource, ' +
    'setCurrentTime, activateStandbyResource, setStop, freqsPreset, convolutions } }').toString('base64'))
  const player = createPlayer({ Audio })
  // 使用与旧测试相同的 EventTarget 替身，只给当前模块提供 Audio。
  const ms = [], seekMs = [], seams = [], silenceMs = []
  let last, peak = 0, clips = 0, maxDelta = 0, frames = 0, trailingZeros = 0
  function consume(start, end) {
    if (active.paused || active.muted || active.volume !== 1 || !active.src) interruptions++
    for (let i = start; i < end; i++) {
      const x = wave.readInt16LE(44 + 2 * i) / 32768
      if (last != null) {
        const delta = Math.abs(x - last)
        maxDelta = Math.max(maxDelta, delta)
        if (!i) {
          seams.push(delta)
          let leadingZeros = 0
          while (leadingZeros < end && wave.readInt16LE(44 + 2 * leadingZeros) === 0) leadingZeros++
          silenceMs.push((trailingZeros + leadingZeros) / 8)
        }
      }
      if (Math.abs(x) > 1) clips++
      peak = Math.max(peak, Math.abs(x))
      trailingZeros = x === 0 ? trailingZeros + 1 : 0
      last = x
      frames++
    }
    active.currentTime = end / 8000
  }
  player.createAudio()
  player.onPlaying(id => { started = performance.now(); assert.equal(id, ++starts) })
  player.onEnded(id => { stopped = performance.now(); assert.equal(id, starts); ended++ })
  player.onWaiting(() => interruptions++)
  player.onError(() => interruptions++)
  for (let i = 0; i <= 24; i++) {
    const src = 'blob:b07-' + i
    const ready = await player.prepareStandbyResource(src, new AbortController().signal)
    assert.equal(ready.status, 'ready')
    if (i) {
      consume(0, i % 3 === 2 ? 160000 : 88064)
      if (i % 3 === 0) {
        const t = performance.now()
        player.setCurrentTime(15)
        assert.equal(active.currentTime, 15)
        consume(120000, 120001)
        seekMs.push(performance.now() - t)
        consume(120001, 124096)
      }
      stopped = started = undefined
      if (i % 3 === 2) {
        active.paused = true
        active.dispatchEvent(new Event('ended'))
      }
    }
    assert.ok(await player.activateStandbyResource(src, i + 1, () => true, i % 3 !== 2))
    assert.equal(active.src, src)
    if (i) ms.push(started - stopped)
  }
  consume(0, 512)
  player.setStop()
  assert.equal(ended, 8)
  return { events: { starts, ms, seekMs, overlap, interruptions },
    inputReference: { frames, peak, clips, maxDelta, seams, maxSeam: Math.max(...seams),
      seamSilence: { ms: silenceMs } },
    registry: { eq: player.freqsPreset.map(p => p.name), ir: player.convolutions.map(p => p.source) } }
}
