const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const Module = require('node:module')
const { CMMON_EVENT_NAME: common, WIN_LYRIC_RENDERER_EVENT_NAME: names } = require('@common/ipcNames')

const load = (file, mocks) => {
  const mod = new Module(require.resolve(file))
  mod.require = id => Object.hasOwn(mocks, id) ? mocks[id] : require(id)
  mod.load(mod.id)
  return mod.exports
}

function preload(t) {
  const ipcRenderer = new EventEmitter()
  const posts = []
  const calls = []
  ipcRenderer.invoke = async(...args) => { calls.push(args) }
  ipcRenderer.send = (...args) => { calls.push(args) }
  global.window = { postMessage: (...args) => posts.push(args) }
  t.after(() => { delete global.window })
  const contextBridge = {
    exposeInMainWorld(name, api) {
      assert.equal(name, 'lxLyric')
      window[name] = api
    },
  }
  load('../src/main/modules/winLyric/preload.ts', { electron: { contextBridge, ipcRenderer } })
  return {
    api: window.lxLyric, ipcRenderer, calls, posts,
    provide: (...ports) => ipcRenderer.emit(names.provide_main_window_channel, { ports }),
  }
}

test('歌词窗口只暴露固定操作', async t => {
  const { api, calls } = preload(t)
  assert.deepEqual(Object.keys(api).sort(), [
    'platform', 'getSetting', 'updateSetting', 'onSettingChanged', 'setWindowBounds',
    'sendConnectMainWindowEvent', 'readyForMainWindowChannel', 'onMainWindowInited',
    'sendMouseEnterLeave', 'onMouseEnterLeave', 'onThemeChange',
  ].sort())
  assert.equal(api.platform, process.platform)
  const setting = { 'desktopLyric.isLock': true }
  const bounds = { x: 1, y: 2, w: 500, h: 150 }
  await api.getSetting()
  await api.updateSetting(setting)
  api.setWindowBounds(bounds)
  api.sendConnectMainWindowEvent()
  api.sendMouseEnterLeave(false)
  assert.deepEqual(calls, [
    [names.get_config], [names.set_config, setting], [names.set_win_bounds, bounds],
    [names.request_main_window_channel], [names.mouse_enter_leave, false],
  ])
})

const type = '__lx_lyric_main_window_port__'
test('就绪前仅保留最新端口，就绪后立即转交', t => {
  const { api, posts, provide } = preload(t)
  const old = { close: t.mock.fn() }
  const pending = { close: t.mock.fn() }
  provide(old)
  provide(pending)
  provide()
  assert.equal(old.close.mock.callCount(), 1)
  assert.equal(pending.close.mock.callCount(), 0)
  assert.deepEqual(posts, [])
  api.readyForMainWindowChannel()
  api.readyForMainWindowChannel()
  assert.deepEqual(posts, [[{ type }, '*', [pending]]])
  const next = {}
  provide(next)
  assert.deepEqual(posts[1], [{ type }, '*', [next]])
})

test('订阅不泄露事件，取消订阅只移除对应回调', t => {
  const { api, ipcRenderer } = preload(t)
  for (const [key, channel, ...args] of [
    ['onSettingChanged', names.on_config_change, { 'desktopLyric.isLock': true }],
    ['onMainWindowInited', names.main_window_inited],
    ['onMouseEnterLeave', names.mouse_enter_leave, false],
    ['onThemeChange', common.theme_change, { theme: { colors: {} } }],
  ]) {
    const other = () => {}
    ipcRenderer.on(channel, other)
    const cb = t.mock.fn()
    const off = api[key](cb)
    ipcRenderer.emit(channel, {}, ...args)
    assert.deepEqual(cb.mock.calls.map(call => call.arguments), [args])
    off()
    assert.deepEqual(ipcRenderer.listeners(channel), [other])
  }
})

test('窗口开启隔离并使用浏览器构建', () => {
  const main = readFileSync(require.resolve('../src/main/modules/winLyric/main.ts'), 'utf8')
  const prefs = main.match(/webPreferences:\s*\{([^}]*)\}/)[1]
  for (const key of ['contextIsolation', 'sandbox', 'webSecurity']) assert.match(prefs, new RegExp(key + ': true'))
  assert.match(prefs, /nodeIntegration: false/)
  assert.match(prefs, /preload: preloadUrl/)
  const config = readFileSync(require.resolve('../build-config/renderer-lyric/webpack.config.base.js'), 'utf8')
  assert.match(config, /target: 'web'/)
  assert.doesNotMatch(config, /commonjs2/)
})

test('主窗口通道校验来源，切换端口并同步歌词和播放状态', async t => {
  const { api } = preload(t)
  let receive
  window.addEventListener = (name, handler) => {
    assert.equal(name, 'message')
    receive = handler
  }
  const lyrics = {}
  const calls = []
  const record = name => (...args) => calls.push([name, ...args])
  const channel = load('../src/renderer-lyric/core/mainWindowChannel.ts', {
    '@lyric/utils/ipc': { ...api, readyForMainWindowChannel: () => assert.equal(typeof receive, 'function') },
    '@common/utils/vueTools': {},
    '@lyric/store/lyric': { lyrics },
    '../store/action': { setMusicInfo: record('info'), setIsPlay: record('playing') },
    './lyric': { setLyric: () => calls.push(['lyric', lyrics.lyric]), play: record('play'), pause: record('pause'), stop: record('stop') },
  })
  channel.init()
  const sent = []
  const port = { postMessage: msg => sent.push(msg.action), close: t.mock.fn() }
  const event = { source: window, data: { type }, ports: [port] }
  receive({ ...event, source: {} })
  receive({ ...event, data: { type: 'other' } })
  receive({ ...event, ports: [] })
  assert.deepEqual(sent, [])
  receive(event)
  const push = (action, data) => port.onmessage({ data: { action, data } })
  const info = { id: '1', singer: '歌手', name: '标题', album: '专辑' }
  push('set_info', { ...info, lrc: '首行', isPlay: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  channel.getAnalyserDataArray()
  assert.deepEqual(sent, ['get_info', 'get_status', 'get_analyser_data_array'])
  push('set_lyric', { lrc: '新行', tlrc: '翻译' })
  assert.equal(lyrics.tlyric, '翻译')
  push('set_status', { isPlay: true, played_time: 100 })
  push('set_pause')
  push('set_play', 200)
  push('set_stop')
  assert.deepEqual(calls, [
    ['info', info], ['lyric', '首行'], ['lyric', '新行'], ['playing', true], ['play', 100],
    ['playing', false], ['pause'], ['playing', true], ['play', 200], ['playing', false], ['stop'],
  ])
  const next = { postMessage: t.mock.fn() }
  receive({ ...event, ports: [next] })
  assert.equal(port.close.mock.callCount(), 1)
  assert.deepEqual(next.postMessage.mock.calls[0].arguments, [{ action: 'get_info' }])
})
