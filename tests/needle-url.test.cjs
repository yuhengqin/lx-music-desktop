const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { promisify } = require('node:util')
const { compileFunction } = require('node:vm')
const webpack = require('webpack')

// 使用实际打包配置，只有界面状态和 Electron 桥接由测试提供。
async function buildRequest(t, renderer) {
  const config = require(`../build-config/${renderer}/webpack.config.base`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-request-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stats = await promisify(webpack)({
    ...config,
    mode: 'development',
    devtool: false,
    entry: renderer === 'renderer' ? require.resolve('../src/renderer/utils/request') : config.entry['user-api-preload'],
    externals: { '@renderer/store': 'commonjs @renderer/store' },
    output: { ...config.output, path: dir, filename: 'request.js' },
  })
  assert.equal(stats.hasErrors(), false, stats.toString('errors-only'))

  const mod = { exports: {} }
  const world = {}
  const electron = {
    ipcRenderer: new EventEmitter(),
    contextBridge: { exposeInMainWorld(key, value) { world[key] = value } },
    webFrame: { async executeJavaScript() {} },
  }
  const bundle = fs.readFileSync(path.join(dir, 'request.js'), 'utf8')
  compileFunction(bundle, ['module', 'require'])(mod, id => {
    if (id === '@renderer/store') return { proxy: {} }
    if (id === 'electron') return electron
    return require(id)
  })
  if (renderer === 'renderer') return (url, options) => mod.exports.httpFetch(url, options).promise
  electron.ipcRenderer.emit('userApi_initEnv', {}, { proxy: {}, script: '' })
  return (url, options) => {
    const { promise, resolve, reject } = Promise.withResolvers()
    world.lx.request(url, options, (err, response) => err ? reject(err) : resolve(response))
    return promise
  }
}

for (const renderer of ['renderer', 'renderer-scripts']) {
  test(`${renderer} 的请求不调用旧版 url.parse，并保留 URL 编码和鉴权`, async t => {
    const request = await buildRequest(t, renderer)
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/next?from=redirect' })
        return res.end()
      }
      res.end(JSON.stringify({ path: req.url, host: req.headers.host, auth: req.headers.authorization, proxyAuth: req.headers['proxy-authorization'] }))
    })
    server.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const host = '127.0.0.1:' + server.address().port
    const parse = t.mock.method(require('node:url'), 'parse')
    const songPath = '/song%2Fname?q=a%2Bb+c&lang=%E4%B8%AD'
    const response = await request(`http://demo%40test:abc%20def@${host}${songPath}#fragment`, {})
    assert.deepEqual(response.body, {
      path: songPath,
      host,
      auth: 'Basic ' + Buffer.from('demo@test:abc def').toString('base64'),
    })
    if (renderer === 'renderer') {
      const redirected = await request(`http://${host}/redirect`, { follow_max: 1 })
      assert.equal(redirected.body.path, '/next?from=redirect')
      const target = 'http://example.invalid:8080/test'
      const proxied = await request(target, { proxy: `http://demo:proxy@${host}` })
      assert.deepEqual(proxied.body, {
        path: target,
        host: 'example.invalid:8080',
        proxyAuth: 'Basic ' + Buffer.from('demo:proxy').toString('base64'),
      })
    }
    assert.equal(parse.mock.callCount(), 0)
    await assert.rejects(request('http://', {}), { code: 'ERR_INVALID_URL' })
  })
}
