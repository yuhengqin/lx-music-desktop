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
  service.getLibraryRevision = require('@main/worker/dbService/libraryRevision').getLibraryRevision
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

test('Y2 重开后复用已校验文件，同长度损坏时从 Worker 原文恢复再确认', async t => {
  service.listDataOverwrite(listData('a'))
  const saved = await new ListManage(user).ensureSnapshot()
  const manager = new ListManage(user)
  const storage = manager.snapshotDataManage
  const saves = t.mock.method(storage, 'saveSnapshot')
  const reads = t.mock.method(service, 'getVersionedListSnapshot')
  const writes = t.mock.method(fs.promises, 'writeFile')
  const request = { includeBytes: true, includeJson: false, includeLegacy: false }
  const args = [saved.key, new TextEncoder().encode(JSON.stringify(listData('a'))), true]
  assert.deepEqual(await manager.ensureSnapshot(), saved)
  assert.deepEqual(saves.mock.calls.map(call => call.arguments), [args])
  assert.equal(writes.mock.callCount(), 0)
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [request])
  const file = path.join(storage.snapshotDir, 'snapshot_' + saved.key)
  fs.writeFileSync(file, JSON.stringify(listData('b')))
  const repaired = await manager.ensureSnapshot()
  assert.equal(repaired.key, saved.key)
  assert.notEqual(repaired.fileRevision, saved.fileRevision)
  assert.deepEqual(saves.mock.calls.map(call => call.arguments), [args, args])
  assert.equal(writes.mock.callCount(), 1)
  assert.equal(writes.mock.calls[0].arguments[1], saves.mock.calls[1].arguments[1])
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [request, request])
  assert.equal(await manager.confirmDeviceSnapshot(listPeer('a'), saved.key), true)
  assert.deepEqual(await new ListManage(user).getDeviceSnapshot('peer'), listData('a'))
})

test('Y2 新旧端共享写盘失败，不发布新键或顺序，恢复后重新保存', async t => {
  const { prepareListSnapshot } = require('@main/modules/sync/server/modules/list/sync/localEvent')
  const manager = new ListManage(user)
  const storage = manager.snapshotDataManage
  service.listDataOverwrite(listData('old'))
  const old = await manager.createSnapshot()
  for (const id of ['modern', 'legacy']) await manager.updateDeviceSnapshotKey(id, old)
  service.listDataOverwrite(listData('new'))
  const orders = t.mock.method(service, 'getVersionedSourceListOrders')
  const saves = t.mock.method(storage, 'saveSnapshot')
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { rename } = fs.promises
  const fail = t.mock.method(fs.promises, 'rename', async(src, dest) => {
    if (dest !== storage.snapshotInfoFilePath) return rename(src, dest)
    entered.resolve()
    await resume.promise
    throw new Error('index unavailable')
  })
  const actions = [{ action: 'list_music_remove', data: { listId: 'default', ids: ['old'] } }]
  const modern = prepareListSnapshot(manager, actions)
  await entered.promise
  const pending = Promise.allSettled([modern, prepareListSnapshot(manager, [])])
  await nextTurn()
  resume.resolve()
  for (const result of await pending) {
    assert.equal(result.status, 'rejected')
    assert.match(result.reason.message, /index unavailable/)
  }
  assert.equal(orders.mock.callCount(), 0)
  assert.equal(saves.mock.callCount(), 1)
  const reopened = new ListManage(user)
  assert.equal((await reopened.snapshotDataManage.getSnapshotInfo()).latest, old)
  for (const id of ['modern', 'legacy']) assert.deepEqual(await reopened.getDeviceSnapshot(id), listData('old'))
  fail.mock.restore()
  assert.deepEqual(await prepareListSnapshot(manager, actions), { key: digest(listData('new')), orders: [] })
  assert.equal(saves.mock.callCount(), 2)
  assert.equal(orders.mock.callCount(), 1)
})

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

test('Y1 数字 ID 在换连接和缓存淘汰后保持冷读字节，切回时仍可命中', () => {
  service.musicOverwrite('default', [{ ...track('7'), id: 7 }])
  const hot = checkFragments()
  assert.equal(JSON.parse(hot.fullJson).defaultList[0].id, '7.0')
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
  assert.equal(restored.stats.hitLists, 2)
  assert.equal(hot.fullJson, cold.fullJson)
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

for (const [sender, receiver] of [[false, false], [true, false], [false, true]]) {
  test(`Y2 对端写入按提交结果补查顺序，发送方来源能力 ${sender}，接收方 ${receiver}`, async t => {
    const handler = require('@main/modules/sync/server/modules/list/sync/handler').default
    const socket = listPeer()
    const other = { ...socket, keyInfo: { clientId: 'other' }, moduleReadys: {}, feature: {} }
    const confirmed = []
    const done = Promise.withResolvers()
    const confirm = listManage.confirmDeviceSnapshot
    t.mock.method(listManage, 'confirmDeviceSnapshot', async(client, key) => {
      const ok = await confirm(client, key)
      confirmed.push([client.keyInfo.clientId, key, ok])
      if (confirmed.length === 2) done.resolve()
      return ok
    })
    for (const [client, capable] of [[socket, sender], [other, receiver]]) {
      client.feature.list = { sourceListSync: capable }
      client.moduleReadys.list = true
      client.close = code => done.reject(new Error('意外断开 ' + code))
      client.remoteQueueList = {
        onListSyncAction: t.mock.fn(async() => {}),
        list_sync_get_md5: async(include = false) => service.getListDataMD5(include),
      }
    }
    socket.broadcast = visit => {
      visit(socket)
      visit(other)
      visit({ ...other, feature: { list: { sourceListSync: true } }, userInfo: { name: 'another' } })
    }
    const info = { id: 'source', name: '来源', source: 'kw', sourceListId: '42', locationUpdateTime: null }
    service.listDataOverwrite({ ...listData(), userList: [{ ...info, list: [track('a'), track('b'), track('c')] }] })
    const query = service.getVersionedSourceListOrders
    const orders = t.mock.method(service, 'getVersionedSourceListOrders', (revision, ids) => {
      if (!orders.mock.callCount()) service.musicsPositionUpdate(info.id, 0, ['c'])
      return query(revision, ids)
    })
    const action = { action: 'list_music_remove', data: { listId: info.id, ids: ['b'] } }
    await handler.onListSyncAction(socket, action)
    await done.promise
    const key = service.getListDataMD5(true)
    assert.deepEqual(confirmed.sort(), [['other', key, true], ['peer', key, true]])
    assert.equal(orders.mock.callCount(), sender || receiver ? 2 : 0)
    const expected = [{ listId: info.id, source: 'kw', sourceListId: '42', ids: ['c', 'a'], preserveLocalOrder: true }]
    if (sender || receiver) {
      assert.notEqual(orders.mock.calls[0].arguments[0], service.getLibraryRevision())
      assert.deepEqual(orders.mock.calls[1].arguments, [service.getLibraryRevision(), [info.id]])
    }
    const echo = { action: 'list_music_update_position', data: { listId: info.id, position: 0, ids: [] }, sourceOrders: expected }
    assert.deepEqual(socket.remoteQueueList.onListSyncAction.mock.calls.map(call => call.arguments[0]), sender ? [echo] : [])
    assert.deepEqual(other.remoteQueueList.onListSyncAction.mock.calls.map(call => call.arguments[0]), [receiver ? { ...action, sourceOrders: expected } : action])
  })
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

test('历史共同快照的数字 ID 与 SQLite 文本键参与同一次三方合并，离线删除不复活', async() => {
  const socket = listPeer('new')
  const previous = listData()
  previous.defaultList.push({ ...track('旧曲'), id: 7 })
  previous.userList.push({ id: 42, name: '旧歌单', locationUpdateTime: null, list: [track('z')] })
  service.listDataOverwrite(structuredClone(previous))
  const bytes = JSON.stringify(previous)
  const key = digest(previous)
  await listManage.snapshotDataManage.saveSnapshot(key, bytes)
  await listManage.updateDeviceSnapshotKey('peer', key)
  await sync(socket)
  await assertMerged(socket, 'new')
})

const numericSource = { id: 42, name: 'source', source: 'kw', sourceListId: '42', locationUpdateTime: null }

for (const [label, listId, songId] of [['已落库键', '42.0', 'c'], ['数字歌单', 42, 'c'], ['数字歌曲', 42, 7]]) {
  test('旧客户端整单覆盖保留并发添加和来源状态 ' + label, async t => {
    const handler = require('@main/modules/sync/server/modules/list/sync/handler').default
    const socket = listPeer()
    socket.feature.list.sourceListSync = false
    socket.moduleReadys.list = true
    const sent = []
    socket.remoteQueueList.onListSyncAction = async action => sent.push(action)
    const done = Promise.withResolvers()
    t.mock.method(listManage, 'confirmDeviceSnapshot', async() => { done.resolve(); return true })
    socket.close = code => done.reject(new Error('closed ' + code))
    service.listDataOverwrite({ ...listData(), userList: [{ ...numericSource, list: [track('a')] }] })
    const stored = service.getAllUserList()[0].id
    await listManage.updateDeviceSnapshotKey('peer', await listManage.createSnapshot())
    service.musicsAdd(stored, [track('b')], 'bottom')
    await handler.onListSyncAction(socket, { action: 'list_music_overwrite', data: { listId, musicInfos: [track('a'), { ...track('c'), id: songId }] } })
    await done.promise
    assert.deepEqual(service.getListMusics(stored).map(song => song.id).sort(), ['a', 'b', songId === 7 ? '7.0' : 'c'].sort())
    assert.ok(service.getSourceListSyncState(stored))
    assert.deepEqual(sent.map(action => [action.data.id, action.data.musicInfos.map(song => song.id)]), [[listId, ['b']]])
  })
}

test('数字歌单增量可重复取到同版来源顺序，兼容快照回退', async() => {
  const { handleRemoteListAction, getSourceListOrders, getAffectedSourceListIds } = require('@main/modules/sync/listEvent')
  const { prepareListSnapshot } = require('@main/modules/sync/server/modules/list/sync/localEvent')
  listPeer()
  service.listDataOverwrite({ ...listData(), userList: [{ ...numericSource, list: [track('a')] }] })
  const action = await handleRemoteListAction({ action: 'list_music_add', data: { id: 42, musicInfos: [track('b')], addMusicLocationType: 'bottom' } })
  const expected = [{ listId: '42.0', source: 'kw', sourceListId: '42', ids: ['a', 'b'], preserveLocalOrder: true }]
  assert.deepEqual(getAffectedSourceListIds(action), ['42.0'])
  assert.deepEqual((await prepareListSnapshot(listManage, [action])).orders, expected)
  assert.deepEqual(await listManage.getOrdersForSnapshot(await listManage.ensureSnapshot(), [42, '42.0']), expected)
  assert.deepEqual(getSourceListOrders(action, service.getListDataForSync(true)), expected)
})

test('旧端歌单及来源均为数字，创建、全量写入和后续增量使用同一键', async() => {
  const { handleRemoteListAction } = require('@main/modules/sync/listEvent')
  const info = { ...numericSource, sourceListId: 42 }
  for (const action of [
    { action: 'list_create', data: { position: -1, listInfos: [info] } },
    { action: 'list_data_overwrite', data: { ...listData(), userList: [{ ...info, list: [] }] } },
  ]) {
    await handleRemoteListAction(action)
    await handleRemoteListAction({ action: 'list_music_add', data: { id: 42, musicInfos: [track('a')], addMusicLocationType: 'bottom' } })
    assert.equal(info.id, 42)
    const [list] = service.getAllUserList()
    assert.equal(list.sourceListId, '42')
    assert.deepEqual(service.getListMusics(list.id), [track('a')])
  }
})

test('酷我历史未知时长 0 在热缓存、SQLite 冷读、片段和条件写中一致', () => {
  const song = require('@common/utils/tools').toNewMusicInfo({ name: 'zero', singer: 'artist', songmid: '123', source: 'kw', interval: 0, types: [], _types: {}, img: null, albumName: '' })
  service.getListMusics('love')
  service.musicsAdd('love', [song], 'bottom')
  const hot = service.getVersionedListSnapshot({ includeJson: true })
  service.trimMusicLists(null, null)
  const full = service.getListDataForSync(true)
  service.trimSnapshotCache()
  const cold = service.getVersionedListSnapshot({ includeJson: true })
  assert.equal(hot.key, cold.key)
  assert.equal(hot.key, digest(full))
  assert.equal(full.loveList[0].interval, null)
  service.listDataOverwrite(full, hot.key)
})

for (const layout of ['缺省目录', '歌曲键序']) {
  test('v0.0.10 仅' + layout + '不同时确认真实基线，离线删除后重连不复活', async() => {
    const socket = listPeer()
    socket.feature.list.sourceListSync = false
    socket.keyInfo.isMobile = false
    const ordinary = { id: 'local', name: 'local', source: null, sourceListId: null, locationUpdateTime: null, list: [track('a')] }
    service.listDataOverwrite({ ...listData(), userList: [ordinary] })
    const initial = await listManage.createSnapshot()
    await listManage.updateDeviceSnapshotKey('peer', initial)
    service.musicsAdd('local', [track('b')], 'bottom')
    const key = await listManage.createSnapshot()
    const remote = socket.remoteData = structuredClone(service.getListDataForSync(false))
    const list = remote.userList[0]
    if (layout === '缺省目录') {
      delete list.source
      delete list.sourceListId
    } else list.list[1] = { name: 'b', ...track('b') }
    assert.notEqual(digest(remote), key)
    const actual = digest(remote)
    socket.remoteQueueList.list_sync_get_md5 = async() => actual
    list.list[1].name = '并发改名'
    assert.equal(await listManage.confirmDeviceSnapshot(socket, key), false)
    list.list[1].name = 'b'
    socket.remoteQueueList.list_sync_get_md5 = async() => digest(listData('stale'))
    assert.equal(await listManage.confirmDeviceSnapshot(socket, key), false)
    assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), initial)
    socket.remoteQueueList.list_sync_get_md5 = async() => digest(socket.remoteData)
    assert.equal(await listManage.confirmDeviceSnapshot(socket, key), true)
    assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), key)
    assert.equal(digest(socket.remoteData), actual, '不改写旧端')
    list.list.pop()
    socket.remoteQueueList.list_sync_set_list_data = async data => { socket.remoteData = structuredClone(data) }
    await sync(socket)
    assert.deepEqual(service.getListMusics('local'), [track('a')])
    assert.deepEqual(socket.remoteData.userList[0].list, [track('a')])
  })
}

test('旧客户端冷读后切换为文本键，下一条增量不再沿用数字身份', async() => {
  const { legacyPeerFormat } = require('@main/modules/sync/legacyListFormat')
  const { withoutSourceSyncState } = require('@main/modules/sync/listEvent')
  const socket = listPeer()
  socket.feature.list.sourceListSync = false
  socket.remoteData = { ...listData(), userList: [{ ...numericSource, list: [{ ...track('numeric'), id: 7 }] }] }
  service.listDataOverwrite(socket.remoteData)
  const key = await listManage.createSnapshot()
  const remove = { action: 'list_music_remove', data: { listId: '42.0', ids: ['7.0'] } }
  await listManage.confirmDeviceSnapshot(socket, key)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), key)
  assert.deepEqual(legacyPeerFormat(socket).outgoing(remove).data, { listId: 42, ids: [7] })
  socket.remoteData = withoutSourceSyncState(service.getListDataForSync(true))
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key), true)
  assert.deepEqual(legacyPeerFormat(socket).outgoing(remove), remove)
})
