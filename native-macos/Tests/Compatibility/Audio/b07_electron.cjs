// 仅由 b07_compare.mjs --electron 在独立目录启动。窗口无 Node 权限，只访问内存 WAV 与本地测试页。
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const work = process.cwd()
app.setPath('userData', join(work, 'profile'))
app.setPath('sessionData', join(work, 'profile'))
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.commandLine.appendSwitch('disable-background-networking')

async function render(source, wave, tone, analyze) {
  const context = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } })
  if (context.sinkId?.type !== 'none') throw Error('无可用的静默 Web Audio 输出')
  await context.resume()
  const meterCode = `
    class SeamMeter extends AudioWorkletProcessor {
      constructor() {
        super()
        this.tracks = Array.from({ length: 25 }, () => ({ first: null, last: null }))
        this.frame = 0
        this.peak = 0
        this.clips = 0
        this.overlappingFrames = 0
        this.discontinuities = 0
        this.nonFiniteSamples = 0
        this.previousFrame = null
        this.active = true
        this.port.onmessage = event => {
          if (event.data === 'flush') {
            this.active = false
            this.port.postMessage({
              tracks: this.tracks,
              peak: this.peak,
              clips: this.clips,
              overlappingFrames: this.overlappingFrames,
              discontinuities: this.discontinuities,
              nonFiniteSamples: this.nonFiniteSamples,
              frames: this.frame,
            })
          }
        }
      }
      process(inputs) {
        if (!this.active) return false
        const input = inputs[0]
        const block = input?.[0]?.length ?? 128
        if (this.previousFrame !== null && currentFrame !== this.previousFrame) {
          this.discontinuities++
        }
        this.previousFrame = currentFrame + block
        // 无活动输入也有渲染回调。保留静音长度，只将 currentFrame 真正跳变计为丢块。
        if (!input?.length) {
          this.frame += block
          return true
        }
        const mix = new Float32Array(block)
        const owners = new Uint8Array(block)
        const count = Math.min(25, input.length)
        for (let index = 0; index < count; index++) {
          const samples = input[index]
          const track = this.tracks[index]
          for (let i = 0; i < samples.length; i++) {
            const sample = samples[i]
            if (!Number.isFinite(sample)) {
              this.nonFiniteSamples++
              continue
            }
            if (Math.abs(sample) < 1e-7) continue
            if (track.first === null) track.first = this.frame + i
            track.last = this.frame + i
            if (++owners[i] === 2) this.overlappingFrames++
            mix[i] += sample
          }
        }
        for (let i = 0; i < block; i++) {
          const a = Math.abs(mix[i])
          if (a > this.peak) this.peak = a
          if (a > 1) this.clips++
        }
        this.frame += block
        return true
      }
    }
    class SpeedCapture extends AudioWorkletProcessor {
      constructor(options) {
        super()
        this.target = options.processorOptions?.target ?? 163840
        this.buffers = [new Float32Array(this.target), new Float32Array(this.target)]
        this.frames = 0
        this.done = false
      }
      process(inputs) {
        if (this.done) return false
        const input = inputs[0]
        const block = input?.[0]?.length ?? 128
        const copy = Math.min(block, this.target - this.frames)
        if (copy > 0) {
          for (let ch = 0; ch < 2; ch++) {
            const channel = input?.[ch]
            if (channel) this.buffers[ch].set(channel.subarray(0, copy), this.frames)
          }
          this.frames += copy
        }
        if (this.frames >= this.target) {
          this.done = true
          this.port.postMessage(this.buffers)
          return false
        }
        return true
      }
    }
    registerProcessor('seam-meter', SeamMeter)
    registerProcessor('speed-capture', SpeedCapture)
  `
  const workletUrl = URL.createObjectURL(new Blob([meterCode], { type: 'text/javascript' }))
  await context.audioWorklet.addModule(workletUrl)
  URL.revokeObjectURL(workletUrl)

  const audio = window.Audio
  const elements = []
  const inputs = new Map()
  window.Audio = function () {
    const element = new audio()
    const node = context.createMediaElementSource(element)
    inputs.set(element, node)
    elements.push(element)
    return element
  }
  const player = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })))
  const url = value => URL.createObjectURL(new Blob([Uint8Array.from(atob(value), c => c.charCodeAt(0))], { type: 'audio/wav' }))
  const once = (element, name) => new Promise(resolve => element.addEventListener(name, resolve, { once: true }))
  const prepare = async src => {
    const result = await player.prepareStandbyResource(src, new AbortController().signal)
    if (result.status !== 'ready') throw Error('预载失败')
    return elements.at(-1)
  }
  const activate = async (src, id, manual) => {
    if (!await player.activateStandbyResource(src, id, () => true, manual)) throw Error('接管失败')
  }
  player.createAudio()
  let starts = 0, interruptions = 0, overlap = 0
  let start, stop, expected, seeking = false
  const ms = [], seekMs = [], positions = []
  player.onPlaying(id => {
    if (id === expected) {
      start = performance.now()
      starts++
      expected = null
      if (elements.filter(e => !e.paused && !e.ended).length > 1) overlap++
    }
  })
  player.onError(() => interruptions++)
  player.onWaiting(() => { if (!seeking && expected == null) interruptions++ })
  player.onEnded(() => { stop = performance.now() })
  // 25 路单声道经 AudioWorkletNode 在音频渲染线程统计，避免主线程 ScriptProcessor 抖动。
  const merger = context.createChannelMerger(25)
  const meter = new AudioWorkletNode(context, 'seam-meter', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 25,
    channelCountMode: 'explicit',
    channelInterpretation: 'discrete',
    outputChannelCount: [2],
  })
  merger.connect(meter)
  meter.connect(context.destination)
  const meterResult = new Promise(resolve => {
    meter.port.onmessage = event => resolve(event.data)
  })
  let previous
  for (let i = 0; i <= 24; i++) {
    const src = url(wave)
    const next = await prepare(src)
    inputs.get(next).connect(merger, 0, i)
    if (previous) {
      const natural = i % 3 === 2
      seeking = true
      const seek = once(previous, 'seeked')
      const t = performance.now()
      player.setCurrentTime(natural ? 19.75 : i % 3 === 0 ? 15 : 88064 / 8000)
      await seek
      if (i % 3 === 0) seekMs.push(performance.now() - t)
      seeking = false
      const pos = previous.currentTime
      if (natural) {
        await once(previous, 'ended')
      } else {
        const until = i % 3 === 0 ? 15.512 : pos + 0.02
        while (previous.currentTime < until) await new Promise(resolve => setTimeout(resolve, 4))
        stop = performance.now()
      }
      positions.push(previous.currentTime)
    }
    expected = i + 1
    start = undefined
    await activate(src, expected, i % 3 !== 2)
    if (expected != null) throw Error('起播未确认')
    if (i) ms.push(start - stop)
    previous = next
  }
  await new Promise(resolve => setTimeout(resolve, 250))
  player.setStop()
  meter.port.postMessage('flush')
  const { tracks, peak, clips, overlappingFrames, discontinuities, nonFiniteSamples } = await meterResult
  meter.disconnect()
  merger.disconnect()
  const pcm = { tracks, peak, clips, overlappingFrames, discontinuities, nonFiniteSamples }
  if (!discontinuities && !nonFiniteSamples && tracks.every(t => t.first != null)) {
    pcm.ms = tracks.slice(1).map((t, i) => Math.max(0, t.first - tracks[i].last - 1) / 48)
  }
  const events = { starts, ms, seekMs, overlap, interruptions, positions }
  const speed = {}
  for (const preserve of [true, false]) {
    const src = url(tone)
    const next = await prepare(src)
    player.setPlaybackRate(1.5)
    player.setPreservesPitch(preserve)
    const capture = new AudioWorkletNode(context, 'speed-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 2,
      channelCountMode: 'explicit',
      outputChannelCount: [2],
      processorOptions: { target: 163840 },
    })
    const done = new Promise(resolve => {
      capture.port.onmessage = event => resolve(event.data)
    })
    inputs.get(next).connect(capture)
    capture.connect(context.destination)
    await activate(src, preserve ? 26 : 27, true)
    const buffers = await done
    if (!next.ended || next.playbackRate !== 1.5 || next.preservesPitch !== preserve) throw Error('倍速状态异常')
    speed[preserve ? 'preserve' : 'varispeed'] = buffers.map((x, ch) => analyze(x, [440, 330][ch] * (preserve ? 1 : 1.5)))
    capture.disconnect()
    player.setStop()
  }
  await context.close()
  return { events, speed, pcm }
}

// 独立载入旧版插件，使用默认输出上的静音文件。此处不能连接前一个测试的静默 AudioContext。
async function deviceClock(source, base64) {
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
  if (bytes.length !== 320044 || bytes.subarray(44).some(x => x !== 0)) throw Error('媒体时钟样本异常')
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    n => n.toString(16).padStart(2, '0')).join('')
  const audio = window.Audio
  const elements = []
  window.Audio = function () {
    const element = new audio()
    elements.push(element)
    return element
  }
  const player = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })))
  player.createAudio()
  let starts = 0, error = false
  const positions = [], ms = []
  player.onPlaying(id => {
    if (id === starts + 1) starts++
    else if (id !== starts) error = true
  })
  player.onError(() => { error = true })
  const wait = async (element, position) => {
    const deadline = performance.now() + 6000
    while (element.seeking || element.currentTime < position) {
      if (error || element.ended || performance.now() >= deadline) throw Error('媒体时钟未推进')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (element.sinkId !== '' || element.paused || element.muted || !element.volume ||
        elements.some(e => e !== element && !e.paused && !e.ended)) throw Error('输出设备或播放状态错误')
  }
  let previous
  for (let i = 0; i <= 20; i++) {
    const src = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
    const result = await player.prepareStandbyResource(src, new AbortController().signal)
    const next = elements.at(-1)
    if (result.status !== 'ready' || next === previous) throw Error('预载失败')
    if (previous) {
      player.setCurrentTime(12)
      await wait(previous, 15.1)
      positions.push(previous.currentTime)
    }
    const start = performance.now()
    if (!await player.activateStandbyResource(src, i + 1, () => true, true)) throw Error('接管失败')
    await wait(next, 0.05)
    if (i) ms.push(performance.now() - start)
    if (error || starts !== i + 1) throw Error('起播身份不符')
    previous = next
  }
  player.setStop()
  return { starts, positions, ms, sha256, thresholdMs: 50, pollMs: 10, output: 'default' }
}

let server
app.whenReady().then(async () => {
  server = createServer((req, res) => {
    if (req.url !== '/') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><meta charset="utf-8"><title>b07</title>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const win = new BrowserWindow({ show: false, webPreferences: {
    nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false,
  } })
  await win.loadURL('http://127.0.0.1:' + port + '/')
  const input = JSON.parse(readFileSync(join(work, 'renderer.json'), 'utf8'))
  const call = '(' + render + ')(' + [input.source, input.wave, input.tone].map(x => JSON.stringify(x)).join(',') +
    ', (' + input.analyze + '))'
  const result = await win.webContents.executeJavaScript(call, true)
  if (input.clock) {
    await win.loadURL('http://127.0.0.1:' + port + '/')
    const callClock = '(' + deviceClock + ')(' + JSON.stringify(input.source) + ',' + JSON.stringify(input.clock) + ')'
    result.clock = await win.webContents.executeJavaScript(callClock, true)
  }
  writeFileSync(join(work, 'browser.json'), JSON.stringify({ version: process.versions.electron, ...result }))
  win.destroy()
  server.close()
  app.quit()
}).catch(error => {
  server?.close()
  console.error(error.message)
  app.exit(1)
})
