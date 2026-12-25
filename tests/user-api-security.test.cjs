const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const Module = require('node:module')
const {
  MAX_RESPONSE_BYTES, MAX_REQUEST_TIMEOUT_MS, validateUserApiUrl, normalizeRequestTimeout,
  isValidUpdateAlertUrl, createResponseSizeGuard,
} = require('../src/main/modules/userApi/renderer/requestGuard')
const names = require('../src/main/modules/userApi/rendererEvent/name').default

const publicUrl = 'https://example.com/music'
const sizeError = 'Response body size exceeded limit'

test('允许公网域名、IPv4、IPv6 和内嵌公网 IPv4', () => {
  for (const url of [
    publicUrl.padEnd(4096, 'a'), 'http://example.com/', 'https://user:pass@example.com./',
    'http://93.184.216.34/', 'http://100.63.255.255', 'http://100.128.0.0',
    'https://172.15.255.255', 'https://172.32.0.0', 'https://[2606:2800:220:1:248:1893:25c8:1946]',
    'http://[::ffff:93.184.216.34]', 'http://[::93.184.216.34]', 'https://[2606::ffff:7f00:1]',
  ]) {
    const result = validateUserApiUrl(url)
    assert.equal(result.ok, true, url)
    assert.equal(result.url.href, new URL(url).href)
  }
})

test('拒绝无效地址、非 HTTP(S) 协议、本地和保留地址', () => {
  const hosts = [
    'localhost', 'sub.localhost', 'LoCaLhOsT..', 'printer.local', 'Printer.LOCAL.',
    '127.0.0.1', '127.0.0.2', '0.0.0.0', '0.1.2.3', '10.0.0.1', '172.16.0.1',
    '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
    '224.0.0.1', '240.0.0.1', '2130706433', '0x7f000001', '0177.0.0.1', '127.1..',
    '[::1]', '[::]', '[fe80::1]', '[febf::1]', '[fc00::1]', '[fd12::1]', '[ff02::1]',
    '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:192.168.1.1]', '[::ffff:169.254.169.254]',
    '[::127.0.0.1]', '[::a00:1]', '[0:0:0:0:0:ffff:6440:1]', '[::ffff:0:0]',
  ]
  for (const url of [
    '', null, 123, 'bad url', 'https://', 'http://[::', publicUrl.padEnd(4097, 'a'),
    'file:///etc/passwd', 'ftp://example.com', 'data:text/plain,hi', 'javascript:alert(1)',
    ...hosts.map(host => 'http://' + host + '/'),
  ]) {
    const result = validateUserApiUrl(url)
    assert.equal(result.ok, false, String(url))
    assert.ok(result.reason)
  }
})

test('超时取整并限制在一分钟内', () => {
  assert.equal(MAX_REQUEST_TIMEOUT_MS, 60_000)
  assert.equal(normalizeRequestTimeout(123.8), 123)
  for (const timeout of [60_001, undefined, null, NaN, Infinity, -1, 0, '500']) {
    assert.equal(normalizeRequestTimeout(timeout), 60_000)
  }
})

test('更新链接限制为 1024 字符以内的公网地址', () => {
  assert.equal(isValidUpdateAlertUrl(publicUrl.padEnd(1024, 'a')), true)
  for (const url of [publicUrl.padEnd(1025, 'a'), 'file:///test', 'http://localhost', 'https://10.1.2.3', 123]) {
    assert.equal(isValidUpdateAlertUrl(url), false)
  }
})

test('按响应头和实际字节数分别检查 5 MiB 上限', () => {
  assert.equal(MAX_RESPONSE_BYTES, 5 * 1024 * 1024)
  const guard = createResponseSizeGuard()
  assert.equal(guard.checkContentLength({ 'content-length': String(MAX_RESPONSE_BYTES + 1) }).error.message, sizeError)
  assert.ok(guard.checkContentLength({ 'Content-Length': MAX_RESPONSE_BYTES }).ok)
  assert.ok(guard.addChunk(Buffer.alloc(MAX_RESPONSE_BYTES - 3)).ok)
  assert.ok(guard.addChunk('乐').ok)
  assert.equal(guard.addChunk(Buffer.alloc(1)).error.message, sizeError)
})

function loadApi(needleRequest) {
  const ipc = new EventEmitter()
  const messages = []
  ipc.send = (name, payload) => messages.push({ name, ...payload })
  const world = {}
  const electron = {
    ipcRenderer: ipc,
    contextBridge: { exposeInMainWorld(key, value) { world[key] = value } },
    webFrame: { executeJavaScript: async() => {} },
  }
  const preload = require.resolve('../src/main/modules/userApi/renderer/preload')
  const load = Module._load
  Module._load = function(id, ...args) {
    if (id == 'electron') return electron
    if (id == '@common/utils/needleRequest') return { needleRequest }
    return load.call(this, id, ...args)
  }
  try {
    require(preload)
  } finally {
    Module._load = load
    delete require.cache[preload]
  }
  ipc.emit(names.initEnv, {}, { proxy: {}, script: '' })
  return { lx: world.lx, ipc, messages }
}

test('非法请求异步返回错误且不调用网络层', async() => {
  let called = false
  const { lx } = loadApi(() => { called = true })
  const results = []
  const abort = lx.request('http://127.1/', undefined, (...args) => results.push(args))
  abort()
  assert.equal(results.length, 0)
  await Promise.resolve()
  assert.equal(called, false)
  assert.equal(results.length, 1)
  assert.ok(results[0][0] instanceof Error)
  assert.deepEqual(results[0].slice(1), [null, null])
})

test('公网请求限制超时、禁用重定向并保留 JSON 和文本回调', () => {
  for (const [options, timeout, text, expected] of [
    [null, 60000, 'plain', 'plain'],
    [{ timeout: 1200.5, form: { id: 1 }, method: 'post' }, 1200, '{"id":1}', { id: 1 }],
  ]) {
    const { lx } = loadApi((method, url, data, opts, done) => {
      assert.equal(url, publicUrl)
      assert.equal(method, options?.method ?? 'get')
      assert.deepEqual(data, options?.form)
      if (data) assert.equal(opts.json, false)
      assert.equal(opts.response_timeout, timeout)
      assert.equal(opts.read_timeout, timeout)
      assert.equal(opts.follow_max, 0)
      done(null, { raw: Buffer.from(text), statusCode: 200 })
      return null
    })
    const results = []
    lx.request(publicUrl, options, (...args) => results.push(args))()
    assert.equal(results.length, 1)
    const [err, resp, body] = results[0]
    assert.equal(err, null)
    assert.equal(resp.statusCode, 200)
    assert.deepEqual(resp.body, expected)
    assert.deepEqual(body, expected)
  }
})

for (const mode of ['content-length', 'data', 'raw']) {
  test(mode + ' 超限只返回一次大小错误', () => {
    const req = new EventEmitter()
    const res = new EventEmitter()
    const results = []
    let finish
    const { lx } = loadApi((method, url, data, opts, done) => {
      finish = done
      return req
    })
    const destroyed = []
    req.destroy = err => {
      destroyed.push(err)
      finish(new Error('destroyed'))
    }
    lx.request(publicUrl, {}, (...args) => results.push(args))
    res.headers = mode == 'content-length' ? { 'content-length': String(MAX_RESPONSE_BYTES + 1) } : {}
    req.emit('response', res)
    if (mode == 'data') {
      res.emit('data', Buffer.alloc(MAX_RESPONSE_BYTES))
      assert.equal(results.length, 0)
      res.emit('data', Buffer.alloc(1))
      res.emit('data', Buffer.alloc(1))
    } else if (mode == 'raw') finish(null, { raw: Buffer.alloc(MAX_RESPONSE_BYTES + 1) })
    finish(null, { raw: Buffer.from('late') })
    assert.equal(results.length, 1)
    assert.equal(results[0][0].message, sizeError)
    assert.deepEqual(results[0].slice(1), [null, null])
    assert.deepEqual(destroyed, mode == 'raw' ? [] : [results[0][0]])
  })
}

test('手动取消保留网络错误回调', () => {
  const { lx } = loadApi((method, url, data, opts, done) => ({
    abort() { done(new Error('aborted')) },
  }))
  const results = []
  const abort = lx.request(publicUrl, {}, err => results.push(err.message))
  abort()
  abort()
  assert.deepEqual(results, ['aborted'])
})

test('歌曲和图片响应拒绝私网及超长地址，保留公网结果', async() => {
  const { lx, ipc, messages } = loadApi()
  await lx.on(lx.EVENT_NAMES.request, async({ info }) => info.url)
  await lx.send(lx.EVENT_NAMES.inited, { sources: {} })
  for (const action of ['musicUrl', 'pic']) {
    for (const url of ['https://[::ffff:10.0.0.1]', publicUrl.padEnd(2049, 'x'), publicUrl]) {
      ipc.emit(names.request, {}, { requestKey: 'key', data: { action, source: 'local', info: { url } } })
      await new Promise(resolve => setImmediate(resolve))
      const response = messages.pop()
      assert.equal(response.name, names.response)
      assert.equal(response.status, url == publicUrl)
      if (response.status) {
        const result = response.data.result.data
        assert.equal(action == 'pic' ? result : result.url, url)
      } else assert.equal(response.message, 'Invalid response URL')
    }
  }
})

test('更新提示保留日志并移除无效链接', async() => {
  for (const updateUrl of [publicUrl.padEnd(1025, 'a'), 'http://localhost/', publicUrl]) {
    const { lx, messages } = loadApi()
    await lx.send(lx.EVENT_NAMES.updateAlert, { log: 'test', updateUrl })
    assert.equal(messages[0].name, names.showUpdateAlert)
    assert.deepEqual(messages[0].data, { log: 'test', updateUrl: updateUrl == publicUrl ? publicUrl : undefined })
  }
})

test('仅 Linux 自动禁用 GPU 沙盒', () => {
  const source = readFileSync(require.resolve('../src/main/app.ts'), 'utf8')
  assert.match(source, /if \(process\.platform == 'linux'\) app\.commandLine\.appendSwitch\('disable-gpu-sandbox'\)/)
  assert.equal(source.match(/disable-gpu-sandbox/g).length, 1)
})

test('取消指定取源时中止该请求的 HTTP，保留并发请求并丢弃迟到响应', async() => {
  const requests = []
  const { lx, ipc, messages } = loadApi((method, url, data, options, done) => {
    const req = { done, aborted: false, abort() { this.aborted = true } }
    requests.push(req)
    return req
  })
  await lx.on(lx.EVENT_NAMES.request, async() => {
    await Promise.resolve()
    return new Promise((resolve, reject) => {
      lx.request(publicUrl, {}, (err, resp, body) => err ? reject(err) : resolve(body))
    })
  })
  await lx.send(lx.EVENT_NAMES.inited, { sources: {} })
  for (const requestKey of ['a', 'b']) {
    ipc.emit(names.request, {}, { requestKey, data: { action: 'musicUrl', source: 'kw', info: { type: '128k' } } })
  }
  await new Promise(resolve => setImmediate(resolve))
  ipc.emit(names.cancelRequest, {}, 'a')
  assert.deepEqual(requests.map(r => r.aborted), [true, false])
  for (const req of requests) req.done(null, { raw: Buffer.from(publicUrl) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(messages.filter(m => m.name === names.response).map(m => m.data.requestKey), ['b'])
})
