// 在已构建的隔离副本中执行 node tests/library-view.electron.cjs。
// 加 --full 采样空歌单内存和重复打开时间。仅统计 DOM 就绪，不含实际绘制。
// 可将 LX_LIBRARY_SHOTS 指向已有的临时目录以保留界面截图。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

// npm run test:perf:runtime -- --b0-stages --size=5000 [--full] [--long]
// npm run test:perf:runtime -- --p1-stages [--full]
// npm run test:perf:runtime -- --s2-prewarm [--full]（固定 50k 长文本）
const prewarm = process.argv.includes('--s2-prewarm')
const stages = prewarm || process.argv.includes('--b0-stages')
const playback = process.argv.includes('--p1-stages')
const runtime = stages || playback || process.argv.includes('--runtime')
if (prewarm) assert.ok(!['--b0-stages', '--p1-stages', '--handoff'].some(flag => process.argv.includes(flag)), '--s2-prewarm 需单独运行')
if (playback) assert.ok(!stages && !process.argv.includes('--handoff'), '--p1-stages 与 --handoff、--b0-stages 需分开运行')
const size = stages ? Number(process.argv.find(arg => arg.startsWith('--size='))?.slice(7) ?? (prewarm ? 50000 : 5000)) : 50000
if (stages) {
  if (prewarm) assert.equal(size, 50000, '--s2-prewarm 固定测量 50000 首')
  assert.ok([1000, 5000, 50000].includes(size), '--size 只支持 1000、5000 或 50000')
  assert.ok(!process.argv.includes('--handoff'), '--handoff 与 --b0-stages 需分开运行')
}
if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-library-view-'))
  try {
    const launch = pass => require('node:child_process').spawnSync(require('electron'), [
      '--user-data-dir=' + dir, '--mute-audio', __filename, ...process.argv.slice(2), pass,
    ], {
      timeout: runtime ? 300000 : 90000,
      killSignal: 'SIGKILL',
      stdio: 'inherit',
      env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_LIBRARY_DIR: dir },
    })
    const passes = playback ? ['p1'] : process.argv.includes('--handoff') ? ['handoff'] : ['seed', stages ? 'stages' : 'measure']
    for (const pass of runtime ? passes : ['view']) {
      const run = launch(pass)
      assert.equal(run.status, 0, run.error?.message ?? run.signal ?? 'library view')
    }
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }
} else {
  const dir = process.env.LX_LIBRARY_DIR
  assert.ok(dir && dir === process.env.HOME && path.basename(dir).startsWith('lx-library-view-'))
  const { app, ipcMain, globalShortcut, safeStorage } = require('electron')
  if (stages || playback) {
    // 单独的分阶段入口只向 stdout 写一份报告，启动日志和 PASS 提示走 stderr。
    console.log = console.error
    const threads = require('node:worker_threads')
    threads.Worker = class extends threads.Worker {
      constructor(url, options) {
        const database = String(url).includes('dbService.worker')
        if (database && stages) {
          options = {
            ...options, stdout: true, workerData: { ...options?.workerData, b0Trace: true },
            execArgv: [...(options?.execArgv ?? []), '--require', require.resolve('./library-perf-worker.cjs')],
          }
        } else if (database) options = { ...options, stdout: true }
        super(url, options)
        if (database) this.stdout.pipe(process.stderr)
      }
    }
  }
  const probe = runtime && process.argv.includes('--memory') && process.argv.at(-1) === 'measure'
    ? require('./runtime-memory.cjs')() : null
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  globalShortcut.register = () => false
  safeStorage.isAsyncEncryptionAvailable = async() => false
  app.on('browser-window-created', (_, win) => {
    win.show = () => {}
    if (runtime) {
      win.setOpacity(0)
      win.setIgnoreMouseEvents(true)
    }
  })
  if (!runtime) {
    app.commandLine.appendSwitch('disable-background-timer-throttling')
    app.commandLine.appendSwitch('disable-renderer-backgrounding')
  }
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  const p1 = playback ? require('./runtime-perf.cjs').createP1Fixture() : null

  const instrument = () => {
    const { Writable } = require('node:stream')
    require('node:http').request = require('node:https').request = () => {
      const request = new Writable({ write: (_, __, done) => done() })
      request.abort = () => request.destroy()
      request.on('finish', () => request.destroy(new Error('offline')))
      return request
    }
  }
  const calls = []
  const writes = []
  const moves = []
  let recording = false
  let fullReads = 0
  let failPage = false
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, fn) => handle(name, async(event, data) => {
    probe?.record(name, data)
    const fixture = p1?.handle(name, data, event.sender)
    if (fixture !== undefined) return fixture
    if (name === 'winMain_get_data' && data === 'viewPrevState') return { url: '/list', query: { id: 'love' } }
    if (recording) {
      if (name === 'player_list_music_get' && data === 'default') fullReads++
      if (name === 'player_list_query' && data.listId === 'default') {
        calls.push(data)
        if (data.type === 'page' && failPage) {
          failPage = false
          throw new Error('Simulated page read failure')
        }
      }
      if (name === 'player_list_music_remove') writes.push(data)
      if (name === 'player_list_music_move') moves.push(data)
    }
    const start = stages && name === 'player_list_query' ? performance.now() : null
    const result = await fn(event, data)
    if (start != null && result.b0Trace) result.b0Trace.mainMs = performance.now() - start
    if (name === 'common_get_app_setting') {
      await event.sender.executeJavaScript('(' + instrument.toString() + ')()')
      Object.assign(result, {
        'common.isAgreePact': true,
        'common.langId': 'zh-cn',
        'list.isSaveScrollLocation': true,
        'download.enable': false,
        'search.isShowHotSearch': false,
        ...p1?.settings,
      })
    }
    return result
  })
  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (name, fn) => name === 'winMain_update_check' ? ipcMain : on(name, fn)
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }))
    wc.on('did-finish-load', () => {
      if (!wc.getURL().includes('/index.html')) return
      wc.setBackgroundThrottling(false)
      const errors = []
      wc.on('console-message', ({ message }) => {
        if (message.includes('Uncaught')) errors.push(playback ? 'renderer-error' : message)
      })
      run(wc).then(() => {
        assert.deepEqual(errors, [])
        console.log(runtime ? 'PASS 运行性能采样 ' + process.argv.at(-1) : 'PASS 50000 首歌单分页、菜单、跨页批量、定位和失败恢复')
        app.exit(0)
      }).catch(async error => {
        if (playback) {
          // 错误对象、页面内容和截图都可能含曲目信息。
          console.error('P1', p1.phase, errors.length ? 'renderer-error' : 'failed')
          return app.exit(1)
        }
        console.error(error, errors, calls.slice(-6), await wc.executeJavaScript('[location.hash, document.body.innerText.slice(0, 350)]'))
        await capture(wc, 'library-failure')
        app.exit(1)
      })
    })
  })

  async function capture(wc, name) {
    if (!process.env.LX_LIBRARY_SHOTS) return
    await delay(250)
    const image = await wc.capturePage()
    fs.writeFileSync(path.join(process.env.LX_LIBRARY_SHOTS, name + '.png'), image.toPNG())
  }

  async function run(wc) {
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const js = code => wc.executeJavaScript(code, true)
    const wait = async code => {
      for (let i = 0; i < 240; i++) {
        if (await js('!!(' + code + ')')) return
        await delay(40)
      }
      throw new Error('Timeout: ' + code)
    }
    const key = (keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    const mod = [process.platform === 'darwin' ? 'meta' : 'control']
    await wait('document.querySelector("#toolbar input") && location.hash.length > 3')
    await js("location.hash = '#/list?id=love'")
    await wait('document.querySelector("#my-list [aria-label=我的收藏][aria-selected=true]")')
    if (runtime) return require('./runtime-perf.cjs')({ wc, js, wait, key, mod, dir, probe, size, p1 })
    const profile = process.argv.includes('--full')
    if (profile) {
      await delay(700)
      const main = (await process.getProcessMemoryInfo()).private
      const render = await js('require("node:process").getProcessMemoryInfo().then(info => info.private)')
      console.log('空歌单主进程和主窗口私有内存合计', ((main + render) / 1024).toFixed(2), 'MiB')
    }
    await js(`
      window.rows = () => [...document.querySelectorAll('#my-list .list-item')]
      window.row = id => rows().find(el => el.querySelector('.name > .name').textContent === '分页曲目 ' + id)
      window.scroller = () => document.querySelector('#my-list .list')?.parentElement
      window.selectRow = (id, shift = false) => row(id).dispatchEvent(new MouseEvent('click', {
        bubbles: true, shiftKey: shift, metaKey: !shift, ctrlKey: !shift
      }))
      window.openRow = id => row(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 350, clientY: 155 }))
      window.choice = name => [...document.querySelectorAll('[role=toolbar][aria-hidden=false] li')].find(el => el.ariaLabel === name)
      window.insertRows = (start, length, addMusicLocationType) => require('electron').ipcRenderer.invoke('player_list_music_add', {
        id: 'default', addMusicLocationType, musicInfos: Array.from({length}, (_, i) => ({
          id: 'wy_' + (start+i), source: 'wy', name: '分页曲目 ' + (start+i), singer: '合成歌手', interval: '03:25',
          meta: { songId: start+i, albumName: '分页专辑', qualitys: [], _qualitys: {} }
        }))
      })
      insertRows(1, 50000, 'bottom')
    `)
    recording = true
    // 常规验收在导入刚提交时马上打开。独立测量时等批写和启动任务完成后再点击。
    if (profile) await delay(400)
    const firstOpen = await js(`
      window.timeOpen = () => new Promise((resolve, reject) => {
        const button = document.querySelector('#my-list [aria-label=试听列表]')
        const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('首屏未显示')) }, 10000)
        const observer = new MutationObserver(() => {
          if (!row(1)) return
          const elapsed = performance.now() - start
          clearTimeout(timeout)
          observer.disconnect()
          resolve(elapsed)
        })
        observer.observe(document.querySelector('#my-list'), { childList: true, subtree: true })
        const start = performance.now()
        button.click()
      })
      timeOpen()
    `)
    console.log('50000 首合成歌单，点击至首行进入 DOM', firstOpen.toFixed(2), 'ms')
    await wait('row(1) && scroller()?.scrollHeight > 1000000')
    const first = calls.find(call => call.type === 'page')
    assert.equal(first.offset, 0)
    assert.equal(first.limit, 100)
    assert.ok(await js('rows().length < 100'))
    assert.ok(calls.every(call => call.type === 'page' || call.type === 'summary'))
    if (profile) {
      const times = []
      for (let i = 0; i < 20; i++) {
        await js('document.querySelector("#my-list [aria-label=我的收藏]").click()')
        await wait('!rows().length && location.hash.includes("love")')
        await delay(60)
        times.push(await js('timeOpen()'))
        await delay(80)
      }
      times.sort((a, b) => a - b)
      assert.equal(calls.filter(call => call.type === 'page' && call.offset === 0).length, 1)
      console.log('再次打开 20 次，点击至首行进入 DOM（ms）', {
        p50: (times[9] + times[10]) / 2, p95: times[18], max: times[19],
      })
    }
    await require('./song-table.cjs')({ js, wait, key, capture, wc }, 'personal')
    await js(`
      window.lineHeight = row(1).getBoundingClientRect().height
      window.jump = n => { scroller().scrollTop = (n - 1) * lineHeight }
      window.firstVisible = () => Math.round(scroller().scrollTop / lineHeight)
      scroller().scrollTop = scroller().scrollHeight
    `)
    await wait('row(50000)')
    assert.ok(calls.some(call => call.type === 'page' && call.offset === 49900 && call.revision))
    assert.ok(!await js('row(1)'))
    await capture(wc, 'library-bottom')
    await js('jump(98)')
    await wait('row(99) && row(103)')
    await js('selectRow(99); selectRow(103, true); openRow(103)')
    await wait('choice("移除（5 首）")')
    await js('choice("移除（5 首）").click()')
    await wait('document.querySelectorAll("[data-lx-modal] footer button").length >= 2')
    await js('document.querySelectorAll("[data-lx-modal] footer button")[1].click()')
    await wait('row(104)?.querySelector(".num span")?.textContent === "99"')
    assert.deepEqual(writes[0].ids, ['wy_99', 'wy_100', 'wy_101', 'wy_102', 'wy_103'])
    assert.ok(writes[0].expectedRevision)
    assert.ok(!calls.some(call => call.type === 'tracks'))
    await js('scroller().focus()')
    key('A', mod)
    await wait('row(104).classList.contains("active")')
    await js('selectRow(104); jump(42000)')
    await wait('row(42005)?.classList.contains("active")')
    await js('openRow(42005)')
    await wait('choice("移除（49994 首）")')
    key('Escape')
    await wait('!choice("移除（49994 首）")')
    await js('row(42005).click(); scroller().focus()')
    key('F', mod)
    await wait('document.activeElement.matches("input.ignore-esc")')
    await js(`
      window.filter = document.activeElement
      filter.value = '分页曲目 34567'
      filter.dispatchEvent(new Event('input', { bubbles: true }))
    `)
    await wait('document.querySelector("#view h3") && [...document.querySelectorAll("#view h3")].some(el => el.textContent.includes("分页曲目 34567"))')
    key('Down')
    key('Enter')
    await wait('row(34567)')
    assert.ok(calls.some(call => call.type === 'search' && call.revision && call.limit === 100))
    assert.ok(calls.some(call => call.type === 'index' && call.id === 'wy_34567'))
    await js('jump(32000)')
    await wait('row(32005) && firstVisible() === 31999')
    await js('document.querySelector("#my-list [aria-label=我的收藏]").click()')
    await wait('!rows().length && location.hash.includes("love")')
    await js("insertRows(50001, 1, 'top')")
    failPage = true
    await js('document.querySelector("#my-list [aria-label=试听列表]").click()')
    await wait('document.querySelector("#my-list [role=alert] button")')
    await js('document.querySelector("#my-list [role=alert] button").click()')
    await wait('row(32005) && firstVisible() === 32000')
    assert.equal(fullReads, 0)
    assert.equal(writes.length, 1)
    await capture(wc, 'library-restored')
    // 页内改动使旧选区失效。此时不允许沿用已打开的弹窗发送移动。
    await js(`
      window.moveTarget = () => document.querySelector('[aria-label="把这些歌曲移动到「我的收藏」"]')
      jump(96)
    `)
    await wait('row(98) && row(107)')
    const openMove = async() => {
      await js('selectRow(98); selectRow(107, true); openRow(107)')
      await wait('choice("移动到...（5 首）")')
      await js('choice("移动到...（5 首）").click()')
      await wait('moveTarget() && !moveTarget().disabled')
    }
    await openMove()
    await capture(wc, 'library-move')
    await js("insertRows(50002, 1, 'bottom')")
    await wait('!moveTarget() && row(98) && row(107)')
    assert.equal(moves.length, 0)
    await openMove()
    await js('moveTarget().click()')
    await wait('!moveTarget() && row(108) && !row(107)')
    assert.equal(moves.length, 1)
    assert.deepEqual(moves[0].musicInfos.map(song => song.id), ['wy_98', 'wy_104', 'wy_105', 'wy_106', 'wy_107'])
    assert.ok(moves[0].expectedRevision)
    assert.equal(moves[0].toId, 'love')
    assert.equal(fullReads, 0)
  }

  require('../dist/main.js')
}
