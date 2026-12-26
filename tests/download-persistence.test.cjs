const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const { default: tables } = require('@main/worker/dbService/tables')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { once } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')

let db
let service
const stub = (name, exports) => {
  require.cache[require.resolve(name)] = { exports, loaded: true }
}
stub('@main/worker/dbService/db', { getDB: () => db })
const reopen = () => {
  delete require.cache[require.resolve('@main/worker/dbService/modules/download')]
  service = require('@main/worker/dbService/modules/download')
  return service.getDownloadList()
}
test.beforeEach(() => {
  db = new Database(':memory:')
  db.exec(tables.get('download_list'))
  reopen()
})
test.afterEach(() => {
  if (db.open) db.close()
})

const item = (id, downloaded = 0, total = 0, completed = false) => ({
  id,
  status: completed ? 'completed' : 'pause',
  statusText: '',
  isComplate: completed,
  downloaded,
  total,
  progress: 0,
  speed: '',
  writeQueue: 0,
  metadata: {
    musicInfo: { id: 'wy_' + id, source: 'wy', name: '合成样本', singer: '', meta: { albumName: '' } },
    quality: 'ape',
    ext: 'ape',
    url: null,
    filePath: '',
    fileName: id + '.ape',
    listId: 'origin',
  },
})
const ids = list => list.map(task => task.id)

test('旧库原始歌曲 JSON 与路径仍可用，恢复 60%，仅已完成项为 100%', () => {
  const insert = db.prepare('INSERT INTO download_list VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const legacy = [
    item('a', 60, 100), item('b', 999999, 1000000), item('c', 100, 100),
    item('d', 120, 100), item('e', 0, 0), item('f', 100, 100, true),
  ]
  for (const [position, task] of legacy.entries()) {
    insert.run(task.id, Number(task.isComplate), task.status, '', task.downloaded, task.total, null,
      'ape', 'ape', task.metadata.fileName, '/old/' + task.id, JSON.stringify(task.metadata.musicInfo), position)
  }
  const result = reopen()
  assert.deepEqual(result.map(task => task.progress), [60, 99.99, 99.99, 99.99, 0, 100])
  assert.equal(result[0].metadata.filePath, '/old/a')
  assert.equal(result[0].metadata.tempPath, undefined)
  assert.equal(result[0].metadata.listId, undefined)
  assert.deepEqual(result[0].metadata.musicInfo, legacy[0].metadata.musicInfo)
})

test('新增和更新均保留下载分组来源和续传路径，完成后清除续传信息', () => {
  const a = item('a')
  service.downloadInfoSave([a], 'bottom')
  assert.equal(reopen()[0].metadata.listId, 'origin')
  Object.assign(a.metadata, { listId: 'other', filePath: '/target/a.ape', tempPath: '/target/.lx-example.part' })
  Object.assign(a, { downloaded: 600, total: 1000 })
  service.downloadInfoUpdate([a])
  const [restored] = reopen()
  assert.deepEqual(restored.metadata, a.metadata)
  assert.equal(restored.progress, 60)
  // 旧版读取的 musicInfo 顶层仍是歌曲对象。
  const raw = JSON.parse(db.prepare('SELECT musicInfo FROM download_list').pluck().get())
  assert.equal(raw.id, a.metadata.musicInfo.id)
  assert.deepEqual(raw.meta, a.metadata.musicInfo.meta)
  delete a.metadata.tempPath
  Object.assign(a, { status: 'completed', downloaded: 1000, isComplate: true })
  service.downloadInfoUpdate([a])
  assert.deepEqual(reopen()[0].metadata, a.metadata)
})

test('多批置顶、删除后追加与当前列表顺序一致，冲突回滚整批', () => {
  const batch = (...ids) => ids.map(id => item(id))
  service.downloadInfoSave(batch('a', 'b', 'c'), 'bottom')
  service.downloadInfoSave(batch('d', 'e', 'f'), 'top')
  assert.deepEqual(ids(reopen()), ['d', 'e', 'f', 'a', 'b', 'c'])
  service.downloadInfoSave(batch('g', 'h'), 'top')
  const expected = ['g', 'h', 'd', 'e', 'f', 'a', 'b', 'c']
  assert.deepEqual(ids(service.getDownloadList()), expected)
  assert.deepEqual(ids(reopen()), expected)
  assert.throws(() => service.downloadInfoSave(batch('new', 'c'), 'top'), /UNIQUE/)
  assert.deepEqual(ids(service.getDownloadList()), expected)
  assert.deepEqual(ids(reopen()), expected)
  service.downloadInfoRemove(['g', 'd', 'e'])
  service.downloadInfoSave(batch('i', 'j'), 'bottom')
  assert.deepEqual(ids(reopen()), ['h', 'f', 'a', 'b', 'c', 'i', 'j'])
  service.downloadInfoClear()
  assert.deepEqual(service.getDownloadList(), [])
  assert.deepEqual(reopen(), [])
})

const openStore = (t, dir, skip = true) => {
  const worker = require('@renderer/worker/download/download')
  const { downloadList } = require('@renderer/store/download/state')
  const appSetting = {
    'download.fileName': '歌名',
    'list.addMusicLocationType': 'bottom',
    'download.savePath': dir,
    'download.isSavePathGroupByListName': true,
    'download.skipExistFile': skip,
    'download.maxDownloadNum': 1,
  }
  const { arrPush, arrUnshift } = require('@common/utils/common')
  stub('@renderer/store/setting', { appSetting })
  stub('@renderer/store/list/listManage', { userLists: [{ id: 'origin', name: '分组' }], loveList: { id: 'love' }, defaultList: { id: 'default', name: '默认' } })
  stub('@renderer/store/index', { proxy: {}, qualityList: { value: { wy: ['ape'] } } })
  stub('@renderer/core/music/online', { getMusicUrl: async() => 'test' })
  stub('@renderer/utils', { arrPush, arrUnshift })
  stub('@renderer/utils/ipc', {
    downloadTasksGet: async() => structuredClone(service.getDownloadList()),
    downloadTasksCreate: async(list, location) => service.downloadInfoSave(structuredClone(list), location),
    downloadTasksUpdate: async list => service.downloadInfoUpdate(structuredClone(list)),
    downloadTasksRemove: async ids => service.downloadInfoRemove(ids),
  })
  stub('@renderer/worker/utils', { proxyCallback: callback => callback })
  t.after(() => {
    downloadList.splice(0)
    delete require.cache[require.resolve('@renderer/store/download/action')]
    delete require.cache[require.resolve('@renderer/store/download/utils')]
  })
  const storage = new Map()
  global.window = {
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    i18n: { t: key => key },
    app_event: { downloadListUpdate() {} },
    lx: { worker: { download: { ...worker, startTask: async() => {} } } },
  }
  const restart = () => {
    downloadList.splice(0)
    delete require.cache[require.resolve('@renderer/store/download/action')]
    delete require.cache[require.resolve('@renderer/store/download/completion')]
    return require('@renderer/store/download/action')
  }
  return { appSetting, worker, restart, store: restart(), storage }
}

const music = id => ({
  id: 'wy_' + id, source: 'wy', name: id, singer: '', meta: { albumName: '', _qualitys: { ape: {} } },
})

for (const mixed of [false, true]) {
  test(`冷启动先新增下载再打开列表，保留已有记录与新任务，批内混入已有任务=${mixed}`, async t => {
    const { store, appSetting } = openStore(t, '/virtual')
    const a = item('wy_a_ape_ape', 60, 100)
    a.metadata.musicInfo = music('a')
    a.status = 'run'
    service.downloadInfoSave([a], 'bottom')
    reopen()
    appSetting['list.addMusicLocationType'] = mixed ? 'top' : 'bottom'
    await store.createDownloadTasks((mixed ? ['b', 'a', 'b', 'c'] : ['b']).map(music), 'ape')
    await tick()
    const tasks = await store.getDownloadList()
    const expected = mixed ? ['wy_b_ape_ape', 'wy_c_ape_ape', a.id] : [a.id, 'wy_b_ape_ape']
    assert.deepEqual(ids(tasks), expected)
    assert.deepEqual(ids(reopen()), expected)
    const previous = tasks.find(task => task.id === a.id)
    assert.equal(previous.status, 'pause')
    assert.equal(previous.progress, 60)
    assert.equal(tasks.find(task => task.id === 'wy_b_ape_ape').status, 'run')
  })
}

test('冷启动并发添加两批相交的任务，两批新任务都保留且不重复', async t => {
  const { store } = openStore(t, '/virtual')
  const results = await Promise.allSettled([
    store.createDownloadTasks(['a', 'b'].map(music), 'ape'),
    store.createDownloadTasks(['b', 'c'].map(music), 'ape'),
  ])
  await tick()
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled'])
  const expected = ['wy_a_ape_ape', 'wy_b_ape_ape', 'wy_c_ape_ape']
  assert.deepEqual(ids(await store.getDownloadList()), expected)
  assert.deepEqual(ids(reopen()), expected)
})

test('空库首批任务已入库但添加回执尚未返回，打开下载页不会重复装载', async t => {
  const { store } = openStore(t, '/virtual')
  const saved = Promise.withResolvers()
  const ack = Promise.withResolvers()
  const ipc = require('@renderer/utils/ipc')
  const create = ipc.downloadTasksCreate
  t.mock.method(ipc, 'downloadTasksCreate', async(...args) => {
    await create(...args)
    saved.resolve()
    await ack.promise
  })
  const adding = store.createDownloadTasks([music('a')], 'ape')
  await saved.promise
  const view = store.getDownloadList()
  await tick()
  ack.resolve()
  await adding
  await tick()
  assert.deepEqual(ids(await view), ['wy_a_ape_ape'])
})

test('冷启动读取失败时不盲写，下一批仍能重新加载并去重', async t => {
  const { store } = openStore(t, '/virtual')
  service.downloadInfoSave([item('wy_a_ape_ape')], 'bottom')
  t.mock.method(require('@renderer/utils/ipc'), 'downloadTasksGet', async() => { throw new Error('读取失败') }, { times: 1 })
  await assert.rejects(store.createDownloadTasks([music('b')], 'ape'), /读取失败/)
  assert.deepEqual(ids(reopen()), ['wy_a_ape_ape'])
  await store.createDownloadTasks(['a', 'b'].map(music), 'ape')
  await tick()
  assert.deepEqual(ids(await store.getDownloadList()), ['wy_a_ape_ape', 'wy_b_ape_ape'])
})

const reloadPausedTask = async(t, { skip = true, tagged = false, replace = false } = {}) => {
  const bytes = Buffer.from(Array.from({ length: 5000 }, (_, index) => index % 251))
  if (tagged) {
    bytes.fill(0)
    for (let i = 0; i + 417 <= bytes.length; i += 417) bytes.writeUInt32BE(0xfffb9000, i)
  }
  const ranges = []
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range)
    const offset = Number(req.headers.range.match(/bytes=(\d+)/)[1])
    if (ranges.length === 1) {
      res.writeHead(200, { 'content-length': bytes.length })
      res.write(bytes.subarray(0, 3000))
    } else {
      res.writeHead(206, {
        'content-length': bytes.length - offset,
        'content-range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}`,
      })
      res.end(bytes.subarray(offset))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-download-resume-'))
  const { appSetting, worker, restart, store, storage } = openStore(t, dir, skip)
  const progress = Promise.withResolvers()
  const done = Promise.withResolvers()
  window.lx.worker.download = {
    ...worker,
    startTask: async(info, savePath, skip, callback) => {
      return worker.startTask(structuredClone(info), savePath, skip, event => {
        callback(structuredClone(event))
        if (event.action === 'progress') progress.resolve()
        if (['complete', 'error'].includes(event.action)) done.resolve(event)
      })
    },
  }
  const { getDownloadList, startDownloadTasks, pauseDownloadTasks } = store
  t.after(async() => {
    server.close()
    server.closeAllConnections()
    await worker.removeTask('a')
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const a = item('a')
  if (tagged) {
    Object.assign(a.metadata, { ext: 'mp3', fileName: 'a.mp3', quality: '320k' })
    window.lx.worker.download.writeMeta = require('@renderer/worker/download/common').writeMeta
  }
  a.metadata.url = `http://127.0.0.1:${server.address().port}/file`
  const target = path.join(dir, '分组', a.metadata.fileName)
  if (replace) {
    fs.mkdirSync(path.dirname(target))
    fs.writeFileSync(target, '允许替换的旧成品')
  }
  service.downloadInfoSave([a], 'bottom')
  const [first] = await getDownloadList()
  await startDownloadTasks([first])
  await progress.promise
  const running = reopen()[0].metadata.fileIdentity
  assert.equal(typeof running?.temp, 'string')
  assert.equal(running.target, require('@common/utils/musicMeta/fileVersion')(target))
  await pauseDownloadTasks([first])
  const [{ metadata, progress: persisted }] = reopen()
  assert.equal(persisted, 60)
  assert.equal(metadata.listId, 'origin')
  assert.equal(metadata.filePath, target)
  assert.equal(metadata.fileIdentity.temp, running.temp)
  assert.equal(typeof metadata.fileIdentity.tempVersion, 'string')
  assert.deepEqual(fs.readFileSync(metadata.tempPath), bytes.subarray(0, 3000))
  appSetting['download.savePath'] = path.join(dir, '新目录')
  const restoredStore = restart()
  const [restored] = await restoredStore.getDownloadList()
  return { restored, metadata, bytes, ranges, target, appSetting, ...restoredStore, restart, storage, done: done.promise }
}

test('暂停后立即重载分组下载任务，改目录后仍续写原临时文件', { timeout: 6000 }, async t => {
  const { restored, metadata, bytes, ranges, target, appSetting, startDownloadTasks, done } = await reloadPausedTask(t)
  await startDownloadTasks([restored])
  assert.equal((await done).action, 'complete')
  assert.deepEqual(ranges, ['bytes=0-', 'bytes=2990-'])
  assert.deepEqual(fs.readFileSync(target), bytes)
  assert.equal(fs.existsSync(metadata.tempPath), false)
  assert.equal(fs.existsSync(appSetting['download.savePath']), false)
  const [completed] = reopen()
  assert.equal(completed.progress, 100)
  assert.equal(completed.metadata.fileIdentity, undefined)
})

const rejectCompletion = (t, persistent) => {
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')))
  let attempts = 0
  db.function('reject_completion', () => ++attempts === 1 || persistent ? 1 : 0)
  db.exec(`CREATE TEMP TRIGGER reject_completion BEFORE UPDATE ON download_list
    WHEN NEW.isComplate = 1 AND reject_completion() = 1
    BEGIN SELECT RAISE(ABORT, '测试完成写入失败'); END`)
  return errors
}

const rejectBoth = t => {
  const errors = rejectCompletion(t, true)
  t.mock.method(window.localStorage, 'setItem', () => { throw new Error('测试本机存储拒写') })
  return errors
}

const waitForUnsaved = (t, task) => t.waitFor(() => {
  assert.equal(task.statusText, 'download___status_completed_unsaved')
}, { interval: 5 })

for (const mode of ['硬链接', '硬链接清理重试', '独占复制', '重命名']) {
  test(`完成写库及本机存储同时拒写，${mode}后连续重启只补写状态，成功才清理凭据`, { timeout: 6000 }, async t => {
    const replace = mode === '重命名'
    const { restored, startDownloadTasks, done, restart, target, metadata, bytes, ranges, storage } = await reloadPausedTask(t, { skip: !replace, replace })
    const errors = rejectBoth(t)
    if (mode === '硬链接清理重试') {
      t.mock.method(fs.promises, 'unlink', async file => {
        assert.equal(file, metadata.tempPath)
        throw Object.assign(new Error('临时文件被占用'), { code: 'EPERM' })
      }, { times: 1 })
    } else if (mode === '独占复制') {
      t.mock.method(fs.promises, 'link', async() => { throw Object.assign(new Error('不支持硬链接'), { code: 'ENOTSUP' }) })
    }
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    await waitForUnsaved(t, restored)
    assert.equal(storage.size, 0)
    assert.ok(errors.some(error => error.includes('测试完成写入失败')))
    assert.ok(errors.some(error => error.includes('测试本机存储拒写')))
    assert.equal(reopen()[0].isComplate, false)
    const [offline] = await restart().getDownloadList()
    assert.equal(offline.status, 'completed')
    assert.equal(offline.progress, 100)
    await waitForUnsaved(t, offline)
    assert.equal(fs.existsSync(metadata.tempPath), false)
    assert.equal(fs.readdirSync(path.dirname(target)).length, 2)
    assert.equal(reopen()[0].isComplate, false)
    db.exec('DROP TRIGGER reject_completion')
    const store = restart()
    const [recovered] = await store.getDownloadList()
    await store.startDownloadTasks([recovered])
    assert.equal(recovered.status, 'completed')
    assert.equal(recovered.downloaded, bytes.length)
    assert.equal(recovered.total, bytes.length)
    assert.equal(recovered.metadata.tempPath, undefined)
    assert.equal(recovered.metadata.fileIdentity, undefined)
    await t.waitFor(() => assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]))
    assert.equal(reopen()[0].isComplate, true)
    assert.deepEqual(fs.readFileSync(target), bytes)
    assert.deepEqual(ranges, ['bytes=0-', 'bytes=2990-'])
  })
}

test('完成写库及本机存储同时拒写，重启点继续不能报同名冲突', { timeout: 6000 }, async t => {
  const { restored, startDownloadTasks, done, restart, target, bytes, ranges } = await reloadPausedTask(t)
  rejectBoth(t)
  await startDownloadTasks([restored])
  assert.equal((await done).action, 'complete')
  await waitForUnsaved(t, restored)
  db.exec('DROP TRIGGER reject_completion')
  reopen()
  const store = restart()
  const [recovered] = await store.getDownloadList()
  await store.startDownloadTasks([recovered])
  await t.waitFor(() => assert.ok(['completed', 'error'].includes(recovered.status)))
  assert.equal(recovered.status, 'completed', recovered.statusText)
  await t.waitFor(() => assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]))
  assert.deepEqual(fs.readFileSync(target), bytes)
  assert.deepEqual(ranges, ['bytes=0-', 'bytes=2990-'])
})

test('完成写库及本机存储同时拒写，硬链接重试后凭据与实际写入 MP3 标签的版本一致', { timeout: 6000 }, async t => {
  const { restored, startDownloadTasks, done, restart, target, metadata, bytes } = await reloadPausedTask(t, { tagged: true })
  rejectBoth(t)
  t.mock.method(fs.promises, 'unlink', async file => {
    assert.equal(file, metadata.tempPath)
    throw new Error('首次清理失败')
  }, { times: 1 })
  await startDownloadTasks([restored])
  assert.equal((await done).action, 'complete')
  await waitForUnsaved(t, restored)
  assert.deepEqual(fs.readFileSync(target), bytes)
  db.exec('DROP TRIGGER reject_completion')
  reopen()
  const [recovered] = await restart().getDownloadList()
  assert.equal(recovered.status, 'completed')
  const { parseFile } = require('music-metadata/node')
  await t.waitFor(async() => assert.equal((await parseFile(target)).common.title, '合成样本'))
  assert.equal(reopen()[0].downloaded, bytes.length)
  await t.waitFor(() => assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]))
})

for (const storageFailure of ['静默丢写', '首次读回失败']) {
  test(`完成写库失败且本机存储${storageFailure}，重启只恢复对应任务，保留已有下载`, { timeout: 6000 }, async t => {
    const { restored, startDownloadTasks, done, restart, target, bytes, storage } = await reloadPausedTask(t)
    const previous = item('previous', 10, 10, true)
    previous.metadata.filePath = path.join(path.dirname(target), previous.metadata.fileName)
    fs.writeFileSync(previous.metadata.filePath, '0123456789')
    service.downloadInfoSave([previous], 'top')
    const before = reopen()[0]
    rejectCompletion(t, true)
    if (storageFailure === '静默丢写') t.mock.method(window.localStorage, 'setItem', () => {})
    else t.mock.method(window.localStorage, 'getItem', () => null, { times: 1 })
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    await waitForUnsaved(t, restored)
    db.exec('DROP TRIGGER reject_completion')
    reopen()
    const [old, recovered] = await restart().getDownloadList()
    assert.equal(recovered.status, 'completed')
    assert.equal(old.status, 'completed')
    assert.deepEqual(reopen()[0], before)
    assert.equal(fs.readFileSync(previous.metadata.filePath, 'utf8'), '0123456789')
    assert.deepEqual(fs.readFileSync(target), bytes)
    assert.equal(storage.size, 0)
    await t.waitFor(() => assert.deepEqual(fs.readdirSync(path.dirname(target)).sort(), ['a.ape', 'previous.ape']))
  })
}

for (const change of ['写入中', '替换后', '原地改写后']) {
  test(`双重拒写后在凭据${change}移除任务，只清理自身凭据，保留成品`, { timeout: 6000 }, async t => {
    const { restored, startDownloadTasks, removeDownloadTasks, done, target, metadata, bytes } = await reloadPausedTask(t)
    rejectBoth(t)
    const marker = metadata.tempPath + '.done'
    const creating = Promise.withResolvers()
    const release = Promise.withResolvers()
    const open = fs.promises.open
    if (change === '写入中') {
      t.mock.method(fs.promises, 'open', async(file, ...args) => {
        if (file === marker) {
          creating.resolve()
          await release.promise
        }
        return open(file, ...args)
      })
    }
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    if (change === '写入中') {
      await creating.promise
      const removing = removeDownloadTasks([restored.id])
      await tick()
      release.resolve()
      await removing
      assert.equal(fs.existsSync(marker), false)
    } else {
      await waitForUnsaved(t, restored)
      const external = Buffer.alloc(fs.statSync(marker).size, 42)
      if (change === '替换后') {
        fs.writeFileSync(marker + '.other', external)
        fs.renameSync(marker + '.other', marker)
      } else {
        fs.writeFileSync(marker, external)
        fs.utimesSync(marker, 1, 1)
      }
      await removeDownloadTasks([restored.id])
      assert.deepEqual(fs.readFileSync(marker), external)
    }
    assert.deepEqual(reopen(), [])
    assert.deepEqual(fs.readFileSync(target), bytes)
  })
}

for (const replaced of [false, true]) {
  test(`恢复完成状态后凭据清理被占用，仅重试原凭据，已替换=${replaced}`, { timeout: 6000 }, async t => {
    const { restored, startDownloadTasks, done, restart, target, metadata, bytes } = await reloadPausedTask(t)
    rejectBoth(t)
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    await waitForUnsaved(t, restored)
    const marker = metadata.tempPath + '.done'
    const unlink = fs.promises.unlink
    let calls = 0
    t.mock.method(fs.promises, 'unlink', async file => {
      if (file === marker && ++calls === 1) {
        if (replaced) {
          fs.writeFileSync(marker + '.other', '外来文件')
          fs.renameSync(marker + '.other', marker)
        }
        throw Object.assign(new Error('凭据被占用'), { code: 'EPERM' })
      }
      return unlink(file)
    })
    db.exec('DROP TRIGGER reject_completion')
    reopen()
    const store = restart()
    const clearing = t.mock.method(require('@renderer/store/download/completion'), 'clearCompletion')
    const [recovered] = await store.getDownloadList()
    assert.equal(recovered.status, 'completed')
    await clearing.mock.calls[0].result
    if (replaced) assert.equal(fs.readFileSync(marker, 'utf8'), '外来文件')
    else assert.equal(fs.existsSync(marker), false)
    assert.equal(calls, replaced ? 1 : 2)
    assert.deepEqual(fs.readFileSync(target), bytes)
    assert.equal(reopen()[0].isComplate, true)
  })
}

for (const change of ['换成同名文件', '读回失败后换文件', '等长改写', '替换凭据', '移植到新任务']) {
  test(`完成记录未入库时${change}，重启不以同名或字节数认领文件，移除保留外来文件`, { timeout: 6000 }, async t => {
    const { restored, startDownloadTasks, done, restart, target, metadata, bytes } = await reloadPausedTask(t)
    if (change === '读回失败后换文件') {
      rejectCompletion(t, true)
      t.mock.method(window.localStorage, 'getItem', () => null, { times: 1 })
    } else rejectBoth(t)
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    await waitForUnsaved(t, restored)
    const marker = metadata.tempPath + '.done'
    assert.equal(fs.existsSync(marker), true)
    const other = Buffer.alloc(bytes.length, 42)
    if (change === '换成同名文件' || change === '读回失败后换文件') {
      fs.writeFileSync(target + '.other', other)
      fs.renameSync(target + '.other', target)
    } else if (change === '等长改写') {
      fs.writeFileSync(target, other)
      fs.utimesSync(target, 1, 1)
    } else if (change === '替换凭据') {
      fs.writeFileSync(marker, '外来文件')
    } else {
      service.downloadInfoRemove(['a'])
      const next = item('a', bytes.length, bytes.length)
      const { prepareDownloadPaths } = require('@common/utils/download/file')
      Object.assign(next.metadata, prepareDownloadPaths('a', path.dirname(target), next.metadata.fileName))
      fs.copyFileSync(marker, next.metadata.tempPath + '.done')
      service.downloadInfoSave([next], 'bottom')
    }
    db.exec('DROP TRIGGER reject_completion')
    reopen()
    const store = restart()
    const [recovered] = await store.getDownloadList()
    assert.equal(recovered.status, 'pause')
    assert.equal(recovered.isComplate, false)
    assert.equal(recovered.progress, 99.99)
    await store.removeDownloadTasks([recovered.id])
    assert.deepEqual(fs.readFileSync(target), ['替换凭据', '移植到新任务'].includes(change) ? bytes : other)
    if (change === '替换凭据') assert.equal(fs.readFileSync(marker, 'utf8'), '外来文件')
  })
}

for (const occupied of [true, false]) {
  test(`完成记录三处均不可写，保留成品、报告未保存，凭据路径已占用=${occupied}`, { timeout: 6000 }, async t => {
    const { restored, startDownloadTasks, done, restart, target, metadata, bytes } = await reloadPausedTask(t)
    const errors = rejectBoth(t)
    const marker = metadata.tempPath + '.done'
    if (occupied) fs.writeFileSync(marker, '已有文件')
    else {
      const open = fs.promises.open
      t.mock.method(fs.promises, 'open', async(file, ...args) => {
        if (file === marker) throw Object.assign(new Error('下载盘只读'), { code: 'EROFS' })
        return open(file, ...args)
      })
    }
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    await waitForUnsaved(t, restored)
    assert.equal(restored.status, 'completed')
    assert.ok(errors.some(error => error.includes(occupied ? 'EEXIST' : '下载盘只读')))
    assert.equal(reopen()[0].isComplate, false)
    const store = restart()
    const [reloaded] = await store.getDownloadList()
    assert.equal(reloaded.status, 'pause')
    await store.removeDownloadTasks([reloaded.id])
    if (occupied) assert.equal(fs.readFileSync(marker, 'utf8'), '已有文件')
    assert.deepEqual(fs.readFileSync(target), bytes)
  })
}

test('提交硬链接后立即暂停再继续，仅持久化成品，不重新下载或报同名冲突', { timeout: 6000 }, async t => {
  const { restored, startDownloadTasks, pauseDownloadTasks, bytes, target, ranges } = await reloadPausedTask(t)
  const published = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const link = fs.promises.link
  t.mock.method(fs.promises, 'link', async(from, to) => {
    await link(from, to)
    published.resolve()
    await finish.promise
  })
  await startDownloadTasks([restored])
  await published.promise
  const paused = pauseDownloadTasks([restored])
  await startDownloadTasks([restored])
  finish.resolve()
  await paused
  assert.equal(restored.status, 'completed')
  assert.equal(reopen()[0].isComplate, true)
  assert.deepEqual(fs.readFileSync(target), bytes)
  assert.deepEqual(ranges, ['bytes=0-', 'bytes=2990-'])
})

for (const persistent of [false, true]) {
  test(`成品已提交但完成状态写库失败，重启不再暂停或重新下载，持续失败=${persistent}`, { timeout: 6000 }, async t => {
    const { restored, startDownloadTasks, done, restart, target, bytes, ranges, storage } = await reloadPausedTask(t)
    const errors = rejectCompletion(t, persistent)
    await startDownloadTasks([restored])
    assert.equal((await done).action, 'complete')
    await tick()
    assert.equal(restored.status, 'completed')
    assert.ok(errors.some(error => error.includes('测试完成写入失败')))
    assert.deepEqual(fs.readFileSync(target), bytes)
    if (persistent) {
      assert.equal(reopen()[0].isComplate, false)
      const [offline] = await restart().getDownloadList()
      assert.equal(offline.status, 'completed')
      assert.equal(offline.progress, 100)
      await tick()
      assert.equal(offline.statusText, 'download___status_completed_unsaved')
      db.exec('DROP TRIGGER reject_completion')
    } else {
      assert.equal(reopen()[0].isComplate, true)
    }
    reopen()
    const store = restart()
    const [recovered] = await store.getDownloadList()
    await store.startDownloadTasks([recovered])
    await tick()
    assert.equal(recovered.status, 'completed')
    assert.equal(recovered.statusText, 'download___status_completed')
    assert.equal(recovered.progress, 100)
    const [saved] = reopen()
    assert.equal(saved.isComplate, true)
    assert.equal(saved.downloaded, bytes.length)
    assert.equal(saved.metadata.tempPath, undefined)
    assert.equal(saved.metadata.fileIdentity, undefined)
    assert.equal(storage.size, 0)
    assert.deepEqual(ranges, ['bytes=0-', 'bytes=2990-'])
  })
}

test('未保存的完成记录不能把同 ID 和同名的新下载误恢复为已完成', { timeout: 6000 }, async t => {
  const { restored, startDownloadTasks, done, restart, target, bytes, storage } = await reloadPausedTask(t)
  rejectCompletion(t, true)
  await startDownloadTasks([restored])
  assert.equal((await done).action, 'complete')
  await tick()
  assert.equal(restored.statusText, 'download___status_completed_unsaved')
  db.exec('DROP TRIGGER reject_completion')
  service.downloadInfoRemove(['a'])
  const next = item('a', 3000, 5000)
  const { prepareDownloadPaths } = require('@common/utils/download/file')
  Object.assign(next.metadata, prepareDownloadPaths('a', path.dirname(target), next.metadata.fileName))
  service.downloadInfoSave([next], 'bottom')
  reopen()
  const [reloaded] = await restart().getDownloadList()
  assert.equal(reloaded.status, 'pause')
  assert.equal(reloaded.progress, 60)
  assert.equal(reloaded.metadata.tempPath, next.metadata.tempPath)
  assert.deepEqual(fs.readFileSync(target), bytes)
  assert.equal(storage.size, 0)
})

test('重载后关闭跳过同名仍不能覆盖暂停期间新出现的成品', { timeout: 6000 }, async t => {
  const { restored, metadata, ranges, target, startDownloadTasks, done } = await reloadPausedTask(t, { skip: false })
  fs.writeFileSync(target, '外来文件')
  await startDownloadTasks([restored])
  assert.equal((await done).data?.error, 'download_status_error_check_path_exist')
  assert.equal(fs.readFileSync(target, 'utf8'), '外来文件')
  assert.equal(fs.existsSync(metadata.tempPath), false)
  assert.deepEqual(ranges, ['bytes=0-'])
  assert.equal(reopen()[0].metadata.fileIdentity, undefined)
})

test('重载后继续任务拒绝被替换的普通临时文件，失败清理也保留替换文件', { timeout: 6000 }, async t => {
  const { restored, metadata, ranges, target, startDownloadTasks, done } = await reloadPausedTask(t)
  fs.writeFileSync(metadata.tempPath + '.new', '外来文件')
  fs.renameSync(metadata.tempPath + '.new', metadata.tempPath)
  await startDownloadTasks([restored])
  assert.equal((await done).data?.error, 'download_status_error_check_path_exist')
  assert.equal(fs.readFileSync(metadata.tempPath, 'utf8'), '外来文件')
  assert.equal(fs.existsSync(target), false)
  assert.deepEqual(ranges, ['bytes=0-'])
})

for (const modified of [true, false]) {
  test(`重载后移除任务只清理原临时文件，暂停期间原地改写=${modified}`, { timeout: 6000 }, async t => {
    const { restored, metadata, removeDownloadTasks } = await reloadPausedTask(t)
    if (modified) fs.writeFileSync(metadata.tempPath, '外来文件')
    await removeDownloadTasks([restored.id])
    if (modified) assert.equal(fs.readFileSync(metadata.tempPath, 'utf8'), '外来文件')
    else assert.equal(fs.existsSync(metadata.tempPath), false)
    assert.deepEqual(reopen(), [])
  })
}
