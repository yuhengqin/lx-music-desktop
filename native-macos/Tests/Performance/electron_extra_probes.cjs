// 只在归档副本的根目录加载。Node 入口转发旧测试，Electron 入口加载该副本的生产包。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const { createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { LX04_SCENARIO: id, LX04_PHASE: phase, HOME: home } = process.env
const library = path.join(__dirname, 'tests/library-view.electron.cjs')
const source = ['backgroundSource', 'backgroundAfterSearch'].includes(id)
const effects = ['effects', 'effectsSpectrum'].includes(id)
const spectrum = ['spectrum', 'effectsSpectrum'].includes(id)
const marker = 'LX04:'

if (phase === 'legacy' && !process.versions.electron && process.argv[1] === library) {
  // 旧入口仍自行创建、删除 lx-library-view-*，保留原始参数、超时和静音开关。
  const spawn = cp.spawnSync
  cp.spawnSync = (exe, args, options) => {
    if (!args?.includes(library)) return spawn(exe, args, options)
    const env = { ...options.env }
    delete env.NODE_OPTIONS
    return spawn(exe, args.map(a => a === library ? __filename : a), { ...options, env })
  }
} else if (process.type === 'browser' || require.main === module) {
  assert(process.versions.electron && process.type === 'browser' && id && phase, '只能由隔离编排器启动')
  assert(/^\/private\/tmp\/lx04\.[a-zA-Z0-9]+$/.test(process.env.LX04_ROOT) &&
    __dirname === path.join(process.env.LX04_ROOT, 'repo'))
  assert(home === process.env.TMPDIR && home === process.env.LX_LIBRARY_DIR &&
    home.startsWith(process.env.LX04_ROOT + '/') && fs.realpathSync(home) === home)
  const { app, ipcMain, globalShortcut, safeStorage, shell } = require('electron')
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), home)
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads', 'crashDumps']) app.setPath(key, home)
  app.setAsDefaultProtocolClient = () => false
  globalShortcut.register = () => false
  safeStorage.isAsyncEncryptionAvailable = async() => false
  shell.openExternal = async() => { throw Error('隔离测试禁止外部导航') }
  if (phase === 'legacy') {
    legacy(app)
    require(library)
  } else {
    assert(!app.commandLine.hasSwitch('mute-audio'))
    install(app, ipcMain)
    require('./dist/main.js')
  }
}

function group(app) {
  return app.getAppMetrics().map(({ pid, name, type, cpu, creationTime }) => ({ pid, type: name || type, cpu, creationTime }))
}
function send(event) {
  // 代理采样与帧时间序列可能超过管道容量。stdout 只承担短时间标记。
  fs.appendFileSync(process.env.LX04_METADATA, JSON.stringify(event) + '\n')
  fs.writeSync(1, marker + event.kind + '\n')
}

function legacy(app) {
  const exec = cp.execFileSync
  let bytes
  cp.execFileSync = (exe, args, ...options) => {
    const result = exec(exe, args, ...options)
    if (exe === '/usr/bin/footprint') {
      const report = JSON.parse(fs.readFileSync(args[args.indexOf('-j') + 1]))
      bytes = report.processes.map(({ pid, footprint }) => ({ pid, footprint }))
    }
    return result
  }
  // 元数据另存，旧版 stdout（含 P1 单行大报告）维持原格式。
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...args) => {
    if (typeof chunk === 'string' && (/^50000 首合成歌单，点击至首行进入 DOM/.test(chunk) ||
        /^\{.*"(label|firstMs|resumedSearchMs|manual|p1)":/.test(chunk))) {
      fs.appendFileSync(process.env.LX04_METADATA, JSON.stringify({ processes: group(app), bytes }) + '\n')
      bytes = undefined
    }
    return write(chunk, ...args)
  }
}

function offline() {
  const { Writable } = require('node:stream')
  require('node:http').request = require('node:https').request = () => {
    const request = new Writable({ write: (_, __, done) => done() })
    request.abort = () => request.destroy()
    request.on('finish', () => request.destroy(Error('offline')))
    return request
  }
}

const origin = 'https://media.example.invalid/'
let sourceRequests = 0, mediaRequests = 0, searches = 0, queryCount = 0
function install(app, ipcMain) {
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  offline()
  const on = ipcMain.on.bind(ipcMain)
  const ready = new Promise(resolve => on('winMain_inited', resolve))
  ipcMain.on = (name, fn) => name === 'winMain_update_check' ? ipcMain : on(name, fn)
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, fn) => handle(name, async(event, data, ...args) => {
    if (name === 'winMain_get_data' && data === 'viewPrevState') return { url: '/list', query: { id: 'love' } }
    if (name === 'player_list_query' && data.listId === 'default') {
      queryCount++
      if (data.type === 'search') searches++
    }
    if (phase === 'seed' && source && name === 'player_list_music_add' && data.id === 'default') {
      // 保留原版标题、总数和顺序，仅让首曲通过 handoff 的真实自定义音源取址。
      assert.equal(data.musicInfos.length, 50000)
      Object.assign(data.musicInfos[0], { id: 'kw_0', source: 'kw',
        meta: { songId: 0, albumName: '测试', qualitys: [{ type: '128k' }], _qualitys: { '128k': {} } } })
    }
    if (name === 'winMain_request_user_api' && data.data.action === 'musicUrl') sourceRequests++
    const result = await fn(event, data, ...args)
    if (name === 'common_get_app_setting') {
      await event.sender.executeJavaScript('(' + offline + ')()')
      Object.assign(result, { 'common.isAgreePact': true, 'common.langId': 'zh-cn', 'common.tryAutoUpdate': false,
        'common.showChangeLog': false, 'download.enable': false, 'search.isShowHotSearch': false,
        'player.volume': 0.5, 'player.isMute': false, 'player.playQuality': '128k' })
    }
    return result
  })
  let launched = false
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) =>
      done({ cancel: !(source && url.startsWith(origin)) }))
    wc.on('did-finish-load', () => {
      if (launched || !wc.getURL().includes('/index.html')) return
      launched = true
      ready.then(() => run(app, wc)).then(() => app.exit(0), error => {
        send({ kind: 'stop', status: error.unmeasured ? 'unmeasured' : 'failed',
          reason: error.unmeasured || stage + ' 失败 ' + error.name, processes: group(app) })
        console.error(stage, error.name, error.stack?.match(/electron_extra_probes\.cjs:\d+:\d+/g))
        app.exit(error.unmeasured ? 0 : 1)
      })
    })
  })
}

let stage = '启动'
function unavailable(reason) {
  throw Object.assign(Error(reason), { unmeasured: reason })
}

function memory(app, label, extra = {}, metrics = group(app)) {
  const file = path.join(home, 'lx04-footprint.json')
  const event = { kind: 'memory', label, ...extra, processes: metrics }
  const result = cp.spawnSync('/usr/bin/footprint', ['-f', 'bytes', '-j', file,
    ...metrics.flatMap(p => ['-p', String(p.pid)])], { encoding: 'utf8', timeout: 15000 })
  if (result.status !== 0) {
    const denied = ['EACCES', 'EPERM', 'ENOENT'].includes(result.error?.code) || /not permitted|permission denied/i.test(result.stderr)
    send({ ...event, status: denied ? 'unmeasured' : 'failed', reason: denied ? 'footprint 不可用或权限不足' : 'footprint 采样失败' })
    return
  }
  const report = JSON.parse(fs.readFileSync(file))
  fs.unlinkSync(file)
  const bytes = report.processes.map(({ pid, footprint }) => ({ pid, footprint }))
  if (metrics.some(p => !bytes.some(b => b.pid === p.pid))) {
    send({ ...event, status: 'failed', reason: 'footprint 缺少目标 PID', bytes })
  } else send({ ...event, bytes })
}

// 由原版 handoff 中的固定脚本生成，避免两份脚本随时间漂移。绝不记录 data URL 或脚本正文。
async function loadSource(wc, js, wait) {
  const code = fs.readFileSync(path.join(__dirname, 'tests/runtime-perf.cjs'), 'utf8')
  const body = code.match(/  const script = `([^`]+)`/)?.[1]
  assert(body?.includes('lx.send("inited"'))
  const script = body.replace('${origin}', origin)
  const wav = fs.readFileSync(path.join(home, 'a.wav'))
  assert.equal(wav.length, 44 + 16000 * 180)
  wc.session.protocol.handle('https', async request => {
    if (!request.url.startsWith(origin)) return new Response(null, { status: 404 })
    mediaRequests++
    await delay(120)
    const offset = Number(request.headers.get('range')?.match(/^bytes=(\d+)/)?.[1] ?? 0)
    if (offset >= wav.length) return new Response(null, { status: 416 })
    return new Response(wav.subarray(offset), { status: 206, headers: {
      'Content-Type': 'audio/wav', 'Content-Length': String(wav.length - offset),
      'Content-Range': 'bytes ' + offset + '-' + (wav.length - 1) + '/' + wav.length,
      'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
    } })
  })
  const { apiInfo } = await js("require('electron').ipcRenderer.invoke('winMain_import_user_api'," + JSON.stringify(script) + ')')
  const key = JSON.stringify(apiInfo.id)
  await js("lxData.updateSetting({'common.apiSource':" + key + ",'player.playQuality':'128k'})")
  await wait("lxData.appSetting['common.apiSource'] === " + key + ' && lx.apiInitPromise[1]')
  assert(await js('lx.apiInitPromise[0]'))
  const host = require('electron').BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('data:text/html'))
  assert(host && !host.isVisible() && host.webContents.getOSProcessId() > 0)
  return { host, scriptHash: createHash('sha256').update(script).digest('hex') }
}

// 以下函数在渲染进程内执行，所有动作耗时均以该窗口 performance.now() 为准。
function listTools(firstID) {
  const ipc = require('electron').ipcRenderer
  const invoke = ipc.invoke.bind(ipc)
  let result
  ipc.invoke = async(name, ...args) => {
    const data = args[0]
    const value = await invoke(name, ...args)
    if (name === 'player_list_query' && data.listId === 'default' && ['page', 'search'].includes(data.type) && data.offset === 0) {
      result = { id: value.rows[0]?.id, name: value.rows[0]?.name, total: value.total, word: data.text }
    }
    return value
  }
  window.measureList = (index, paste) => new Promise((resolve, reject) => {
    const open = index === null
    const word = '曲目 ' + (index ?? 0)
    const input = document.querySelector('input.ignore-esc')
    const panel = open ? document.querySelector('#my-list') : input.parentElement.parentElement
    result = null
    let startAt
    const timeout = setTimeout(() => { observer.disconnect(); reject(Error('首行超时')) }, 12000)
    const observer = new MutationObserver(() => {
      const node = panel.querySelector(open ? '.list-item .name > .name' : 'h3')
      if (!node?.offsetHeight || !node.textContent.trim().startsWith(word) || !result) return
      const readyAt = performance.now()
      clearTimeout(timeout)
      observer.disconnect()
      const correct = result.id === (open ? firstID : 'wy_' + index) && result.name.startsWith(word + ' (Acoustic') &&
        (open ? result.total === 50000 : result.word === word) && node.textContent.includes(result.name)
      const row = { startAt, readyAt, correct, total: result.total, word }
      if (open) requestAnimationFrame(() => requestAnimationFrame(() => resolve({ ...row, paintProxyAt: performance.now() })))
      else resolve(row)
    })
    observer.observe(panel, { childList: true, subtree: true, characterData: true })
    if (open) {
      const button = panel.querySelector('[aria-label=试听列表]')
      startAt = performance.now()
      button.click()
    } else {
      if (paste) {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', word)
        input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }))
      }
      input.setRangeText(word, 0, input.value.length, 'end')
      startAt = performance.now()
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: word, inputType: paste ? 'insertFromPaste' : 'insertText' }))
    }
  })
}

function scroll() {
  const list = document.querySelector('#my-list .list').parentElement
  const height = list.clientHeight
  if (!height || list.scrollHeight < height * 21) throw Error('滚动范围不足')
  list.scrollTop = 0
  return new Promise((resolve, reject) => {
    let start, previous, max = 0
    const intervals = []
    function tick(now) {
      if (document.hidden || height !== list.clientHeight) return reject(Error('视口变化'))
      start ??= now
      if (previous != null) intervals.push(now - previous)
      previous = now
      const t = Math.min((now - start) / 1000, 20)
      list.scrollTop = Math.min(t, 20 - t) * 2 * height
      max = Math.max(max, list.scrollTop)
      if (t < 20) requestAnimationFrame(tick)
      else if (max < height * 19.5 || list.scrollTop !== 0) reject(Error('轨迹错误'))
      else resolve({ intervals, height, max, finalY: list.scrollTop, start, end: now })
    }
    requestAnimationFrame(tick)
  })
}

function instrumentAudio(expected) {
  const state = window.lx04 = { interrupted: false, filters: [], ticks: 0, events: [] }
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
  Object.defineProperty(HTMLMediaElement.prototype, 'src', { ...src, set(value) {
    if (value === expected) {
      state.audio = this
      this.addEventListener('playing', () => {
        for (const name of ['pause', 'ended', 'error', 'waiting', 'stalled', 'seeking']) {
          this.addEventListener(name, () => { state.interrupted = true })
        }
      }, { once: true })
    }
    src.set.call(this, value)
  } })
  const filter = BaseAudioContext.prototype.createBiquadFilter
  BaseAudioContext.prototype.createBiquadFilter = function() {
    const node = filter.call(this)
    state.filters.push(node)
    return node
  }
  const read = AnalyserNode.prototype.getByteFrequencyData
  AnalyserNode.prototype.getByteFrequencyData = function(data) {
    state.ticks++
    return read.call(this, data)
  }
  window.__lxPlayTrace = { opId: 1, record: m => state.events.push(m) }
}

function audioState() {
  const { audio, interrupted, filters, ticks, events, clickAt } = window.lx04
  return {
    playing: !audio.paused && !audio.ended && !audio.muted && audio.volume > 0 && audio.playbackRate === 1,
    volume: audio.volume, mediaTime: audio.currentTime, interrupted, ticks, events, clickAt,
    canvas: [...document.querySelectorAll('canvas')].some(c => c.offsetHeight && c.offsetWidth && !document.hidden),
    eq: filters.some(n => n.frequency.value === 1000 && n.gain.value === 4 && n.context.state === 'running'),
    stayed: !!document.querySelector('#my-list [aria-label=试听列表][aria-selected=true]') &&
      !document.querySelector('input.ignore-esc')?.offsetHeight,
    hidden: document.hidden,
  }
}

function proxy(samples) {
  const event = { kind: 'proxy', samples, processes: samples.at(-1).processes }
  const initial = samples[0].processes
  let wakes = 0, cpuSeconds = 0
  for (const [i, current] of samples.entries()) {
    if (!i) continue
    const previous = samples[i - 1]
    if (initial.length !== current.processes.length) return { ...event, reason: '采样窗口内进程组发生变化' }
    for (const p of current.processes) {
      const before = previous.processes.find(q => p.pid === q.pid && p.creationTime === q.creationTime)
      if (!before) return { ...event, reason: '采样窗口内 PID 发生变化' }
      cpuSeconds += p.cpu.cumulativeCPUUsage - before.cpu.cumulativeCPUUsage
      wakes += p.cpu.idleWakeupsPerSecond * (current.ms - previous.ms) / 1000
    }
  }
  const seconds = (samples.at(-1).ms - samples[0].ms) / 1000
  if (Number.isFinite(cpuSeconds) && cpuSeconds >= 0) event.cpu = 100 * cpuSeconds / seconds
  else event.cpuReason = 'Electron 未提供有效的整组累计 CPU 秒数'
  if (Number.isFinite(wakes) && wakes >= 0) event.wakeups = Math.round(wakes)
  else event.wakeupsReason = 'Electron 未提供有效唤醒速率'
  return event
}

async function run(app, wc) {
  const { BrowserWindow, screen } = require('electron')
  const win = wc.getOwnerBrowserWindow()
  const js = code => wc.executeJavaScript(code, true)
  const wait = async code => {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (await js('!!(' + code + ')')) return
      await delay(20)
    }
    throw Error('等待超时')
  }
  win.show()
  await wait("!document.hidden && document.querySelector('#toolbar input:not(:disabled)')?.offsetHeight && " +
    "document.querySelector('#my-list [aria-label=我的收藏][aria-selected=true]') && " +
    "document.querySelector('#my-list [aria-label=试听列表]')?.offsetHeight && !document.querySelector('[aria-modal=true], [data-lx-modal]')")
  const display = () => screen.getDisplayMatching(win.getBounds())
  if (phase === 'prepare') {
    await js("require('electron').ipcRenderer.invoke('common_set_app_setting',{'common.langId':'zh-cn','common.isAgreePact':true})")
    await delay(1200)
    return
  }
  if (phase === 'seed') {
    assert.equal(process.argv.at(-1), 'seed')
    await require('./tests/runtime-perf.cjs')({ js, dir: home, size: 50000 })
    return
  }
  if (['emptyStartup', 'coldLaunch', 'firstInstall'].includes(id)) {
    send({ kind: 'interactive', processes: group(app), hz: display().displayFrequency, bounds: win.getBounds() })
    if (id === 'emptyStartup') {
      win.hide()
      await wait('document.hidden')
      await delay(6000)
      assert(!win.isVisible())
      memory(app, 'hidden-6')
    }
    return
  }

  stage = '首开'
  const a = path.join(home, 'a.wav')
  await js('(' + listTools + ')(' + JSON.stringify(source ? 'kw_0' : a) + ')')
  const before = queryCount
  const open = await js('measureList(null)')
  assert(open.correct && queryCount > before)
  if (id === 'open50k') return send({ kind: 'list', ...open, requests: queryCount - before, processes: group(app) })
  if (id.startsWith('scroll')) {
    stage = '滚动'
    const target = screen.getAllDisplays().find(d => Math.abs(d.displayFrequency - Number(id.slice(6))) < 1)
    if (target && target.id !== display().id) {
      const { x, y, width, height } = target.workArea
      const [w, h] = win.getSize()
      win.setPosition(Math.round(x + (width - w) / 2), Math.round(y + (height - h) / 2))
      await delay(300)
    }
    const { id: screenId, displayFrequency: hz } = display()
    if (!hz || Math.abs(hz - Number(id.slice(6))) >= 1) unavailable('当前屏幕刷新率与目标不符或未知，实际 Hz=' + hz)
    const result = await js('(' + scroll + ')()')
    if (display().id !== screenId || display().displayFrequency !== hz || !result.intervals.length) unavailable('刷新率变化或没有目标帧')
    return send({ kind: 'scroll', hz, ...result, bounds: win.getBounds(), processes: group(app) })
  }

  async function search(archive) {
    stage = '搜索'
    const paste = id === 'pasteCold'
    await js("document.querySelector('#my-list .list').parentElement.focus()")
    await js("document.querySelector('input.ignore-esc').addEventListener('focus', () => {" +
      "window.lx04First = new Promise((resolve,reject) => {const enter = () => measureList(4567," + paste +
      ").then(resolve,reject);" + (paste ? 'enter()' : 'setTimeout(enter,180)') + '}) }, {once:true})')
    let startCount = queryCount
    for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'F', modifiers: ['meta'] })
    await wait('window.lx04First')
    for (let i = 0; i <= (paste ? 0 : 20); i++) {
      const row = await js(i ? 'measureList(' + (4567 + i) + ')' : 'lx04First')
      assert(row.correct && queryCount > startCount)
      if (archive) send({ kind: 'list', index: i, ...row, requests: queryCount - startCount, processes: group(app) })
      startCount = queryCount
    }
    await js("document.querySelector('input.ignore-esc').parentElement.querySelector('button').click()")
    await wait("!document.querySelector('input.ignore-esc')?.offsetHeight")
  }
  if (['search20', 'pasteCold'].includes(id)) return search(true)

  stage = '输出设备'
  if (process.env.LX04_DEVICE !== 'yes' || !(await js("navigator.mediaDevices.enumerateDevices().then(ds=>ds.some(d=>d.kind==='audiooutput'))"))) {
    unavailable('无可核验的默认输出设备或系统静音、音量未知')
  }
  stage = '音源初始化'
  const { host, scriptHash } = source ? await loadSource(wc, js, wait) : {}
  const sourcePid = host?.webContents.getOSProcessId()
  const url = source ? origin + '1.wav' : require('node:url').pathToFileURL(a).href
  await js('(' + instrumentAudio + ')(' + JSON.stringify(url) + ')')
  if (effects || spectrum) await js("lxData.updateSetting({'player.soundEffect.biquadFilter.hz1000':" +
    (effects ? 4 : 0) + ",'player.audioVisualization':" + spectrum + '})')
  stage = '起播'
  await js("lx04.clickAt=performance.now();document.querySelector('#my-list .num button').click()")
  await wait('lx04.audio?.currentTime > 0 && !lx04.audio.paused')
  if (spectrum) {
    await js("document.querySelector('[data-detail-trigger]').click()")
    await wait('lx04.ticks > 5')
  }
  if (id === 'desktopLyrics') {
    await js("require('electron').ipcRenderer.invoke('common_set_app_setting',{'desktopLyric.enable':true})")
    await delay(1500)
  }
  await delay(1000)
  const state = () => js('(' + audioState + ')()')
  const audible = () => !app.commandLine.hasSwitch('mute-audio') && !wc.isAudioMuted() && wc.isCurrentlyAudible()
  const initial = await state()
  if (!audible() || !initial.playing) unavailable('未检测到非静音的应用输出')
  if (id === 'localPlayback') {
    assert(initial.events.some(m => m.name === 'clockAdvance'))
    send({ kind: 'play', outcome: 'success', clickAt: initial.clickAt, events: initial.events, processes: group(app) })
  }
  const paused = id === 'pausedHidden'
  if (paused) {
    await js("document.querySelector('#player [aria-label=\"'+i18n.t('player__pause')+'\"]').click()")
    await wait('lx04.audio.paused')
  }
  if (paused || id === 'backgroundAfterSearch') await search(false)
  const hide = paused || source || id === 'desktopLyrics'
  if (hide) {
    wc.setBackgroundThrottling(true)
    win.hide()
    await wait('document.hidden')
    assert(!win.isVisible())
  }
  stage = '稳定采样'
  const start = performance.now()
  const samples = []
  const sample = () => {
    const entry = { ms: performance.now() - start, processes: group(app) }
    samples.push(entry)
    return entry
  }
  sample()
  const anchor = await state()
  const duration = source || paused ? 150 : id === 'localPlayback' ? 1 : 10
  let current
  for (let second = Math.min(5, duration); second <= duration; second += 5) {
    while (performance.now() - start < second * 1000) await delay(Math.max(1, start + second * 1000 - performance.now()))
    current = await state()
    assert.equal(current.hidden, hide)
    if (paused) assert(!current.playing && Math.abs(current.mediaTime - anchor.mediaTime) < 0.1)
    else {
      assert(current.playing && !current.interrupted && current.mediaTime - anchor.mediaTime >= second - 0.75)
      if (!audible()) unavailable('播放过程中失去可核验的音频输出')
    }
    if (host) assert(!host.isDestroyed() && !host.webContents.isCrashed() && host.webContents.getOSProcessId() === sourcePid)
    const { ms, processes } = sample()
    if ((source || paused) && [5, 60, 150].includes(second)) {
      assert(current.stayed)
      memory(app, 'hidden-' + second, { elapsedMs: ms, hidden: current.hidden, sourcePid,
        playing: current.playing, mediaTime: current.mediaTime }, processes)
    }
  }
  if (id === 'desktopLyrics') {
    const lyrics = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/lyric.html'))
    assert(lyrics?.isVisible())
    memory(app, 'steady', { bounds: lyrics.getBounds() })
  }
  if (effects || spectrum) {
    if (current.eq !== effects || (spectrum && (!current.canvas || current.ticks <= anchor.ticks)) ||
      (!spectrum && current.ticks)) unavailable('音效链或频谱刷新未通过核验')
  }
  if (effects || spectrum || source || paused) send(proxy(samples))
  if (!paused) send({ kind: 'output', device: true, muted: false, audible: audible(), volume: current.volume,
    sourceLoaded: !!host, sourcePid, scriptHash, sourceRequests, mediaRequests, searches, size: open.total,
    elapsedMs: samples.at(-1).ms, stayed: current.stayed, continuous: !current.interrupted,
    mediaStart: anchor.mediaTime, mediaTime: current.mediaTime, eq: current.eq,
    spectrumTicks: current.ticks - anchor.ticks, processes: group(app) })
}
