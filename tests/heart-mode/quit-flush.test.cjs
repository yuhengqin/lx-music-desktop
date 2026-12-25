const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const waitForQuitFlush = require('./quit-flush.cjs')

const channel = 'winMain_before_quit_flush_done'
const setup = t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ipcMain = new EventEmitter()
  const wc = new EventEmitter()
  wc.isDestroyed = () => false
  t.after(() => {
    assert.equal(ipcMain.listenerCount(channel), 0)
    assert.equal(wc.listenerCount('destroyed'), 0)
    assert.equal(wc.listenerCount('render-process-gone'), 0)
  })
  return { ipcMain, wc }
}

test('Electron 测试只接受目标窗口和本次请求的明确成功回复', async t => {
  const { ipcMain, wc } = setup(t)
  wc.send = (name, token) => {
    assert.equal(name, 'winMain_before_quit_flush')
    ipcMain.emit(channel, { sender: {} }, { token, ok: false })
    ipcMain.emit(channel, { sender: wc }, { token: token + 1, ok: false })
    ipcMain.emit(channel, { sender: wc }, { token, ok: true })
  }
  await waitForQuitFlush(ipcMain, wc)
  for (const ok of [false, undefined, 'true']) {
    wc.send = (name, token) => ipcMain.emit(channel, { sender: wc }, { token, ok })
    await assert.rejects(waitForQuitFlush(ipcMain, wc), /未确认保存/)
  }
})

test('Electron 测试不接受超时或其他窗口的成功回复', async t => {
  const { ipcMain, wc } = setup(t)
  wc.send = (name, token) => {
    ipcMain.emit(channel, { sender: {} }, { token, ok: true })
    ipcMain.emit(channel, { sender: wc }, { token: token - 1, ok: true })
  }
  const result = waitForQuitFlush(ipcMain, wc, 10)
  t.mock.timers.tick(10)
  await assert.rejects(result, /超时/)
})

test('Electron 测试在窗口已销毁、等待期间销毁或渲染进程退出时立即失败', async t => {
  const { ipcMain, wc } = setup(t)
  for (const event of ['destroyed', 'render-process-gone']) {
    wc.send = (name, token) => {
      wc.emit(event)
      ipcMain.emit(channel, { sender: wc }, { token, ok: true })
    }
    await assert.rejects(waitForQuitFlush(ipcMain, wc), /窗口/)
  }
  wc.isDestroyed = () => true
  wc.send = assert.fail
  await assert.rejects(waitForQuitFlush(ipcMain, wc), /窗口/)
})

test('Electron 测试发送退出请求失败时也清理监听', async t => {
  const { ipcMain, wc } = setup(t)
  wc.send = () => { throw new Error('send failed') }
  await assert.rejects(waitForQuitFlush(ipcMain, wc), /send failed/)
})
