const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { setImmediate: nextTurn } = require('node:timers/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const stub = (id, exports = {}) => { require.cache[require.resolve(id)] = { exports, loaded: true } }

test('没有新旧配置的首次隐藏启动能初始化设置、启用并保存托盘', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-hidden-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  global.lxDataPath = dir
  global.lxOldDataPath = path.join(dir, 'old')
  stub('electron')
  const { initSetting, parseEnvParams } = require('@main/utils')
  const { STORE_NAMES } = require('@common/constants')
  const defaults = require('@common/defaultSetting').default
  global.envParams = parseEnvParams(['-hidden'])
  const { setting } = await initSetting()
  assert.deepEqual(setting, { ...defaults, 'tray.enable': true })
  assert.equal(defaults['tray.enable'], false)
  await require('@main/utils/store').flushAllStores()
  const saved = JSON.parse(fs.readFileSync(path.join(dir, STORE_NAMES.APP_SETTINGS + '.json'), 'utf8'))
  assert.equal(saved.setting['tray.enable'], true)
})

function startup(t, initialArgs = []) {
  for (const id of ['@main/index', '@main/app', '@main/modules/winMain/main']) delete require.cache[require.resolve(id)]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-startup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  process.env.NODE_ENV = 'production'
  const ready = Promise.withResolvers()
  const hotKey = Promise.withResolvers()
  const database = Promise.withResolvers()
  const app = Object.assign(new EventEmitter(), {
    whenReady: () => ready.promise,
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient() {},
    getPath: () => dir,
    commandLine: { appendSwitch() {}, getSwitchValue() {} },
    quit: t.mock.fn(),
  })
  const windows = []
  class BrowserWindow extends EventEmitter {
    constructor() {
      super()
      windows.push(this)
      this.show = t.mock.fn(() => { this.emit('show') })
      this.focus = t.mock.fn()
    }

    loadURL() {}
    getNormalBounds() { return {} }
    isDestroyed() { return false }
    isMinimized() { return false }
    isVisible() { return this.show.mock.callCount() > 0 }
  }
  stub('electron', {
    app,
    BrowserWindow,
    nativeTheme: new EventEmitter(),
    session: { fromPartition: () => ({ setProxy() {} }) },
    screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({}) }),
  })
  for (const id of [
    '@main/utils/logInit', '@common/error', '@common/config', '@common/defaultSetting',
    '@main/utils/migrate', '@main/modules/winMain', '@main/modules/winMain/rendererEvent',
    '@main/modules/winMain/macTitlebar',
  ]) stub(id)
  stub('@common/utils/electron', { encodePath: path => path })
  stub('@main/modules/winMain/utils', { getWindowBounds: () => ({}) })
  stub('@common/utils', { isMac: true, getPlatform: () => 'mac', getOSVersion: () => 'test', log: console })
  stub('@common/utils/request', { setProxyByHost() {} })
  const initHotKey = t.mock.fn(() => hotKey.promise)
  const initDB = t.mock.fn(() => database.promise)
  const initSetting = t.mock.fn(async() => ({ setting: {} }))
  stub('@main/utils', {
    initHotKey,
    initSetting,
    getProxy() {},
    getTheme: () => ({ theme: { colors: {} } }),
    parseEnvParams: (argv = initialArgs) => ({
      cmdParams: argv.includes('-hidden') ? { hidden: true } : {},
      deeplink: argv.find(arg => arg.startsWith('lxmusic://')),
    }),
  })
  stub('@main/worker', () => ({ dbService: { init: initDB } }))
  const { Event } = require('@main/event/AppEvent')
  const events = new Event()
  t.mock.method(events, 'app_inited')
  t.mock.method(events, 'deeplink')
  stub('@main/event', { createAppEvent: () => events, createListEvent() {}, createDislikeEvent() {} })
  const registerModules = t.mock.fn()
  stub('@main/modules', registerModules)

  // 真实窗口逻辑在 ready-to-show 时决定是否显示，替换 Electron 及其外部依赖。
  const main = require('@main/modules/winMain/main')
  Object.assign(require('@main/modules/winMain'), main)
  events.on('app_inited', main.createWindow)
  require('@main/index')
  return { app, ready, hotKey, database, initHotKey, initDB, initSetting, registerModules, events, windows }
}

test('冷启动合并就绪、激活、协议和第二实例请求，关窗后仍可重新激活', async t => {
  const { app, ready, hotKey, database, initHotKey, initDB, initSetting, registerModules, events, windows } = startup(t)
  app.emit('open-url', { preventDefault() {} }, 'lxmusic://player/play')
  app.emit('activate')
  await nextTurn()
  const earlyStarts = initHotKey.mock.callCount()
  app.emit('ready')
  ready.resolve()
  await nextTurn()
  app.emit('activate')
  hotKey.resolve({ local: {}, global: {} })
  await nextTurn()
  app.emit('second-instance', {}, ['lxmusic://player/pause'])
  app.emit('activate')
  database.resolve(true)
  await nextTurn()
  assert.equal(earlyStarts, 0)
  assert.equal(initHotKey.mock.callCount(), 1)
  assert.equal(initDB.mock.callCount(), 1)
  assert.equal(initSetting.mock.callCount(), 1)
  assert.equal(registerModules.mock.callCount(), 1)
  assert.equal(events.app_inited.mock.callCount(), 1)
  assert.equal(app.quit.mock.callCount(), 0)
  assert.equal(global.envParams.deeplink, 'lxmusic://player/pause')

  windows[0].emit('ready-to-show')
  assert.equal(windows[0].show.mock.callCount(), 1)
  app.emit('activate')
  app.emit('second-instance', {}, ['lxmusic://player/next'])
  assert.equal(windows[0].focus.mock.callCount(), 1)
  assert.deepEqual(events.deeplink.mock.calls[0].arguments, ['lxmusic://player/next'])
  windows[0].emit('closed')
  app.emit('activate')
  app.emit('activate')
  await nextTurn()
  assert.equal(events.app_inited.mock.callCount(), 2)
  assert.equal(windows.length, 2)
  assert.equal(initDB.mock.callCount(), 1)
  assert.equal(initSetting.mock.callCount(), 1)
})

for (const [name, requests, shows, activateBeforeShow] of [
  ['激活', ['activate'], 1],
  ['普通第二实例', [[]], 1],
  ['多次唤起后又收到隐藏请求', ['activate', [], ['-hidden']], 1],
  ['收到第二实例请求且窗口创建后又被激活', [[]], 1, true],
  ['没有其他请求', [], 0],
  ['第二实例也要求隐藏', [['-hidden']], 0],
  ['仅收到播放协议', [['lxmusic://player/pause']], 0],
]) {
  test('隐藏启动初始化期间' + name + '，只初始化一次并显示 ' + shows + ' 次', async t => {
    const { app, ready, hotKey, database, initHotKey, initDB, initSetting, registerModules, events, windows } = startup(t, ['-hidden'])
    app.emit('ready')
    ready.resolve()
    hotKey.resolve({ local: {}, global: {} })
    await nextTurn()
    assert.equal(initDB.mock.callCount(), 1)
    for (const request of requests) {
      if (request === 'activate') app.emit('activate')
      else app.emit('second-instance', {}, request)
    }
    database.resolve(true)
    await nextTurn()
    assert.equal(initHotKey.mock.callCount(), 1)
    assert.equal(initDB.mock.callCount(), 1)
    assert.equal(initSetting.mock.callCount(), 1)
    assert.equal(registerModules.mock.callCount(), 1)
    assert.equal(events.app_inited.mock.callCount(), 1)
    assert.equal(windows.length, 1)
    const [win] = windows
    assert.equal(win.show.mock.callCount(), 0)
    if (activateBeforeShow) app.emit('activate')
    win.emit('ready-to-show')
    assert.equal(win.show.mock.callCount(), shows)
    assert.equal(win.focus.mock.callCount(), 0)
  })
}

test('就绪前的激活只显示本次窗口，关窗后再次隐藏启动仍不显示', async t => {
  const { app, ready, hotKey, database, windows } = startup(t, ['-hidden'])
  app.emit('activate')
  app.emit('ready')
  ready.resolve()
  hotKey.resolve({ local: {}, global: {} })
  database.resolve(true)
  await nextTurn()
  windows[0].emit('ready-to-show')
  assert.equal(windows[0].show.mock.callCount(), 1)
  windows[0].emit('closed')
  app.emit('second-instance', {}, ['-hidden'])
  await nextTurn()
  windows[1].emit('ready-to-show')
  assert.equal(windows[1].show.mock.callCount(), 0)
  app.emit('activate')
  assert.equal(windows[1].show.mock.callCount(), 1)
})
