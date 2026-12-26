const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const http = require('node:http')
const Module = require('node:module')
const { setImmediate: flush } = require('node:timers/promises')
const vue = require('vue')

function load(file, mocks) {
  const mod = new Module(require.resolve(file))
  mod.require = id => mocks[id] ?? require(id)
  mod.load(mod.id)
  return mod.exports
}

const host = '127.0.0.1'
const stopped = { status: false, address: '', message: '' }

function service(t) {
  const events = new EventEmitter()
  global.lx = { event_app: events, player_status: { name: '测试曲目', status: 'playing' } }
  const servers = []
  t.after(() => {
    for (const server of servers) {
      if (server.listening) server.close()
      server.closeAllConnections()
    }
    delete global.lx
  })
  const api = load('@main/modules/openApi', {
    '@common/utils/nodejs': { getAddress: () => ['192.0.2.1'] },
    '@main/modules/winMain': {},
    'node:http': {
      createServer(handler) {
        const server = http.createServer(handler)
        servers.push(server)
        // 记录绑定范围，始终只在独立的本机回环端口启动。
        const listen = server.listen.bind(server)
        server.listen = (port, ip, ...args) => {
          server.requestedHost = ip
          return listen(port, host, ...args)
        }
        return server
      },
    },
  })
  return { ...api, events, servers, active: () => servers.filter(server => server.listening) }
}

test('Open API 启动尚未完成时停用，最终无监听端口或播放状态订阅', async t => {
  const api = service(t)
  const [, disabled] = await Promise.all([api.startServer(0, false), api.stopServer()])
  assert.deepEqual(api.getStatus(), stopped)
  assert.deepEqual(disabled, stopped)
  assert.equal(api.active().length, 0)
  assert.equal(api.events.listenerCount('player_status'), 0)
})

test('Open API 连续切换监听范围及端口，只保留最后的服务和一份订阅', async t => {
  const api = service(t)
  const [lan, local] = await Promise.all([api.startServer(0, true), api.startServer(0, false)])
  assert.equal(api.active().length, 1)
  assert.equal(api.active()[0].requestedHost, host)
  assert.equal(api.events.listenerCount('player_status'), 1)
  assert.equal(lan.address, host + ', 192.0.2.1')
  assert.equal(local.address, host)
  const port = api.active()[0].address().port
  const [disabled, restarted] = await Promise.all([api.stopServer(), api.startServer(port, false)])
  assert.deepEqual(disabled, stopped)
  assert.equal(restarted.status, true)
  assert.equal(api.active().length, 1)
  assert.equal(api.active()[0].address().port, port)
  assert.equal(api.events.listenerCount('player_status'), 1)
  await Promise.all([api.stopServer(), api.stopServer()])
  assert.equal(api.active().length, 0)
  assert.equal(api.events.listenerCount('player_status'), 0)
})

test('Open API 改到占用端口或端口无效时停止旧服务，解除占用后可重试', async t => {
  const api = service(t)
  const busy = http.createServer().listen(0, host)
  t.after(() => { if (busy.listening) busy.close() })
  await once(busy, 'listening')
  const port = busy.address().port
  assert.ok((await api.startServer(0, false)).status)
  const failed = await api.startServer(port, false)
  assert.equal(failed.status, false)
  assert.equal(failed.address, '')
  assert.match(failed.message, /EADDRINUSE/)
  assert.equal(api.active().length, 0)
  assert.equal(api.events.listenerCount('player_status'), 0)
  assert.equal((await api.startServer(65536, false)).status, false)
  assert.equal(api.events.listenerCount('player_status'), 0)
  await new Promise(resolve => busy.close(resolve))
  assert.deepEqual(await api.startServer(port, false), { status: true, address: host, message: '' })
  assert.equal(api.events.listenerCount('player_status'), 1)
  assert.equal(api.active()[0].address().port, port)
  assert.match(failed.message, /EADDRINUSE/)
  await api.stopServer()
  assert.equal(api.events.listenerCount('player_status'), 0)
})

test('Open API 状态流在请求读取完成后继续推送，断开或重启后清理', { timeout: 5000 }, async t => {
  const api = service(t)
  await api.startServer(0, false)
  const [server] = api.active()
  const port = server.address().port
  const subscribe = async() => {
    const req = http.get({ host, port, path: '/subscribe-player-status?filter=name', agent: false })
    const [[incoming, outgoing], [response]] = await Promise.all([once(server, 'request'), once(req, 'response')])
    t.after(() => response.destroy())
    const received = new Promise(resolve => {
      let text = ''
      response.setEncoding('utf8').on('data', part => {
        text += part
        if (text.includes('"下一首"\n\n')) resolve(text)
      })
    })
    incoming.resume()
    await flush()
    assert.equal(outgoing.writableEnded, false)
    api.events.emit('player_status', { name: '下一首', status: 'paused' })
    assert.equal(await received, 'event: name\ndata: "测试曲目"\n\nevent: name\ndata: "下一首"\n\n')
    return { response, outgoing }
  }
  const first = await subscribe()
  const closed = once(first.outgoing, 'close')
  first.response.destroy()
  await closed
  const write = t.mock.method(first.outgoing, 'write')
  api.events.emit('player_status', { name: '结束' })
  assert.equal(write.mock.callCount(), 0)
  const second = await subscribe()
  const disconnected = once(second.response, 'close')
  await api.startServer(0, false)
  await disconnected
  assert.equal(server.listening, false)
  assert.equal(api.events.listenerCount('player_status'), 1)
  await api.stopServer()
})

function createRenderer(t, sendOpenAPIAction) {
  const appSetting = vue.reactive({ 'openAPI.enable': true, 'openAPI.port': '23330', 'openAPI.bindLan': false })
  const openAPI = { address: '', message: '' }
  const autoPause = []
  const useOpenAPI = load('@renderer/core/useApp/useOpenAPI', {
    '@renderer/store/setting': { appSetting },
    '@renderer/store': { openAPI },
    '@renderer/core/lyric': { setDisableAutoPauseBySource: (...args) => autoPause.push(args) },
    '@renderer/utils/ipc': { sendOpenAPIAction },
  }).default
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const init = scope.run(useOpenAPI)
  return { appSetting, openAPI, autoPause, scope, init }
}

async function renderer(t) {
  const requests = []
  const view = createRenderer(t, ({ data }) => {
    const request = Promise.withResolvers()
    requests.push({ data, ...request })
    return request.promise
  })
  view.init()
  await vue.nextTick()
  return { ...view, requests }
}

test('macOS 关窗重开时初始化前停用 Open API，结束旧监听和状态订阅', { timeout: 5000 }, async t => {
  const api = service(t)
  let handle
  load('@main/modules/winMain/rendererEvent/openAPI', {
    '@common/mainIpc': { mainHandle: (_, handler) => { handle = handler } },
    '@main/modules/openApi': api,
  }).default()
  let pending
  const send = params => (pending = handle({ params }))
  const first = createRenderer(t, send)
  first.appSetting['openAPI.port'] = '0'
  first.init()
  await vue.nextTick()
  await pending
  const [server] = api.active()
  const req = http.get({ host, port: server.address().port, path: '/subscribe-player-status', agent: false })
  const [response] = await once(req, 'response')
  t.after(() => response.destroy())
  response.resume()
  const disconnected = once(response, 'close')
  assert.equal(api.events.listenerCount('player_status'), 1)
  first.scope.stop()

  const reopened = createRenderer(t, send)
  reopened.appSetting['openAPI.enable'] = false
  await vue.nextTick()
  reopened.init()
  await vue.nextTick()
  await pending
  assert.equal(api.active().length, 0)
  assert.equal(api.events.listenerCount('player_status'), 0)
  assert.deepEqual(api.getStatus(), stopped)
  await disconnected
  assert.deepEqual(reopened.autoPause, [[false, 'openAPI']])
})

test('Open API 合并同一轮选项变化，停用后忽略迟到的地址与错误', async t => {
  const { appSetting, openAPI, requests, autoPause } = await renderer(t)
  appSetting['openAPI.port'] = '23331'
  appSetting['openAPI.bindLan'] = true
  await vue.nextTick()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].data, { enable: true, port: '23331', bindLan: true })
  appSetting['openAPI.enable'] = false
  await vue.nextTick()
  requests[2].resolve(stopped)
  await flush()
  requests[1].reject(new Error('旧端口失败'))
  requests[0].resolve({ status: true, address: host, message: '' })
  await flush()
  assert.deepEqual(openAPI, { address: '', message: '' })
  assert.deepEqual(autoPause, [[false, 'openAPI']])
  appSetting['openAPI.port'] = '23332'
  await vue.nextTick()
  assert.equal(requests.length, 3)
})

test('Open API 启动失败显示原因，改端口成功后忽略前一次失败', async t => {
  const { appSetting, openAPI, requests, autoPause } = await renderer(t)
  requests[0].resolve({ ...stopped, message: 'EADDRINUSE' })
  await flush()
  assert.deepEqual(openAPI, { address: '', message: 'EADDRINUSE' })
  appSetting['openAPI.port'] = '23331'
  await vue.nextTick()
  appSetting['openAPI.port'] = '23332'
  await vue.nextTick()
  requests[2].resolve({ status: true, address: host, message: '' })
  await flush()
  requests[1].reject(new Error('旧端口失败'))
  await flush()
  assert.deepEqual(openAPI, { address: host, message: '' })
  assert.deepEqual(autoPause, [[false, 'openAPI'], [true, 'openAPI']])
})

test('Open API 停止观察设置后不再写入未完成的启动结果', async t => {
  const { openAPI, requests, autoPause, scope } = await renderer(t)
  scope.stop()
  requests[0].resolve({ status: true, address: host, message: '' })
  await flush()
  assert.deepEqual(openAPI, { address: '', message: '' })
  assert.deepEqual(autoPause, [])
})

test('Open API 停用未完成时改端口，不丢弃停用结果', async t => {
  const { appSetting, openAPI, requests, autoPause } = await renderer(t)
  requests[0].resolve({ status: true, address: host, message: '' })
  await flush()
  appSetting['openAPI.enable'] = false
  await vue.nextTick()
  appSetting['openAPI.port'] = '23331'
  await vue.nextTick()
  requests[1].resolve(stopped)
  await flush()
  assert.equal(requests.length, 2)
  assert.deepEqual(openAPI, { address: '', message: '' })
  assert.deepEqual(autoPause, [[true, 'openAPI'], [false, 'openAPI']])
})
