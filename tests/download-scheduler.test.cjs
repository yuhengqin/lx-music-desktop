const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { downloadList } = require('@renderer/store/download/state')
const { arrPush, arrUnshift } = require('@common/utils/common')
const stub = (name, exports) => {
  require.cache[require.resolve(name)] = { exports, loaded: true }
}
const removed = []
const started = []
let requestUrl
const settings = { 'download.maxDownloadNum': 1, 'download.skipExistFile': true }
const savePath = '/virtual'
stub('@renderer/store/setting', { appSetting: settings })
stub('@renderer/store/index', { proxy: {} })
stub('@renderer/core/music/online', { getMusicUrl: () => requestUrl() })
stub('@renderer/utils/ipc', { downloadTasksRemove: async() => {}, downloadTasksUpdate: async() => {} })
stub('@renderer/worker/utils', { proxyCallback: callback => callback })
stub('@renderer/utils', { arrPush, arrUnshift, joinPath: path.join })
stub('@renderer/store/download/utils', { buildSavePath: () => savePath })
global.window = {
  app_event: { downloadListUpdate() {} },
  i18n: { t: key => key },
  lx: {
    worker: {
      download: {
        startTask: async(task, path, skip, callback) => { started.push({ task: structuredClone(task), callback }) },
        pauseTask: async() => {},
        removeTask: async id => removed.push(id),
      },
    },
  },
}

const { startDownloadTasks, removeDownloadTasks, pauseDownloadTasks } = require('@renderer/store/download/action')
const item = (id, status) => ({
  id,
  isComplate: status === 'completed',
  status,
  downloaded: 0,
  total: 0,
  progress: 0,
  metadata: { fileName: id + '.mp3', filePath: '', url: 'test', musicInfo: { meta: {} }, quality: 'ape' },
})
test.afterEach(async() => {
  await removeDownloadTasks(downloadList.map(item => item.id))
  removed.length = started.length = 0
})

test('移除完成项不取消运行中的任务，不腾出它的名额或丢失后续进度', async() => {
  downloadList.push(item('done', 'completed'), item('a', 'pause'), item('b', 'waiting'))
  const [, a, b] = downloadList
  await startDownloadTasks([a])
  await removeDownloadTasks(['done'])
  assert.deepEqual(downloadList.map(item => item.id), ['a', 'b'])
  assert.equal(removed.includes('a'), false)
  assert.equal(started.length, 1)
  started[0].callback({ action: 'progress', data: { downloaded: 2048, total: 4096, progress: 50 } })
  assert.equal(a.progress, 50)
  assert.equal(b.status, 'waiting')
  started[0].callback({ action: 'complete' })
  assert.equal(a.status, 'completed')
  assert.equal(b.status, 'run')
})

test('移除取源中的任务后，迟到的链接不能启动已移除的任务', async() => {
  const url = Promise.withResolvers()
  requestUrl = () => url.promise
  downloadList.push(item('a', 'pause'), item('b', 'waiting'))
  const [a] = downloadList
  a.metadata.url = null
  await startDownloadTasks([a])
  await removeDownloadTasks(['a'])
  url.resolve('late')
  await tick()
  assert.deepEqual(started.map(({ task }) => task.id), ['b'])
})

test('暂停再继续后，前一次下载的进度和错误不能改写新任务', async() => {
  downloadList.push(item('a', 'pause'))
  const [a] = downloadList
  await startDownloadTasks([a])
  await pauseDownloadTasks([a])
  await startDownloadTasks([a])
  assert.equal(started.length, 2)
  started[0].callback({ action: 'progress', data: { downloaded: 2048, total: 4096, progress: 50 } })
  started[0].callback({ action: 'error', data: { message: 'late' } })
  assert.equal(a.status, 'run')
  assert.equal(a.progress, 0)
})

test('成品已提交，暂停结果返回前点继续仍只完成一次，不再启动同名下载', async t => {
  const stopped = Promise.withResolvers()
  t.mock.method(window.lx.worker.download, 'pauseTask', () => stopped.promise)
  downloadList.push(item('a', 'pause'))
  const [a] = downloadList
  await startDownloadTasks([a])
  const pausing = pauseDownloadTasks([a])
  await startDownloadTasks([a])
  stopped.resolve({ completed: true, downloaded: 4096, total: 4096 })
  await pausing
  assert.equal(a.status, 'completed')
  assert.equal(a.progress, 100)
  assert.equal(a.downloaded, 4096)
  assert.equal(a.metadata.tempPath, undefined)
  assert.equal(started.length, 1)
})

test('暂停结果返回前点继续，续传使用关闭文件时的字节数和版本', async t => {
  const stopped = Promise.withResolvers()
  t.mock.method(window.lx.worker.download, 'pauseTask', () => stopped.promise)
  downloadList.push(item('a', 'pause'))
  const [a] = downloadList
  await startDownloadTasks([a])
  const fileIdentity = { target: null, temp: 'a', tempVersion: '2' }
  started[0].callback({ action: 'start', data: { ...fileIdentity, tempVersion: '1' } })
  const pausing = pauseDownloadTasks([a])
  await startDownloadTasks([a])
  stopped.resolve({ completed: false, downloaded: 2048, total: 4096, fileIdentity })
  await pausing
  await tick()
  assert.equal(started.length, 2)
  assert.equal(started[1].task.downloaded, 2048)
  assert.deepEqual(started[1].task.metadata.fileIdentity, fileIdentity)
  assert.equal(a.status, 'run')
})

test('写库失败时不启动下载，任务显示失败并释放名额', async t => {
  const pending = Promise.withResolvers()
  const writes = []
  t.mock.method(require('@renderer/utils/ipc'), 'downloadTasksUpdate', list => {
    writes.push(list.map(({ id, metadata, status }) => ({ id, tempPath: metadata.tempPath, status })))
    return writes.length === 1 ? pending.promise : Promise.resolve()
  })
  downloadList.push(item('a', 'pause'), item('b', 'waiting'))
  const [a] = downloadList
  await startDownloadTasks([a])
  assert.equal(started.length, 0)
  assert.match(writes[0][0].tempPath, /\.part$/)
  pending.reject(new Error('测试写入失败'))
  await tick()
  assert.equal(a.status, 'error')
  assert.equal(a.statusText, '测试写入失败')
  assert.deepEqual(started.map(({ task }) => task.id), ['b'])
})

test('收到全部字节时先显示 99.99%，成品提交成功后显示 100%', async() => {
  downloadList.push(item('a', 'pause'))
  const [a] = downloadList
  await startDownloadTasks([a])
  const { callback } = started[0]
  callback({ action: 'progress', data: { downloaded: 4096, total: 4096, progress: 100, writeQueue: 0 } })
  assert.equal(a.progress, 99.99)
  assert.equal(a.isComplate, false)
  callback({ action: 'complete' })
  assert.equal(a.progress, 100)
  assert.equal(a.isComplate, true)
  assert.equal(a.metadata.tempPath, undefined)
})
