import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import zlib from 'node:zlib'
import * as guard from '../../../../src/main/modules/userApi/renderer/requestGuard.js'
import names from '../../../../src/main/modules/userApi/rendererEvent/name.js'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '../../../../src/common/ipcNames.ts'
import { toNewMusicInfo, toOldMusicInfo } from '../../../../src/common/utils/tools.ts'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const src = path => read('../../../../src/' + path)
const contract = name => JSON.parse(read('../Contracts/' + name + '.json'))
const g = JSON.parse(read('golden-samples.json'))
const { errors, guard: limits, vectors: v } = g
const json = value => JSON.parse(JSON.stringify(value))
const noop = () => {}
const counts = new Map()
async function check(group, label, run) {
  try {
    await run()
    counts.set(group, (counts.get(group) ?? 0) + 1)
  } catch (cause) {
    throw new Error(group + ' / ' + label, { cause })
  }
}

// 只编译仓库内指定模块。去掉单行导入，用显式形参注入依赖，保留函数体和模块级状态。
// 每次调用生成新实例，不安装全局加载钩子，不执行样本脚本，不连接 Electron、存储或网络。
function compile(path, bindings, exports = '') {
  let code = src(path)
  if (path.endsWith('.ts')) code = stripTypeScriptTypes(code)
  code = code.replace(/^import .* from '.*'$/gm, '')
    .replace(/^export default /gm, 'const start = ')
    .replace(/^export const /gm, 'const ')
    .replace(/^export \{.*\}$/gm, '')
  const load = compileFunction('"use strict"\n' + code + '\nreturn {' + exports + '}', bindings, { filename: path })
  return values => load(...bindings.map(key => {
    assert.ok(Object.hasOwn(values, key), key)
    return values[key]
  }))
}

const root = 'main/modules/userApi/'
const parse = compile(root + 'utils.ts', [], 'parseScriptInfo')({}).parseScriptInfo
const meta = { ...parse(g.script), script: g.script, id: 'user_api_demo', proxy: {}, allowShowUpdateAlert: true }
const loadPreload = compile(root + 'renderer/preload.js', [
  'contextBridge','ipcRenderer','webFrame','needleRequest','MAX_RESPONSE_BYTES','validateUserApiUrl',
  'normalizeRequestTimeout','isValidUpdateAlertUrl','createResponseSizeGuard','zlib','AsyncLocalStorage',
  'createCipheriv','publicEncrypt','constants','randomBytes','createHash','USER_API_RENDERER_EVENT_NAME',
  'httpOverHttp','httpsOverHttp','console',
])

function bridge(overrides = {}) {
  const ipc = new EventEmitter()
  const messages = []
  const world = {}
  const scripts = []
  ipc.send = (name, payload) => messages.push(json({ name, ...payload }))
  loadPreload({
    ...guard, ...crypto, zlib, AsyncLocalStorage, USER_API_RENDERER_EVENT_NAME: names,
    ipcRenderer: ipc, console: { log: noop },
    contextBridge: { exposeInMainWorld(key, value) { world[key] = value } },
    webFrame: { executeJavaScript: async code => { scripts.push(code) } },
    needleRequest: () => assert.fail('意外进入网络替身'),
    httpOverHttp: options => ({ tunnel: 'http', ...options }),
    httpsOverHttp: options => ({ tunnel: 'https', ...options }),
    ...overrides,
  })
  ipc.emit(names.initEnv, {}, structuredClone(meta))
  return { lx: world.lx, world, scripts, ipc, messages }
}

const { lx, scripts, world } = bridge()
const keys = obj => Object.keys(obj).sort()
// 缺行或重复样本不能把覆盖面静默缩小。
assert.deepEqual(keys(g.musicInfo), ['kg','kw','local','mg','tx','wy'])
assert.deepEqual(keys(g.init.output), keys(g.musicInfo))
assert.deepEqual(g.requests.map(r => r.source + '/' + r.action).sort(), [
  'kg/musicUrl','kw/musicUrl','local/lyric','local/musicUrl','local/pic','mg/musicUrl','tx/musicUrl','wy/musicUrl',
])
assert.equal(new Set(g.requests.map(r => r.key)).size, g.requests.length)
assert.deepEqual(g.lyrics.lengths.map(([field, n]) => field + n), [
  'lyric51200','lyric51201','tlyric5119','tlyric5120','tlyric5121','rlyric5119','rlyric5120','rlyric5121',
  'lxlyric5119','lxlyric5120','lxlyric8191','lxlyric8192','lxlyric8193',
])
function signature(fn) {
  return fn.toString().match(/^[^(]+\(([^)]*)\)/)[1].split(',').map(p => p.trim())
}
for (const key of ['version','env','currentScriptInfo']) {
  await check('协议常量与接口', key, () => assert.deepEqual(lx[key], g.lx[key]))
}
await check('协议常量与接口', '主世界', () => {
  assert.deepEqual(keys(world), ['__lx_init_error_handler__','lx'])
  assert.deepEqual(keys(lx), ['EVENT_NAMES','currentScriptInfo','env','on','request','send','utils','version'])
  assert.equal(scripts.length, 2)
  assert.equal(scripts[1], g.script)
  assert.deepEqual(keys(lx.utils), keys(g.lx.utils))
})
await check('协议常量与接口', '元数据边界', () => {
  const lengths = { name: 24, description: 36, version: 36, author: 56, homepage: 1024 }
  const lines = Object.entries(lengths).map(([key, n]) => ' * @' + key + ' ' + 'x'.repeat(n + 1))
  const info = parse(['/**', ...lines, ' */'].join('\n'))
  for (const [key, n] of Object.entries(lengths)) assert.equal(info[key], 'x'.repeat(n) + '...')
  assert.throws(() => parse('void 0;'), /无效的自定义源文件/)
})
for (const [name, params] of Object.entries(g.lx.methods)) {
  await check('协议常量与接口', name, () => assert.deepEqual(signature(lx[name]), params))
}
for (const [actual, expected] of [[lx.EVENT_NAMES,g.lx.EVENT_NAMES],[names,g.ipc]]) {
  assert.deepEqual(keys(actual), keys(expected))
  for (const [key, value] of Object.entries(expected)) {
    await check('事件名', value, () => assert.equal(actual[key], value))
  }
}
for (const [key, value] of Object.entries(g.mainWindow)) {
  await check('事件名', value, () => assert.equal(WIN_MAIN_RENDERER_EVENT_NAME[key], value))
}

const bytes = Buffer.from(v.hex, 'hex')
const tools = {
  aesEncrypt() {
    const a = v.aes
    const output = lx.utils.crypto.aesEncrypt(Buffer.from(a.inputHex, 'hex'), a.mode, Buffer.alloc(a.keyZeroBytes), Buffer.alloc(a.ivZeroBytes))
    assert.equal(output.toString('hex'), a.outputHex)
  },
  rsaEncrypt() {
    // 只核对传给 Node 的参数，不依赖任何密钥。
    const r = v.rsaCall
    const api = bridge({ publicEncrypt: (options, buffer) => ({ options, buffer }) }).lx
    const input = Buffer.from(r.inputHex, 'hex')
    assert.deepEqual(api.utils.crypto.rsaEncrypt(input, 'fixture'), {
      options: { key: 'fixture', padding: crypto.constants[r.padding] },
      buffer: Buffer.concat([Buffer.alloc(r.leadingZeroBytes), input]),
    })
    assert.throws(() => api.utils.crypto.rsaEncrypt(Buffer.alloc(129), 'fixture'), RangeError)
  },
  randomBytes() { assert.equal(lx.utils.crypto.randomBytes(v.randomLength).length, v.randomLength) },
  md5() { assert.equal(lx.utils.crypto.md5(v.text), v.md5) },
  from() { assert.deepEqual(lx.utils.buffer.from(v.base64, 'base64'), bytes) },
  bufToString() { assert.equal(lx.utils.buffer.bufToString(new Uint8Array(bytes), 'base64'), v.base64) },
  async inflate() {
    assert.deepEqual(await lx.utils.zlib.inflate(Buffer.from(v.compressedHex, 'hex')), bytes)
    await assert.rejects(lx.utils.zlib.inflate(bytes))
  },
  async deflate() { assert.deepEqual(zlib.inflateSync(await lx.utils.zlib.deflate(bytes)), bytes) },
}
for (const [group, methods] of Object.entries(g.lx.utils)) {
  assert.deepEqual(keys(lx.utils[group]), keys(methods))
  for (const [key, params] of Object.entries(methods)) {
    await check('工具方法', group + '.' + key, async() => {
      assert.deepEqual(signature(lx.utils[group][key]), params)
      await tools[key]()
    })
  }
}

const initMessage = sources => ({ name: names.init, data: { sources }, status: true })
const initFailure = message => ({ name: names.init, data: null, status: false, message })
const repeatInit = api => assert.rejects(api.send('inited', { sources: {} }), { message: errors.repeatInit })
const initGroup = 'inited / on / send'
for (const [method, event, error] of [
  ['send','unknown','unknown'], ['send','request','sendRequest'], ['on','unknown','unknown'],
  ['on','inited','onInited'], ['on','updateAlert','onAlert'],
]) {
  await check(initGroup, method + '/' + event, () => assert.rejects(lx[method](event, noop), { message: errors[error] }))
}
await check(initGroup, '首次成功与重复', async() => {
  const b = bridge()
  assert.equal(await b.lx.send('inited', g.init.input), undefined)
  await repeatInit(b.lx)
  assert.deepEqual(b.messages, [{ name: names.openDevTools }, initMessage(g.init.output)])
  for (const name of [names.request,names.cancelRequest]) assert.equal(b.ipc.listenerCount(name), 1)
})
for (const input of [null, {}, { sources: { kw: { type: 'music', actions: [] } } }]) {
  await check(initGroup, JSON.stringify(input), async() => {
    const b = bridge()
    assert.equal(await b.lx.send('inited', input), undefined)
    await repeatInit(b.lx)
    const message = input ? b.messages[0].message : errors.missingInit
    assert.ok(message)
    assert.deepEqual(b.messages, [initFailure(message)])
    assert.equal(b.ipc.listenerCount(names.request), 0)
  })
}
await check(initGroup, '初始化前异常', async() => {
  const b = bridge()
  b.world.__lx_init_error_handler__.sendError('x'.repeat(1025))
  b.world.__lx_init_error_handler__.sendError('late')
  await repeatInit(b.lx)
  assert.deepEqual(b.messages, [initFailure('x'.repeat(1024) + '...')])
})

async function ready(sources = g.init.output, overrides) {
  const b = bridge(overrides)
  await b.lx.send('inited', { sources })
  assert.deepEqual(b.messages.splice(0), [initMessage(sources)])
  return b
}
function packet({ source, action, type, key = 'test' }) {
  return { requestKey: key, data: { source, action, info: { type, musicInfo: g.musicInfo[source] } } }
}
function response({ requestKey, data: { source, action } }, data, message) {
  const result = data === undefined ? {} : { result: { source, action, data } }
  return json({ name: names.response, data: { requestKey, ...result }, status: message === undefined, message })
}
async function dispatch(b, request) {
  b.ipc.emit(names.request, {}, structuredClone(request))
  await tick()
  assert.equal(b.messages.length, 1)
  return b.messages.shift()
}
await check(initGroup, '缺处理器、覆盖与异常', async() => {
  const b = await ready()
  const req = packet(g.requests[0])
  assert.deepEqual(await dispatch(b, req), response(req, undefined, errors.missingHandler))
  await b.lx.on('request', () => 'old')
  await b.lx.on('request', async() => { throw new Error('synthetic') })
  assert.deepEqual(await dispatch(b, req), response(req, undefined, 'synthetic'))
  b.world.__lx_init_error_handler__.sendError('late')
  assert.deepEqual(b.messages, [])
})

async function alert(input, output, error) {
  const b = bridge()
  const send = () => b.lx.send('updateAlert', structuredClone(input))
  if (error) await assert.rejects(send(), { message: error })
  else assert.equal(await send(), undefined)
  for (let i = 0; i < 2; i++) await assert.rejects(send(), { message: errors.repeatAlert })
  await b.lx.send('inited', { sources: {} })
  assert.deepEqual(b.messages, [...(error ? [] : [{ name: names.showUpdateAlert, data: output }]), initMessage({})])
}
for (const { input, output, error } of g.alerts) {
  await check('updateAlert', JSON.stringify(input), () => alert(input, output, error))
}
const paddedUrl = n => g.urls.base.padEnd(n, 'x')
for (const [n, ok] of g.alertLengths) {
  await check('updateAlert', n, async() => {
    const log = 'x'.repeat(n)
    const updateUrl = paddedUrl(n)
    assert.equal(guard.isValidUpdateAlertUrl(updateUrl), ok)
    await alert({ log, updateUrl }, ok ? { log, updateUrl } : { log: log.slice(0, 1024) + '...' })
  })
}

// 运行旧版渲染适配器，捕获它真正传出的请求。只替换 UI、响应式订阅和传输。
const loadAdapter = compile('renderer/core/useApp/useInitUserApi.ts', [
  'onBeforeUnmount','watch','useI18n','onUserApiStatus','onShowUserApiUpdateAlert','userApi','qualityList',
  'appSetting','bumpProviderRevision','window','crypto','sendUserApiRequestRemote',
], 'start')
const loadSelector = compile('renderer/utils/musicSdk/api-source.js', ['apiSourceInfo','apiSource','userApi'], 'apis')
function adapter(sources) {
  const userApi = {}
  const qualityList = {}
  let status, sent, key, reply
  const { apis } = loadSelector({ apiSourceInfo: [], apiSource: { value: meta.id }, userApi })
  loadAdapter({
    userApi, qualityList, appSetting: { 'common.apiSource': meta.id }, bumpProviderRevision: noop,
    window: { lx: { apiInitPromise: [null,true] } }, crypto: { randomUUID: () => key },
    onBeforeUnmount: noop, watch: () => noop, useI18n: noop, onShowUserApiUpdateAlert: noop,
    onUserApiStatus: fn => { status = fn },
    sendUserApiRequestRemote: req => { sent = req; return reply },
  }).start()
  status({ params: { status: true, apiInfo: { ...meta, sources } } })
  return {
    apis, qualities: qualityList.value,
    invoke(row, info, result) {
      key = row.key
      reply = result
      const method = { musicUrl: 'getMusicUrl', lyric: 'getLyric', pic: 'getPic' }[row.action]
      const pending = apis(row.source)[method](info, row.type)
      assert.deepEqual(json(sent), packet(row))
      assert.equal(pending.cancelHttp, pending.canceleFn)
      return pending.promise
    },
  }
}

const matrix = '平台、动作与 IPC'
const active = adapter(g.init.output)
const partial = g.init.partial
const restricted = adapter(partial.output)
await check(matrix, '声明交集', async() => {
  const b = bridge()
  await b.lx.send('inited', { sources: partial.input })
  assert.deepEqual(b.messages, [initMessage(partial.output)])
  assert.deepEqual(restricted.qualities, { kw: [], wy: ['320k'], local: [] })
  assert.deepEqual(keys(restricted.apis('kw')), [])
  assert.deepEqual(keys(restricted.apis('local')), ['getPic'])
  assert.equal(active.apis('xm'), undefined)
})
for (const source of keys(g.init.output)) {
  await check(matrix, source + ' 声明与缺省', async() => {
    const { [source]: omitted, ...rest } = g.init.output
    const b = await ready(rest)
    assert.equal(adapter(rest).apis(source), undefined)
    assert.equal(b.ipc.listenerCount(names.request), 1)
    assert.deepEqual(keys(active.apis(source)), source === 'local' ? ['getLyric','getMusicUrl','getPic'] : ['getMusicUrl'])
    assert.deepEqual(active.qualities[source], omitted.qualitys)
  })
}
const legacy = contract('legacy-source')
for (const row of g.requests) {
  await check(matrix, row.key, async() => {
    const request = packet(row)
    const b = await ready()
    const seen = []
    await b.lx.on('request', async data => { seen.push(data); return row.return })
    const actual = await dispatch(b, request)
    assert.deepEqual(seen, [request.data])
    assert.deepEqual(actual, response(request, row.data))
    const song = row.source === 'kg' ? contract('legacy-music')[1] : toNewMusicInfo(structuredClone(g.musicInfo[row.source]))
    const data = await active.invoke(row, toOldMusicInfo(song), actual.data.result)
    assert.deepEqual(json(data), row.data)
    if (row.action === 'musicUrl') assert.equal(data.expiresAt, undefined)
    if (row.key === 'r1') {
      assert.deepEqual(request, legacy.request)
      assert.deepEqual(actual, { name: names.response, ...legacy.response })
    }
  })
}
await check(matrix, 'P0-05', () => {
  const ok = contract('source-result')
  const bad = contract('source-error')
  assert.deepEqual(bad.request, ok.request)
  assert.equal(ok.request.requestId, legacy.request.requestKey)
  assert.equal(ok.request.target.quality, legacy.request.data.info.type)
  assert.equal(ok.request.target.qualityHash, g.musicInfo.kg._types['128k'].hash)
  assert.equal(ok.outcome.musicUrl.url, legacy.response.data.result.data.url)
  assert.deepEqual(bad.outcome, { failure: { code: 'ssrfBlocked' } })
  assert.equal(ok.expiresAt, null)
  assert.equal(bad.expiresAt, null)
})
// 越过声明层直接投递 IPC 是旧版反例。reject 为原生分派前应得到的分类。
for (const row of g.outsidePartial) {
  await check(matrix, JSON.stringify(row), async() => {
    const api = restricted.apis(row.source)
    const available = row.action === 'musicUrl' && !!api?.getMusicUrl
    if (available) assert.equal(restricted.qualities[row.source].includes(row.type), false)
    else assert.equal(api?.[row.action === 'musicUrl' ? 'getMusicUrl' : 'search'], undefined)
    assert.equal(row.reject, available ? 'unsupportedQuality' : 'unsupportedAction')
    const b = await ready(partial.output)
    const request = packet(row)
    let calls = 0
    await b.lx.on('request', () => { calls++; return g.urls.base })
    const actual = await dispatch(b, request)
    assert.equal(calls, 1)
    assert.ok(['noResult','echo'].includes(row.legacy))
    const expected = row.legacy === 'noResult' ? undefined : { type: row.type, url: g.urls.base }
    assert.deepEqual(actual, response(request, expected))
    if (available) assert.deepEqual(json(await restricted.invoke({ ...row, key: 'test' }, g.musicInfo[row.source], actual.data.result)), expected)
  })
}

const local = action => packet(g.requests.find(r => r.source === 'local' && r.action === action))
async function returned(action, value) {
  const b = await ready()
  await b.lx.on('request', () => value)
  return dispatch(b, local(action))
}
for (const action of ['musicUrl','pic']) {
  for (const [value, ok] of [...g.urls.lengths.map(([n, ok]) => [paddedUrl(n), ok]), ...g.urls.invalid.map(u => [u,false])]) {
    await check('URL 长度与非法返回值', action + '/' + (value?.length ?? typeof value), async() => {
      const data = action === 'pic' ? value : { type: null, url: value }
      const expected = ok ? response(local(action), data) : response(local(action), undefined, errors.badResult)
      assert.deepEqual(await returned(action, value), expected)
    })
  }
}
const lyricGroup = '歌词 UTF-16 规范化与拒绝'
const { lyrics } = g
assert.equal(lyrics.pair.length, 2)
for (const [field, n, policy] of lyrics.lengths) {
  await check(lyricGroup, field + '/' + n, async() => {
    const value = lyrics.pair.repeat(Math.floor(n / 2)) + 'x'.repeat(n % 2)
    assert.equal(value.length, n)
    const input = { ...lyrics.base, [field]: value }
    const normalized = { ...input, [field]: policy === 'null' ? null : value }
    const expected = policy === 'failed' ? response(local('lyric'), undefined, policy) : response(local('lyric'), normalized)
    assert.deepEqual(await returned('lyric', input), expected)
  })
}
for (const [input, output] of lyrics.normalize) {
  await check(lyricGroup, JSON.stringify(input), async() => {
    assert.deepEqual(await returned('lyric', input), response(local('lyric'), output))
  })
}
for (const [input, error] of lyrics.reject) {
  await check(lyricGroup, JSON.stringify(input), async() => {
    const actual = await returned('lyric', input)
    // null 触发引擎的属性读取异常，不冻结随引擎变化的整句文本。
    if (error === 'TypeError') assert.match(actual.message, /null.*lyric/)
    assert.deepEqual(actual, response(local('lyric'), undefined, error === 'TypeError' ? actual.message : error))
  })
}

const security = 'requestGuard 安全矩阵'
function http(options, url = g.urls.base) {
  const calls = []
  const callbacks = []
  const req = new EventEmitter()
  const res = new EventEmitter()
  const b = bridge({ needleRequest(method, href, data, opts, done) {
    calls.push({ method, href, data, opts, done })
    return req
  } })
  const send = () => b.lx.request(url, options, (...args) => callbacks.push(args))
  return { ...b, calls, callbacks, req, res, send }
}
function failedOnce(callbacks, message) {
  assert.equal(callbacks.length, 1)
  assert.ok(callbacks[0][0] instanceof Error)
  assert.equal(callbacks[0][0].message, message)
  assert.deepEqual(callbacks[0].slice(1), [null,null])
}
await check(security, '上限常量', () => {
  assert.equal(guard.MAX_RESPONSE_BYTES, limits.maxBytes)
  assert.equal(guard.MAX_REQUEST_TIMEOUT_MS, limits.timeoutMs)
})
for (const [url, error] of [
  ...limits.allowed.map(u => [u]),
  ...limits.lengths.map(([n, ok]) => [paddedUrl(n), ok ? undefined : errors.invalid]),
  ...limits.invalid.map(u => [u, errors.invalid]),
  ...limits.scheme.map(u => [u, errors.scheme]),
  ...limits.blockedHosts.map(h => ['http://' + h + '/', errors.blocked]),
]) {
  await check(security, String(url).slice(0, 60), async() => {
    const result = guard.validateUserApiUrl(url)
    const h = http(null, url)
    const abort = h.send()
    assert.equal(typeof abort, 'function')
    if (error) {
      assert.deepEqual(result, { ok: false, reason: error })
      assert.equal(guard.isValidUpdateAlertUrl(url), false)
      abort()
      assert.equal(h.callbacks.length, 0)
      await tick()
      failedOnce(h.callbacks, error)
      assert.equal(h.calls.length, 0)
    } else {
      assert.ok(result.ok)
      assert.equal(result.url.href, new URL(url).href)
      assert.equal(h.calls[0].href, result.url.href)
    }
  })
}
for (const [value, expected] of limits.timeouts) {
  await check(security, 'timeout/' + value, () => {
    const timeout = value === 'missing' ? undefined : value === 'NaN' ? NaN : value === 'Infinity' ? Infinity : value
    assert.equal(guard.normalizeRequestTimeout(timeout), expected)
    const h = http(value === 'missing' ? {} : { timeout })
    h.send()
    const { opts } = h.calls[0]
    assert.equal(opts.response_timeout, expected)
    assert.equal(opts.read_timeout, expected)
    assert.equal(opts.follow_max, limits.follow_max)
  })
}
for (const [mode, size, ok] of limits.sizes) {
  await check(security, mode + '/' + size, () => {
    const h = http({})
    h.send()
    const { done } = h.calls[0]
    let destroyed = 0
    h.req.destroy = err => { destroyed++; assert.equal(err.message, errors.size); done(new Error('destroyed')) }
    h.res.headers = mode.toLowerCase() === 'content-length' ? { [mode]: String(size) } : {}
    h.req.emit('response', h.res)
    if (mode === 'chunks') {
      for (const chunk of size) {
        assert.equal(h.callbacks.length, 0)
        h.res.emit('data', typeof chunk === 'number' ? Buffer.alloc(chunk) : chunk)
      }
    }
    if (mode !== 'raw') assert.equal(h.callbacks.length, ok ? 0 : 1)
    done(null, { raw: mode === 'raw' ? Buffer.alloc(size, 120) : Buffer.from('done') })
    done(new Error('late'))
    assert.equal(destroyed, !ok && mode !== 'raw' ? 1 : 0)
    if (ok) {
      assert.equal(h.callbacks.length, 1)
      assert.equal(h.callbacks[0][0], null)
      assert.equal(h.callbacks[0][2].length, mode === 'raw' ? size : 4)
    } else failedOnce(h.callbacks, errors.size)
  })
}

const network = 'HTTP 回调、代理与取消'
for (const row of g.http) {
  await check(network, JSON.stringify(row.options), () => {
    const h = http(row.options)
    h.send()
    const { method, data, opts, done } = h.calls[0]
    assert.equal(method, row.method)
    assert.deepEqual(data, row.data)
    assert.deepEqual(opts.headers, row.options?.headers)
    assert.equal(opts.json, row.json)
    assert.equal(opts.agent, undefined)
    const raw = Buffer.from(row.raw)
    const resp = { statusCode: 200, statusMessage: 'OK', headers: { 'x-test': '1' }, bytes: raw.length, raw }
    done(null, resp)
    done(new Error('late'))
    assert.deepEqual(h.callbacks, [[null, { ...resp, body: row.body }, row.body]])
  })
}
for (const tunnel of ['http','https']) {
  await check(network, tunnel, () => {
    const h = http({}, tunnel + '://demo.invalid')
    const proxy = { host: 'proxy.invalid', port: '8080' }
    h.ipc.emit(names.proxyUpdate, {}, proxy)
    h.send()
    assert.deepEqual(h.calls[0].opts.agent, { tunnel, proxy })
  })
}
await check(network, '手动取消', () => {
  const h = http({})
  let aborted = 0
  h.req.abort = () => { aborted++; h.calls[0].done(new Error('aborted')) }
  const abort = h.send()
  abort()
  abort()
  assert.equal(aborted, 1)
  failedOnce(h.callbacks, 'aborted')
})
await check(network, '跨 await 按键取消', async() => {
  const requests = []
  const callbacks = []
  const b = await ready(g.init.output, { needleRequest(method, href, data, opts, done) {
    const req = { done, aborted: false, abort() { this.aborted = true; done(new Error('late')) } }
    requests.push(req)
    return req
  } })
  await b.lx.on('request', async() => {
    await Promise.resolve()
    return new Promise((resolve, reject) => {
      b.lx.request(g.urls.base, {}, (err, resp, body) => {
        callbacks.push(err?.message ?? body)
        if (err) reject(err)
        else resolve(body)
      })
    })
  })
  const [a, bReq] = g.requests.slice(0, 2).map(packet)
  for (const req of [a,bReq]) b.ipc.emit(names.request, {}, req)
  await tick()
  b.ipc.emit(names.cancelRequest, {}, a.requestKey)
  assert.deepEqual(requests.map(r => r.aborted), [true,false])
  for (const req of requests) req.done(null, { raw: Buffer.from(g.urls.base) })
  await tick()
  assert.deepEqual(callbacks, [errors.cancel, g.urls.base])
  assert.deepEqual(b.messages, [response(bReq, { type: bReq.data.info.type, url: g.urls.base })])
})

const loadMain = compile(root + 'rendererEvent/rendererEvent.ts', [
  'mainOn','USER_API_RENDERER_EVENT_NAME','getUserApis','getScript','createWindow','createHash',
  'sendStatusChange','sendShowUpdateAlert','sendEvent','setTimeout','clearTimeout','console',
], 'init,loadApi,request,setAllowShowUpdateAlert')
async function host() {
  const listeners = new Map()
  const sent = [], shown = [], timers = new Set()
  const main = loadMain({
    mainOn: (name, fn) => listeners.set(name, fn), USER_API_RENDERER_EVENT_NAME: names,
    getUserApis: () => [{ ...meta }], getScript: async() => g.script, createWindow: noop,
    createHash: crypto.createHash, console: { log: noop }, sendStatusChange: noop,
    sendShowUpdateAlert: data => shown.push(data), sendEvent: (name, data) => sent.push([name, data]),
    setTimeout(fn, ms) { const t = { fn, ms }; timers.add(t); return t },
    clearTimeout: t => timers.delete(t),
  })
  main.init()
  await main.loadApi(meta.id)
  return { main, sent, shown, timers, emit: (name, params) => listeners.get(name)({ params }) }
}
await check('updateAlert', '主进程开关', async() => {
  const h = await host()
  const data = g.alerts[0].output
  h.main.setAllowShowUpdateAlert(meta.id, false)
  h.emit(names.showUpdateAlert, { data })
  assert.deepEqual(h.shown, [])
  h.main.setAllowShowUpdateAlert(meta.id, true)
  h.emit(names.showUpdateAlert, { data })
  assert.deepEqual(h.shown, [{ name: meta.name, description: meta.description, ...data }])
})
const boundary = '宿主、隔离与取源超时'
await check(boundary, '渲染端等待初始化', () => {
  const cache = src('renderer/core/music/urlCache.ts')
  const timeout = cache.match(/^const SOURCE_INIT_TIMEOUT = ([\d_]+)$/m)
  assert.equal(Number(timeout[1].replaceAll('_', '')), limits.sourceMs)
  assert.match(cache, /setTimeout\(\(\) => \{ resolve\(false\) \}, SOURCE_INIT_TIMEOUT\)/)
})
await check(boundary, '主进程计时器', async() => {
  const h = await host()
  const pending = h.main.request(legacy.request)
  assert.equal(h.timers.size, 1)
  const [timer] = h.timers
  assert.equal(timer.ms, limits.sourceMs)
  timer.fn()
  await assert.rejects(pending, { message: errors.cancel })
  assert.equal(h.timers.size, 0)
  h.emit(names.response, legacy.response)
  assert.deepEqual(h.sent, [[names.request, legacy.request], [names.cancelRequest, legacy.request.requestKey]])
  const next = h.main.request(legacy.request)
  h.emit(names.response, legacy.response)
  assert.deepEqual(await next, legacy.response.data.result)
  assert.equal(h.timers.size, 0)
})
const mainSource = src(root + 'main.ts')
await check(boundary, 'CSP', () => {
  assert.match(src(root + 'renderer/user-api.html'), /<meta http-equiv="Content-Security-Policy" content="default-src 'none'">/)
  assert.match(mainSource, /path\.join\(dir, 'renderer\/user-api\.html'\)/)
})
for (const [key, value] of Object.entries({ contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false, sandbox: false })) {
  await check(boundary, key, () => assert.ok(mainSource.includes('\n      ' + key + ': ' + value + ',')))
}
const music = src('renderer/core/music/utils.ts')
for (const call of ['getMusicUrl(toOldMusicInfo(musicInfo), null)', 'getLyric(toOldMusicInfo(musicInfo))', 'getPic(toOldMusicInfo(musicInfo))']) {
  await check(boundary, call, () => assert.ok(music.includes("apis('local')." + call)))
}
for (const [group, n] of counts) console.log(group + ' 通过 ' + n + ' 项')
console.log('A01 合计通过 ' + [...counts.values()].reduce((sum, n) => sum + n, 0) + ' 项')
