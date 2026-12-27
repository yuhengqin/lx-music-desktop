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

function checkFragments(budgetBytes) {
  const snapshot = service.getVersionedListSnapshot({ includeJson: true, includeLegacy: true, budgetBytes })
  const full = service.getListDataForSync(true)
  const legacy = service.getListDataForSync(false)
  assert.equal(snapshot.fullJson, JSON.stringify(full))
  assert.equal(snapshot.legacyJson, JSON.stringify(legacy))
  assert.equal(snapshot.key, digest(full))
  assert.equal(snapshot.legacyKey, digest(legacy))
  return snapshot
}

test('Y1 单曲字段、顺序和跨单移动只重读对应歌单，目录改名和移动不重读歌曲', t => {
  const local = { id: 'local', name: '本地', locationUpdateTime: null }
  service.listDataOverwrite({
    defaultList: [track('a')], loveList: [track('b')],
    userList: [{ ...local, list: [track('a'), track('c')] }, { ...local, id: 'other', list: [track('d')] }],
  })
  const read = t.mock.method(require('@main/worker/dbService/modules/list/dbHelper'), 'queryMusicInfoByListId')
  let previous
  const check = (ids, rows) => {
    service.trimMusicLists(null, null)
    read.mock.resetCalls()
    const result = service.getVersionedListSnapshot({ includeJson: true })
    assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), ids)
    assert.equal(result.stats.hitLists, 4 - ids.length)
    assert.equal(result.stats.missLists, ids.length)
    assert.equal(result.stats.readSongRows, rows)
    assert.equal(result.fullJson, JSON.stringify(service.getListDataForSync(true)))
    assert.notEqual(result.revision, previous?.revision)
    assert.notEqual(result.key, previous?.key)
    previous = result
  }
  check(['default', 'love', 'local', 'other'], 5)
  service.musicsUpdate([{ id: local.id, musicInfo: { ...track('a'), meta: { albumName: '另一个版本' } } }])
  check(['local'], 2)
  service.musicsPositionUpdate(local.id, 0, ['c'])
  check(['local'], 2)
  service.updateUserLists([{ ...local, name: '改名' }])
  check([], 0)
  service.updateUserListsPosition(0, ['other'], 100)
  check([], 0)
  service.musicsMove(local.id, 'love', [track('c')], 'bottom')
  check(['love', 'local'], 3)
})

test('Y1 按歌曲 JSON 的 UTF-8 字节执行 LRU，超大单不挤掉可复用的小单', t => {
  const song = track('歌曲')
  const list = id => ({ id, name: id, list: [song] })
  const bytes = Buffer.byteLength(JSON.stringify([song]), 'utf8')
  const budget = bytes * 4
  service.listDataOverwrite({ defaultList: [song], loveList: [song], userList: [list('a'), list('b')] })
  assert.equal(checkFragments(budget).stats.cacheBytes, budget)
  service.createUserLists(0, [{ id: 'c', name: 'c' }])
  service.musicOverwrite('c', [song])
  service.updateUserListsPosition(1, ['b'], 100)
  service.trimMusicLists(null, null)
  const read = t.mock.method(require('@main/worker/dbService/modules/list/dbHelper'), 'queryMusicInfoByListId')
  const { stats } = service.getVersionedListSnapshot({ budgetBytes: budget })
  // 内置两张刚被访问，插入 c 应淘汰 a，接下来 b 仍能命中。
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), ['c', 'a'])
  assert.deepEqual(stats, { hitLists: 3, missLists: 2, readSongRows: 2, cacheBytes: budget, cachedLists: 4 })

  service.trimSnapshotCache()
  service.musicOverwrite('c', [{ ...song, name: '大'.repeat(budget) }])
  assert.equal(checkFragments(budget).stats.cacheBytes, budget)
  service.trimMusicLists(null, null)
  assert.deepEqual(checkFragments(budget).stats, { hitLists: 4, missLists: 1, readSongRows: 1, cacheBytes: budget, cachedLists: 4 })
  assert.equal(checkFragments(0).stats.cacheBytes, 0)
  assert.throws(() => service.getVersionedListSnapshot({ budgetBytes: NaN }), RangeError)
})

test('Y1 切换连接和关闭重开时隔离片段，原连接仍命中自己的数据', () => {
  const { getSnapshotCacheStats } = require('@main/worker/dbService/modules/list/snapshotCache')
  service.listDataOverwrite(listData('a'))
  const initial = checkFragments()
  const original = db
  db = new Database(original.serialize())
  try {
    assert.deepEqual(getSnapshotCacheStats(), { cacheBytes: 0, cachedLists: 0 })
    assert.equal(getSnapshotCacheStats(original).cachedLists, 2)
    service.musicOverwrite('default', [track('b')])
    const other = checkFragments()
    assert.equal(other.stats.hitLists, 0)
    assert.notEqual(other.key, initial.key)
  } finally {
    db.close()
    db = original
  }
  const restored = checkFragments()
  assert.equal(restored.stats.hitLists, 2)
  assert.equal(restored.key, initial.key)
  const image = db.serialize()
  db.close()
  db = new Database(image)
  const reopened = checkFragments()
  assert.notEqual(reopened.revision, initial.revision)
  assert.equal(reopened.stats.hitLists, 0)
  assert.equal(reopened.stats.readSongRows, 1)
  assert.equal(reopened.fullJson, initial.fullJson)
})

test('Y1 数字 ID 的原歌曲数组被另一连接换出后，切回时按 Y0 冷读字节重建', () => {
  service.musicOverwrite('default', [{ ...track('7'), id: 7 }])
  assert.equal(JSON.parse(checkFragments().fullJson).defaultList[0].id, 7)
  const original = db
  db = new Database(original.serialize())
  let cold
  try {
    cold = checkFragments()
    assert.equal(typeof JSON.parse(cold.fullJson).defaultList[0].id, 'string')
  } finally {
    db.close()
    db = original
  }
  const restored = checkFragments()
  assert.equal(restored.stats.hitLists, 1)
  assert.equal(restored.fullJson, cold.fullJson)
})

test('Y1 损坏的 meta 或无效歌曲 ID 不能生成快照，修复后按解析结果重新生成', () => {
  service.listDataOverwrite(listData('a'))
  const before = checkFragments()
  const update = db.prepare('UPDATE my_list_music_info SET meta = ? WHERE listId = ?')
  update.run('{', 'default')
  assert.throws(() => service.getVersionedListSnapshot(), SyntaxError)
  update.run(' { "order" : [1.00, null] } ', 'default')
  const fixed = checkFragments()
  assert.notEqual(fixed.key, before.key)
  assert.ok(fixed.fullJson.includes('"order":[1,null]'))
  service.musicOverwrite('love', [track('')])
  assert.throws(() => service.getVersionedListSnapshot(), /Invalid list snapshot data/)
})

test('Y1 拒绝未提交或读取中发生变化的版本，重试不复用已过期片段', t => {
  const { LIST_SYNC_CHANGED } = require('@common/constants_sync')
  service.listDataOverwrite(listData('a'))
  assert.throws(db.transaction(() => service.getVersionedListSnapshot()), /uncommitted/)
  service.trimMusicLists(null, null)
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  const read = helper.queryMusicInfoByListId
  t.mock.method(helper, 'queryMusicInfoByListId', id => {
    if (id === 'love') db.prepare('UPDATE my_list_music_info SET name = ? WHERE listId = ?').run('更新', 'default')
    return read(id)
  }, { times: 2 })
  assert.throws(() => service.getVersionedListSnapshot(), { message: LIST_SYNC_CHANGED })
  assert.equal(JSON.parse(checkFragments().fullJson).defaultList[0].name, '更新')
})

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
