const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const { default: tables } = require('@main/worker/dbService/tables')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { once } = require('node:events')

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
  id, status: completed ? 'completed' : 'pause', statusText: '', isComplate: completed,
  downloaded, total, progress: 0, speed: '', writeQueue: 0,
  metadata: {
    musicInfo: { id: 'wy_' + id, source: 'wy', name: '合成样本', singer: '', meta: { albumName: '' } },
    quality: 'ape', ext: 'ape', url: null, filePath: '', fileName: id + '.ape', listId: 'origin',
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

const reloadPausedTask = async(t, skip = true) => {
  const bytes = Buffer.from(Array.from({ length: 5000 }, (_, index) => index % 251))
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
  const worker = require('@renderer/worker/download/download')
  const { downloadList } = require('@renderer/store/download/state')
  const appSetting = {
    'download.savePath': dir, 'download.isSavePathGroupByListName': true,
    'download.skipExistFile': skip, 'download.maxDownloadNum': 1,
  }
  const { arrPush, arrUnshift } = require('@common/utils/common')
  stub('@renderer/store/setting', { appSetting })
  stub('@renderer/store/list/listManage', { userLists: [{ id: 'origin', name: '分组' }], loveList: { id: 'love' }, defaultList: { id: 'default', name: '默认' } })
  stub('@renderer/store/index', { proxy: {} })
  stub('@renderer/core/music/online', {})
  stub('@renderer/utils', { arrPush, arrUnshift })
  stub('@renderer/utils/ipc', {
    downloadTasksGet: async() => structuredClone(service.getDownloadList()),
    downloadTasksUpdate: async list => service.downloadInfoUpdate(structuredClone(list)),
    downloadTasksRemove: async ids => service.downloadInfoRemove(ids),
  })
  stub('@renderer/worker/utils', { proxyCallback: callback => callback })
  const progress = Promise.withResolvers()
  const done = Promise.withResolvers()
  global.window = {
    i18n: { t: key => key },
    app_event: { downloadListUpdate() {} },
    lx: { worker: { download: {
      ...worker,
      startTask: async(info, savePath, skip, callback) => {
        return worker.startTask(structuredClone(info), savePath, skip, event => {
          callback(structuredClone(event))
          if (event.action === 'progress') progress.resolve()
          if (['complete', 'error'].includes(event.action)) done.resolve(event)
        })
      },
    } } },
  }
  const { getDownloadList, startDownloadTasks, pauseDownloadTasks, removeDownloadTasks } = require('@renderer/store/download/action')
  t.after(async() => {
    downloadList.splice(0)
    delete require.cache[require.resolve('@renderer/store/download/action')]
    delete require.cache[require.resolve('@renderer/store/download/utils')]
    server.close()
    server.closeAllConnections()
    await worker.removeTask('a')
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const a = item('a')
  a.metadata.url = `http://127.0.0.1:${server.address().port}/file`
  service.downloadInfoSave([a], 'bottom')
  const [first] = await getDownloadList()
  await startDownloadTasks([first])
  await progress.promise
  const running = reopen()[0].metadata.fileIdentity
  assert.equal(typeof running?.temp, 'string')
  assert.equal(running.target, null)
  await pauseDownloadTasks([first])
  const target = path.join(dir, '分组', a.metadata.fileName)
  const [{ metadata, progress: persisted }] = reopen()
  assert.equal(persisted, 60)
  assert.equal(metadata.listId, 'origin')
  assert.equal(metadata.filePath, target)
  assert.equal(metadata.fileIdentity.temp, running.temp)
  assert.equal(typeof metadata.fileIdentity.tempVersion, 'string')
  assert.deepEqual(fs.readFileSync(metadata.tempPath), bytes.subarray(0, 3000))
  downloadList.splice(0)
  appSetting['download.savePath'] = path.join(dir, '新目录')
  const [restored] = await getDownloadList()
  return { restored, metadata, bytes, ranges, target, appSetting, startDownloadTasks, removeDownloadTasks, done: done.promise }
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

test('重载后关闭跳过同名仍不能覆盖暂停期间新出现的成品', { timeout: 6000 }, async t => {
  const { restored, metadata, ranges, target, startDownloadTasks, done } = await reloadPausedTask(t, false)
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
