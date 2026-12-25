// 通过真实的隔离窗口、ContextBridge 和本机 HTTP 代理验证取源取消，不访问外网。
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-api-cancel-'))
  try {
    const run = require('node:child_process').spawnSync(require('electron'), [
      '--user-data-dir=' + dir, '--mute-audio', __filename,
    ], {
      timeout: 25000, stdio: 'inherit',
      env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_API_TEST_DIR: dir },
    })
    if (run.error) throw run.error
    assert.equal(run.status, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
} else {
  const dir = process.env.LX_API_TEST_DIR
  assert.ok(dir && dir === process.env.HOME && path.basename(dir).startsWith('lx-api-cancel-'))
  const { app, BrowserWindow, ipcMain } = require('electron')
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'temp']) app.setPath(key, dir)
  const fail = error => {
    console.error(error)
    app.exit(1)
  }
  setTimeout(() => fail(new Error('自定义源取消验证超时')), 15000)
  app.whenReady().then(async() => {
    const received = Promise.withResolvers()
    const closed = Promise.withResolvers()
    const responses = new Map()
    const proxy = http.createServer((req, res) => {
      responses.set(req.url, res)
      if (req.url === '/preload') res.once('close', closed.resolve)
      if (responses.size === 2) received.resolve()
    })
    // 将 CONNECT 隧道终止在本机，代理不转发任何请求。
    proxy.on('connect', (_, socket, head) => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n')
      proxy.emit('connection', socket)
      if (head.length) socket.unshift(head)
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: false,
        preload: path.resolve(__dirname, '../dist/user-api-preload.js'),
      },
    })
    const wc = win.webContents
    wc.on('preload-error', (_, file, err) => fail(err))
    await win.loadURL('data:text/html,<html><body></body></html>')
    const init = once(ipcMain, 'userApi_init')
    wc.send('userApi_initEnv', {
      proxy: { host: '127.0.0.1', port: String(proxy.address().port) },
      script: `
        lx.on('request', async({ info }) => {
          await Promise.resolve()
          return new Promise((resolve, reject) => {
            lx.request('http://example.invalid/' + info.id, {}, (err, res, body) => err ? reject(err) : resolve(body))
          })
        })
        lx.send('inited', { sources: {} })
      `,
    })
    assert.equal((await init)[1].status, true)
    const reply = once(ipcMain, 'userApi_response')
    for (const id of ['preload', 'play']) {
      wc.send('userApi_request', { requestKey: id, data: { source: 'wy', action: 'musicUrl', info: { type: '128k', id } } })
    }
    await received.promise
    wc.send('userApi_cancelRequest', 'preload')
    await closed.promise
    const play = responses.get('/play')
    assert.equal(play.destroyed, false)
    play.end('https://example.invalid/result')
    const [, message] = await reply
    assert.equal(message.status, true)
    assert.equal(message.data.requestKey, 'play')
    assert.equal(message.data.result.data.url, 'https://example.invalid/result')
    console.log('PASS 自定义音源跨 await 取消预载连接，正式播放连接正常返回')
    win.destroy()
    proxy.close()
    app.exit(0)
  }).catch(fail)
}
