// 复用 library-view 的隔离启动、离线网络和快捷键。导入与测量分进程，避免把导入峰值算作后台内存。
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { statistics } = require('./library-perf.cjs')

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

async function seed(js, dir) {
  const wav = signal(process.argv.includes('--playing') ? 180 : 120)
  const files = ['a.wav', 'b.wav'].map(name => path.join(dir, name))
  for (const file of files) fs.writeFileSync(file, wav)
  await js(`
    const files = ${JSON.stringify(files)}
    const long = ${process.argv.includes('--long')}
    require('electron').ipcRenderer.invoke('player_list_music_add', {
      id: 'default', addMusicLocationType: 'bottom',
      musicInfos: Array.from({ length: 50000 }, (_, i) => ({
        name: '曲目 ' + i + (long ? ' (Acoustic Session 2025 · 海边的夏夜与清晨)' : ''),
        singer: '歌手 ' + i % 100, interval: '02:00',
        ...(i < 2 ? {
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

module.exports = async({ wc, js, wait, key, mod, dir, probe }) => {
  if (process.argv.at(-1) === 'seed') return seed(js, dir)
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
  const title = i => JSON.stringify('曲目 ' + i + (process.argv.includes('--long') ? ' (Acoustic Session 2025 · 海边的夏夜与清晨)' : ''))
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
    const ipc = require('electron').ipcRenderer
    const invoke = ipc.invoke.bind(ipc)
    ipc.invoke = (name, ...args) => {
      if (name === 'winMain_request_user_api' && args[0].data.action === 'musicUrl') {
        calls++
        window.requestAt = performance.now()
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
  const samples = []
  for (let i = 1; i <= 10; i++) {
    await wait('currentAudio.currentTime > 0 && currentAudio.currentTime < 5')
    const before = await js('calls')
    await js('currentAudio.currentTime = currentAudio.duration - 5')
    await wait('calls > ' + before)
    const sample = await timed(`new Promise(resolve => setTimeout(() => {
      resolve(timeTrack('网络 ${i}', () => playerButton('next').click()))
    }, Math.max(0, requestAt + 100 - performance.now())))`)
    samples.push(sample)
    assert.equal(await js('calls'), before + 1, '手动切歌重复取址')
  }
  console.log(JSON.stringify({ coldMs, manual: statistics(samples), requests: await js('calls') }))
}
