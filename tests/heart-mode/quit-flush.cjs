const channel = 'winMain_before_quit_flush_done'
let testToken = 0

module.exports = async(ipcMain, wc, timeoutMs = 1500) => {
  if (wc.isDestroyed()) throw new Error('退出保存前窗口已销毁')
  // 测试请求使用负数，避免与应用自身的退出请求混淆。
  const token = --testToken
  const { promise, resolve, reject } = Promise.withResolvers()
  const done = (event, reply) => {
    if (event.sender !== wc || reply?.token !== token) return
    if (reply.ok === true) resolve()
    else reject(new Error('渲染进程未确认保存'))
  }
  const gone = () => reject(new Error('退出保存期间窗口已销毁或渲染进程已退出'))
  const timer = setTimeout(() => reject(new Error('等待退出保存确认超时')), timeoutMs)
  try {
    ipcMain.on(channel, done)
    wc.once('destroyed', gone)
    wc.once('render-process-gone', gone)
    wc.send('winMain_before_quit_flush', token)
    await promise
  } finally {
    clearTimeout(timer)
    ipcMain.removeListener(channel, done)
    wc.removeListener('destroyed', gone)
    wc.removeListener('render-process-gone', gone)
  }
}
