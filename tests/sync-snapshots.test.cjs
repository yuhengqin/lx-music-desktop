const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { setImmediate: nextTurn } = require('node:timers/promises')
const Database = require('better-sqlite3')
const tables = require('@main/worker/dbService/tables').default
const { Event } = require('@main/event/ListEvent')
const { getUserConfig } = require('@main/modules/sync/server/user/data')
const { toMD5 } = require('@main/modules/sync/server/utils')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
let db, service, user, listManage, selections
stub('@main/worker/dbService/db', { getDB: () => db })
stub('@main/modules/sync/log', { info() {}, warn() {}, error() {} })
stub('@main/modules/sync/server/user', { getUserSpace: () => ({ listManage }), getUserConfig })
stub('@main/modules/winMain', {
  sendSelectMode(name, type, select) { selections++; select('merge_local_remote') },
  removeSelectModeListener() {},
})
const { ListManage } = require('@main/modules/sync/server/modules/list/manage')
const { DislikeManage } = require('@main/modules/sync/server/modules/dislike/manage')
const { sync } = require('@main/modules/sync/server/modules/list/sync/sync')

const track = id => ({ id, name: id, singer: 'artist', source: 'kw', interval: '03:00', meta: { songId: id, albumName: '', qualitys: [], _qualitys: {} } })
const listData = (...ids) => ({ defaultList: ids.map(track), loveList: [], userList: [] })

test.beforeEach(() => {
  user = { userDir: fs.mkdtempSync(path.join(tmpdir(), 'lx-snapshots-')), userName: 'test' }
  selections = 0
  db = new Database(':memory:')
  for (const schema of tables.values()) db.exec(schema)
  delete require.cache[require.resolve('@main/worker/dbService/modules/list')]
  service = { ...require('@main/worker/dbService/modules/list'), ...require('@main/worker/dbService/modules/dislike_list') }
  global.lx = {
    appSetting: { 'sync.server.maxSsnapshotNum': 2, 'list.addMusicLocationType': 'bottom' },
    worker: { dbService: service },
    event_list: new Event(),
  }
})
test.afterEach(() => {
  delete global.lx
  db.close()
  fs.rmSync(user.userDir, { recursive: true, force: true })
})

for (const [name, Manager, data, change] of [
  ['歌单', ListManage, listData, id => service.listDataOverwrite(listData(id))],
  ['不喜欢', DislikeManage, id => id.toLowerCase(), id => service.dislikeInfoOverwrite(id)],
]) {
  for (const history of [false, true]) {
    for (const remove of [false, true]) {
      test(name + (history ? '历史' : '最新') + '快照' + (remove ? '丢失' : '损坏') + '时从相同版本重建再确认', async() => {
        const manager = new Manager(user)
        change('A')
        const key = await manager.createSnapshot()
        const file = path.join(manager.snapshotDataManage.snapshotDir, 'snapshot_' + key)
        if (history) {
          change('B')
          await manager.createSnapshot()
          change('A')
        }
        if (remove) fs.unlinkSync(file)
        else fs.writeFileSync(file, 'x')
        await manager.updateDeviceSnapshotKey('new', await manager.createSnapshot())
        const reopened = new Manager(user)
        assert.equal(await reopened.getDeviceCurrentSnapshotKey('new'), key)
        assert.deepEqual(await reopened.snapshotDataManage.getSnapshot(key), data('A'))
      })
    }
  }

  test(name + '设备释放旧快照时本地回到同一版本，重开后最新、设备和历史快照都可读', async t => {
    const manager = new Manager(user)
    const save = id => {
      change(id)
      return manager.createSnapshot()
    }
    const k = await save('K')
    await manager.updateDeviceSnapshotKey('peer', k)
    const a = await save('A')
    const b = await save('B')
    const c = await save('C')
    assert.deepEqual(await manager.snapshotDataManage.getSnapshot(k), data('K'))

    // 索引已决定回收 K，但还没有替换旧索引。此时本地又需要 K。
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { rename } = fs.promises
    t.mock.method(fs.promises, 'rename', async(...args) => {
      entered.resolve()
      await release.promise
      return rename(...args)
    }, { times: 1 })
    const updating = manager.updateDeviceSnapshotKey('peer', c)
    await entered.promise
    const returning = save('K')
    await nextTurn()
    release.resolve()
    await updating
    assert.equal(await returning, k)

    const reopened = new Manager(user)
    const storage = reopened.snapshotDataManage
    const info = await storage.getSnapshotInfo()
    assert.equal(info.latest, k)
    assert.equal(await reopened.getDeviceCurrentSnapshotKey('peer'), c)
    assert.deepEqual(info.list, [c, b, a])
    for (const [key, id] of [[k, 'K'], [c, 'C'], [b, 'B'], [a, 'A']]) {
      assert.deepEqual(await storage.getSnapshot(key), data(id), id + ' 快照应可读')
    }
    await reopened.removeDevice('peer')
    assert.deepEqual((await storage.getSnapshotInfo()).list, [c, b])
    assert.equal(fs.existsSync(path.join(storage.snapshotDir, 'snapshot_' + a)), false)
  })
}

const digest = data => toMD5(JSON.stringify(data))
function listPeer(...ids) {
  listManage = new ListManage(user)
  const socket = {
    keyInfo: { clientId: 'peer', deviceName: 'peer' },
    userInfo: { name: user.userName },
    feature: { list: { sourceListSync: true, skipSnapshot: false } },
    moduleReadys: { list: false },
    onClose: () => () => {},
    broadcast() {},
    remoteData: listData(...ids),
    finished: 0,
    remoteQueueList: {
      async list_sync_get_md5() { return digest(socket.remoteData) },
      async list_sync_get_list_data() { return structuredClone(socket.remoteData) },
      async list_sync_set_list_data(data, expected) {
        assert.equal(expected, digest(socket.remoteData))
        socket.remoteData = structuredClone(data)
      },
      async list_sync_finished() { socket.finished++ },
    },
  }
  return socket
}

async function assertMerged(socket, ...ids) {
  const merged = listData(...ids)
  assert.deepEqual(service.getListDataForSync(true), merged)
  assert.deepEqual(socket.remoteData, merged)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), digest(merged))
  assert.equal(socket.finished, 1)
  assert.equal(socket.moduleReadys.list, true)
}

for (const [reason, damage, kept] of [
  ['丢失', file => fs.unlinkSync(file), []],
  ['的 JSON 被截断', file => fs.writeFileSync(file, '{"defaultList":'), ['kept']],
  ['被替换为另一份合法歌单', file => fs.writeFileSync(file, JSON.stringify(listData('kept'))), ['kept']],
]) {
  test('歌单共同快照' + reason + '时不复活已删歌曲，恢复后重试仍合并对端新增', async() => {
    const socket = listPeer(...kept, 'deleted', 'added')
    service.listDataOverwrite(listData(...kept, 'deleted'))
    const key = await listManage.createSnapshot()
    await listManage.updateDeviceSnapshotKey('peer', key)
    const file = path.join(listManage.snapshotDataManage.snapshotDir, 'snapshot_' + key)
    const original = fs.readFileSync(file)
    service.musicsRemove('default', ['deleted'])
    damage(file)

    await assert.rejects(sync(socket), /snapshot/i)
    assert.deepEqual(service.getListDataForSync(true), listData(...kept))
    assert.deepEqual(socket.remoteData, listData(...kept, 'deleted', 'added'))
    assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), key)
    assert.equal(selections, 0)
    assert.equal(socket.finished, 0)
    assert.equal(socket.moduleReadys.list, false)

    fs.writeFileSync(file, original)
    await sync(socket)
    await assertMerged(socket, ...kept, 'added')
    assert.equal(selections, 0)
  })
}

test('共同快照中歌曲缺少 ID 时即使内容摘要一致也要停止合并', async() => {
  const socket = listPeer('deleted')
  const broken = listData('deleted')
  delete broken.defaultList[0].id
  const key = digest(broken)
  await listManage.snapshotDataManage.saveSnapshot(key, JSON.stringify(broken))
  await listManage.updateDeviceSnapshotKey('peer', key)
  await assert.rejects(sync(socket), /snapshot/i)
  assert.deepEqual(service.getListMusics('default'), [])
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), key)
  assert.equal(socket.finished, 0)
})

test('含数字 ID 的旧歌单快照仍可用于识别离线删除', async() => {
  const socket = listPeer('deleted', 'added')
  const oldData = listData('deleted')
  oldData.userList.push({ id: 42, name: '旧歌单', list: [track(7)] })
  const key = digest(oldData)
  await listManage.snapshotDataManage.saveSnapshot(key, JSON.stringify(oldData))
  await listManage.updateDeviceSnapshotKey('peer', key)
  await sync(socket)
  await assertMerged(socket, 'added')
})

test('旧客户端整表更新来源歌单时也不能将丢失的共同快照当成空基线', async() => {
  const handler = require('@main/modules/sync/server/modules/list/sync/handler').default
  const socket = listPeer()
  socket.feature.list.sourceListSync = false
  socket.moduleReadys.list = true
  const sent = []
  socket.remoteQueueList.onListSyncAction = async action => { sent.push(action) }
  const info = { id: 'source', name: '来源', source: 'kw', sourceListId: '42', locationUpdateTime: null }
  service.listDataOverwrite({ ...listData(), userList: [{ ...info, list: [track('deleted')] }] })
  const key = await listManage.createSnapshot()
  await listManage.updateDeviceSnapshotKey('peer', key)
  fs.unlinkSync(path.join(listManage.snapshotDataManage.snapshotDir, 'snapshot_' + key))
  service.musicsRemove(info.id, ['deleted'])
  const musicInfos = [track('deleted'), track('added')]
  socket.remoteData.userList.push({ ...info, list: musicInfos })
  await assert.rejects(handler.onListSyncAction(socket, {
    action: 'list_music_overwrite', data: { listId: info.id, musicInfos },
  }), /snapshot/i)
  assert.deepEqual(sent, [])
  assert.deepEqual(service.getListMusics(info.id), [])
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), key)
})

test('设备没有共同快照时仍可选择首次合并并确认新基线', async() => {
  const socket = listPeer('remote')
  service.listDataOverwrite(listData('local'))
  await sync(socket)
  assert.equal(selections, 1)
  await assertMerged(socket, 'local', 'remote')
})

test('首次合并重建同版本丢失的歌单，修复写入失败不确认，恢复后可重连', async t => {
  const socket = listPeer()
  service.listDataOverwrite(listData('local'))
  const key = await listManage.createSnapshot()
  const dir = listManage.snapshotDataManage.snapshotDir
  const file = path.join(dir, 'snapshot_' + key)
  fs.unlinkSync(file)
  const { rename } = fs.promises
  const replace = t.mock.method(fs.promises, 'rename', async(src, dest) => {
    if (dest === file) throw new Error('snapshot unavailable')
    await rename(src, dest)
  })
  await assert.rejects(sync(socket), /snapshot unavailable/)
  assert.equal(socket.finished, 0)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), undefined)
  assert.deepEqual(fs.readdirSync(dir), [])
  replace.mock.restore()
  await sync(socket)
  await assertMerged(socket, 'local')
  socket.moduleReadys.list = false
  await sync(socket)
  assert.equal(socket.finished, 2)
})
