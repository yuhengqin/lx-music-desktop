const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { STORE_NAMES } = require('@common/constants')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const windows = []
class BrowserWindow extends EventEmitter {
  constructor() {
    super()
    windows.push(this)
    this.webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      session: {
        setPermissionRequestHandler() {},
        async clearCache() {},
        async clearStorageData() {},
        async clearAuthCache() {},
      },
    })
  }

  destroy() { this.destroyed = true; this.emit('closed') }
  async loadURL() {}
}

stub('electron', { BrowserWindow })
stub('@common/mainIpc', {})
stub('@main/utils', {})
global.webpackUserApiPath = path.dirname(require.resolve('@main/modules/userApi/main'))
global.lx = { event_app: new EventEmitter() }

async function prepare(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-remove-api-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  global.lxDataPath = dir
  const file = path.join(dir, STORE_NAMES.USER_API + '.json')
  const apis = ['A', 'B', 'C'].map(id => ({ id, name: id, version: '1', script: 'test-' + id }))
  fs.writeFileSync(file, JSON.stringify({ userApis: apis }))
  for (const id of ['@main/utils/store', '@main/modules/userApi', '@main/modules/userApi/main', '@main/modules/userApi/utils']) {
    delete require.cache[require.resolve(id)]
  }
  const { createWindow } = require('@main/modules/userApi/main')
  const { getScript } = require('@main/modules/userApi/utils')
  stub('@main/modules/userApi/rendererEvent/rendererEvent', {
    loadApi: (id, current) => createWindow({ id }, '', current),
  })
  const api = require('@main/modules/userApi')
  await api.setApi('A')
  const store = require('@main/utils/store').default(STORE_NAMES.USER_API)
  const ids = data => data.map(item => item.id)
  const state = () => [api.getApiList(), store.get('userApis'), JSON.parse(fs.readFileSync(file, 'utf8')).userApis].map(ids)
  return { api, getScript, state, win: windows.at(-1) }
}

test('移除启用中的音源写盘失败，脚本、窗口及存储均保留，重试才关闭', async t => {
  const { api, getScript, state, win } = await prepare(t)
  const fail = t.mock.method(fs, 'renameSync', () => { throw new Error('read only') })
  await assert.rejects(api.removeApi(['A']), /read only/)
  fail.mock.restore()
  assert.ok(!win.destroyed)
  assert.equal(await getScript('A'), 'test-A')
  assert.deepEqual(state(), Array(3).fill(['A', 'B', 'C']))
  await api.removeApi(['A'])
  assert.ok(win.destroyed)
  assert.deepEqual(state(), Array(3).fill(['B', 'C']))
  assert.equal(await getScript('A'), '')
})

test('逆序批量移除音源不改变调用者的 ID 列表，也不漏删', async t => {
  const { api, state, win } = await prepare(t)
  const ids = ['B', 'A']
  await api.removeApi(ids)
  assert.deepEqual(state(), Array(3).fill(['C']))
  assert.deepEqual(ids, ['B', 'A'])
  assert.ok(win.destroyed)
})

test('移除已经落盘时窗口清理失败仍销毁脚本并返回真实列表', async t => {
  const { api, state, win } = await prepare(t)
  win.webContents.session.clearCache = async() => { throw new Error('clear cache failed') }
  const warn = t.mock.method(console, 'warn', () => {})
  const rest = await api.removeApi(['A'])
  assert.deepEqual(rest.map(item => item.id), ['B', 'C'])
  assert.ok(win.destroyed)
  assert.deepEqual(state(), Array(3).fill(['B', 'C']))
  assert.equal(warn.mock.callCount(), 1)
})
