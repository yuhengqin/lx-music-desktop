import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { get } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { fixtureServer, listen } from './http_fixture_server.mjs'

const guard = createRequire(import.meta.url)('../../../src/main/modules/userApi/renderer/requestGuard.js')

function verifyGuard(cases) {
  assert.equal(guard.MAX_RESPONSE_BYTES, 5242880)
  assert.equal(guard.MAX_REQUEST_TIMEOUT_MS, 60000)
  for (const [input, expected] of cases.timeoutsMs) assert.equal(guard.normalizeRequestTimeout(input), expected)
  for (const url of cases.allow) assert.ok(guard.validateUserApiUrl(url).ok)
  const reasons = {
    invalid: 'Invalid request URL',
    unsupported: 'Unsupported URL protocol',
    blocked: 'Local or reserved address is not allowed',
  }
  for (const [category, reason] of Object.entries(reasons)) {
    for (const url of cases[category]) assert.deepEqual(guard.validateUserApiUrl(url), { ok: false, reason })
  }
  for (const length of [4096, 4097]) {
    assert.equal(guard.validateUserApiUrl(cases.allow[0].padEnd(length, 'a')).ok, length === 4096)
  }
}

function request(transport, path, range, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const start = performance.now()
    get({ ...transport, path, headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(timeout) }, res => {
      const firstMs = performance.now() - start
      const chunks = []
      const size = guard.createResponseSizeGuard()
      const headerOK = size.checkContentLength(res.headers).ok
      let bodyOK = true
      res.on('data', chunk => {
        chunks.push(chunk)
        if (!size.addChunk(chunk).ok) bodyOK = false
      })
      res.on('error', err => {
        if (path.split('?')[0] !== '/interrupted' || range || err.code !== 'ECONNRESET') reject(err)
      })
      res.on('close', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
        complete: res.complete, firstMs, headerOK, bodyOK,
      }))
    }).on('error', reject)
  })
}

export async function verifyHTTP(dir) {
  const config = JSON.parse(readFileSync(join(dir, 'http-scenarios.json')))
  verifyGuard(config.guard)
  const media = readFileSync(join(dir, config.media))
  const server = fixtureServer(dir)
  let transport
  try {
    transport = { host: '127.0.0.1', port: await listen(server), agent: false }
  } catch (err) {
    if (err.code !== 'EPERM' || err.syscall !== 'listen') throw err
    console.warn('未验证 TCP 回环：listen EPERM，改用进程内双向流连接 Node HTTP 客户端和服务端。')
    transport = {
      createConnection() {
        const [client, peer] = duplexPair()
        client.once('close', () => peer.destroy())
        server.emit('connection', peer)
        return client
      },
    }
  }
  try {
    const fetchPath = (path, range) => request(transport, path, range)
    for (const [path, route] of Object.entries(config.routes)) {
      if (path === '/timeout') {
        assert.ok(route.delayMs > guard.MAX_REQUEST_TIMEOUT_MS)
        await assert.rejects(request(transport, path, null, 100), { code: 'ABORT_ERR' })
        continue
      }
      const result = await fetchPath(path)
      const { status, headers, body, complete, firstMs, headerOK, bodyOK } = result
      assert.equal(status, route.status, path)
      assert.equal(complete, !route.cutAfter, path)
      if (route.delayMs) assert.ok(firstMs >= route.delayMs - 5, path)
      if (route.location) assert.equal(headers.location, '/media.wav')
      if (route.status !== 200) assert.equal(body.length, 0)
      else if (route.bytes) {
        assert.equal(body.length, route.bytes)
        assert.equal(headerOK, path !== '/oversize')
        assert.equal(bodyOK, path === '/limit')
        if (path === '/chunked') {
          assert.equal(headers['content-length'], undefined)
          assert.equal(headers['transfer-encoding'], 'chunked')
        } else assert.equal(Number(headers['content-length']), route.bytes)
      } else if (route.cutAfter) {
        const immediate = await fetchPath('/interrupted?immediate')
        assert.equal(immediate.complete, false)
        assert.deepEqual(immediate.body, media.subarray(0, route.cutAfter))
        assert.equal(body.length, route.cutAfter)
        assert.equal(Number(headers['content-length']), media.length)
        const rest = await fetchPath(path, 'bytes=' + body.length + '-')
        assert.equal(rest.status, 206)
        assert.deepEqual(Buffer.concat([body, rest.body]), media)
      } else if (route.text) assert.equal(body.toString(), route.text)
      else if (route.image) assert.deepEqual(body, readFileSync(join(dir, config.cover)))
      else assert.deepEqual(body, media)
    }
    for (const [range, start, end] of [['44-99', 44, 99], ['80-', 80, media.length - 1], ['-8', media.length - 8, media.length - 1]]) {
      const { status, headers, body } = await fetchPath('/media.wav', 'bytes=' + range)
      assert.equal(status, 206)
      assert.equal(headers['content-range'], 'bytes ' + start + '-' + end + '/' + media.length)
      assert.deepEqual(body, media.subarray(start, end + 1))
    }
    for (const range of ['bytes=99-44', 'bytes=' + media.length + '-', 'bytes=-0']) {
      assert.equal((await fetchPath('/media.wav', range)).status, 416)
    }
    console.log('HTTP', transport.port ? 'TCP 回环' : '进程内', Object.keys(config.routes).length, '条路由、Range 206/416 和 requestGuard 通过')
  } finally {
    if (server.listening) {
      await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
      assert.equal(server.listening, false)
    }
  }
}
