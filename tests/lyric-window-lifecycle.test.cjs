const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { WIN_LYRIC_RENDERER_EVENT_NAME: names } = require('@common/ipcNames')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }

function setup(t, settings = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const events = new EventEmitter()
  const handlers = new Map()
  const windows = []
  const point = { x: 20, y: 20 }
  const cursor = t.mock.fn(() => point)
  const messages = []
  let fullscreen = false
  class Window extends EventEmitter {
    webContents = { mainFrame: {} }
    constructor(options) {
      super()
      this.bounds = options
      windows.push(this)
    }
    loadURL() {}
    show() {}
    blur() {}
    close() { if (!this.deferClose) this.emit('closed') }
    getBounds() { return this.bounds }
    setIgnoreMouseEvents(value, options) { this.ignored = value; this.forward = options.forward }
    setAlwaysOnTop(value) { this.top = value }
    setSkipTaskbar(value) { this.skipTaskbar = value }
  }
  stub('electron', { BrowserWindow: Window, screen: { getCursorScreenPoint: cursor } })
  stub('@common/utils', { isLinux: false, isWin: false, getPlatform: () => 'mac', debounce: fn => fn })
  stub('@common/utils/electron', { encodePath: p => p })
  stub('@common/mainIpc', {
    mainOn: (name, handler) => handlers.set(name, handler),
    mainHandle() {},
    mainSend: (win, name, data) => messages.push({ win, name, data }),
  })
  stub('@main/modules/winMain/main', { isFullScreen: () => fullscreen })
  stub('@main/modules/winMain', {})
  stub('@main/modules/commonRenderers/common', { registerRendererEvents() {} })
  global.envParams = { workAreaSize: { width: 1280, height: 960 } }
  global.lx = {
    appSetting: { ...require('@common/defaultSetting').default, 'desktopLyric.x': 0, 'desktopLyric.y': 0, ...settings },
    event_app: events,
    theme: {},
  }
  events.desktop_lyric_window_created = win => {
    events.emit('desktop_lyric_window_created', win)
    win.emit('ready-to-show')
  }
  events.update_config = patch => {
    const keys = Object.keys(patch).filter(key => global.lx.appSetting[key] !== patch[key])
    Object.assign(global.lx.appSetting, patch)
    if (keys.length) events.emit('updated_config', keys, patch)
  }
  t.after(() => { delete global.envParams; delete global.lx })
  for (const file of ['index', 'main', 'config', 'mouseCheckTools', 'rendererEvent']) {
    delete require.cache[require.resolve('@main/modules/winLyric/' + file)]
  }
  const lyric = require('@main/modules/winLyric')
  lyric.default()
  events.emit('main_window_inited')
  return {
    windows, lyric, point, cursor, messages, update: events.update_config,
    setFullscreen(value) { fullscreen = value; events.emit('main_window_fullscreen', value) },
    mouse(win, value) { handlers.get(names.mouse_enter_leave)({ event: { senderFrame: win.webContents.mainFrame }, params: value }) },
  }
}

test('停用期间改锁定状态，重开后仍可解锁和修改鼠标穿透', t => {
  const { windows, update } = setup(t, { 'desktopLyric.enable': true })
  update({ 'desktopLyric.isLock': true, 'desktopLyric.isHoverHide': true })
  update({ 'desktopLyric.isLock': false, 'desktopLyric.isHoverHide': false })
  update({ 'desktopLyric.enable': false })
  update({ 'desktopLyric.isLock': true, 'desktopLyric.isHoverHide': true })
  update({ 'desktopLyric.enable': true })
  assert.equal(windows[1].ignored, true)
  assert.equal(windows[1].forward, true)
  update({ 'desktopLyric.isHoverHide': false })
  assert.equal(windows[1].forward, false)
  update({ 'desktopLyric.isLock': false })
  assert.equal(windows[1].ignored, false)
})

test('全屏时启用歌词遵循自动隐藏，退出全屏或取消隐藏时只创建一次', t => {
  const { windows, update, setFullscreen, lyric } = setup(t)
  setFullscreen(true)
  update({ 'desktopLyric.enable': true })
  assert.equal(windows.length, 0)
  setFullscreen(false)
  assert.equal(windows.length, 1)
  setFullscreen(true)
  assert.equal(lyric.isExistWindow(), false)
  update({ 'desktopLyric.fullscreenHide': false })
  assert.equal(windows.length, 2)
  setFullscreen(false)
  assert.equal(windows.length, 2)
})

const hover = { 'desktopLyric.enable': true, 'desktopLyric.isLock': true, 'desktopLyric.isHoverHide': true }

test('锁定悬停时只轮询一次，鼠标离开后只通知一次且不再读光标', t => {
  const { windows: [win], mouse, point, cursor, messages } = setup(t, hover)
  mouse(win, true)
  mouse(win, true)
  t.mock.timers.tick(500)
  assert.equal(cursor.mock.callCount(), 1)
  point.x = -1
  t.mock.timers.tick(500)
  assert.deepEqual(messages, [{ win, name: names.mouse_enter_leave, data: false }])
  t.mock.timers.tick(1500)
  assert.equal(cursor.mock.callCount(), 2)
  mouse(win, true)
  mouse(win, false)
  t.mock.timers.tick(500)
  assert.equal(cursor.mock.callCount(), 2)
})

test('窗口关闭立即清理悬停和置顶轮询，已关闭窗口的鼠标消息不影响新窗口', t => {
  const { windows, mouse, lyric, cursor, setFullscreen } = setup(t, {
    ...hover, 'desktopLyric.isAlwaysOnTop': true, 'desktopLyric.isAlwaysOnTopLoop': true,
  })
  mouse(windows[0], true)
  windows[0].emit('closed')
  assert.equal(lyric.alwaysOnTopTools.timeout, null)
  setFullscreen(false)
  assert.equal(windows.length, 2)
  mouse(windows[0], true)
  t.mock.timers.tick(1000)
  assert.equal(cursor.mock.callCount(), 0)
  mouse(windows[1], true)
  t.mock.timers.tick(500)
  assert.equal(cursor.mock.callCount(), 1)
  setFullscreen(true)
  assert.equal(lyric.alwaysOnTopTools.timeout, null)
  t.mock.timers.tick(1000)
  assert.equal(cursor.mock.callCount(), 1)
})

test('全屏切换期间旧窗口延迟关闭，不能清空后来创建的窗口', t => {
  const { windows, setFullscreen, lyric } = setup(t, hover)
  windows[0].deferClose = true
  setFullscreen(true)
  setFullscreen(false)
  windows[0].emit('closed')
  assert.equal(windows.length, 2)
  assert.equal(lyric.getMainFrame(), windows[1].webContents.mainFrame)
})
