const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vue = require('vue')
const { init, close } = require('@main/worker/dbService/db')
const dbService = require('@main/worker/dbService/modules/music_url')
const names = require('@main/modules/userApi/rendererEvent/name').default
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }

// 仅替换 Electron 传输和脚本窗口，保留主进程请求队列、IPC 注册和渲染端适配器。
const ipcMain = new EventEmitter()
const ipcRenderer = new EventEmitter()
const handles = new Map()
ipcMain.handle = (name, handler) => handles.set(name, handler)
let sender = { id: 0, mainFrame: {} }
ipcRenderer.invoke = (name, params) => handles.get(name)({ sender, senderFrame: sender.mainFrame }, params)
ipcRenderer.send = (name, params) => ipcMain.emit(name, {}, params)
stub('electron', { ipcMain, ipcRenderer })
const id = 'user_api_test'
let script = 'first'
const sent = []
stub('@main/modules/userApi/utils', {
  getUserApis: () => [{ id, version: '1.0', name: 'test' }],
  getScript: async() => script,
})
stub('@main/modules/userApi/main', {
  createWindow: async() => {},
  closeWindow: async() => {},
  sendEvent: (name, params) => sent.push({ name, params }),
})
stub('@main/modules/winMain/main', { getWebContents: () => sender, sendEvent: (name, params) => ipcRenderer.emit(name, {}, params) })
stub('@main/modules/winMain', { sendStatusChange: status => userEvents.sendStatusChange(status) })
const main = require('@main/modules/userApi/rendererEvent/rendererEvent')
const sourceManager = require('@main/modules/userApi')
const userEvents = require('@main/modules/winMain/rendererEvent/userApi')
userEvents.default()
require('@main/modules/winMain/rendererEvent/music').default()
global.lx = { worker: { dbService } }
const appSetting = vue.reactive({ 'common.apiSource': id })
const userApi = {}
global.window = { lx: { apiInitPromise: [Promise.resolve(true), true] } }
stub('@renderer/store', { userApi, qualityList: vue.ref({}), apiSource: vue.ref('') })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/plugins/i18n', { useI18n: () => key => key })
stub('@renderer/utils/musicSdk', { supportQuality: {} })
stub('@renderer/plugins/Dialog', {})
stub('@common/utils/electron', {})
stub('@common/utils/vueTools', { ...vue, onBeforeUnmount() {} })
const { requestMsg } = require('@renderer/utils/message')
const { waitForRequest } = require('@renderer/core/music/cancellation')
const song = { id: 'wy_1', source: 'wy' }
const start = () => userApi.apis.wy.getMusicUrl(song, '128k')
const sources = { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } }
const load = async() => {
  await main.loadApi(id)
  ipcMain.emit(names.init, {}, { status: true, data: { sources } })
}
let scope
const restart = async() => {
  sender = { id: sender.id + 1, mainFrame: {} }
  scope?.stop()
  ipcRenderer.removeAllListeners()
  for (const name of ['@renderer/core/music/urlCache', '@renderer/core/apiSource', '@renderer/core/useApp/useInitUserApi']) delete require.cache[require.resolve(name)]
  scope = vue.effectScope()
  scope.run(require('@renderer/core/useApp/useInitUserApi').default)
  await load()
  return require('@renderer/core/music/urlCache')
}

test.before(() => main.init())
test.beforeEach(async t => {
  sent.length = 0
  appSetting['common.apiSource'] = id
  script = 'first'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-api-db-'))
  t.after(() => {
    scope?.stop()
    close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  init(dir)
  t.dir = dir
})

test('预载和正式请求并发，取消只释放对应 IPC 请求并忽略迟到响应', async t => {
  await restart()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = start()
  const other = start()
  const [a, b] = sent.map(item => item.params.requestKey)
  const abort = new AbortController()
  const pending = waitForRequest(first, abort.signal)
  abort.abort()
  await assert.rejects(pending)
  assert.equal(sent.filter(item => item.name === names.cancelRequest && item.params === a).length, 1)
  await assert.rejects(first.promise, { message: requestMsg.cancelRequest })
  for (const [requestKey, url] of [[a, 'late'], [b, 'fresh']]) {
    ipcMain.emit(names.response, {}, { status: true, data: { requestKey, result: { data: { url } } } })
  }
  assert.equal((await other.promise).url, 'fresh')
  t.mock.timers.tick(21000)
  assert.equal(sent.length, 3)
})

test('切换音源时移除等待中的请求', async t => {
  await restart()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = start()
  appSetting['common.apiSource'] = 'user_api_other'
  await assert.rejects(pending.promise)
  await tick()
  assert.equal(sent.filter(item => item.name === names.cancelRequest).length, 1)
})

test('完整重建渲染模块并重开磁盘库，原脚本命中，同 ID 同版本修改脚本失效', async t => {
  const entry = { musicInfo: song, quality: '128k', url: 'cached', isFromCache: false }
  let cache = await restart()
  await cache.createUrlRequest(false).finish(entry)
  init(t.dir)
  cache = await restart()
  assert.equal(await cache.createUrlRequest(false).read(song, '128k'), 'cached')
  assert.equal(dbService.musicUrlCount(), 1)
  const old = cache.createUrlRequest(true)
  await load()
  await assert.rejects(old.finish({ ...entry, url: 'late' }), { message: requestMsg.cancelRequest })
  assert.equal(await cache.createUrlRequest(false).read(song, '128k'), 'cached')
  script = 'second'
  await load()
  assert.equal(await cache.createUrlRequest(false).read(song, '128k'), null)
})

test('重建渲染模块并重开磁盘库，首个请求为另一发行时不能认领原地址', async t => {
  const albumA = { ...song, meta: { albumId: 'A' } }
  const albumB = { ...song, meta: { albumId: 'B' } }
  let cache = await restart()
  await cache.createUrlRequest(true).finish({ musicInfo: albumA, quality: '128k', url: 'A', isFromCache: false })
  init(t.dir)
  cache = await restart()
  assert.equal(await cache.createUrlRequest(false).read(albumB, '128k'), null)
  await cache.createUrlRequest(true).finish({ musicInfo: albumB, quality: '128k', url: 'B', isFromCache: false })
  assert.equal(await cache.createUrlRequest(false, undefined, true).read(albumA, '128k'), 'A')
  assert.equal(await cache.createUrlRequest(false, undefined, true).read(albumB, '128k'), 'B')
  assert.equal(dbService.musicUrlCount(), 2)
})

test('主进程已发出响应但渲染端尚未消费时切源，拒绝旧地址', async() => {
  await restart()
  const pending = start()
  const { requestKey } = sent[0].params
  ipcMain.emit(names.response, {}, { status: true, data: { requestKey, result: { data: { url: 'late' } } } })
  appSetting['common.apiSource'] = 'user_api_other'
  await assert.rejects(pending.promise, { message: requestMsg.cancelRequest })
})

test('移除唯一自定义源后清空运行状态，忽略已移除源的迟到通知', async() => {
  const cache = await restart()
  const { setUserApi } = require('@renderer/core/apiSource')
  const { apiSource, qualityList } = require('@renderer/store')
  await setUserApi(id)
  ipcMain.emit(names.init, {}, { status: true, data: { sources } })
  assert.equal(userApi.status, true)
  assert.equal(typeof userApi.apis.wy.getMusicUrl, 'function')
  appSetting['common.apiSource'] = ''
  await setUserApi('')
  ipcMain.emit(names.init, {}, { status: true, data: { sources } })
  assert.equal(apiSource.value, '')
  assert.deepEqual(qualityList.value, {})
  assert.equal(userApi.status, false)
  assert.deepEqual(userApi.apis, {})
  await assert.rejects(cache.startUrlRequest(false), /source init failed/)
})

test('移除后备选脚本加载失败，运行中的音源不能仍指向已删除项', async t => {
  await restart()
  const { setUserApi } = require('@renderer/core/apiSource')
  const { apiSource } = require('@renderer/store')
  await setUserApi(id)
  ipcMain.emit(names.init, {}, { status: true, data: { sources } })
  assert.equal(apiSource.value, id)
  const failure = new Error('failed to load backup')
  t.mock.method(require('@renderer/utils/ipc'), 'setUserApi', async() => { throw failure })
  t.mock.method(console, 'log', error => assert.equal(error, failure))
  appSetting['common.apiSource'] = 'user_api_other'
  await setUserApi('user_api_other')
  assert.equal(await window.lx.apiInitPromise[0], false)
  assert.equal(apiSource.value, null)
  assert.deepEqual(userApi.apis, {})
})

test('A 初始化未完成便切换到 B 再回到 A，第一次加载失败不能结束新实例的等待', async t => {
  const cache = await restart()
  const { setUserApi } = require('@renderer/core/apiSource')
  const loading = Promise.withResolvers()
  t.mock.method(require('@renderer/utils/ipc'), 'setUserApi', () => loading.promise, { times: 1 })
  const old = setUserApi(id)
  const cancelled = assert.rejects(cache.startUrlRequest(false), { message: requestMsg.cancelRequest })
  appSetting['common.apiSource'] = 'user_api_other'
  await setUserApi('user_api_other')
  appSetting['common.apiSource'] = id
  await setUserApi(id)
  const ready = cache.startUrlRequest(false)
  loading.reject(new Error('old init failed'))
  await old
  ipcMain.emit(names.init, {}, { status: true, data: { sources } })
  await Promise.all([cancelled, ready])
})

test('只重开主窗口时，首次刷新可覆盖上一窗口的高序号地址', async() => {
  let cache = await restart()
  const oldSender = sender
  const entry = { musicInfo: song, quality: '128k', url: 'old', isFromCache: false }
  for (let i = 0; i < 3; i++) await cache.createUrlRequest(true).finish(entry)
  cache = await restart()
  await cache.createUrlRequest(true).finish({ ...entry, url: 'fresh' })
  const save = handles.get('winMain_save_music_url_cache')
  const late = cache.releaseCacheKey({
    ...cache.getCurrentUrlProvider(), musicId: song.id, source: song.source, quality: '128k', url: 'late', requestSeq: 99, resolvedAt: 1, expiresAt: null, lastUsedAt: 1,
  }, cache.musicRelease(song))
  assert.equal(await save({ sender: oldSender, senderFrame: oldSender.mainFrame }, late), false)
  assert.equal(await save({ sender, senderFrame: {} }, late), false)
  assert.equal(dbService.getMusicUrlCache(late).url, 'fresh')
  assert.equal(await cache.createUrlRequest(false).read(song, '128k'), 'fresh')
  assert.equal(dbService.musicUrlCount(), 1)
})

test('切至其他音源后，先前的脚本解压结果不能再创建窗口', async t => {
  const pending = Promise.withResolvers()
  const utils = require('@main/modules/userApi/utils')
  t.mock.method(utils, 'getScript', () => pending.promise)
  const create = t.mock.method(require('@main/modules/userApi/main'), 'createWindow')
  const old = sourceManager.setApi(id)
  await sourceManager.setApi('none')
  pending.resolve('late script')
  await old
  assert.equal(create.mock.callCount(), 0)
})
