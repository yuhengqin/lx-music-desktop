const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: flush } = require('node:timers/promises')
const Comlink = require('comlink')
const createWorkers = require('@renderer/worker').default
const { proxyCallback } = require('@renderer/worker/utils')

// 用成对端口跑真实 Comlink 编解码，不启动下载或读取用户文件。
function setup(t, service, { constructorFailure = false, scriptFailure = false } = {}) {
  const created = []
  const previous = global.Worker
  t.after(() => {
    if (previous === undefined) delete global.Worker
    else global.Worker = previous
  })
  global.Worker = class Worker {
    constructor(url) {
      const name = url.pathname.split('/').at(-1)
      created.push(name)
      if (created.length === 1 && constructorFailure) throw new Error('blocked')
      const { port1, port2 } = new MessageChannel()
      t.after(() => {
        port1.close()
        port2.close()
      })
      port1.terminate = t.mock.fn(() => port1.close())
      if (created.length === 1 && scriptFailure) {
        setImmediate(() => port1.dispatchEvent(Object.assign(new Event('error'), { message: 'chunk failed' })))
      } else Comlink.expose(service, port2)
      return port1
    }
  }
  return { created, ...createWorkers() }
}

test('初始化、解构、序列化及 Vue / Promise / Comlink 属性探测均不创建 Worker', async t => {
  const { created, main, download } = setup(t, {})
  for (const worker of [main, download]) {
    assert.equal(await Promise.resolve(worker), worker)
    assert.equal(worker.then, undefined)
    assert.equal(worker.__v_isRef, undefined)
    assert.equal(worker[Symbol.iterator], undefined)
    assert.equal(worker[Comlink.proxyMarker], undefined)
    assert.equal(typeof worker[Comlink.createEndpoint], 'function')
    assert.equal(JSON.stringify(worker), '{}')
    assert.equal(typeof worker.readLxConfigFile, 'function')
    await worker[Comlink.releaseProxy]()
  }
  assert.deepEqual(created, [])
})

test('两个 Worker 各自按需创建，首次并发、解构调用和业务异常后均复用实例', async t => {
  const { created, main, download } = setup(t, {
    langS2t: text => '[' + text + ']',
    readLxConfigFile() { throw new TypeError('invalid data') },
    removeTask: (id, paths) => [id, paths.tempPath],
  })
  const { langS2t } = main
  assert.deepEqual(created, [])
  assert.deepEqual(await Promise.all([langS2t('a'), main.langS2t('b')]), ['[a]', '[b]'])
  assert.deepEqual(created, ['main'])
  await assert.rejects(main.readLxConfigFile('invalid'), { name: 'TypeError', message: 'invalid data' })
  assert.equal(await langS2t('c'), '[c]')
  const paths = { tempPath: '.part' }
  const removing = download.removeTask('task', paths)
  paths.tempPath = 'changed'
  assert.deepEqual(await removing, ['task', '.part'])
  assert.deepEqual(created, ['main', 'download'])
  const port = await main[Comlink.createEndpoint]()
  const second = Comlink.wrap(port)
  assert.equal(await second.langS2t('d'), '[d]')
  await second[Comlink.releaseProxy]()
  await main[Comlink.releaseProxy]()
  await assert.rejects(langS2t('e'), /released/)
  assert.deepEqual(created, ['main', 'download'])
})

test('下载首调返回后仍可回调、暂停和删除同一任务', async t => {
  let callback
  const events = []
  const { created, download } = setup(t, {
    startTask(info, path, skip, notify) { callback = notify },
    pauseTask: id => ({ id, downloaded: 5 }),
    removeTask: id => id,
  })
  await download.startTask({ id: 'a' }, 'synthetic', false, proxyCallback(event => events.push(event)))
  await flush()
  await callback({ type: 'progress', progress: 5 })
  assert.deepEqual(events, [{ type: 'progress', progress: 5 }])
  assert.deepEqual(await download.pauseTask('a'), { id: 'a', downloaded: 5 })
  assert.equal(await download.removeTask('a'), 'a')
  await callback[Comlink.releaseProxy]()
  assert.deepEqual(created, ['download'])
})

for (const failure of ['constructorFailure', 'scriptFailure']) {
  test('并发首次调用共享启动错误，后续调用可以重试 ' + failure, { timeout: 2000 }, async t => {
    const { created, main } = setup(t, { langS2t: text => text }, { [failure]: true })
    const results = await Promise.allSettled([main.langS2t('a'), main.langS2t('b')])
    assert.deepEqual(created, ['main'])
    for (const result of results) {
      assert.equal(result.status, 'rejected')
      assert.match(result.reason.message, /main.*(blocked|chunk failed)/)
    }
    assert.equal(await main.langS2t('retry'), 'retry')
    assert.deepEqual(created, ['main', 'main'])
  })
}

test('后台只回收空闲 Worker，写入结束后可重建，下载检查期间的新调用保留原实例', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { releaseIdleWorker } = require('@renderer/worker/utils')
  const save = Promise.withResolvers()
  const check = Promise.withResolvers()
  let busy = true
  const { main, download, created } = setup(t, {
    saveStrToFile: () => save.promise,
    isIdle: () => busy ? false : check.promise,
    updateUrl: () => 'ok',
    langS2t: text => text,
  })
  assert.equal(await releaseIdleWorker(main), false)
  const { langS2t } = main
  const writing = main.saveStrToFile()
  await download.updateUrl()
  t.mock.timers.tick(65000)
  assert.equal(await releaseIdleWorker(main), false)
  assert.equal(await releaseIdleWorker(download), false)
  save.resolve()
  await writing
  assert.equal(await releaseIdleWorker(main), false)
  busy = false
  const pending = releaseIdleWorker(download)
  await download.updateUrl()
  check.resolve(true)
  assert.equal(await pending, false)
  t.mock.timers.tick(65000)
  assert.equal(await releaseIdleWorker(download), true)
  assert.equal(await releaseIdleWorker(main), true)
  assert.equal(await langS2t('恢复'), '恢复')
  await download.updateUrl()
  assert.deepEqual(created, ['main', 'download', 'main', 'download'])
})
