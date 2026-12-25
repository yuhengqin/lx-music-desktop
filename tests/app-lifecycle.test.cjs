const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { setImmediate: nextTurn } = require('node:timers/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const stub = (id, exports = {}) => { require.cache[require.resolve(id)] = { exports, loaded: true } }

test('冷启动合并就绪、激活、协议和第二实例请求，关窗后仍可重新激活', async t => {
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
    commandLine: { appendSwitch() {} },
    quit: t.mock.fn(),
  })
  stub('electron', {
    app, nativeTheme: new EventEmitter(),
    screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({}) }),
  })
  for (const id of [
    '@main/utils/logInit', '@common/error', '@common/config', '@common/defaultSetting',
    '@common/utils/electron', '@main/utils/migrate',
  ]) stub(id)
  stub('@common/utils', { isMac: true })
  stub('@common/utils/request', { setProxyByHost() {} })
  const initHotKey = t.mock.fn(() => hotKey.promise)
  const initDB = t.mock.fn(() => database.promise)
  const initSetting = t.mock.fn(async() => ({ setting: {} }))
  stub('@main/utils', {
    initHotKey, initSetting, getProxy() {}, getTheme: () => ({}),
    parseEnvParams: (argv = []) => ({ cmdParams: {}, deeplink: argv.find(arg => arg.startsWith('lxmusic://')) }),
  })
  stub('@main/worker', () => ({ dbService: { init: initDB } }))
  let exists = false
  const showWindow = t.mock.fn()
  const events = Object.assign(new EventEmitter(), {
    app_inited: t.mock.fn(() => { exists = true }),
    deeplink: t.mock.fn(),
  })
  stub('@main/event', { createAppEvent: () => events, createListEvent() {}, createDislikeEvent() {} })
  stub('@main/modules/winMain', { isExistWindow: () => exists, showWindow })
  const registerModules = t.mock.fn()
  stub('@main/modules', registerModules)

  require('@main/index')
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

  app.emit('activate')
  app.emit('second-instance', {}, ['lxmusic://player/next'])
  assert.equal(showWindow.mock.callCount(), 1)
  assert.deepEqual(events.deeplink.mock.calls[0].arguments, ['lxmusic://player/next'])
  exists = false
  app.emit('activate')
  app.emit('activate')
  await nextTurn()
  assert.equal(events.app_inited.mock.callCount(), 2)
  assert.equal(initDB.mock.callCount(), 1)
  assert.equal(initSetting.mock.callCount(), 1)
})
