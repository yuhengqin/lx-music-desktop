// 构建后运行 node tests/lyric-window-isolation.electron.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-lyric-'))
  try {
    const run = require('node:child_process').spawnSync(require('electron'), [
      '--user-data-dir=' + dir, '--mute-audio', __filename,
    ], {
      timeout: 60000,
      stdio: 'inherit',
      env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_LYRIC_DIR: dir },
    })
    if (run.error) throw run.error
    assert.equal(run.status, 0, '歌词窗口测试失败')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
} else {
  const dir = process.env.LX_LYRIC_DIR
  assert.ok(dir && dir === process.env.HOME && path.basename(dir).startsWith('lx-lyric-'))
  const { app, BrowserWindow, ipcMain, globalShortcut, safeStorage } = require('electron')
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads', 'crashDumps', 'temp']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  globalShortcut.register = () => false
  safeStorage.isAsyncEncryptionAvailable = async() => false
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  const ignored = new WeakMap()
  app.on('browser-window-created', (_, win) => {
    win.show = () => {}
    const setIgnoreMouseEvents = win.setIgnoreMouseEvents.bind(win)
    win.setIgnoreMouseEvents = (value, options) => {
      setIgnoreMouseEvents(value, options)
      ignored.set(win, value)
    }
  })
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  const errors = []
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }))
    wc.on('preload-error', (_, file, error) => errors.push([file, error.message]))
    wc.on('console-message', ({ level, message }) => {
      if (wc.getURL().includes('/lyric.html') && (level === 'error' || level === 3)) errors.push(message)
    })
  })

  let step = '主窗口初始化'
  function fail(error) {
    console.error(step, error, errors)
    app.exit(1)
  }
  setTimeout(() => fail(new Error('歌词窗口测试超时')), 45000)
  async function wait(label, check) {
    step = label
    for (;;) {
      assert.deepEqual(errors, [])
      const result = await check()
      if (result) return result
      await delay(50)
    }
  }

  async function run(main) {
    // 观察应用建立的真实通道，保留主窗口原有的消息处理。
    await main.executeJavaScript(`{
      const ipc = require('electron').ipcRenderer
      window.lyricRequests = []
      ipc.on('winMain_process_new_desktop_lyric_client', event => {
        const [port] = event.ports
        window.lyricPort = port
        port.addEventListener('message', ({ data }) => window.lyricRequests.push(data.action))
      })
      ipc.invoke('common_set_app_setting', {
        'desktopLyric.enable': true,
        'desktopLyric.pauseHide': true,
        'desktopLyric.isHoverHide': false,
        'desktopLyric.audioVisualization': true,
      })
    }`)
    const win = await wait('打开歌词窗口', () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/lyric.html')))
    const js = code => win.webContents.executeJavaScript(code)
    assert.deepEqual(await js(`[typeof require, typeof process, typeof window.lxLyric, typeof window.lxLyric?.readyForMainWindowChannel]`),
      ['undefined', 'undefined', 'object', 'function'])
    const received = action => main.executeJavaScript(`window.lyricRequests.includes(${JSON.stringify(action)})`)
    const push = (action, data) => main.executeJavaScript(`window.lyricPort.postMessage(${JSON.stringify({ action, data })})`)
    const hasLine = text => js(`Array.from(document.querySelectorAll('.line-content')).some(el => el.textContent.includes(${JSON.stringify(text)}))`)
    await wait('请求歌曲信息', () => received('get_info'))
    await push('set_info', {
      id: 'test', name: '测试', album: '', singer: '', isPlay: false, line: 0, played_time: 0,
      lrc: '[00:00.00]初始歌词', tlrc: null, rlrc: null, lxlrc: null,
    })
    await wait('渲染歌曲信息', () => hasLine('初始歌词'))
    await push('set_lyric', { lrc: '[00:00.00]更新歌词', tlrc: null, rlrc: null, lxlrc: null })
    await wait('更新歌词', () => hasLine('更新歌词'))
    await wait('暂停时隐藏', () => js("!!document.querySelector('#container.hide')"))
    await push('set_play', 0)
    await wait('播放时显示', () => js("!!document.querySelector('#container:not(.hide)')"))
    await wait('请求频谱', () => received('get_analyser_data_array'))
    await push('set_pause')
    await wait('再次暂停', () => js("!!document.querySelector('#container.hide')"))
    win.webContents.send('common_theme_change', { theme: { colors: { '--test-lyric-color': '#123456' } } })
    await wait('同步主题', () => js("getComputedStyle(document.documentElement).getPropertyValue('--test-lyric-color').trim() === '#123456'"))
    await js("window.lxLyric.updateSetting({ 'desktopLyric.pauseHide': false })")
    await wait('同步设置', () => js("!!document.querySelector('#container:not(.hide)')"))
    await push('set_stop')
    await wait('停止后清空歌词', async() => !await hasLine('更新歌词'))
    const update = patch => main.executeJavaScript(`require('electron').ipcRenderer.invoke('common_set_app_setting', ${JSON.stringify(patch)})`)
    await update({ 'desktopLyric.isLock': true })
    await update({ 'desktopLyric.isLock': false })
    assert.equal(ignored.get(win), false)
    await update({ 'desktopLyric.enable': false })
    await wait('停用桌面歌词', () => win.isDestroyed())
    await update({ 'desktopLyric.isLock': true })
    // 保持测试窗口不可见，仅模拟主窗口的全屏状态。
    const mainWindow = BrowserWindow.fromWebContents(main)
    const isFullScreen = mainWindow.isFullScreen
    mainWindow.isFullScreen = () => true
    const created = []
    global.lx.event_app.on('desktop_lyric_window_created', win => created.push(win))
    await update({ 'desktopLyric.enable': true, 'desktopLyric.fullscreenHide': true })
    assert.equal(created.length, 0)
    mainWindow.isFullScreen = isFullScreen
    global.lx.event_app.main_window_fullscreen(false)
    const reopened = await wait('退出全屏恢复锁定歌词', () => ignored.get(created[0]) && created[0])
    await update({ 'desktopLyric.isLock': false })
    await wait('解锁后取消鼠标穿透并显示控制栏', async() =>
      ignored.get(reopened) === false && reopened.webContents.executeJavaScript(`(() => {
        const bar = document.querySelector('#container:not(.lock) .control-bar')
        return bar && getComputedStyle(bar).display !== 'none'
      })()`))
    assert.equal(created.length, 1)
    assert.deepEqual(errors, [])
    console.log('桌面歌词隔离与通道测试通过')
    app.exit(0)
  }

  ipcMain.once('winMain_inited', event => { run(event.sender).catch(fail) })
  require('../dist/main.js')
}
