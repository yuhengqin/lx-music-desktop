// 复用 library-view 的隔离启动、离线网络和快捷键。导入与测量分进程，避免把导入峰值算作后台内存。
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { statistics, b0Metadata, b0Statistics } = require('./library-perf.cjs')

// npm run test:perf:runtime -- --q2-blocked [--full] [--long]
const q2 = process.argv.includes('--q2-blocked')
const s2Prewarm = process.argv.includes('--s2-prewarm')
const longFields = s2Prewarm || process.argv.includes('--long')
const localFiles = dir => (q2 ? ['a.wav', 'b.wav', 'c.wav', 'd.wav', 'e.wav'] : ['a.wav', 'b.wav']).map(name => path.join(dir, name))

function signal(seconds = 120) {
  const wav = Buffer.alloc(44 + 16000 * seconds)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.sin(i * 0.1) * 300, i)
  return wav
}

async function seed(js, dir, size = 50000) {
  const wav = signal(process.argv.includes('--playing') ? 180 : 120)
  const files = localFiles(dir)
  for (const file of files) fs.writeFileSync(file, wav)
  await js(`
    const files = ${JSON.stringify(files)}
    const long = ${longFields}
    require('electron').ipcRenderer.invoke('player_list_music_add', {
      id: 'default', addMusicLocationType: 'bottom',
      musicInfos: Array.from({ length: ${size} }, (_, i) => ({
        name: '曲目 ' + i + (long ? ' (Acoustic Session 2025 · 海边的夏夜与清晨)' : ''),
        singer: '歌手 ' + i % 100, interval: '02:00',
        ...(i < files.length ? {
          source: 'local', id: files[i], meta: { filePath: files[i], songId: files[i], ext: 'wav', albumName: '测试' },
        } : {
          source: 'wy', id: 'wy_' + i,
          meta: { songId: i, albumName: long ? '来自北方的风与一场漫长的夏日旅行' : '专辑 ' + i % 70, qualitys: [], _qualitys: {} },
        }),
      })),
    })
  `)
}

// 在页面同一时钟内计时。Media Session 另有静音音频，不能统计任意 playing 事件。
function setup() {
  window.background = { trims: 0, releasedWorkers: 0 }
  const ipc = require('electron').ipcRenderer
  const invoke = ipc.invoke.bind(ipc)
  ipc.invoke = async(name, ...args) => {
    const result = await invoke(name, ...args)
    if (name === 'player_list_trim') window.background.trims++
    return result
  }
  const terminate = Worker.prototype.terminate
  Worker.prototype.terminate = function() {
    window.background.releasedWorkers++
    terminate.call(this)
  }
  window.timeTrack = (name, click) => new Promise(resolve => {
    const started = event => {
      if (event.musicInfo.name !== name) return
      window.app_event.off('playbackStarted', started)
      resolve(performance.now() - start)
    }
    window.app_event.on('playbackStarted', started)
    const start = performance.now()
    click()
  })
  window.timeSearch = word => new Promise(resolve => {
    const input = document.querySelector('input.ignore-esc')
    const observer = new MutationObserver(() => {
      if (![...document.querySelectorAll('#view h3')].some(e => e.textContent.includes(word) && e.offsetHeight)) return
      observer.disconnect()
      resolve(performance.now() - start)
    })
    observer.observe(document.querySelector('#view'), { childList: true, subtree: true, characterData: true })
    input.value = word
    const start = performance.now()
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  window.playerButton = key => document.querySelector('#player [aria-label="' + i18n.t('player__' + key) + '"]')
}

module.exports = async({ wc, js, wait, key, mod, dir, probe, size, p1 }) => {
  if (q2) assert.ok(!p1 && !process.argv.includes('--handoff') && !process.argv.includes('--b0-stages'), '--q2-blocked 需单独运行')
  if (process.argv.at(-1) === 'seed') return seed(js, dir, size)
  const win = wc.getOwnerBrowserWindow()
  const memory = async label => {
    const main = await process.getProcessMemoryInfo()
    const renderer = await js('require("node:process").getProcessMemoryInfo()')
    const processes = app.getAppMetrics().map(({ pid, type, name, memory }) =>
      ({ pid, type: name ?? type, rssMiB: memory.workingSetSize / 1024 }))
    const background = await js('({ hidden: document.hidden, ...window.background })')
    const detail = await probe?.sample(dir, js)
    console.log(JSON.stringify({ label, detail, mainPrivateMiB: main.private / 1024, rendererPrivateMiB: renderer.private / 1024, background, processes }))
  }
  win.showInactive()
  await js('(' + setup.toString() + ')()')
  await delay(500)
  if (q2) return q2Blocked({ js, wait, dir, size })
  if (p1) return p1Stages({ wc, js, wait, p1 })
  if (process.argv.at(-1) === 'stages') return b0Stages({ js, wait, key, mod, dir, size })
  await memory('idle')
  const timed = async code => {
    let timer
    try {
      return await Promise.race([js(code), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('等待性能样本超时 ' + code)), 10000)
      })])
    } finally {
      clearTimeout(timer)
    }
  }
  const full = process.argv.includes('--full')
  const sampleHidden = async() => {
    wc.debugger.detach()
    wc.setBackgroundThrottling(true)
    win.hide()
    assert.equal(win.isVisible(), false)
    const start = Date.now()
    for (const seconds of full ? [5, 60, 150] : [5]) {
      await delay(Math.max(0, start + seconds * 1000 - Date.now()))
      await memory('hidden-' + seconds)
    }
    if (full) assert.ok(await js('window.background.trims >= 2'), '未完成两轮后台回收')
  }
  if (process.argv.at(-1) === 'handoff') {
    await handoff(wc, js, wait, timed)
    if (!full) return
    await js("playerButton('pause').click()")
    // 打开并关闭真实桌面歌词，保留当前音源，确认恢复播放时线程可以按需重建。
    const lyric = enabled => js(`require('electron').ipcRenderer.invoke('common_set_app_setting', { 'desktopLyric.enable': ${enabled} })`)
    await lyric(true)
    await delay(1500)
    const lyricWindow = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/lyric.html'))
    assert.ok(lyricWindow)
    await memory('with-lyrics')
    await lyric(false)
    await delay(500)
    assert.ok(lyricWindow.isDestroyed())
    const convert = () => js("lx.worker.main.langS2t('YWJj')")
    assert.equal(await convert(), 'YWJj')
    await sampleHidden()
    assert.ok(await js('window.background.releasedWorkers > 0'))
    win.showInactive()
    assert.equal(await convert(), 'YWJj')
    await js("playerButton('play').click()")
    await wait('!currentAudio.paused && currentAudio.currentTime > 0')
    await memory('resumed')
    return
  }
  await js('document.querySelector("#my-list [aria-label=试听列表]").click()')
  await wait('document.querySelector("#my-list .list-item")?.innerText.includes("曲目 0")')
  const title = i => JSON.stringify('曲目 ' + i + (longFields ? ' (Acoustic Session 2025 · 海边的夏夜与清晨)' : ''))
  const firstMs = await timed(`timeTrack(${title(0)}, () => document.querySelector('#my-list .num button').click())`)
  await delay(180)
  const nextMs = await timed(`timeTrack(${title(1)}, () => playerButton('next').click())`)
  await delay(500)
  assert.ok(await js('navigator.mediaSession.playbackState === "playing"'))
  const playing = process.argv.includes('--playing')
  const searchOpen = process.argv.includes('--search-open')
  const stay = searchOpen || process.argv.includes('--stay')
  if (!playing) await js("playerButton('pause').click()")
  const result = { firstMs, nextMs }
  const started = Date.now()
  if (probe) await memory(playing ? 'playing' : 'paused')
  if (probe && (process.argv.includes('--index-only') || process.argv.includes('--query-only'))) {
    const broad = process.argv.includes('--broad')
    const words = process.argv.includes('--index-only') ? [] : broad
      ? ['曲', '曲目', '歌手', '专辑', '曲目 ']
      : Array.from({ length: 21 }, (_, i) => '曲目 ' + (4567 + i))
    await js(`(async() => {
      const query = data => require('electron').ipcRenderer.invoke('player_list_query', { listId: 'default', ...data })
      await query({ type: 'prepareSearch' })
      for (const text of ${JSON.stringify(words)}) {
        const result = await query({ type: 'search', text, limit: 100, offset: 0 })
        if (!result.rows?.length || result.total < ${broad ? 49000 : 1}) throw new Error('数据库搜索缺少匹配')
      }
    })()`)
  } else if (!process.argv.includes('--no-search')) {
    key('F', mod)
    await wait('document.activeElement.matches("input.ignore-esc")')
    // 从打开搜索框到输入，模拟一次输入准备时间。
    await delay(180)
    result.coldMs = await timed('timeSearch("曲目 4567")')
    const samples = []
    for (let i = 0; i < 20; i++) samples.push(await timed(`timeSearch("曲目 ${4568 + i}")`))
    result.changed = statistics(samples)
    if (!searchOpen) await js('document.querySelector("input.ignore-esc").parentElement.querySelector("button").click()')
  }
  console.log(JSON.stringify(result))
  if (probe) await delay(Math.max(0, 1800 - (Date.now() - started)))
  if (!stay) {
    await js('document.querySelector("#my-list [aria-label=我的收藏]").click()')
    await wait('!document.querySelector("#my-list .list-item")')
  }
  await sampleHidden()
  if (!stay) return
  if (playing) assert.ok(await js('navigator.mediaSession.playbackState === "playing"'))
  win.showInactive()
  await delay(350)
  if (!searchOpen) {
    key('F', mod)
    await wait('document.activeElement.matches("input.ignore-esc")')
    await delay(180)
  }
  const resumedSearchMs = await timed('timeSearch("曲目 4511")')
  console.log(JSON.stringify({ resumedSearchMs, playing, searchOpen }))
}

// 真实音源隔离窗口，媒体请求由测试会话直接应答。只允许合成信号，禁止其他 HTTP 请求。
async function handoff(wc, js, wait, timed) {
  const origin = 'https://media.example.invalid/'
  const wav = signal()
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => done({ cancel: !url.startsWith(origin) }))
  wc.session.protocol.handle('https', async req => {
    if (!req.url.startsWith(origin)) return new Response(null, { status: 404 })
    await delay(120)
    const start = Number(req.headers.get('range')?.match(/bytes=(\d+)/)?.[1] ?? 0)
    return new Response(wav.subarray(start), {
      status: 206,
      headers: {
        'Content-Type': 'audio/wav', 'Content-Length': String(wav.length - start),
        'Content-Range': 'bytes ' + start + '-' + (wav.length - 1) + '/' + wav.length,
        'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
      },
    })
  })
  const script = `/**
 * @name 本地性能测试
 * @version 1
 */
 let n = 0
 lx.on("request", async () => {
   await new Promise(resolve => setTimeout(resolve, 180))
   return "${origin}" + (++n) + ".wav"
 })
 lx.send("inited", {sources:{kw:{type:"music",actions:["musicUrl"],qualitys:["128k"]}}})`
  const { apiInfo } = await js(`require('electron').ipcRenderer.invoke('winMain_import_user_api', ${JSON.stringify(script)})`)
  await js(`lxData.updateSetting({'common.apiSource': ${JSON.stringify(apiInfo.id)}, 'player.playQuality':'128k'})`)
  await wait(`lxData.appSetting['common.apiSource'] === ${JSON.stringify(apiInfo.id)} && lx.apiInitPromise[1]`)
  assert.ok(await js('lx.apiInitPromise[0]'))
  await js(`
    window.calls = 0
    window.resolvedTargets = []
    window.startedTargets = []
    window.recordStarted = ({ musicInfo }) => startedTargets.push(Number(musicInfo.meta.songId))
    window.app_event.on('playbackStarted', recordStarted)
    window.traceSwitch = opId => {
      window.switchMarks = []
      window.__lxPlayTrace = { opId, record: ({ name, attempt, state }) => {
        if (['preloadActivate', 'preloadMiss', 'playbackStarted'].includes(name)) switchMarks.push({ name, attempt, state })
      } }
    }
    const ipc = require('electron').ipcRenderer
    const invoke = ipc.invoke.bind(ipc)
    ipc.invoke = (name, ...args) => {
      if (name === 'winMain_request_user_api' && args[0].data.action === 'musicUrl') {
        calls++
        window.requestAt = performance.now()
        const target = Number(args[0].data.info.musicInfo.songmid)
        return invoke(name, ...args).then(result => {
          if (result?.data?.url === '${origin}' + (target + 1) + '.wav') resolvedTargets.push(target)
          return result
        })
      }
      return invoke(name, ...args)
    }
    const proto = HTMLMediaElement.prototype
    const src = Object.getOwnPropertyDescriptor(proto, 'src')
    Object.defineProperty(proto, 'src', { ...src, set(value) {
      if (value.startsWith('${origin}')) this.addEventListener('playing', () => { window.currentAudio = this })
      src.set.call(this, value)
    } })
    ipc.invoke('player_list_music_add', {id:'default',addMusicLocationType:'bottom',
      musicInfos:Array.from({length:12}, (_,i) => ({
        id:'kw_'+i, source:'kw', name:'网络 '+i, singer:'歌手', interval:'02:00',
        meta:{albumName:'专辑',songId:i,qualitys:[{type:'128k'}],_qualitys:{'128k':{}}}
      }))
    })
  `)
  await js('document.querySelector("#my-list [aria-label=试听列表]").click()')
  await wait('document.querySelector("#my-list .num button")')
  const coldMs = await timed(`timeTrack('网络 0', () => document.querySelector('#my-list .num button').click())`)
  assert.deepEqual(await js('[calls, resolvedTargets, startedTargets]'), [1, [0], [0]])
  const samples = []
  for (let i = 1; i <= 10; i++) {
    await wait('currentAudio.currentTime > 0 && currentAudio.currentTime < 5')
    const before = await js('calls')
    await js(`traceSwitch(${i}); currentAudio.currentTime = currentAudio.duration - 5`)
    await wait('calls > ' + before)
    const sample = await timed(`new Promise(resolve => setTimeout(() => {
      resolve(timeTrack('网络 ${i}', () => playerButton('next').click()))
    }, Math.max(0, requestAt + 100 - performance.now())))`)
    samples.push(sample)
    assert.equal(await js('calls'), before + 1, '手动切歌重复取址')
    const expected = Array.from({ length: i + 1 }, (_, index) => index)
    const { resolvedTargets, startedTargets, switchMarks, correctMedia } = await js(`({
      resolvedTargets, startedTargets, switchMarks, correctMedia: currentAudio.currentSrc === '${origin}${i + 1}.wav'
    })`)
    assert.deepEqual(resolvedTargets, expected, '成功取址目标不匹配')
    assert.deepEqual(startedTargets, expected, '起播目标不匹配')
    assert.ok(correctMedia)
    assert.deepEqual(switchMarks.map(e => e.name), ['preloadActivate', 'playbackStarted'])
    assert.equal(switchMarks[0].state, 'fetching')
    assert.equal(switchMarks[0].attempt, switchMarks[1].attempt)
  }
  await js("window.app_event.off('playbackStarted', recordStarted); delete window.__lxPlayTrace")
  console.log(JSON.stringify({
    coldMs, manual: statistics(samples), requests: await js('calls'),
    successfulRequests: await js('resolvedTargets.length'), handoffs: samples.length,
  }))
}

// 以下事件和端到端时间全部来自同一渲染进程。主进程和 DB Worker 仅回传各自的区间时长。
function setupStages(files) {
  const ipc = require('electron').ipcRenderer
  const invoke = ipc.invoke.bind(ipc)
  const now = () => performance.now()
  let active
  const begin = operation => {
    const row = { operation, requests: [] }
    const { promise, resolve } = Promise.withResolvers()
    const finish = failure => {
      if (active?.row !== row) return
      clearTimeout(timeout)
      active.cleanup()
      active = null
      if (failure) row.failure = failure
      resolve(row)
    }
    const timeout = setTimeout(() => finish('timeout'), 8000)
    active = { row, finish, promise }
    return active
  }
  ipc.invoke = async(name, ...args) => {
    const current = active
    const data = args[0]
    if (!current || name !== 'player_list_query' || data.listId !== 'default' ||
      (data.type === 'page' && data.limit !== 1)) return invoke(name, ...args)
    const request = { type: data.type, sentAt: now() }
    if (data.speculativeToken) request.speculative = true
    current.row.requests.push(request)
    if (data.type === 'search') current.row.querySentAt = request.sentAt
    const result = await invoke(name, ...args).catch(error => {
      current.finish('query-rejected')
      throw error
    })
    request.resolvedAt = now()
    Object.assign(request, result.b0Trace)
    delete result.b0Trace
    if (request.speculative) request.indexed = result.indexed
    else if (data.type === 'prepareSearch') current.row.indexed = result.indexed
    if (data.type === 'search' && active === current) {
      current.row.queryResolvedAt = request.resolvedAt
      current.expect(data, result)
    }
    return result
  }

  // 在焦点事件内输入，不让主进程 40 ms 的轮询混入 0 ms 组。粘贴不读写系统剪贴板。
  window.armSearch = async(operation, index, prepareMs, paste, size, s2) => {
    const word = index === null ? '无匹配 ' + operation : '曲目 ' + index
    if (paste && !s2) {
      const prepared = await invoke('player_list_query', { type: 'prepareSearch', listId: 'default' })
      if (prepared.indexed !== size) throw new Error('B0_INDEX_INCOMPLETE')
    } else {
      await invoke('player_list_trim', { playing: 'default', display: 'default', search: null })
    }
    const input = document.querySelector('input.ignore-esc')
    const panel = input.parentElement.parentElement
    const current = begin(operation)
    const { row, finish } = current
    let timer
    let observer
    const opened = () => { row.openAt = now() }
    const enter = () => {
      if (paste) {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', word)
        input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }))
      }
      input.setRangeText(word, 0, input.value.length, 'end')
      row.inputAt = now()
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: word, inputType: paste ? 'insertFromPaste' : 'insertText' }))
    }
    const focus = () => {
      if (prepareMs) timer = setTimeout(enter, prepareMs)
      else enter()
    }
    current.expect = (query, result) => {
      const first = result.rows[0]
      if (query.text !== word || query.revision !== result.revision || !query.revision ||
        (index === null ? result.total !== 0 || first : first?.id !== 'wy_' + index || !first.name.startsWith(word))) return finish('wrong-result')
      const title = first ? first.name + ' - ' + first.singer : i18n.t('list__batch_action', { name: i18n.t('list__search'), count: 0 })
      observer = new MutationObserver(() => {
        const element = panel.querySelector(first ? 'h3' : '[role=status]')
        if (!element || element.textContent.trim() !== title || !element.offsetHeight) return
        row.domReadyAt = now()
        row.empty = !first
        finish()
      })
      observer.observe(panel, { childList: true, subtree: true, characterData: true })
    }
    current.cleanup = () => {
      clearTimeout(timer)
      observer?.disconnect()
      window.key_event.off('key_mod+f_down', opened)
      input.removeEventListener('focus', focus)
      // 关闭后组件保留 text。下次开框前清空，否则会自动提交上次的词。
      input.value = ''
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.blur()
      input.parentElement.querySelector('button').click()
    }
    window.key_event.on('key_mod+f_down', opened)
    input.addEventListener('focus', focus, { once: true })
    window.stageResult = current.promise
    if (s2) {
      // 先清索引再进页，保留真实的首屏、停留计时和推测 IPC。首行就绪后立即通知主进程开框。
      window.__lxPlaylistPrewarmMs = s2.delayMs
      const list = document.getElementById('my-list')
      const ready = Promise.withResolvers()
      observer = new MutationObserver(() => {
        if (!list.querySelector('.list-item')?.innerText.includes('曲目 0')) return
        observer.disconnect()
        row.pageReadyAt = now()
        if (s2.dwellMs) timer = setTimeout(ready.resolve, s2.dwellMs)
        else ready.resolve()
      })
      observer.observe(list, { childList: true, subtree: true, characterData: true })
      list.querySelector('[aria-label=试听列表]').click()
      await Promise.race([ready.promise, current.promise])
      if (document.hidden) finish('window-hidden')
      return active === current
    }
  }

  const urls = files.map(file => require('node:url').pathToFileURL(file).href)
  const media = new Map()
  const proto = HTMLMediaElement.prototype
  const src = Object.getOwnPropertyDescriptor(proto, 'src')
  Object.defineProperty(proto, 'src', { ...src, set(value) {
    if (urls.includes(value)) media.set(value, this)
    src.set.call(this, value)
  } })
  window.stageAudio = index => media.get(urls[index])
  window.stagePlay = (operation, index) => {
    const { row, finish, promise } = begin(operation)
    let timer
    const advance = () => {
      const audio = media.get(urls[index])
      if (audio?.currentSrc === urls[index] && !audio.paused && audio.currentTime > 0) {
        row.mediaAdvancedAt = now()
        row.currentTime = audio.currentTime
        finish()
      } else timer = setTimeout(advance, 5)
    }
    const started = ({ musicInfo }) => {
      if (musicInfo.id !== files[index]) return finish('wrong-track')
      if (row.playbackStartedAt != null) return
      row.playbackStartedAt = now()
      advance()
    }
    active.cleanup = () => {
      clearTimeout(timer)
      window.app_event.off('playbackStarted', started)
    }
    window.app_event.on('playbackStarted', started)
    const button = index ? playerButton('next') : document.querySelector('#my-list .num button')
    row.clickAt = now()
    button.click()
    return promise
  }
}

async function b0Stages({ js, wait, key, mod, dir, size }) {
  const samples = process.argv.includes('--full') ? 20 : 3
  const files = localFiles(dir)
  const report = {
    ...b0Metadata('electron-prod', s2Prewarm ? 'trim-before-visit' : { playback: 'local-wav', input: 'trim-before-open', paste: 'index-hit', empty: 'trim-before-open' }),
    electron: process.versions.electron, size, long: longFields, samples,
    ...(s2Prewarm ? { s2: { immediate: {}, dwell: {} } } : { b0: { search: {}, playback: {} } }),
  }
  await js('(' + setupStages.toString() + ')(' + JSON.stringify(files) + ')')
  let operation = 0
  const groups = []
  const record = async(group, sample, search) => {
    const id = ++operation
    let row
    try {
      row = await sample(id)
    } catch (error) {
      group.failures.push({ operation: id, reason: error.message.includes('B0_INDEX_INCOMPLETE') ? 'index-incomplete' : 'invoke' })
      throw error
    }
    const requests = row.requests
    group.requestCount += requests.length
    const times = search
      ? [row.openAt, row.inputAt, row.querySentAt, row.queryResolvedAt, row.domReadyAt]
      : [row.clickAt, row.playbackStartedAt, row.mediaAdvancedAt]
    if (row.operation !== id || times.some((time, i) => !Number.isFinite(time) || (i && time < times[i - 1]))) row.failure ??= 'invalid-clock'
    if (requests.some(req => !req.requestId || !Number.isFinite(req.mainMs) || !Number.isFinite(req.workerMs))) row.failure ??= 'missing-trace'
    if (search && (row.indexed !== size || requests.filter(req => req.type === 'search').length !== 1)) row.failure ??= 'search-mismatch'
    if (s2Prewarm) {
      const expected = group.delayMs !== 'off' && group.dwellMs > 0
      const prewarms = requests.filter(req => req.speculative)
      if (!Number.isFinite(row.pageReadyAt) || row.pageReadyAt > row.openAt) row.failure ??= 'invalid-page-clock'
      if (prewarms.length !== Number(expected) || prewarms.some(req => req.indexed !== size || req.resolvedAt > row.openAt)) row.failure ??= 'prewarm-mismatch'
      if (requests.filter(req => req.type === 'prepareSearch' && !req.speculative).length !== 1) row.failure ??= 'open-mismatch'
    }
    if (!search && !(row.currentTime > 0)) row.failure ??= 'media-clock'
    if (row.failure) {
      group.failures.push({ operation: id, reason: row.failure })
      throw new Error((s2Prewarm ? 'S2 ' : 'B0 ') + row.failure)
    }
    group.raw.push(row)
  }
  const create = (target, name) => {
    const group = target[name] = { raw: [], failures: [], requestCount: 0 }
    groups.push(() => {
      const elapsed = (from, to) => b0Statistics(group.raw.map(row => row[to] - row[from]), group.failures, group.requestCount)
      if (s2Prewarm || target === report.b0.search) {
        Object.assign(group, elapsed('inputAt', 'domReadyAt'))
        if (s2Prewarm) {
          group.pageToOpen = elapsed('pageReadyAt', 'openAt')
          group.openToDom = elapsed('openAt', 'domReadyAt')
        }
        group.openToInput = elapsed('openAt', 'inputAt')
        group.inputToQuery = elapsed('inputAt', 'querySentAt')
        group.queryRoundTrip = elapsed('querySentAt', 'queryResolvedAt')
        group.resultToDom = elapsed('queryResolvedAt', 'domReadyAt')
      } else {
        Object.assign(group, elapsed('clickAt', 'playbackStartedAt'))
        group.clickToMedia = elapsed('clickAt', 'mediaAdvancedAt')
      }
    })
    return group
  }
  try {
    if (s2Prewarm) {
      const modes = ['off', 500, 1500]
      for (const [scenario, dwellMs] of [['immediate', 0], ['dwell', 2000]]) {
        const variants = modes.map(delayMs => Object.assign(create(report.s2[scenario], delayMs), { delayMs, dwellMs }))
        for (let i = 0; i < samples; i++) {
          // 每轮轮换首个档位，同一轮使用同一关键词。
          for (let j = 0; j < variants.length; j++) {
            const group = variants[(i + j) % variants.length]
            const config = JSON.stringify({ delayMs: group.delayMs, dwellMs })
            await record(group, async id => {
              const armed = await js(`armSearch(${id}, ${size - 100 + i}, 0, true, ${size}, ${config})`)
              if (armed) key('F', mod)
              return js('window.stageResult')
            }, true)
            await wait('!document.querySelector("input.ignore-esc")?.offsetHeight')
            await js('document.querySelector("#my-list [aria-label=我的收藏]").click()')
            await wait('document.querySelector("#my-list [aria-label=我的收藏][aria-selected=true]") && !document.querySelector("#my-list .list-item")')
          }
        }
      }
      return
    }
    await js('document.querySelector("#my-list [aria-label=试听列表]").click()')
    await wait('document.querySelector("#my-list .list-item")?.innerText.includes("曲目 0")')
    const playback = ['click', 'next'].map(name => create(report.b0.playback, name))
    for (let i = 0; i < samples; i++) {
      for (const [index, group] of playback.entries()) {
        await record(group, id => js(`stagePlay(${id}, ${index})`), false)
        await delay(180)
      }
    }
    await js("playerButton('pause').click()")
    for (const [name, prepareMs] of [['input180', 180], ['input0', 0], ['input50', 50], ['paste', 0], ['empty', 0]]) {
      const group = create(report.b0.search, name)
      group.prepareMs = prepareMs
      for (let i = 0; i < samples; i++) {
        await record(group, async id => {
          const index = name === 'empty' ? null : size - 100 + i
          await js(`armSearch(${id}, ${index}, ${prepareMs}, ${name === 'paste'}, ${size})`)
          key('F', mod)
          return js('window.stageResult')
        }, true)
        await wait('!document.querySelector("input.ignore-esc")?.offsetHeight')
      }
    }
  } finally {
    for (const summarize of groups) summarize()
    // --full 的原始时间点可能超过管道缓冲区，等待写完再让外层 app.exit()。
    await new Promise((resolve, reject) => {
      process.stdout.write(JSON.stringify(report) + '\n', error => error ? reject(error) : resolve())
    })
  }
}

// 同一构建内交替测量。none 只禁用自动推进，手动下一首沿用完整顺序。
// 核对实际 IPC、目标歌曲和媒体时钟，避免把热缓存、选错歌曲或只触发点击算成加速。
async function q2Blocked({ js, wait, dir, size }) {
  const samples = process.argv.includes('--full') ? 20 : 3
  const files = localFiles(dir)
  const report = {
    ...b0Metadata('electron-prod', 'trim-before-anchor'), electron: process.versions.electron,
    size, long: process.argv.includes('--long'), samples, targetMs: 25, q2: {},
  }
  await js('(' + setupStages.toString() + ')(' + JSON.stringify(files) + ')')
  await js('document.querySelector("#my-list [aria-label=试听列表]").click()')
  await wait('document.querySelector("#my-list .list-item")?.innerText.includes("曲目 0")')
  const { rows, total } = await js("require('electron').ipcRenderer.invoke('player_list_query', { type: 'page', listId: 'default', offset: 0, limit: 5 })")
  assert.equal(total, 50000)
  assert.deepEqual(rows.map(row => row.id), files)
  let operation = 0
  const measure = async(group, mode, target) => {
    await js(`window.lxData.appSetting['player.togglePlayMethod'] = '${mode}'
      require('electron').ipcRenderer.invoke('player_list_trim', { playing: null, display: 'default', search: null })`)
    const anchor = await js(`stagePlay(${++operation}, 0)`)
    assert.ok(!anchor.failure && anchor.currentTime > 0, anchor.failure)
    assert.deepEqual(anchor.requests.map(q => q.type), ['track'])
    await delay(180)
    const row = await js(`stagePlay(${++operation}, ${target})`)
    group.requestCount += row.requests.length
    const route = row.requests.map(q => q.type).join(',')
    if (route !== (mode === 'none' ? 'ids,track' : 'candidate')) row.failure ??= 'unexpected-path'
    if (!(row.currentTime > 0 && row.mediaAdvancedAt >= row.playbackStartedAt && row.playbackStartedAt >= row.clickAt)) {
      row.failure ??= 'media-clock'
    }
    if (row.failure) group.failures.push({ operation, reason: row.failure, route })
    else group.raw.push(row.playbackStartedAt - row.clickAt)
    await delay(180)
  }
  for (const blocked of [1, 2, 3]) {
    const rules = rows.slice(1, blocked + 1).map(row => row.name).join('\n')
    await js(`require('electron').ipcRenderer.invoke('dislike_overwrite_dislike_music_infos', ${JSON.stringify(rules)})`)
    const full = { raw: [], failures: [], requestCount: 0 }
    const candidate = { raw: [], failures: [], requestCount: 0 }
    const pair = [[full, 'none'], [candidate, 'list']]
    for (let i = 0; i < samples; i++) {
      for (const [group, mode] of pair) await measure(group, mode, blocked + 1)
      pair.reverse()
    }
    for (const group of [full, candidate]) Object.assign(group, b0Statistics(group.raw, group.failures, group.requestCount))
    const reductionMs = full.failureCount || candidate.failureCount ? null : +(full.p50Ms - candidate.p50Ms).toFixed(4)
    report.q2[blocked] = { full, candidate, reductionMs, metTarget: samples < 20 || reductionMs == null ? null : reductionMs >= report.targetMs }
  }
  await new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(report) + '\n', error => error ? reject(error) : resolve())
  })
  for (const group of Object.values(report.q2)) assert.notEqual(group.reductionMs, null, 'Q2 样本异常')
  // 计时外检查删除竞态。仅在隔离测试库直接提交，固定通知晚于选曲的交错。
  await js(`window.lxData.appSetting['player.togglePlayMethod'] = 'list'
    require('electron').ipcRenderer.invoke('dislike_overwrite_dislike_music_infos', ${JSON.stringify(rows[4].name)})`)
  await delay(180)
  const play = async index => {
    const row = await js(`stagePlay(${++operation}, ${index})`)
    assert.ok(!row.failure && row.currentTime > 0, row.failure)
  }
  await play(0)
  await js(`window.resumed = []
    window.app_event.on('playbackStarted', ({ musicInfo }) => resumed.push(musicInfo.id))
    stageAudio(0).currentTime = stageAudio(0).duration - 7`)
  await wait('stageAudio(1)?.readyState >= 2')
  const db = global.lx.worker.dbService
  const small = await Promise.all(files.slice(0, 4).map(async id => (await db.queryPlaylist({ type: 'track', listId: 'default', id })).track))
  await db.musicsRemove('default', [files[1]])
  const next = await db.queryPlaylist({ type: 'page', listId: 'default', offset: 1, limit: 1 })
  assert.equal(next.rows[0].id, files[2])
  await js('stageAudio(0).currentTime = stageAudio(0).duration - 0.2')
  await wait('resumed.length > 0')
  assert.deepEqual(await js('resumed'), [files[2]], '已预载的下一首删除后不能接管')
  // 再次从分页模式顺播到第 2 首，同时删除当前曲和前一首。
  await play(0)
  await play(2)
  await js(`require('electron').ipcRenderer.invoke('player_list_music_remove', { listId: 'default', ids: ${JSON.stringify([files[0], files[2]])} })`)
  await wait('resumed.length >= 4')
  assert.deepEqual(await js('resumed'), [files[2], files[0], files[2], files[3]], '批量删除后不能跳过首个存活后继')
  // 同一轮位置核对前又有一次尾加，原第 3 首仍应是第一个后继。
  await js(`require('electron').ipcRenderer.invoke('player_list_music_add', {
    id: 'default', musicInfos: ${JSON.stringify(small.slice(0, 3))}, addMusicLocationType: 'top'
  })`)
  await wait('document.querySelector("#my-list .list-item")?.innerText.includes("曲目 0")')
  await play(0)
  await play(1)
  await js(`(async() => {
    const ipc = require('electron').ipcRenderer
    await ipc.invoke('player_list_music_remove', { listId: 'default', ids: ${JSON.stringify(files.slice(0, 2))} })
    await ipc.invoke('player_list_music_add', {
      id: 'default', addMusicLocationType: 'bottom',
      musicInfos: [{ id: 'wy_tail', name: '尾部', singer: '测试', source: 'wy', interval: null, meta: { songId: 'tail' } }],
    })
  })()`)
  await wait('resumed.length >= 7')
  assert.deepEqual(await js('resumed.slice(4)'), files.slice(0, 3), '删除后紧接尾加不能跳过后继')
  await wait('stageAudio(2)?.currentTime > 0')
  // 曲尾到达时旧预览仍在传输。正式推进不能等待或消费这个已被删除的候选。
  await js(`require('electron').ipcRenderer.invoke('player_list_music_add', {
    id: 'default', musicInfos: ${JSON.stringify(small.slice(0, 2))}, addMusicLocationType: 'top'
  })`)
  await wait('document.querySelector("#my-list .list-item")?.innerText.includes("曲目 0")')
  await play(0)
  await js(`(() => {
    resumed.length = 0
    const ipc = require('electron').ipcRenderer
    const invoke = ipc.invoke
    window.previewReply = Promise.withResolvers()
    ipc.invoke = async function(name, ...args) {
      const result = await invoke.call(this, name, ...args)
      if (name === 'player_list_query' && args[0].type === 'candidate') {
        ipc.invoke = invoke
        window.previewTarget = result.track.id
        await previewReply.promise
      }
      return result
    }
    stageAudio(0).currentTime = stageAudio(0).duration - 7
  })()`)
  await wait('window.previewTarget')
  assert.equal(await js('previewTarget'), files[1])
  await db.musicsRemove('default', [files[1]])
  await js('stageAudio(0).currentTime = stageAudio(0).duration - 0.2')
  await wait('resumed.length && stageAudio(2)?.currentTime > 0')
  await js('previewReply.resolve()')
  await delay(100)
  assert.deepEqual(await js('resumed'), [files[2]], '仍在途的旧预览不能抢播')
  // 直接点播未展开的小歌单，移除当前曲和前一首。
  const reset = async() => {
    await js(`require('electron').ipcRenderer.invoke('player_list_music_overwrite', { listId: 'default', musicInfos: ${JSON.stringify(small)} })`)
    await wait('document.querySelectorAll("#my-list .num button").length === 4')
    await js('resumed.length = 0')
  }
  await reset()
  await js('document.querySelectorAll("#my-list .num button")[1].click()')
  await wait('resumed.length > 0')
  await js(`require('electron').ipcRenderer.invoke('player_list_music_remove', { listId: 'default', ids: ${JSON.stringify(files.slice(0, 2))} })`)
  await wait('resumed.length > 1')
  assert.deepEqual(await js('resumed'), [files[1], files[2]], '小歌单按删除后的真实位置续播')
  // 预览后展开队列，曲目在显示后被删除。真实按钮必须拒绝旧版本，并允许重新点击存活项。
  await reset()
  await play(0)
  await js('stageAudio(0).currentTime = stageAudio(0).duration - 7')
  await wait('stageAudio(1)?.readyState >= 2')
  await js(`document.querySelector('#player [data-queue-trigger]').click()
    window.queueNext = () => document.querySelector('#play-queue [data-index="1"] button[aria-description]')
    void 0`)
  const displayed = async index => {
    await wait(`queueNext()?.getAttribute('aria-description') === ${JSON.stringify(small[index].name)}`)
    // 队列有捕获阶段监听。Vue 会忽略与行事件绑定同毫秒的冒泡点击，等新行绘制后再操作。
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    assert.equal(await js("queueNext()?.getAttribute('aria-description')"), small[index].name)
  }
  await displayed(1)
  await db.musicsRemove('default', [files[1]])
  await js('queueNext().click()')
  await displayed(2)
  assert.deepEqual(await js('resumed'), [files[0]], '已删除的预览曲目不能起播')
  await js('queueNext().click()')
  await wait('resumed.length > 1')
  assert.deepEqual(await js('resumed'), [files[0], files[2]])
  console.log('PASS 预览在途、预载后延迟通知、大/小歌单批量删除续播与队列点击复核')
}

// P1 只替换音源应答和媒体传输。列表、URL 缓存、选曲、重试和媒体元素均走生产路径。
const p1Origin = 'https://p1.example.invalid/'
const baseline = { sourceMs: 180, mediaMs: 120 }
const weakNetwork = { sourceMs: 400, mediaMs: 700 }
const tracksPerRound = 13
// npm run test:perf:runtime -- --p1-stages --p2-board [--full]
const boardOnly = process.argv.includes('--p2-board')
const p1Cases = boardOnly ? { board: { entry: 'online', toggle: true, board: true } } : {
  online: { entry: 'online' },
  single: { entry: 'single' },
  fallback: { entry: 'online', toggle: true },
  playlist: { entry: 'playlist' },
  manual: { entry: 'manual', preload: 'fetching' },
  buffering: { entry: 'manual', preload: 'buffering' },
  natural: { entry: 'natural', preload: 'ready' },
  expired: { entry: 'manual', preload: 'expired' },
  cache: { entry: 'playlist', cache: 'memory' },
  sqlite: { entry: 'playlist', cache: 'sqlite' },
  fast: { entry: 'playlist', sourceMs: 20, mediaMs: 20 },
  slow: { entry: 'playlist', sourceMs: 400, mediaMs: 300 },
  interrupted: { entry: 'playlist', interrupt: true },
  // 按时钟切歌，不等待预载进入指定阶段。跳歌组明确跨过一个已缓冲的候选。
  weakManual: { ...weakNetwork, entry: 'manual', preload: 'observe', clickAfterMs: 650 },
  weakNatural: { ...weakNetwork, entry: 'natural', preload: 'observe', remaining: 1.5 },
  weakSkip: { ...weakNetwork, entry: 'playlist', skip: true },
}

// 同一首合成信号即使刷新地址也按相同偏移计重。仅统计夹具给出的响应体，不能推断取消时客户端实际收到的字节数。
function recordBody(job, target, start, length) {
  job.responseBytes += length
  if (target !== job.target) job.skippedBytes += length
  let left = start
  let right = start + length
  const ranges = []
  for (const [from, to] of job.ranges.get(target) ?? []) {
    if (from > right || to < left) ranges.push([from, to])
    else {
      job.duplicateBytes += Math.min(right, to) - Math.max(left, from)
      left = Math.min(left, from)
      right = Math.max(right, to)
    }
  }
  ranges.push([left, right])
  job.ranges.set(target, ranges)
}

function createP1Fixture() {
  const wav = signal(20)
  const api = { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] }
  let active
  const targetFor = (job, request) => job.skip && request === 1 ? job.target - 1 : job.target
  const resolve = async({ source, info }) => {
    const job = active
    const request = ++job.requests
    const target = targetFor(job, request)
    if (Number(info.musicInfo.songmid) !== target || info.type !== '128k') job.mismatch = true
    await delay(job.sourceMs)
    if (job.toggle && (request === 1 || (job.board && source === job.firstSource))) {
      job.firstSource = source
      throw new Error('P1_SOURCE_UNAVAILABLE')
    }
    if (job.toggle && job.firstSource === source) job.mismatch = true
    const data = { url: p1Origin + target + '/' + request + '.wav' }
    if (job.preload === 'expired' && request === 1) data.expiresAt = Date.now() + 500
    return { data }
  }
  return {
    phase: 'init',
    settings: {
      'common.apiSource': 'user_api_p1', 'player.playQuality': '128k', 'player.autoSkipOnError': false,
      'player.togglePlayMethod': 'list', 'list.addMusicLocationType': 'bottom',
    },
    handle(name, data, sender) {
      if (name === 'winMain_set_user_api' && data === 'user_api_p1') {
        sender.send('winMain_user_api_status', { status: true, apiInfo: { id: data, scriptRevision: 'p1', sources: { kw: api, kg: api } } })
        return null
      }
      if (name === 'winMain_request_user_api' && data.data.action === 'musicUrl') return resolve(data.data)
      if (name === 'winMain_get_palyer_lyric') return { lyric: '[00:00.00]P1', tlyric: '', rlyric: '', lxlyric: '' }
    },
    begin(config, target) {
      active = {
        ...config, target, requests: 0, mediaRequests: 0, responseBytes: 0, breaks: 0,
        ranges: new Map(), rangeRequests: 0, resumeRangeRequests: 0, duplicateBytes: 0, skippedBytes: 0,
      }
      return active
    },
    async respond(req) {
      const job = active
      if (!job || !req.url.startsWith(p1Origin)) return new Response(null, { status: 404 })
      const parts = req.url.slice(p1Origin.length).match(/^(\d+)\/(\d+)\.wav$/)
      if (!parts || Number(parts[1]) !== targetFor(job, Number(parts[2]))) {
        job.mismatch = true
        return new Response(null, { status: 404 })
      }
      job.mediaRequests++
      await delay(job.mediaMs)
      const header = req.headers.get('range')
      const range = header?.match(/^bytes=(\d+)-(\d*)$/)
      const start = Number(range?.[1] ?? 0)
      const end = Math.min(Number(range?.[2] || wav.length - 1), wav.length - 1)
      if ((header != null && !range) || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + wav.length } })
      // 首个地址只送出 WAV 头的前缀便断流，后续 Range 也无法补全。刷新地址才恢复。
      const broken = job.interrupt && parts[2] === '1'
      if (broken) job.breaks++
      if (broken && start) return new Response(null, { status: 503 })
      const body = wav.subarray(start, broken ? Math.min(16, end + 1) : end + 1)
      if (range && body.length === end + 1 - start) {
        job.rangeRequests++
        if (start > 0) job.resumeRangeRequests++
      }
      recordBody(job, Number(parts[1]), start, body.length)
      return new Response(body, {
        status: range ? 206 : 200,
        headers: {
          'Content-Type': 'audio/wav', 'Content-Length': String(end + 1 - start),
          ...(range && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + wav.length }),
          'Access-Control-Allow-Origin': '*', 'Timing-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
        },
      })
    },
  }
}
module.exports.createP1Fixture = createP1Fixture

// 在线列表通过平台解析器和真实搜索分组生成。每轮三首，只有中间一首没有第二平台。
function setupP1Search() {
  const { Writable, Readable } = require('node:stream')
  let first
  window.p1Search = id => {
    first = id
    location.hash = '#/search?text=P1' + id + '&type=music&source=all&page=1'
  }
  // 走未分组的榜单入口。首个平台持续失败，另一个平台必须匹配同一首歌。
  window.p1Board = page => {
    first = 10000 + page * 100
    location.hash = '#/leaderboard?source=kg&boardId=kg__8888&page=' + page
    return first
  }
  const response = host => {
    if (host === 'mobilecdnbj.kugou.com') return {
      errcode: 0, data: { total: 2000, info: Array.from({ length: 100 }, (_, i) => ({
        audio_id: first + i, songname: 'P1 ' + (first + i), authors: [{ author_name: 'S' + (first + i) }],
        remark: 'P1', duration: 20, hash: String(first + i).padStart(32, '0'),
        filesize: 320044, '320filesize': 0, sqfilesize: 0, filesize_high: 0,
      })) },
    }
    const ids = [first, first + 1, first + 2]
    if (host === 'search.kuwo.cn') return {
      TOTAL: '3', abslist: ids.map(id => ({
        MUSICRID: 'MUSIC_' + id, SONGNAME: 'P1 ' + id, ARTIST: 'S' + id, ALBUM: 'P1', DURATION: 20,
        N_MINFO: 'level:normal,bitrate:128,format:mp3,size:1M',
      })),
    }
    if (host === 'songsearch.kugou.com') return {
      error_code: 0, data: { total: 2, lists: [first, first + 2].map(id => ({
        Audioid: id, OriSongName: 'P1 ' + id, Singers: [{ name: 'S' + id }], AlbumName: 'P1', Grp: [], Duration: 20,
        FileHash: String(id).padStart(32, '0'), FileSize: 320044, HQFileSize: 0, SQFileSize: 0, ResFileSize: 0,
      })) },
    }
    if (host === 'jadeite.migu.cn') return { code: '000000' }
    if (host === 'u.y.qq.com') return { code: 0, req: { code: 0, data: { body: { song: { list: [] } }, meta: { sum: 0 } } } }
    if (host?.endsWith('163.com')) return { code: 200, result: { songs: [] }, data: { totalCount: 0, resources: [] } }
    if (host === 'artistpicserver.kuwo.cn') return ''
  }
  require('node:http').request = require('node:https').request = (opts, callback) => {
    const req = new Writable({ autoDestroy: false, write: (_, __, done) => done() })
    req.abort = () => req.destroy()
    req.on('finish', () => {
      const data = response(opts.hostname || opts.host)
      if (data === undefined) return req.destroy(new Error('offline'))
      callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
        statusCode: 200, headers: { 'content-type': 'application/json' },
      }))
    })
    return req
  }
}

// 与 usePlay、播放器及事件钩子共用渲染进程的 performance.now()。IPC 只观察白名单调用，
// 绝不保存参数、返回值、异常文本或媒体地址。过期样本从预载保存参数取得截止时间，无需再次查询。
async function setupP1(origin, samples, tracksPerRound, sanitizeError) {
  const ipc = require('electron').ipcRenderer
  const invoke = ipc.invoke.bind(ipc)
  let active
  let playing
  const proto = HTMLMediaElement.prototype
  const src = Object.getOwnPropertyDescriptor(proto, 'src')
  Object.defineProperty(proto, 'src', { ...src, set(value) {
    if (value.startsWith(origin)) {
      const target = Number(value.slice(origin.length).split('/')[0])
      this.addEventListener('playing', () => {
        playing = { audio: this, target }
        if (active?.target === target) active.mark('playing')
      }, { capture: true })
    }
    src.set.call(this, value)
  } })

  ipc.invoke = (name, ...args) => {
    const op = active
    const source = name === 'winMain_request_user_api' && args[0].data.action === 'musicUrl'
    const save = name === 'winMain_save_music_url_cache'
    const read = name === 'winMain_get_music_url_cache'
    if (!op || !(source || save || read)) return invoke(name, ...args)
    const attempt = op.attempt
    const verify = read && op.preloading && op.saved
    if (save && op.preloading && Number.isFinite(args[0].expiresAt)) op.expiresAt = args[0].expiresAt
    const id = ++op.requestId
    const start = source ? 'urlSourceStart' : save ? 'urlCacheSaveStart' : verify ? 'preloadVerifyStart' : 'urlCacheRead'
    const done = source ? 'urlSourceDone' : save ? 'urlCacheSaveDone' : 'preloadVerifyDone'
    if (op.preloading && !op.fetching) {
      op.fetching = true
      op.mark('preloadState', 'fetching')
      op.mark('urlStart', 'standby')
    }
    if (source && !op.cacheRead && !op.refresh) op.mark('urlCacheMiss', 'memory')
    if (read && !verify) op.cacheRead = true
    if (source) op.primary ??= args[0].data.source
    op.mark(start, source ? (args[0].data.source === op.primary ? 'primary' : 'alternate') : 'sqlite', attempt, id)
    const promise = invoke(name, ...args)
    void promise.then(result => {
      if (save && result) op.saved = true
      if (read && !verify) op.mark(result ? 'urlCacheHit' : 'urlCacheMiss', 'sqlite', attempt, id)
      else op.mark(done, result ? 'success' : 'rejected', attempt, id)
    }, () => op.mark(read && !verify ? 'urlCacheError' : done, 'failed', attempt, id))
    return promise
  }

  window.p1Button = id => document.querySelector('#view .num button[aria-description="P1 ' + id + '"]')
  let scrollError
  window.p1Scroll = index => {
    scrollError = null
    let row, list, parent, rowHeight
    try {
      row = document.querySelector('#my-list .list-item')
      list = document.querySelector('#my-list .list')
      parent = list?.parentElement
      if (!row || !parent || !Number.isFinite(index)) return false
      rowHeight = row.getBoundingClientRect().height
      if (!Number.isFinite(rowHeight) || rowHeight <= 0) return false
      const top = index * rowHeight
      if (!Number.isFinite(top)) return false
      parent.scrollTop = top
      return true
    } catch (error) {
      // wait 只传回布尔值，Electron 还可能丢失异常详情。抛出前就地保存脱敏现场。
      const { name, message } = sanitizeError(error)
      scrollError = {
        name, message, hasRow: !!row, hasList: !!list, hasParent: !!parent,
        rowHeight: Number.isFinite(rowHeight) ? rowHeight : null,
      }
      throw new Error(message)
    }
  }
  window.p1ScrollState = () => {
    if (scrollError) return scrollError
    const list = document.querySelector('#my-list .list')
    return {
      hasRow: !!document.querySelector('#my-list .list-item'), hasList: !!list, hasParent: !!list?.parentElement,
      hash: location.hash.match(/^#\/(?:list|search)(?=[/?#]|$)/)?.[0] ?? null,
    }
  }
  window.p1Play = (opId, target, config) => new Promise(resolve => {
    active?.finish('cancelled', 'superseded')
    const row = { opId, events: [] }
    const { entry, preload } = config
    let trigger
    let confirmed = false
    const timeout = setTimeout(() => finish('timeout', 'deadline'), 8000)
    const finish = (outcome, reason) => {
      if (active !== op) return
      clearTimeout(timeout)
      clearTimeout(trigger)
      window.app_event.off('playbackStarted', started)
      delete window.__lxPlayTrace
      active = null
      if (outcome === 'success') {
        if (!confirmed || playing?.target !== target) reason = 'wrong-track'
        else if (playing.audio.paused || !(playing.audio.currentTime > 0)) reason = 'media-clock'
        else {
          // 仅在资源计时确实提供响应时间时采用。loadstart 不是首字节时间。
          const resource = performance.getEntriesByName(playing.audio.currentSrc).at(-1)
          if (resource?.responseStart > 0 && resource.startTime >= row.events[0].at) row.firstByteMs = resource.responseStart - resource.startTime
        }
      }
      row.outcome = reason && outcome === 'success' ? 'failed' : outcome
      if (!reason && outcome === 'failed') {
        const last = row.events.at(-1)
        if (last?.name === 'mediaError') reason = 'media-error'
        else if (last?.name === 'urlDone') reason = last.state === 'success' ? 'device-error' : 'url-error'
        else reason = 'selection-error'
      }
      if (reason) row.reason = reason
      row.events.push({ opId, attempt: op.attempt, at: performance.now(), name: 'outcome', state: row.outcome })
      resolve(row)
    }
    const started = ({ musicInfo }) => {
      if (confirmed || Number(musicInfo.meta.songId) !== target) return finish('failed', 'wrong-track')
      confirmed = true
    }
    const click = () => {
      if (op !== active || row.clickAt != null) return
      const button = entry === 'manual' ? playerButton('next') : p1Button(target)
      if (!button) return finish('failed', 'missing-button')
      if (preload === 'expired' && !(op.expiresAt <= Date.now())) return finish('failed', 'not-expired')
      row.clickAt = performance.now()
      button.click()
    }
    const record = mark => {
      if (op !== active || mark.opId !== opId) return
      const { name, state, attempt, at } = mark
      // 推进前一首的进度也会产生 waiting、canplay。仅保留曲尾基准和本操作已发出的 IPC 应答。
      if (attempt && attempt !== op.attempt && name !== 'selectionDone' && name !== 'ended' &&
          !mark.requestId && !(name === 'outcome' && state === 'cancelled')) return
      if (name === 'outcome') return finish(state)
      if (name === 'ended' && entry === 'natural') row.clickAt = at
      if (name === 'selectionDone') {
        op.attempt = attempt
        op.refresh = state === 'refresh'
      }
      if (name.startsWith('prepare')) mark.attempt = op.attempt
      if (name === 'urlStart') op.cacheRead = false
      if (name === 'urlDone' && state === 'success' && !op.cacheRead && !op.refresh &&
          !row.events.some(e => e.name === 'urlSourceStart')) row.events.push({ ...mark, name: 'urlCacheHit', state: 'memory' })
      if (name === 'preloadStart') op.preloading = true
      if (name === 'preloadInvalidated' && state === 'released' && op.expiresAt <= Date.now()) mark.state = 'expired'
      if (name === 'preloadState' && state === 'buffering') {
        row.events.push({ ...mark, name: 'urlDone', state: 'standby' })
        op.preloading = false
      }
      if (name === 'urlDone') op.preloading = false
      row.events.push(mark)
      // 在渲染进程中安排触发，不把主进程的轮询间隔算入交接。
      if (trigger != null || preload === 'observe') return
      if (preload === 'fetching' && name === 'urlSourceStart') trigger = setTimeout(click, 100)
      if (preload === 'buffering' && name === 'setResource') trigger = setTimeout(click, 30)
      if (name === 'preloadState' && state === 'ready') {
        if (config.skip) trigger = setTimeout(click, 0)
        if (preload === 'expired') trigger = setTimeout(click, 550)
        if (entry === 'natural') trigger = setTimeout(() => {
          // 只缩短等待尾音的时间，交接由原生 ended 和正式自动选曲触发。
          playing.audio.currentTime = playing.audio.duration - 0.2
        }, 0)
      }
    }
    const op = active = {
      opId, target, record, finish, attempt: 0, requestId: 0,
      mark(name, state, attempt = op.attempt, requestId) {
        record({ opId, attempt, at: performance.now(), name, state, requestId })
      },
    }
    window.__lxPlayTrace = op
    window.app_event.on('playbackStarted', started)
    if (!preload && !config.skip) click()
    else if (!playing || playing.audio.paused || !(playing.audio.duration > 10)) finish('failed', 'missing-lead')
    else {
      playing.audio.currentTime = playing.audio.duration - (config.remaining ?? 5)
      if (config.clickAfterMs) trigger = setTimeout(click, config.clickAfterMs)
    }
  })
  const musicInfos = Array.from({ length: samples * tracksPerRound }, (_, i) => ({
    id: 'kw_' + (1000 + i), source: 'kw', name: 'P1 ' + (1000 + i), singer: 'S', interval: '00:20',
    meta: { albumName: 'P1', songId: 1000 + i, qualitys: [{ type: '128k' }], _qualitys: { '128k': {} } },
  }))
  await invoke('player_list_music_add', { id: 'default', addMusicLocationType: 'bottom', musicInfos })
  // 只填磁盘，不经渲染端内存缓存。每轮使用独立目标，防止上轮命中污染。
  for (let i = 0; i < samples; i++) {
    const id = 1000 + tracksPerRound * i + 8
    const song = musicInfos[id - 1000]
    const release = JSON.stringify([song.id, song.source, song.name, song.singer, song.interval, song.meta])
    const providerRevision = JSON.stringify(['p1', require('node:crypto').createHash('sha256').update(release).digest('hex')])
    const now = Date.now()
    const saved = await invoke('winMain_save_music_url_cache', {
      providerId: 'user_api_p1', providerRevision, source: 'kw', quality: '128k', musicId: 'kw_' + id,
      url: origin + id + '/1.wav', requestSeq: 1, expiresAt: null, resolvedAt: now, lastUsedAt: now,
    })
    if (!saved) throw new Error('P1_CACHE_SEED')
  }
}

// 按相邻事件切分区间。每毫秒只分给一个阶段，点击前的预载不计入起播时间。
// 取址中的接管继续计取址，缓冲中的接管继续计媒体，已就绪的接管计到首次起播。
function p1Timing({ clickAt, events }) {
  const stages = { selection: 0, url: 0, media: 0, handoff: 0 }
  let phase = 'selection'
  let previous = Math.min(clickAt, events[0].at)
  let saving = 0, fetching = 0, writing = 0, locating = 0
  let resolving = false
  let saveMs = 0, saveWaitMs = 0, writeSourceOverlapMs = 0, writeUrlOverlapMs = 0, writeMs = 0, locateMs = 0
  for (const { name, at, state } of events) {
    const elapsed = at - previous
    const visible = Math.max(0, at - Math.max(clickAt, previous))
    stages[phase] += visible
    if (writing) writeMs += elapsed
    if (locating) locateMs += elapsed
    if (writing && fetching) writeSourceOverlapMs += elapsed
    if (writing && resolving) writeUrlOverlapMs += elapsed
    if (saving) {
      saveMs += elapsed
      if (phase === 'url' && !writing && !locating && !fetching) saveWaitMs += visible
    }
    previous = at
    if (name === 'playbackStarted') break
    switch (name) {
      case 'addListStart': writing++; break
      case 'addListDone': writing--; break
      case 'locateStart': locating++; break
      case 'locateDone': locating--; break
      case 'urlSourceStart': fetching++; break
      case 'urlSourceDone': fetching--; break
      case 'urlCacheSaveStart': saving++; break
      case 'urlCacheSaveDone': saving--; break
      case 'selectionDone': phase = state === 'standby' ? 'handoff' : 'url'; break
      case 'preloadActivate': phase = state === 'ready' ? 'handoff' : state === 'buffering' ? 'media' : 'url'; break
      case 'preloadState': if (state === 'none') phase = 'url'; break
      case 'urlStart': resolving = true; break
      case 'urlDone':
        resolving = false
        if (state === 'success') phase = 'media'
        break
    }
  }
  return { stages, totalMs: previous - clickAt, saveMs, saveWaitMs, writeMs, locateMs, writeUrlOverlapMs, writeSourceOverlapMs }
}

function p1Mismatch(row, config) {
  const { events, opId, clickAt } = row
  const has = (name, state) => events.some(e => e.name === name && (!state || e.state === state))
  const start = events.find(e => e.name === 'playbackStarted')
  const clock = events.find(e => e.name === 'clockAdvance')
  if (!Number.isFinite(clickAt) || !start || !clock || start.at < clickAt || clock.at < start.at ||
    events.some((e, i) => e.opId !== opId || !Number.isFinite(e.at) || (i && e.at < events[i - 1].at))) return 'invalid-clock'
  const selected = name => events.some(e => e.name === name && e.attempt === start.attempt)
  const standby = name => events.some(e => e.name === name && e.state === 'standby' && !e.attempt)
  const activated = has('preloadActivate', 'ready') || has('preloadActivate', 'buffering')
  if (!start.attempt || start.attempt !== clock.attempt || !selected('selectionDone') ||
      !['setResource', 'loadstart', 'canplay'].every(name => selected(name) || (activated && standby(name)))) return 'media-attempt'
  if (!has('playStart', config.entry)) return 'entry'
  const online = config.entry === 'online' || config.entry === 'single'
  if (has('addListStart') !== online || has('addListDone') !== online || has('locateDone', 'success') !== !config.preload) return 'selection'
  if (has('prepareStart') !== (config.entry === 'online')) return 'prepare'
  if (config.toggle && (!has('prepareError') || row.toggleCount !== 1 || row.requestCount !== 2)) return 'fallback'
  if (config.cache && (!has('urlCacheHit', config.cache) || row.requestCount)) return 'cache'
  if (config.entry === 'natural' && !has('ended')) return 'ended'
  if (config.preload && has('preloadVerifyStart')) return 'redundant-cache-read'
  if (config.preload === 'expired') {
    if (!has('preloadInvalidated', 'expired') || !has('preloadState', 'none') || row.requestCount !== 2) return 'expiry'
    if (!has('preloadMiss', 'expiring')) return 'expiry-reason'
  } else if (config.preload === 'observe') {
    if (!has('preloadActivate') && !has('preloadMiss')) return 'missing-handoff'
  } else if (config.preload && (!has('preloadActivate', config.preload) || has('preloadMiss'))) return 'handoff'
  if (config.skip && (!has('preloadState', 'ready') || !has('preloadInvalidated', 'released') ||
      has('preloadActivate') || row.requestCount !== 2 || !row.skippedBytes)) return 'skip'
  if (config.interrupt && (!row.breaks || !has('mediaError') || !row.retryCount)) return 'interruption'
  if (!config.cache && (!row.requestCount || !has('urlCacheSaveDone'))) return 'missing-request'
}

function p1Summary(raw, config) {
  const sum = key => raw.every(row => Number.isFinite(row[key])) ? raw.reduce((n, row) => n + row[key], 0) : null
  const successes = raw.filter(row => row.outcome === 'success')
  const failures = raw.filter(row => row.outcome !== 'success').map(({ opId, outcome, reason }) => ({ opId, outcome, reason }))
  const timing = successes.map(p1Timing)
  const median = values => values.length ? statistics(values).p50Ms : null
  const misses = { not_triggered: 0, queued: 0, expiring: 0, device_changed: 0, candidate_changed: 0, media_failed: 0 }
  const recoveryMs = []
  let unresolvedWaits = 0
  for (const row of raw) {
    let waiting
    for (const { name, state, at } of row.events) {
      if (name === 'preloadMiss') misses[state]++
      if (name === 'waiting') waiting ??= at
      if (name === 'playing' && waiting != null) {
        recoveryMs.push(at - waiting)
        waiting = undefined
      }
    }
    if (waiting != null) unresolvedWaits++
  }
  const stageP50Ms = Object.fromEntries(['selection', 'url', 'media', 'handoff'].map(key => [key, median(timing.map(t => t.stages[key]))]))
  const bottlenecks = Object.keys(stageP50Ms).filter(key => stageP50Ms[key] != null).sort((a, b) => stageP50Ms[b] - stageP50Ms[a])
  const stats = b0Statistics(timing.map(t => t.totalMs), failures, sum('requestCount'))
  return {
    ...config, ...stats, failureRate: stats.samples ? failures.length / stats.samples : null,
    cancelledCount: failures.filter(row => row.outcome === 'cancelled').length,
    timeoutCount: failures.filter(row => row.outcome === 'timeout').length,
    retryCount: sum('retryCount'), toggleCount: sum('toggleCount'), mediaRequestCount: sum('mediaRequests'),
    responseBytes: sum('responseBytes'), waitingCount: sum('waitingCount'),
    rangeRequests: sum('rangeRequests'), resumeRangeRequests: sum('resumeRangeRequests'),
    duplicateBytes: sum('duplicateBytes'), skippedBytes: sum('skippedBytes'),
    preloadMisses: misses, recoveryMs, recoveryP50Ms: median(recoveryMs), unresolvedWaits,
    cacheSaveFailureCount: raw.reduce((n, row) => n + row.events.filter(e => e.name === 'urlCacheSaveDone' && e.state !== 'success').length, 0),
    stageP50Ms, bottlenecks,
    writeP50Ms: median(timing.map(t => t.writeMs)), locateP50Ms: median(timing.map(t => t.locateMs)),
    writeUrlOverlapP50Ms: median(timing.map(t => t.writeUrlOverlapMs)),
    writeSourceOverlapP50Ms: median(timing.map(t => t.writeSourceOverlapMs)),
    urlCacheSaveP50Ms: median(timing.map(t => t.saveMs)), urlCacheSaveWaitP50Ms: median(timing.map(t => t.saveWaitMs)),
    clickToClockP50Ms: median(successes.map(row => row.events.find(e => e.name === 'clockAdvance').at - row.clickAt)),
    firstByteP50Ms: median(successes.map(row => row.firstByteMs).filter(Number.isFinite)),
    raw,
  }
}
module.exports.p1Timing = p1Timing
module.exports.p1Summary = p1Summary

// 异常可能回显执行脚本、曲目和地址。只保留已知错误片段和栈位置，不输出原始文本。
function p1InvokeError(error) {
  const { name, message, stack } = error ?? {}
  const types = [
    'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError',
    'DOMException', 'InvalidStateError', 'DataCloneError', 'AbortError', 'NotAllowedError', 'NotSupportedError', 'SecurityError', 'TimeoutError',
  ]
  const detail = typeof message === 'string' ? message : typeof error === 'string' ? error : ''
  const patterns = [
    /Cannot (?:read|set) properties of (?:null|undefined)(?: \((?:reading|setting) '(?:parentElement|scrollTop|getBoundingClientRect|audio|duration|currentTime|paused)'\))?/,
    /Failed to set the 'currentTime' property on 'HTMLMediaElement'(?:: The provided double value is non-finite\.)?/,
    /(?:p1Scroll|p1Button|p1Play|playerButton) is not (?:defined|a function)/,
    /Failed to execute 'querySelector' on 'Document'|Timeout|Script failed to execute|Object has been destroyed/,
    /(?:An object )?could not be cloned|Failed to serialize arguments/,
  ]
  const frame = /(?:runtime-perf\.cjs|library-view\.electron\.cjs|<anonymous>|node:electron\/js2c\/(?:browser_init|renderer_init)):\d{1,6}:\d{1,9}(?=\)?$)/gm
  return {
    name: types.includes(name) ? name : 'Unknown',
    message: patterns.map(pattern => detail.match(pattern)?.[0]).find(Boolean) ?? '[redacted]',
    stack: typeof stack === 'string' ? stack.match(frame)?.slice(0, 5) ?? [] : [],
  }
}

async function p1Stages({ wc, js, wait, p1 }) {
  const samples = process.argv.includes('--full') ? 20 : 3
  const groups = Object.fromEntries(Object.keys(p1Cases).map(key => [key, []]))
  const report = {
    ...b0Metadata('electron-prod', 'synthetic-only'), electron: process.versions.electron,
    samples, p1: {}, realSource: 'unmeasured', physicalAudio: 'unmeasured',
    mediaByteBasis: 'protocol-response-body', receivedBytes: null,
  }
  let operation = 0
  const measure = async(name, target) => {
    p1.phase = name
    const config = { ...baseline, ...p1Cases[name] }
    const opId = ++operation
    const job = p1.begin(config, target)
    const targetOffset = target - (config.entry === 'online' || config.entry === 'single' ? 1 : 1000)
    let step
    let row
    try {
      if (config.entry === 'playlist') {
        step = 'p1Scroll'
        await wait('p1Scroll(' + targetOffset + ')')
        step = 'p1Button'
        await wait('p1Button(' + target + ')')
      }
      step = 'p1Play'
      row = await js('p1Play(' + opId + ',' + target + ',' + JSON.stringify(config) + ')')
    } catch (error) {
      const detail = { phase: name, step, opId, targetOffset, error: p1InvokeError(error) }
      if (step === 'p1Scroll') {
        try {
          detail.scroll = await js('p1ScrollState()')
        } catch (diagnosticError) {
          detail.diagnosticError = p1InvokeError(diagnosticError)
        }
      }
      console.error('P1 invoke', JSON.stringify(detail))
      row = { opId, outcome: 'failed', reason: 'invoke', events: [] }
    }
    const count = (name, state) => row.events.filter(e => e.name === name && (!state || e.state === state)).length
    Object.assign(row, {
      requestCount: count('urlSourceStart'), retryCount: count('selectionDone', 'refresh'),
      toggleCount: count('urlSourceToggle'), waitingCount: count('waiting'),
      mediaRequests: job.mediaRequests, responseBytes: job.responseBytes, breaks: job.breaks,
      rangeRequests: job.rangeRequests, resumeRangeRequests: job.resumeRangeRequests,
      duplicateBytes: job.duplicateBytes, skippedBytes: job.skippedBytes,
    })
    if (job.mismatch || job.requests !== row.requestCount || row.opId !== opId) row.reason = 'request-mismatch'
    if (row.outcome === 'success') row.reason ??= p1Mismatch(row, config)
    if (row.reason && row.outcome === 'success') {
      row.outcome = 'failed'
      row.events.at(-1).state = 'failed'
    }
    groups[name].push(row)
    if (row.reason === 'invoke' || row.outcome === 'timeout') throw new Error('P1_INCOMPLETE')
  }
  try {
    wc.session.protocol.handle('https', p1.respond)
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => done({ cancel: !url.startsWith(p1Origin) }))
    await wait('lx.apiInitPromise[1]')
    assert.ok(await js('lx.apiInitPromise[0]'))
    await js('(' + setupP1Search.toString() + ')()')
    await js(`(${setupP1})(${JSON.stringify(p1Origin)}, ${samples}, ${tracksPerRound}, ${p1InvokeError})`)
    if (boardOnly) {
      for (let page = 1; page <= samples; page++) {
        const id = await js('p1Board(' + page + ')')
        await wait('p1Button(' + id + ')')
        await measure('board', id)
      }
    } else {
      for (let i = 0; i < samples; i++) {
        p1.phase = 'search'
        const first = 1 + i * 3
        await js('p1Search(' + first + ')')
        await wait('p1Button(' + first + ') && p1Button(' + (first + 1) + ') && p1Button(' + (first + 2) + ') && document.querySelectorAll("#view [data-source-index]").length === 2')
        await measure('online', first)
        await measure('single', first + 1)
        await measure('fallback', first + 2)
      }
      p1.phase = 'list'
      await js("location.hash = '#/list?id=default'")
      await wait('document.querySelector("#my-list .list-item")')
      for (let i = 0; i < samples; i++) {
        const first = 1000 + tracksPerRound * i
        await measure('playlist', first)
        await measure('manual', first + 1)
        await measure('buffering', first + 2)
        await measure('natural', first + 3)
        await measure('expired', first + 4)
        await measure('cache', first)
        await measure('fast', first + 5)
        await measure('slow', first + 6)
        await measure('interrupted', first + 7)
        await measure('sqlite', first + 8)
        await measure('weakManual', first + 9)
        await measure('weakNatural', first + 10)
        await measure('weakSkip', first + 12)
      }
    }
  } finally {
    for (const [name, rows] of Object.entries(groups)) report.p1[name] = p1Summary(rows, { ...baseline, ...p1Cases[name] })
    await new Promise((resolve, reject) => {
      process.stdout.write(JSON.stringify(report) + '\n', error => error ? reject(error) : resolve())
    })
  }
  for (const [name, group] of Object.entries(report.p1)) {
    p1.phase = name
    assert.equal(group.samples, samples)
    // 保存异常与播放失败分开统计。正常负载的测量要求隔离库确实可写。
    assert.equal(group.cacheSaveFailureCount, 0)
    assert.ok(group.raw.every(row => row.outcome === 'success' ||
      (group.interrupt && row.outcome === 'failed' && row.reason === 'media-error' && row.breaks && row.retryCount)))
  }
}
