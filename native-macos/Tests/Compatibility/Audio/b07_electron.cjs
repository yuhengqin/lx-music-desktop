// 仅由 b07_compare.mjs --electron 在独立目录启动。窗口无 Node 权限，只访问内存 WAV。
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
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
  // 25 路单声道分别进入同一采样时钟。按实际非零帧归属检测重叠，避免用 DOM 事件推算 PCM。
  const merger = context.createChannelMerger(25)
  const meter = context.createScriptProcessor(512, 25, 2)
  merger.connect(meter)
  meter.connect(context.destination)
  const tracks = Array.from({ length: 25 }, () => ({ first: null, last: null }))
  let frame = 0, peak = 0, clips = 0, overlappingFrames = 0
  let discontinuities = 0, previousTime
  meter.onaudioprocess = ({ inputBuffer, playbackTime }) => {
    if (previousTime != null && Math.abs((playbackTime - previousTime) * 48000 - 512) > 1) discontinuities++
    previousTime = playbackTime
    const mix = new Float32Array(512)
    const owners = new Uint8Array(512)
    for (const [index, track] of tracks.entries()) {
      const samples = inputBuffer.getChannelData(index)
      for (let i = 0; i < samples.length; i++) {
        if (Math.abs(samples[i]) < 1e-7) continue
        track.first ??= frame + i
        track.last = frame + i
        if (++owners[i] === 2) overlappingFrames++
        mix[i] += samples[i]
      }
    }
    for (const x of mix) {
      peak = Math.max(peak, Math.abs(x))
      if (Math.abs(x) > 1) clips++
    }
    frame += inputBuffer.length
  }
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
  meter.disconnect()
  meter.onaudioprocess = null
  const pcm = { tracks, peak, clips, overlappingFrames, discontinuities }
  if (!discontinuities && tracks.every(t => t.first != null)) {
    pcm.ms = tracks.slice(1).map((t, i) => Math.max(0, t.first - tracks[i].last - 1) / 48)
  }
  const events = { starts, ms, seekMs, overlap, interruptions, positions }
  const speed = {}
  for (const preserve of [true, false]) {
    const src = url(tone)
    const next = await prepare(src)
    player.setPlaybackRate(1.5)
    player.setPreservesPitch(preserve)
    const capture = context.createScriptProcessor(512, 2, 2)
    const buffers = [new Float32Array(163840), new Float32Array(163840)]
    let frames = 0
    const done = new Promise(resolve => {
      capture.onaudioprocess = event => {
        if (frames >= buffers[0].length) return
        for (let ch = 0; ch < 2; ch++) buffers[ch].set(event.inputBuffer.getChannelData(ch), frames)
        frames += 512
        if (frames === buffers[0].length) resolve()
      }
    })
    inputs.get(next).connect(capture)
    capture.connect(context.destination)
    await activate(src, preserve ? 26 : 27, true)
    await done
    if (!next.ended || next.playbackRate !== 1.5 || next.preservesPitch !== preserve) throw Error('倍速状态异常')
    speed[preserve ? 'preserve' : 'varispeed'] = buffers.map((x, ch) => analyze(x, [440, 330][ch] * (preserve ? 1 : 1.5)))
    capture.disconnect()
    player.setStop()
  }
  await context.close()
  return { events, speed, pcm }
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: {
    nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false,
  } })
  await win.loadURL('about:blank')
  const input = JSON.parse(readFileSync(join(work, 'renderer.json'), 'utf8'))
  const call = '(' + render + ')(' + [input.source, input.wave, input.tone].map(x => JSON.stringify(x)).join(',') +
    ', (' + input.analyze + '))'
  const result = await win.webContents.executeJavaScript(call, true)
  writeFileSync(join(work, 'browser.json'), JSON.stringify({ version: process.versions.electron, ...result }))
  win.destroy()
  app.quit()
}).catch(error => {
  console.error(error.message)
  app.exit(1)
})
