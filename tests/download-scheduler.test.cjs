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
  lx: { worker: { download: {
    startTask: async(task, path, skip, callback) => { started.push({ task, callback }) },
    pauseTask: async() => {},
    removeTask: async id => removed.push(id),
  } } },
}

const { startDownloadTasks, removeDownloadTasks, pauseDownloadTasks } = require('@renderer/store/download/action')
const item = (id, status) => ({
  id, isComplate: status === 'completed', status, downloaded: 0, total: 0, progress: 0,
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
