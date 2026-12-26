const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { EventEmitter, once } = require('node:events')
const { setImmediate: nextTurn } = require('node:timers/promises')
const vue = require('vue')
const stub = (id, exports = {}) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-progress-'))
global.lxDataPath = dir
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
const read = name => JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'))
const warnings = []
const ipcMain = new EventEmitter()
const ipcRenderer = new EventEmitter()
const contents = new EventEmitter()
const app = new EventEmitter()
const handlers = new Map()
ipcMain.handle = (name, fn) => handlers.set(name, fn)
ipcRenderer.invoke = (name, params) => handlers.get(name)({ sender: contents }, params)
ipcRenderer.send = (name, params) => ipcMain.emit(name, { sender: contents }, params)
contents.send = (name, params) => ipcRenderer.emit(name, {}, params)
contents.isDestroyed = () => false
let win
class BrowserWindow extends EventEmitter {
  constructor() {
    super()
    win = this
    this.webContents = contents
  }

  getNormalBounds() { return {} }
  loadURL() {}
  setProgressBar() {}
  isDestroyed() { return !!this.closed }
  hide() { this.hidden = true }
  close() {
    let prevented = false
    this.emit('close', { preventDefault() { prevented = true } })
    if (!prevented) {
      this.closed = true
      this.emit('closed')
    }
  }
}
stub('electron', {
  ipcMain,
  ipcRenderer,
  app,
  BrowserWindow,
  nativeTheme: new EventEmitter(),
  session: { fromPartition: () => ({ setProxy() {} }) },
  screen: { getPrimaryDisplay: () => ({}) },
})
stub('@common/utils', {
  log: { info() {}, error(...args) { warnings.push(args) }, warn(...args) { warnings.push(args) } },
  getPlatform: () => 'test',
  getOSVersion: () => 'test',
})
const { Store, flushAllStores, default: getStore } = require('@main/utils/store')
const create = name => new Store(path.join(dir, name + '.json'))
const gate = (t, method) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const original = fs.promises[method]
  t.mock.method(fs.promises, method, async(...args) => {
    entered.resolve()
    await release.promise
    return original(...args)
  }, { times: 1 })
  return { entered: entered.promise, release: release.resolve }
}

test('50 次更新只写一份快照，在途写入后的立即提交严格串行', async t => {
  const store = create('burst')
  const rename = gate(t, 'rename')
  const writes = t.mock.method(fs.promises, 'writeFile')
  const saves = Array.from({ length: 50 }, (_, i) => store.setAsync('time', i))
  assert.equal(store.get('time'), 49)
  const flush = store.flush()
  await rename.entered
  assert.equal(writes.mock.callCount(), 1)
  assert.equal(JSON.parse(writes.mock.calls[0].arguments[1]).time, 49)
  let done = false
  const latest = store.setAsync('time', 50, { immediate: true }).then(() => { done = true })
  await nextTurn()
  assert.equal(done, false)
  assert.equal(writes.mock.callCount(), 1)
  rename.release()
  await Promise.all([...saves, flush, latest])
  assert.equal(writes.mock.callCount(), 2)
  assert.deepEqual(read('burst'), { time: 50 })
})

test('连续更新不会推迟首个写入期限，普通数据仍同步落盘', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  ipcRenderer.send(channels.save_data, { path: DATA_KEYS.viewPrevState, data: 'list' })
  assert.equal(read('data').viewPrevState, 'list')
  const store = create('bounded')
  const first = store.setAsync('time', 1, { maxWaitMs: 60000 })
  t.mock.timers.tick(499)
  const latest = store.setAsync('time', 2)
  assert.equal(fs.existsSync(path.join(dir, 'bounded.json')), false)
  t.mock.timers.tick(1)
  await Promise.all([first, latest])
  assert.equal(read('bounded').time, 2)
})

for (const method of ['writeFile', 'rename']) {
  test('同步写入优先于在途 ' + method, async t => {
    const store = create(method)
    const hold = gate(t, method)
    const writing = store.setAsync('time', 1, { immediate: true })
    await hold.entered
    store.set('time', 2)
    assert.equal(read(method).time, 2)
    hold.release()
    await writing
    assert.equal(read(method).time, 2)
    const queued = store.setAsync('time', 3)
    store.override({ other: true })
    await queued
    assert.deepEqual(read(method), { other: true })
  })
}

test('立即保存跳过等待，失败保留旧文件，清理临时文件并允许重试', async t => {
  const store = create('fail')
  const queued = store.setAsync('time', 1, { maxWaitMs: 60000 })
  await store.setAsync('time', 2, { immediate: true })
  await queued
  assert.equal(read('fail').time, 2)
  t.mock.method(fs.promises, 'rename', async() => { throw new Error('rename failed') }, { times: 1 })
  await assert.rejects(store.setAsync('time', 3, { immediate: true }), /rename failed/)
  assert.equal(read('fail').time, 2)
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.temp')), [])
  await flushAllStores()
  assert.equal(read('fail').time, 3)
})

test('50 次更新的事件循环延迟', async t => {
  for (const mode of ['sync', 'async']) {
    const store = create(mode)
    const start = performance.now()
    const turn = nextTurn().then(() => performance.now() - start)
    const saves = []
    for (let i = 0; i < 50; i++) {
      if (mode === 'sync') store.set('time', i)
      else saves.push(store.setAsync('time', i))
    }
    await Promise.all([...saves, store.flush()])
    t.diagnostic(`${mode} 50 次，事件循环延迟 ${(await turn).toFixed(2)} ms`)
    assert.equal(read(mode).time, 49)
  }
})

// 用 EventEmitter 连接真实 IPC、窗口事件和临时目录中的 Store。
const channels = require('@common/ipcNames').WIN_MAIN_RENDERER_EVENT_NAME
const { DATA_KEYS, STORE_NAMES } = require('@common/constants')
require('@main/modules/winMain/rendererEvent/data').default()
const data = getStore(STORE_NAMES.DATA)
const appSetting = vue.reactive({ 'tray.enable': true, 'player.isSavePlayTime': true })
global.lx = { appSetting, theme: { theme: {} }, event_app: Object.assign(new EventEmitter(), { main_window_created() {}, main_window_close() {} }) }
global.envParams = { cmdParams: {} }
global.window = { app_event: Object.assign(new EventEmitter(), { activePlayProgressTransition() {} }), key_event: new EventEmitter(), screen: {} }
global.document = { documentElement: { classList: { add() {}, remove() {}, contains() {} }, style: {} }, body: { addEventListener() {}, removeEventListener() {} } }
app.commandLine = { getSwitchValue() {} }
const unmount = []
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount: fn => unmount.push(fn) })
stub('@main/utils', { getProxy() {} })
stub('@main/modules/winMain/utils', { getWindowBounds: () => ({}) })
for (const id of [
  '@main/event', '@main/worker', '@main/utils/migrate', '@common/config', '@common/defaultSetting',
  '@common/utils/electron', '@common/utils/request', '@main/modules/winMain/rendererEvent',
  '@main/modules/winMain/macTitlebar', '@renderer/store/utils', '@renderer/event',
  '@renderer/store/player/action', '@renderer/utils/compositions/usePopupEscape', '@renderer/utils/data',
  '@renderer/store/download/action', '@renderer/core/player/action', '@renderer/core/player/heartQueue',
]) stub(id)
stub('@main/modules/winMain')
const main = require('@main/app')
const windows = require('@main/modules/winMain/main')
Object.assign(require('@main/modules/winMain'), windows)
windows.createWindow()
stub('@renderer/utils', { getFontSizeWithScreen: () => 12 })
stub('@renderer/store', { isFullscreen: vue.ref(false) })
stub('@renderer/store/setting', { appSetting, isShowAnimation: vue.ref(true) })
stub('@renderer/store/player/state', {
  attempts: { current: 1 },
  recovery: {},
  isVirtualPlay: () => false,
  playInfo: { playIndex: 0 },
  playMusicInfo: { listId: 'list', musicInfo: { id: 'wy_1' } },
  isPlay: vue.ref(true),
  tempPlayList: [],
})
stub('@renderer/store/player/recentPlays', { saveRecentSource: () => ({}) })
stub('@renderer/plugins/i18n', { useI18n: () => key => key })
let tick
stub('@renderer/plugins/player', { onTimeupdate(fn) { tick = fn }, onVisibilityChange() {}, getCurrentTime: () => 77 })
const session = vue.shallowRef(null)
stub('@renderer/store/heartMode/state', { session, deferredOwner: vue.ref() })
stub('@renderer/store/heartMode/account', { account: vue.ref({ persistent: true, resumeKey: 'A', revision: 1 }) })
stub('@renderer/utils/musicSdk/wy/heartMode', { unwrapMusicInfo: music => music })
stub('@renderer/core/player/playQueue', { queueRevision: vue.ref(0) })
const { savePlayProgress, playProgress, flushPlayProgress } = require('@renderer/store/player/playProgress')
const { watchHeartResume } = require('@renderer/core/player/heartResume')
const ipc = require('@renderer/utils/ipc')
require('@renderer/core/useApp/useEventListener').default()

test('退出提交两秒内的最新值，重复请求共用一次确认', async t => {
  await ipc.commitPlayInfo({ time: 61 })
  savePlayProgress({ time: 62 })
  const hold = gate(t, 'rename')
  const request = main.flushBeforeQuit()
  assert.equal(request, main.flushBeforeQuit())
  await hold.entered
  assert.equal(read('data').playInfo.time, 61)
  hold.release()
  assert.equal(await request, true)
  assert.equal(read('data').playInfo.time, 62)
  assert.equal(ipcMain.listenerCount(channels.before_quit_flush_done), 0)
})

test('主动清空取消旧定时器，退出后不恢复旧进度', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  savePlayProgress({ time: 63 })
  savePlayProgress(null)
  assert.equal(await main.flushBeforeQuit(), true)
  t.mock.timers.tick(2500)
  await data.flush()
  assert.equal(read('data').playInfo, null)
})

test('定时器已发送 A，退出等待主进程重命名期间切到 B，确认后磁盘上是 B', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hold = gate(t, 'rename')
  const first = { listId: 'A', index: 1, time: 60 }
  const latest = { listId: 'B', index: 0, time: 1 }
  savePlayProgress(first)
  t.mock.timers.tick(2000)
  assert.deepEqual(data.get(DATA_KEYS.playInfo), first)
  const quitting = main.flushBeforeQuit()
  await hold.entered
  savePlayProgress(latest)
  hold.release()
  assert.equal(await quitting, true)
  assert.deepEqual(read('data').playInfo, latest)
})

for (const clearFirst of [false, true]) {
  test('退出等待写盘期间切歌，确认时已保存最新歌曲，先清空 ' + clearFirst, async t => {
    const hold = gate(t, 'rename')
    savePlayProgress({ listId: 'A', index: 1, time: 60 })
    const quitting = main.flushBeforeQuit()
    await hold.entered
    if (clearFirst) savePlayProgress(null)
    savePlayProgress({ listId: 'B', index: 0, time: 1 })
    hold.release()
    assert.equal(await quitting, true)
    assert.deepEqual(read('data').playInfo, { listId: 'B', index: 0, time: 1 })
  })
}

test('提交期间清空，以最后一次清空为准', async t => {
  const hold = gate(t, 'writeFile')
  savePlayProgress({ time: 64 })
  const saving = flushPlayProgress()
  await hold.entered
  savePlayProgress(null)
  hold.release()
  assert.equal(await saving, true)
  assert.equal(read('data').playInfo, null)
})

const startHeart = async() => {
  playProgress.nowPlayTime = 60
  session.value = { owner: 1, original: { listId: 'list' }, seed: { musicInfo: {} }, history: [], queue: [], seen: [] }
  await vue.nextTick()
  playProgress.nowPlayTime = 61
  await vue.nextTick()
}

test('心动进度退出时补齐同一两秒区间内的变化，队列独立同步保存', async() => {
  const stop = watchHeartResume()
  await startHeart()
  const key = read('heart_queue').heartQueue.key
  assert.equal(data.get(DATA_KEYS.heartProgress).time, 60)
  assert.equal(await main.flushBeforeQuit(), true)
  assert.deepEqual(read('data').heartProgress, { key, time: 61, maxTime: 0 })
  assert.equal(read('data').heartQueue, undefined)
  stop()
  session.value = null
})

for (const fromHeart of [true, false]) {
  test('退出写盘期间' + (fromHeart ? '从心动切普通 B，保存 B 的最新进度' : '从普通 A 切心动，保存新队列的精确进度'), async t => {
    const stop = watchHeartResume()
    t.after(async() => {
      session.value = null
      await vue.nextTick()
      stop()
      savePlayProgress(null)
      await flushPlayProgress()
    })
    const first = { listId: 'list', musicId: 'A', index: 0, time: 12, maxTime: 100 }
    const latest = { listId: 'list', musicId: 'B', index: 1, time: 48, maxTime: 100 }
    if (fromHeart) {
      await ipc.commitPlayInfo(first)
      await startHeart()
    } else savePlayProgress(first)
    const hold = gate(t, 'rename')
    const quitting = main.flushBeforeQuit()
    await hold.entered
    if (fromHeart) {
      session.value = null
      savePlayProgress(latest)
      await vue.nextTick()
    } else await startHeart()
    hold.release()
    assert.equal(await quitting, true)
    if (fromHeart) {
      assert.equal(read('heart_queue').heartQueue, null)
      assert.deepEqual(read('data').playInfo, latest)
    } else {
      const key = read('heart_queue').heartQueue.key
      assert.deepEqual(read('data').heartProgress, { key, time: 61, maxTime: 0 })
    }
  })
}

test('临时点播通知先到但原应答悬挂，退出收到否定确认而非主进程超时', async t => {
  const { PLAYER_EVENT_NAME: lists } = require('@common/ipcNames')
  const { allMusicList } = require('@renderer/store/list/state')
  const { setTempList, registerAction } = require('@renderer/store/list/action')
  const unregister = registerAction(() => {})
  const original = [{ id: 'A' }, { id: 'B' }]
  const progress = { listId: 'temp', index: 0, musicId: 'A', time: 37, maxTime: 100 }
  const late = Promise.withResolvers()
  const start = t.mock.fn()
  let stored = original
  allMusicList.set('temp', original.slice())
  ipcMain.handle(lists.list_music_overwrite, async(event, params) => {
    stored = structuredClone(params.musicInfos)
    contents.send(lists.list_music_overwrite, structuredClone(params))
    if (stored[0].id === 'X') await late.promise
  })
  ipcMain.handle(lists.list_source_data_get, async() => ({ musicInfos: stored }))
  t.after(async() => {
    late.resolve()
    unregister()
    handlers.delete(lists.list_music_overwrite)
    handlers.delete(lists.list_source_data_get)
    allMusicList.delete('temp')
    savePlayProgress(null)
    await flushPlayProgress()
  })
  savePlayProgress(progress)
  const opening = Promise.allSettled([setTempList('online', [{ id: 'X' }], undefined, {
    index: 0,
    isCurrent: () => true,
    cancelled: Promise.withResolvers().promise,
    start,
  })])
  await nextTurn()
  assert.deepEqual(stored, [{ id: 'X' }])
  const quitting = await main.flushBeforeQuit()
  const beforeReply = stored
  late.resolve()
  await opening
  assert.equal(quitting, false)
  assert.match(warnings.at(-1)[1].message, /未确认保存/)
  assert.deepEqual(beforeReply, original)
  assert.deepEqual(read('data').playInfo, progress)
  assert.equal(start.mock.callCount(), 0)
})

test('退出等待心动写盘期间临时点播丢通知并暂停，在主进程默认期限内恢复原队列', async t => {
  const { PLAYER_EVENT_NAME: lists } = require('@common/ipcNames')
  const { allMusicList } = require('@renderer/store/list/state')
  const { setTempList, registerAction } = require('@renderer/store/list/action')
  const unregister = registerAction(() => {})
  const stop = watchHeartResume()
  const original = [{ id: 'A' }, { id: 'B' }]
  const held = []
  let stored = original
  allMusicList.set('temp', original.slice())
  ipcMain.handle(lists.list_music_overwrite, async(event, params) => {
    held.push(structuredClone(params))
    stored = structuredClone(params.musicInfos)
  })
  ipcMain.handle(lists.list_source_data_get, async() => ({ musicInfos: stored }))
  t.after(() => {
    for (const params of held) contents.send(lists.list_music_overwrite, params)
    unregister()
    stop()
    session.value = null
    handlers.delete(lists.list_music_overwrite)
    handlers.delete(lists.list_source_data_get)
    allMusicList.delete('temp')
  })
  await startHeart()
  const hold = gate(t, 'rename')
  const quitting = main.flushBeforeQuit()
  await hold.entered
  let paused = false
  const cancel = Promise.withResolvers()
  const opening = setTempList('online', [{ id: 'X' }], undefined, {
    index: 0,
    isCurrent: () => !paused,
    cancelled: cancel.promise,
    start: assert.fail,
  })
  await nextTurn()
  assert.deepEqual(stored, [{ id: 'X' }])
  paused = true
  cancel.resolve()
  hold.release()
  const rejected = assert.rejects(opening, /Missing cache update/)
  assert.equal(await quitting, false)
  await rejected
  assert.match(warnings.at(-1)[1].message, /未确认保存/)
  assert.deepEqual(stored, original)
})

test('关闭保存进度时播放 tick 不写盘', async() => {
  require('@renderer/core/useApp/usePlayer/usePlayProgress').default()
  appSetting['player.isSavePlayTime'] = false
  tick(1)
  await vue.nextTick()
  assert.equal(playProgress.nowPlayTime, 77)
  assert.equal(await main.flushBeforeQuit(), true)
  assert.equal(read('data').playInfo, null)
})

test('磁盘错误时退出报告失败，保留最后一份完整文件', async t => {
  const old = read('data')
  t.mock.method(console, 'error', () => {})
  t.mock.method(fs.promises, 'rename', async() => { throw new Error('disk full') })
  savePlayProgress({ time: 90 })
  assert.equal(await main.flushBeforeQuit(), false)
  assert.deepEqual(read('data'), old)
  assert.equal(fs.readdirSync(dir).some(file => file.endsWith('.temp')), false)
  assert.match(warnings.at(-1)[0], /未保存/)
  t.mock.restoreAll()
  savePlayProgress(null)
  await data.flush()
})

test('错误 token 和其他窗口回复无效，超时或渲染进程退出后移除监听', async t => {
  const send = t.mock.method(contents, 'send', (name, token) => {
    ipcRenderer.send(channels.before_quit_flush_done, { token: token - 1, ok: true })
    ipcMain.emit(channels.before_quit_flush_done, { sender: {} }, { token, ok: true })
  })
  assert.equal(await main.flushBeforeQuit(20), false)
  send.mock.mockImplementation(() => contents.emit('render-process-gone'))
  assert.equal(await main.flushBeforeQuit(), false)
  assert.equal(ipcMain.listenerCount(channels.before_quit_flush_done), 0)
  assert.equal(contents.listenerCount('destroyed'), 0)
  assert.equal(contents.listenerCount('render-process-gone'), 0)
})

test('退出收到否定回复或窗口销毁时报告失败并释放监听', async t => {
  const send = t.mock.method(contents, 'send', (name, token) => {
    ipcRenderer.send(channels.before_quit_flush_done, { token, ok: false })
  })
  assert.equal(await main.flushBeforeQuit(), false)
  send.mock.mockImplementation(() => contents.emit('destroyed'))
  assert.equal(await main.flushBeforeQuit(), false)
  assert.equal(ipcMain.listenerCount(channels.before_quit_flush_done), 0)
  assert.equal(contents.listenerCount('destroyed'), 0)
  assert.equal(contents.listenerCount('render-process-gone'), 0)
})

test('主进程写盘卡住时也受同一退出时限约束', async t => {
  const hold = gate(t, 'rename')
  const saving = data.setAsync('time', 1, { immediate: true })
  await hold.entered
  assert.equal(await main.flushBeforeQuit(20), false)
  assert.match(warnings.at(-1)[0], /未保存/)
  hold.release()
  await saving
})

test('普通退出重复触发 before-quit 只重入一次', async t => {
  const id = require.resolve('@main/app')
  const original = require.cache[id]
  delete require.cache[id]
  const isolated = require(id)
  require.cache[id] = original
  isolated.listenerAppEvent(() => {})
  const send = t.mock.method(contents, 'send')
  const quit = Promise.withResolvers()
  app.quit = () => {
    app.emit('before-quit', { preventDefault: assert.fail })
    quit.resolve()
  }
  savePlayProgress({ time: 93 })
  const preventDefault = t.mock.fn()
  app.emit('before-quit', { preventDefault })
  app.emit('before-quit', { preventDefault })
  assert.equal(preventDefault.mock.callCount(), 2)
  await quit.promise
  assert.equal(send.mock.callCount(), 1)
  assert.equal(read('data').playInfo.time, 93)
  app.removeAllListeners('before-quit')
  global.lx.isSkipTrayQuit = false
})

test('隐藏到托盘不提交，关闭窗口等待写盘后再关闭', async t => {
  const send = t.mock.method(contents, 'send')
  savePlayProgress({ time: 95 })
  win.close()
  await nextTurn()
  assert.equal(win.hidden, true)
  assert.equal(send.mock.callCount(), 0)
  appSetting['tray.enable'] = false
  const closed = once(win, 'closed')
  win.close()
  win.close()
  assert.equal(win.isDestroyed(), false)
  await closed
  assert.equal(send.mock.callCount(), 1)
  assert.equal(read('data').playInfo.time, 95)
})

test('旧窗口的 closed 回调迟到，仍可操作新窗口', () => {
  windows.createWindow()
  const old = win
  windows.createWindow()
  assert.equal(win, old)
  old.closed = true
  assert.equal(windows.isExistWindow(), false)
  windows.createWindow()
  assert.notEqual(win, old)
  old.emit('closed')
  assert.equal(windows.isExistWindow(), true)
  windows.hideWindow()
  assert.equal(win.hidden, true)
})

test('安装同步失败和延迟失败均能重新安装、恢复托盘并再次正常退出', async t => {
  const original = require.cache[require.resolve('@main/app')]
  delete require.cache[require.resolve('@main/app')]
  const isolated = require('@main/app')
  const updater = new EventEmitter()
  stub('electron-updater', { autoUpdater: updater })
  const id = require.resolve('@main/modules/winMain/autoUpdate')
  require(id).default()
  require.cache[require.resolve('@main/app')] = original
  delete require.cache[id]
  const onInstall = ipcMain.listeners(channels.quit_update).at(-1)
  t.after(() => ipcMain.off(channels.quit_update, onInstall))
  windows.createWindow()
  global.lx.isSkipTrayQuit = false
  for (const mode of ['sync', 'async', 'throw']) {
    const install = Promise.withResolvers()
    updater.quitAndInstall = () => {
      install.resolve()
      if (mode === 'throw') throw new Error('installer error')
      if (mode === 'sync') updater.emit('error', new Error('unavailable'))
    }
    ipcRenderer.send(channels.quit_update)
    await install.promise
    if (mode === 'async') updater.emit('error', new Error('delayed failure'))
    assert.equal(isolated.quitFlushCompleted, false)
    assert.equal(global.lx.isSkipTrayQuit, false)
  }
  const quit = Promise.withResolvers()
  app.quit = quit.resolve
  savePlayProgress({ time: 97 })
  isolated.quitApp()
  await quit.promise
  assert.equal(read('data').playInfo.time, 97)
  global.lx.isSkipTrayQuit = false
})

test('更新重启等待最新进度，后续 before-quit 不再拦截', async t => {
  windows.createWindow()
  main.listenerAppEvent(() => {})
  const installed = Promise.withResolvers()
  const autoUpdater = new EventEmitter()
  autoUpdater.quitAndInstall = (...args) => installed.resolve(args)
  stub('electron-updater', { autoUpdater })
  require('@main/modules/winMain/autoUpdate').default()
  const send = t.mock.method(contents, 'send')
  savePlayProgress({ time: 96 })
  ipcRenderer.send(channels.quit_update)
  assert.deepEqual(await installed.promise, [true, true])
  assert.equal(read('data').playInfo.time, 96)
  app.emit('before-quit', { preventDefault: assert.fail })
  assert.equal(send.mock.callCount(), 1)
  unmount[0]()
  assert.equal(ipcRenderer.listenerCount(channels.before_quit_flush), 0)
})
