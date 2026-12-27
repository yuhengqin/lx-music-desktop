const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { toMD5 } = require('@main/modules/sync/server/utils')
const listEvent = require('@main/modules/sync/listEvent')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
let listManage
stub('@main/modules/sync/log', { info() {}, warn() {}, error() {} })
stub('@main/modules/sync/server/user', { getUserSpace: () => ({ listManage }) })
const { ListManage } = require('@main/modules/sync/server/modules/list/manage')
const server = require('@main/modules/sync/server/modules/list/sync/localEvent')

const digest = data => toMD5(JSON.stringify(data))
const legacyDigest = data => digest(listEvent.withoutSourceSyncState(data))
const library = (updatedAt = 1) => ({
  defaultList: [],
  loveList: [],
  userList: [{
    id: 'source',
    name: '来源歌单',
    source: 'kw',
    sourceListId: '42',
    locationUpdateTime: 100,
    list: [{ id: 'a' }, { id: 'b' }],
    sourceSyncState: { source: 'kw', sourceListId: '42', updatedAt, remoteIds: ['a', 'b'], appliedIds: ['a', 'b'], localAddedIds: [], localRemovedIds: [], preserveLocalOrder: false },
  }],
})

function setup(t) {
  const user = { userDir: fs.mkdtempSync(path.join(tmpdir(), 'lx-library-snapshot-')), userName: 'test' }
  t.after(() => {
    server.unregisterEvent()
    delete global.lx
    fs.rmSync(user.userDir, { recursive: true, force: true })
  })
  const current = { revision: 'session/1', data: library() }
  const db = {
    getLibraryRevision: t.mock.fn(async() => current.revision),
    getVersionedListData: t.mock.fn(async include => {
      assert.equal(include, true)
      return structuredClone(current)
    }),
    getVersionedSourceListOrders: t.mock.fn(async(revision, ids) => revision !== current.revision ? null : {
      revision, orders: listEvent.getSourceListOrders(ids, current.data),
    }),
    getListDataForSync: t.mock.fn(async include => {
      assert.equal(include, true)
      return structuredClone(current.data)
    }),
  }
  global.lx = { worker: { dbService: db }, event_list: new EventEmitter(), appSetting: { 'sync.server.maxSsnapshotNum': 1 } }
  listManage = new ListManage(user)
  const storage = listManage.snapshotDataManage
  const saves = t.mock.method(storage, 'saveSnapshot')
  const file = key => path.join(storage.snapshotDir, 'snapshot_' + key)
  return { current, db, storage, saves, file, user }
}

function peer(t, clientId, sourceListSync, remote) {
  return {
    keyInfo: { clientId },
    feature: { list: { sourceListSync } },
    moduleReadys: { list: true },
    remoteQueueList: {
      onListSyncAction: t.mock.fn(async() => {}),
      list_sync_get_md5: t.mock.fn(async(...args) => {
        assert.deepEqual(args, sourceListSync ? [true] : [])
        return digest(remote)
      }),
      list_sync_get_list_data: t.mock.fn(async() => structuredClone(remote)),
    },
  }
}

const orderA = { listId: 'A', source: 'kw', sourceListId: '42', ids: ['a', 'b'], preserveLocalOrder: false }
const orderB = { listId: 'B', source: 'wy', sourceListId: '87', ids: ['d', 'c'], preserveLocalOrder: true }
const snapshotRequest = { includeBytes: true, includeJson: false, includeLegacy: false }

function setupY2(t) {
  const fixture = setup(t)
  const { current, db } = fixture
  current.data.userList = [orderA, orderB].map(({ listId, source, sourceListId, ids, preserveLocalOrder }) => ({
    id: listId, name: listId, source, sourceListId, locationUpdateTime: 100, list: ids.map(id => ({ id })),
    sourceSyncState: { source, sourceListId, updatedAt: 1, remoteIds: ids, appliedIds: ids, localAddedIds: [], localRemovedIds: [], preserveLocalOrder },
  }))
  current.data.userList.push({ id: 'local', name: '普通', list: [] })
  db.getVersionedListSnapshot = t.mock.fn(async options => {
    assert.deepEqual(options, snapshotRequest)
    const { revision, data } = current
    return { revision, key: digest(data), legacyKey: legacyDigest(data), fullBytes: new TextEncoder().encode(JSON.stringify(data)) }
  })
  return fixture
}

function pauseOnce(t, object, name) {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const run = object[name]
  t.mock.method(object, name, async(...args) => {
    entered.resolve(args)
    await resume.promise
    return run(...args)
  }, { times: 1 })
  return { entered: entered.promise, resume: resume.resolve }
}

function confirmations(t, clients, count) {
  const done = Promise.withResolvers()
  const results = []
  const confirm = listManage.confirmDeviceSnapshot
  t.mock.method(listManage, 'confirmDeviceSnapshot', async(socket, key) => {
    const ok = await confirm(socket, key)
    results.push([socket.keyInfo.clientId, key, ok])
    if (results.length === count) done.resolve(results)
    return ok
  })
  for (const client of clients) client.close = code => done.reject(new Error('意外断开 ' + code))
  return done.promise
}

function broadcastRemoval(listId) {
  global.lx.event_list.emit('list_music_remove', listId, ['gone'])
  global.lx.event_list.emit('list_changed')
}

for (const sequence of ['AB', 'BA']) {
  test('Y2 同版并发广播 ' + sequence + ' 共享一次保存，两个设备只取得各自的来源顺序', async t => {
    const { db, current, saves, storage } = setupY2(t)
    const fileReads = t.mock.method(storage, 'getSnapshot')
    const sockets = [...sequence].map(id => peer(t, id, true, current.data))
    const done = confirmations(t, sockets, 2)
    const clients = new Set([sockets[0]])
    server.registerEvent({ clients })
    const gate = pauseOnce(t, storage, 'saveSnapshot')
    broadcastRemoval(sequence[0])
    await gate.entered
    clients.clear()
    clients.add(sockets[1])
    broadcastRemoval(sequence[1])
    await nextTurn()
    gate.resume()
    const key = digest(current.data)
    assert.deepEqual((await done).sort(), [['A', key, true], ['B', key, true]])
    for (const socket of sockets) {
      const id = socket.keyInfo.clientId
      assert.deepEqual(socket.remoteQueueList.onListSyncAction.mock.calls.map(call => call.arguments[0]), [{
        action: 'list_music_remove', data: { listId: id, ids: ['gone'] }, sourceOrders: [id === 'A' ? orderA : orderB],
      }])
      assert.equal(await listManage.getDeviceCurrentSnapshotKey(id), key)
    }
    assert.deepEqual(db.getVersionedSourceListOrders.mock.calls.map(call => call.arguments), [...sequence].map(id => [current.revision, [id]]))
    assert.deepEqual(db.getVersionedListSnapshot.mock.calls.map(call => call.arguments[0]), [snapshotRequest])
    assert.equal(saves.mock.callCount(), 1)
    assert.equal(fileReads.mock.callCount(), 0)
    assert.equal(db.getVersionedListData.mock.callCount(), 0)
  })
}

test('Y2 先保存快照，再取 A、A+B 和跨单移动，只补查未覆盖的 ID', async t => {
  const { db, current, storage, saves } = setupY2(t)
  const reads = t.mock.method(storage, 'getSnapshot')
  const snapshot = await listManage.ensureSnapshot()
  const key = digest(current.data)
  assert.deepEqual(snapshot, { revision: current.revision, key, legacyKey: legacyDigest(current.data), fileRevision: await storage.getSnapshotFileRevision(key) })
  assert.equal(db.getVersionedSourceListOrders.mock.callCount(), 0)
  assert.equal(db.getListDataForSync.mock.callCount(), 0)
  assert.equal(db.getVersionedListData.mock.callCount(), 0)
  const result = await db.getVersionedListSnapshot.mock.calls[0].result
  assert.deepEqual(result, { revision: current.revision, key, legacyKey: snapshot.legacyKey, fullBytes: new TextEncoder().encode(JSON.stringify(current.data)) })
  assert.equal(saves.mock.calls[0].arguments[1], result.fullBytes)
  const add = { action: 'list_music_add', data: { id: 'A' } }
  const clear = { action: 'list_music_clear', data: ['B', 'A', 'local', 'gone', 'B'] }
  const move = { action: 'list_music_move', data: { fromId: 'A', toId: 'B' } }
  assert.deepEqual(await server.prepareListSnapshot(listManage, [add]), { key, orders: [orderA] })
  assert.deepEqual(await server.prepareListSnapshot(listManage, [add, clear]), { key, orders: [orderA, orderB] })
  assert.deepEqual(await server.prepareListSnapshot(listManage, [move]), { key, orders: [orderA, orderB] })
  assert.deepEqual(await listManage.getOrdersForSnapshot(snapshot, ['local', 'gone']), [])
  assert.deepEqual(db.getVersionedSourceListOrders.mock.calls.map(call => call.arguments), [
    [current.revision, ['A']], [current.revision, ['B', 'local', 'gone']],
  ])
  assert.equal(saves.mock.callCount(), 1)
  assert.equal(db.getVersionedListSnapshot.mock.callCount(), 1)
  assert.equal(reads.mock.callCount(), 0)
  delete db.getVersionedSourceListOrders
  assert.deepEqual(await server.prepareListSnapshot(listManage, [move]), { key, orders: [orderA, orderB] })
  assert.equal(reads.mock.callCount(), 1)
})

test('Y2 旧桩只返回 fullJson 时仍一次取回并保存原文', async t => {
  const { current, db, saves } = setupY2(t)
  const fullJson = JSON.stringify(current.data)
  const key = digest(current.data)
  db.getVersionedListSnapshot.mock.mockImplementation(async() => ({
    revision: current.revision, key, legacyKey: legacyDigest(current.data), fullJson,
  }))
  assert.equal((await listManage.ensureSnapshot()).key, key)
  assert.deepEqual(db.getVersionedListSnapshot.mock.calls.map(call => call.arguments[0]), [snapshotRequest])
  assert.deepEqual(saves.mock.calls.map(call => call.arguments), [[key, fullJson, true]])
})

test('Y2 顺序补查前换版，重取同版键和顺序，迟到的旧确认不能推进基线或打乱后续批次', async t => {
  const { current, db, saves } = setupY2(t)
  const first = digest(current.data)
  const socket = peer(t, 'modern', true, current.data)
  const done = confirmations(t, [socket], 2)
  const gate = pauseOnce(t, db, 'getVersionedSourceListOrders')
  server.registerEvent({ clients: [socket] })
  broadcastRemoval('A')
  assert.deepEqual(await gate.entered, ['session/1', ['A']])
  assert.equal(saves.mock.callCount(), 1)
  const reply = Promise.withResolvers()
  const late = peer(t, 'late', true, current.data)
  late.remoteQueueList.list_sync_get_md5 = () => reply.promise
  const previous = listManage.confirmDeviceSnapshot(late, first)
  current.revision = 'session/2'
  current.data.userList[0].list.reverse()
  current.data.userList[0].sourceSyncState.preserveLocalOrder = true
  const key = digest(current.data)
  assert.notEqual(key, first)
  const next = pauseOnce(t, listManage, 'getOrdersForSnapshot')
  broadcastRemoval('B')
  const [updated] = await next.entered
  assert.equal(updated.key, key)
  next.resume()
  await nextTurn()
  assert.equal(socket.remoteQueueList.onListSyncAction.mock.callCount(), 0)
  gate.resume()
  assert.deepEqual(await done, [['modern', key, true], ['modern', key, true]])
  reply.resolve(first)
  assert.equal(await previous, false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('late'), undefined)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('modern'), key)
  assert.equal(saves.mock.callCount(), 2)
  assert.deepEqual(socket.remoteQueueList.onListSyncAction.mock.calls.map(call => call.arguments[0].sourceOrders), [
    [{ ...orderA, ids: ['b', 'a'], preserveLocalOrder: true }], [orderB],
  ])
})

test('Y2 连续三次补查换版，停止发送并保留上次共同基线', async t => {
  const { current, db } = setupY2(t)
  const socket = peer(t, 'modern', true, current.data)
  const previous = await listManage.createSnapshot()
  await listManage.updateDeviceSnapshotKey('modern', previous)
  current.revision = 'session/2'
  current.data.userList[0].name = '新名称'
  db.getVersionedSourceListOrders.mock.mockImplementation(async() => null)
  const closed = Promise.withResolvers()
  socket.close = closed.resolve
  const log = t.mock.method(console, 'log', () => {})
  server.registerEvent({ clients: [socket] })
  broadcastRemoval('A')
  assert.equal(await closed.promise, 4100)
  assert.match(log.mock.calls.at(-1).arguments[0], /版本连续不一致/)
  assert.equal(db.getVersionedSourceListOrders.mock.callCount(), 3)
  assert.equal(socket.remoteQueueList.onListSyncAction.mock.callCount(), 0)
  assert.equal(socket.remoteQueueList.list_sync_get_md5.mock.callCount(), 0)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('modern'), previous)
})

test('Y2 新旧设备并发，保存时单方取消不影响其余设备的格式和确认', async t => {
  const { current, db, storage, saves } = setupY2(t)
  const modern = peer(t, 'modern', true, current.data)
  const legacy = peer(t, 'legacy', false, listEvent.withoutSourceSyncState(current.data))
  const cancelled = peer(t, 'cancelled', true, current.data)
  const clients = [cancelled, modern, legacy]
  const done = confirmations(t, clients, 2)
  const gate = pauseOnce(t, storage, 'saveSnapshot')
  server.registerEvent({ clients })
  global.lx.event_list.emit('list_music_move', 'A', 'B', [{ id: 'b' }], 'bottom')
  global.lx.event_list.emit('list_changed')
  await gate.entered
  cancelled.moduleReadys.list = false
  gate.resume()
  const key = digest(current.data)
  assert.deepEqual((await done).sort(), [['legacy', key, true], ['modern', key, true]])
  assert.equal(saves.mock.callCount(), 1)
  assert.deepEqual(db.getVersionedSourceListOrders.mock.calls.map(call => call.arguments), [[current.revision, ['A', 'B']]])
  const action = { action: 'list_music_move', data: { fromId: 'A', toId: 'B', musicInfos: [{ id: 'b' }], addMusicLocationType: 'bottom' } }
  assert.deepEqual(modern.remoteQueueList.onListSyncAction.mock.calls[0].arguments, [{ ...action, sourceOrders: [orderA, orderB] }])
  assert.deepEqual(legacy.remoteQueueList.onListSyncAction.mock.calls[0].arguments, [action])
  assert.equal(cancelled.remoteQueueList.onListSyncAction.mock.callCount(), 0)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('cancelled'), undefined)
})

test('历史快照按原字节和原键读取，新建快照不改写已确认的共同基线', async t => {
  const { current, storage, file, user } = setup(t)
  const history = library()
  history.defaultList = [
    { name: '数字 ID', singer: 'artist', interval: null, source: 'kw', id: 7, meta: { songId: 7 } },
    { name: '字符串 ID', singer: 'artist', interval: null, source: 'kw', id: '7', meta: { songId: '7' } },
  ]
  current.data.defaultList = history.defaultList.map(({ id, name, singer, source, interval, meta }) => ({ id, name, singer, source, interval, meta }))
  const original = JSON.stringify(history)
  const key = toMD5(original)
  await storage.saveSnapshot(key, original)
  await listManage.updateDeviceSnapshotKey('peer', key)

  const reopened = new ListManage(user)
  assert.deepEqual(await reopened.getDeviceSnapshot('peer'), history)
  assert.equal(await reopened.getLegacySnapshotKey(key), legacyDigest(history))
  const next = await reopened.createSnapshot()
  assert.equal(next, digest(current.data))
  assert.notEqual(next, key)
  assert.equal(await reopened.confirmDeviceSnapshot(peer(t, 'peer', true, history), next), false)
  assert.equal(await reopened.getDeviceCurrentSnapshotKey('peer'), key)
  assert.equal(JSON.stringify(await reopened.getDeviceSnapshot('peer')), original)
  assert.equal(fs.readFileSync(file(key), 'utf8'), original)
})

test('同一批广播的 8 台新旧设备分别确认，整库快照和旧版摘要各生成一次', async t => {
  const { db, current, storage, saves, user } = setup(t)
  const key = digest(current.data)
  const legacy = listEvent.withoutSourceSyncState(current.data)
  assert.notEqual(key, digest(legacy))
  const clients = Array.from({ length: 8 }, (_, i) => peer(t, 'peer' + i, i % 2 === 0, i % 2 === 0 ? current.data : legacy))
  const reads = t.mock.method(storage, 'getSnapshot')
  const projections = t.mock.method(listEvent, 'withoutSourceSyncState')
  const results = []
  const done = Promise.withResolvers()
  const confirm = listManage.confirmDeviceSnapshot
  t.mock.method(listManage, 'confirmDeviceSnapshot', async(...args) => {
    const result = await confirm(...args)
    results.push(result)
    if (results.length === clients.length) done.resolve()
    return result
  })
  for (const socket of clients) socket.close = code => done.reject(new Error('意外断开 ' + code))
  const broadcast = () => {
    global.lx.event_list.emit('list_music_add', 'source', [{ id: 'b' }], 'bottom')
    global.lx.event_list.emit('list_changed')
  }
  server.registerEvent({ clients })
  for (const socket of clients) socket.moduleReadys.list = false
  broadcast()
  await nextTurn()
  assert.equal(db.getLibraryRevision.mock.callCount(), 0)
  assert.equal(db.getVersionedSourceListOrders.mock.callCount(), 0)
  assert.equal(saves.mock.callCount(), 0)
  for (const socket of clients) socket.moduleReadys.list = true
  broadcast()
  await done.promise
  assert.ok(results.every(Boolean))
  assert.deepEqual(db.getVersionedSourceListOrders.mock.calls.map(call => call.arguments), [[current.revision, ['source']]])
  const reopened = new ListManage(user)
  for (const socket of clients) {
    assert.equal(socket.remoteQueueList.onListSyncAction.mock.callCount(), 1)
    assert.equal(socket.remoteQueueList.list_sync_get_md5.mock.callCount(), 1)
    assert.equal(socket.remoteQueueList.list_sync_get_list_data.mock.callCount(), 0)
    assert.equal(await reopened.getDeviceCurrentSnapshotKey(socket.keyInfo.clientId), key)
  }
  assert.deepEqual({
    snapshots: saves.mock.callCount(),
    versionedReads: db.getVersionedListData.mock.callCount(),
    unversionedReads: db.getListDataForSync.mock.callCount(),
    fileReads: reads.mock.callCount(),
    legacyDigests: projections.mock.callCount(),
  }, { snapshots: 1, versionedReads: 1, unversionedReads: 0, fileReads: 0, legacyDigests: 1 })
})

test('同版的并发取数、取键和设备确认共用一次落盘，后续广播重新取得独立数据', async t => {
  const { current, db, saves } = setup(t)
  const key = digest(current.data)
  const socket = peer(t, 'peer', true, current.data)
  const [first, second, saved, confirmed] = await Promise.all([
    listManage.createSnapshotWithData(), listManage.createSnapshotWithData(),
    listManage.createSnapshot(), listManage.confirmDeviceSnapshot(socket, key),
  ])
  assert.deepEqual(first, { key, data: current.data })
  assert.deepEqual(second, first)
  assert.equal(saved, key)
  assert.equal(confirmed, true)
  assert.equal(db.getVersionedListData.mock.callCount(), 1)
  first.data.userList[0].list.reverse()
  assert.deepEqual(await listManage.createSnapshotWithData(), { key, data: current.data })
  assert.equal(saves.mock.callCount(), 1)
})

test('按实际读取视图发布，来源状态和数据库会话变化都不能复用旧版本', async t => {
  const { current, db, storage, saves } = setup(t)
  const initial = digest(current.data)
  const legacy = legacyDigest(current.data)
  const read = db.getVersionedListData
  t.mock.method(db, 'getVersionedListData', async include => {
    current.revision = 'session/2'
    current.data = library(2)
    return read(include)
  }, { times: 1 })
  const second = await listManage.createSnapshot()
  assert.notEqual(second, initial)
  assert.equal(second, digest(current.data))
  assert.equal(await listManage.getLegacySnapshotKey(second), legacy)
  assert.equal(await listManage.createSnapshot(), second)
  assert.equal(saves.mock.callCount(), 1)

  current.revision = 'session/3'
  current.data = library(3)
  const third = await listManage.createSnapshot()
  assert.notEqual(third, second)
  const history = t.mock.method(storage, 'getSnapshot')
  assert.equal(await listManage.getLegacySnapshotKey(second), legacy)
  assert.equal(history.mock.callCount(), 1)
  assert.equal(await listManage.getLegacySnapshotKey(third), legacy)
  assert.equal(history.mock.callCount(), 1)
  current.revision = 'reopened/3'
  current.data.userList[0].name = '重开后的歌单'
  assert.equal(await listManage.createSnapshot(), digest(current.data))
  assert.equal(saves.mock.callCount(), 3)
  assert.equal(await listManage.getLegacySnapshotKey(second), undefined, '被清理的历史键不能命中缓存')
})

test('连续编辑积压期间合并到同一读取视图的广播只生成一次最新快照', async t => {
  const { current, db, saves } = setup(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { rename } = fs.promises
  t.mock.method(fs.promises, 'rename', async(...args) => {
    entered.resolve()
    await resume.promise
    await rename(...args)
  }, { times: 1 })
  const original = digest(current.data)
  const first = listManage.createSnapshot()
  await entered.promise
  const queued = []
  for (const revision of [2, 3, 4]) {
    current.revision = 'session/' + revision
    current.data = library(revision)
    queued.push(listManage.createSnapshotWithData())
    await nextTurn()
  }
  resume.resolve()
  assert.equal(await first, original)
  for (const snapshot of await Promise.all(queued)) assert.deepEqual(snapshot, { key: digest(current.data), data: current.data })
  assert.equal(db.getVersionedListData.mock.callCount(), 2)
  assert.equal(saves.mock.callCount(), 2)
})

test('确认仍核实对端实际内容，旧端来源顺序不同只确认成员，少歌不能推进基线', async t => {
  const { current, storage, saves } = setup(t)
  const key = await listManage.createSnapshot()
  const legacy = listEvent.withoutSourceSyncState(structuredClone(current.data))
  const socket = peer(t, 'legacy', false, legacy)
  const reads = t.mock.method(storage, 'getSnapshot')
  assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'modern', true, library(2)), key), false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('modern'), undefined)
  legacy.userList[0].list.reverse()
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key, false), false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('legacy'), undefined)
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key), false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('legacy'), key)
  current.revision = 'session/2'
  current.data.userList[0].list.push({ id: 'c' })
  const next = await listManage.createSnapshot()
  assert.equal(await listManage.confirmDeviceSnapshot(socket, next), false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('legacy'), key)
  assert.equal(reads.mock.callCount(), 2)
  assert.equal(socket.remoteQueueList.list_sync_get_list_data.mock.callCount(), 2)
  assert.equal(saves.mock.callCount(), 2)
})

test('确认在途提交新版本，旧回复无法推进基线或覆盖同设备的新确认', async t => {
  const { current, saves } = setup(t)
  const key = await listManage.createSnapshot()
  const previous = peer(t, 'peer', true, current.data)
  const reply = Promise.withResolvers()
  previous.remoteQueueList.list_sync_get_md5 = async() => reply.promise
  const confirming = listManage.confirmDeviceSnapshot(previous, key)
  current.revision = 'session/2'
  current.data = library(2)
  reply.resolve(key)
  assert.equal(await confirming, false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), undefined)
  const next = digest(current.data)
  assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'peer', true, current.data), next), true)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), next)
  assert.equal(saves.mock.callCount(), 2)
})

for (const reason of ['提交新版本', '同设备再次确认', '快照被删除']) {
  test('写入临时索引时' + reason + '，不得发布过期的共同基线', async t => {
    const { current, storage, file, user } = setup(t)
    const key = await listManage.createSnapshot()
    const { writeFile } = fs.promises
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    t.mock.method(fs.promises, 'writeFile', async(...args) => {
      await writeFile(...args)
      entered.resolve()
      await resume.promise
    }, { times: 1 })
    const pending = listManage.confirmDeviceSnapshot(peer(t, 'peer', true, current.data), key)
    await entered.promise
    if (reason === '提交新版本') {
      current.revision = 'session/2'
      current.data = library(2)
    } else if (reason === '同设备再次确认') {
      assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'peer', true, library(2)), key), false)
    } else fs.unlinkSync(file(key))
    resume.resolve()
    assert.equal(await pending, false)
    assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), undefined)
    assert.equal(await new ListManage(user).getDeviceCurrentSnapshotKey('peer'), undefined)
    assert.ok(!fs.readdirSync(path.dirname(storage.snapshotInfoFilePath)).some(name => name.endsWith('.tmp')))
    assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'peer', true, current.data), digest(current.data)), true)
  })
}

test('缓存命中前发现文件丢失或同长度损坏，用同版数据重建，修复失败不确认', async t => {
  const { current, db, storage, file } = setup(t)
  const key = await listManage.createSnapshot()
  const socket = peer(t, 'legacy', false, listEvent.withoutSourceSyncState(current.data))
  fs.unlinkSync(file(key))
  const fail = t.mock.method(fs.promises, 'rename', async() => { throw new Error('disk full') })
  await assert.rejects(listManage.confirmDeviceSnapshot(socket, key), /disk full/)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('legacy'), undefined)
  fail.mock.restore()
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key), true)
  assert.deepEqual(await storage.getSnapshot(key), current.data)
  const damaged = JSON.stringify(library(2))
  assert.equal(Buffer.byteLength(damaged), fs.statSync(file(key)).size)
  fs.writeFileSync(file(key), damaged)
  assert.equal(await listManage.createSnapshot(), key)
  assert.deepEqual(await storage.getSnapshot(key), current.data)
  assert.equal(db.getVersionedListData.mock.callCount(), 4)
})

test('同版并发保存失败不发布缓存，重试重新读取和持久化', async t => {
  const { current, db, storage, saves } = setup(t)
  const key = digest(current.data)
  const { rename } = fs.promises
  const fail = t.mock.method(fs.promises, 'rename', async(src, dest) => {
    if (dest === storage.snapshotInfoFilePath) throw new Error('index unavailable')
    await rename(src, dest)
  })
  const results = await Promise.allSettled([listManage.createSnapshot(), listManage.createSnapshotWithData()])
  for (const result of results) {
    assert.equal(result.status, 'rejected')
    assert.match(result.reason.message, /index unavailable/)
  }
  assert.equal((await storage.getSnapshotInfo()).latest, null)
  assert.equal(saves.mock.callCount(), 1)
  fail.mock.restore()
  assert.equal(await listManage.createSnapshot(), key)
  assert.equal(db.getVersionedListData.mock.callCount(), 2)
  assert.equal((await storage.getSnapshotInfo()).latest, key)
})

test('版本读取中的无效歌曲不能绕过原有快照校验', async t => {
  const { current, saves } = setup(t)
  delete current.data.userList[0].list[0].id
  await assert.rejects(listManage.createSnapshot(), /Invalid list snapshot data/)
  assert.equal(saves.mock.callCount(), 0)
  current.data = library()
  assert.equal(await listManage.createSnapshot(), digest(current.data))
})

test('首次保存索引时文件被替换，后续确认只能复用经核实的内容', async t => {
  const { current, storage, file } = setup(t)
  const key = digest(current.data)
  const { rename } = fs.promises
  const replace = t.mock.method(fs.promises, 'rename', async(src, dest) => {
    if (dest === storage.snapshotInfoFilePath) fs.writeFileSync(file(key), JSON.stringify(library(2)))
    await rename(src, dest)
  })
  await listManage.createSnapshotWithData()
  replace.mock.restore()
  assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'peer', true, current.data), key), true)
  assert.deepEqual(await listManage.getDeviceSnapshot('peer'), current.data)
})

test('旧服务缺少版本读取接口时保持串行全量复核', async t => {
  const { current, db, saves } = setup(t)
  delete db.getVersionedListData
  const key = await listManage.createSnapshot()
  const socket = peer(t, 'old', false, listEvent.withoutSourceSyncState(current.data))
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key), true)
  current.data = library(2)
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key), false)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('old'), key)
  assert.equal(db.getListDataForSync.mock.callCount(), 3)
  assert.equal(saves.mock.callCount(), 3)
})

test('数据库实际版本接口只为成功提交的变更重建快照，重连保留已确认的基线', async t => {
  const { saves, user } = setup(t)
  const Database = require('better-sqlite3')
  const db = new Database(':memory:')
  t.after(() => db.close())
  for (const schema of require('@main/worker/dbService/tables').default.values()) db.exec(schema)
  stub('@main/worker/dbService/db', { getDB: () => db })
  stub('@main/worker/utils/worker', { exposeWorker(api) { global.lx.worker.dbService = api } })
  require('@main/worker/dbService')
  const service = global.lx.worker.dbService
  const reads = t.mock.method(service, 'getVersionedListData')
  const snapshots = t.mock.method(service, 'getVersionedListSnapshot')
  const requests = () => snapshots.mock.calls.map(call => call.arguments[0])
  const info = { id: 'list', name: '歌单', source: null, sourceListId: null, locationUpdateTime: null }
  service.createUserLists(0, [info])
  const original = service.getListDataForSync(true)
  const key = await listManage.createSnapshot()
  assert.equal(key, digest(original))
  assert.throws(db.transaction(() => {
    db.prepare('UPDATE my_list SET name = ? WHERE id = ?').run('回滚', info.id)
    throw new Error('rollback')
  }), /rollback/)
  assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'peer', true, original), key), true)
  assert.equal(reads.mock.callCount(), 0)
  assert.deepEqual(requests(), [snapshotRequest])
  service.updateUserLists([{ ...info, name: '已改名' }])
  assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'peer', true, original), key), false)
  const updated = await listManage.createSnapshot()
  assert.notEqual(updated, key)
  assert.equal(updated, digest(service.getListDataForSync(true)))
  assert.equal(reads.mock.callCount(), 0)
  assert.deepEqual(requests(), [snapshotRequest, snapshotRequest])
  assert.equal(saves.mock.callCount(), 2)
  assert.deepEqual(await new ListManage(user).getDeviceSnapshot('peer'), original)

  await t.test('方案 C：普通歌单原名保存仍按 v0.0.12 回读空来源，刷新后快照键不变', async t => {
    const { bumpLibraryRevision, getDirectoryRevision, getLibraryChanges, getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
    const local = { id: 'local', name: '本地歌单', locationUpdateTime: null }
    const previous = service.getLibraryRevision()
    service.createUserLists(-1, [local])
    const before = service.getVersionedListData(true)
    const directory = getDirectoryRevision(db)
    const playlist = getPlaylistRevision(local.id)
    const first = await listManage.createSnapshotWithData()
    assert.equal(first.key, digest(before.data))
    assert.deepEqual(service.getAllUserList().at(-1), local)
    const legacy = structuredClone(before.data)
    legacy.userList[legacy.userList.length - 1] = { id: local.id, name: local.name, source: null, sourceListId: null, locationUpdateTime: null, list: [] }
    assert.equal(JSON.stringify(before.data), JSON.stringify(legacy))
    const previousReads = reads.mock.callCount()
    const previousRequests = requests()
    service.updateUserLists([{ ...local }])
    const same = service.getVersionedListData(true)
    assert.deepEqual(service.getAllUserList().at(-1), { ...local, source: null, sourceListId: null })
    assert.notEqual(same.revision, before.revision)
    assert.equal(getDirectoryRevision(db), directory)
    assert.equal(getPlaylistRevision(local.id), playlist)
    assert.equal(getLibraryChanges(before.revision, same.revision), undefined)
    assert.equal(getLibraryChanges(previous, same.revision), undefined)
    assert.equal(JSON.stringify(same.data), JSON.stringify(legacy))
    const normalized = await listManage.createSnapshotWithData()
    assert.equal(reads.mock.callCount(), previousReads + 1) // 只有上面的显式对照读取。
    assert.deepEqual(requests(), [...previousRequests, snapshotRequest])
    assert.equal(normalized.key, first.key)
    assert.equal(normalized.key, digest(legacy))
    assert.equal(JSON.stringify(normalized.data), JSON.stringify(legacy))
    assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'local-peer', true, legacy), normalized.key), true)
    assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'old-peer', false, legacy), normalized.key), true)
    assert.equal(await listManage.getDeviceCurrentSnapshotKey('local-peer'), normalized.key)
    db.transaction(() => bumpLibraryRevision(db))()
    assert.equal(service.getLibraryRevision(), same.revision)
    service.updateUserLists([{ ...local }])
    assert.equal(service.getLibraryRevision(), same.revision)
    assert.equal(await listManage.createSnapshot(), normalized.key)

    service.updateUserLists([{ ...local, name: '本地改名' }])
    const current = service.getVersionedListData(true)
    const saved = await listManage.createSnapshotWithData()
    assert.notEqual(current.revision, same.revision)
    assert.notEqual(saved.key, normalized.key)
    assert.equal(getPlaylistRevision(local.id), playlist)
    assert.equal(saved.key, digest(current.data))
    assert.equal(JSON.stringify(saved.data), JSON.stringify(current.data))
    assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'local-peer', true, current.data), saved.key), true)
    assert.equal(await listManage.getDeviceCurrentSnapshotKey('local-peer'), saved.key)
  })

  await t.test('方案 C：空歌单覆盖仅补齐来源字段时刷新已缓存的快照，字节和键不变', async t => {
    const { getDirectoryRevision, getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
    const local = { id: 'empty', name: '空歌单', locationUpdateTime: null }
    service.createUserLists(-1, [local])
    const before = await listManage.createSnapshotWithData()
    const previousReads = reads.mock.callCount()
    const previousRequests = requests()
    assert.deepEqual(service.getAllUserList().at(-1), local)
    const directory = getDirectoryRevision(db)
    const playlist = getPlaylistRevision(local.id)
    service.importListBackup({ lists: [{ ...local, list: [] }], part: { expectedName: local.name, position: 0 } })
    const restored = service.getListDataForSync(true)
    assert.deepEqual(service.getAllUserList().at(-1), { ...local, source: null, sourceListId: null })
    assert.equal(restored.userList.at(-1).source, null)
    assert.equal(restored.userList.at(-1).sourceListId, null)
    assert.equal(getDirectoryRevision(db), directory)
    assert.equal(getPlaylistRevision(local.id), playlist)
    const saved = await listManage.createSnapshotWithData()
    assert.equal(reads.mock.callCount(), previousReads)
    assert.deepEqual(requests(), [...previousRequests, snapshotRequest])
    assert.equal(JSON.stringify(saved.data), JSON.stringify(before.data))
    assert.equal(saved.key, before.key)
    assert.equal(saved.key, digest(restored))
    assert.equal(await listManage.confirmDeviceSnapshot(peer(t, 'empty-peer', true, restored), saved.key), true)
  })

  for (const linked of [false, true]) {
    await t.test('单歌单覆盖' + (linked ? '解除来源' : '补齐普通歌单的空来源') + '，与对端重放的同步字节和设备确认一致', async t => {
      const { Event } = require('@main/event/ListEvent')
      const { getDirectoryRevision } = require('@main/worker/dbService/libraryRevision')
      const local = { id: 'local', name: '本地歌单', locationUpdateTime: null }
      const music = { id: 'a', name: '恢复歌曲', singer: 'artist', source: 'kw', interval: null, meta: { songId: 'a' } }
      service.listDataOverwrite({ defaultList: [], loveList: [], userList: [] })
      service.createUserLists(-1, [linked ? { ...local, source: 'kw', sourceListId: '42' } : local])
      const before = structuredClone(service.getListDataForSync(true))
      const directory = getDirectoryRevision(db)
      const queries = t.mock.method(require('@main/worker/dbService/modules/list/dbHelper'), 'queryAllUserList')
      const previous = global.lx.event_list
      global.lx.event_list = new Event()
      const actions = []
      const unregister = listEvent.registerListActionEvent(action => actions.push(action))
      t.after(() => {
        unregister()
        global.lx.event_list = previous
      })
      await global.lx.event_list.list_backup_import({
        lists: [{ ...local, list: [music] }],
        part: { expectedName: local.name, position: 0 },
      })
      const restored = structuredClone(service.getListDataForSync(true))
      assert.deepEqual(actions.map(item => item.action), ['list_update', 'list_music_overwrite'])
      assert.equal(getDirectoryRevision(db) === directory, !linked)
      assert.equal(queries.mock.callCount(), 1)
      assert.equal(restored.userList[0].source, null)
      assert.equal(restored.userList[0].sourceListId, null)
      assert.deepEqual(restored.userList[0].list, [music])

      service.listDataOverwrite(before)
      const socket = peer(t, 'backup-peer', true, restored)
      socket.remoteQueueList.onListSyncAction = async action => listEvent.handleRemoteListAction(JSON.parse(JSON.stringify(action)))
      for (const action of actions) await listEvent.sendListSyncAction(socket, action)
      assert.equal(JSON.stringify(service.getListDataForSync(true)), JSON.stringify(restored))
      const key = await listManage.createSnapshot()
      assert.equal(key, digest(restored))
      assert.equal(await listManage.confirmDeviceSnapshot(socket, key), true)
      assert.equal(await listManage.getDeviceCurrentSnapshotKey('backup-peer'), key)
    })
  }

  await t.test('连续两次改默认歌单歌曲，中间是否读快照不影响普通歌单的缺省字段和同步字节', () => {
    const local = { id: 'local', name: '本地歌单', locationUpdateTime: null }
    const music = { id: 'a', name: '初始', singer: 'artist', source: 'kw', interval: null, meta: { songId: 'a' } }
    const run = readBetween => {
      service.listDataOverwrite({ defaultList: [{ ...music }], loveList: [], userList: [] })
      service.createUserLists(-1, [local])
      const rename = name => service.musicsUpdate([{ id: 'default', musicInfo: { ...music, name } }])
      rename('第一次')
      if (readBetween) service.getVersionedListData(true)
      rename('第二次')
      assert.deepEqual(service.getAllUserList(), [local])
      return JSON.stringify(service.getVersionedListData(true).data)
    }
    const intermediate = run(true)
    assert.equal(run(false), intermediate)
    const { userList, defaultList } = JSON.parse(intermediate)
    assert.deepEqual(userList, [{ ...local, source: null, sourceListId: null, list: [] }])
    assert.equal(defaultList[0].name, '第二次')
  })

  await t.test('三张歌单只标记位置或移动时间实际变化的目录项，规范化后等值重存不换版', () => {
    const { getLibraryChanges, getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
    const userList = ['a', 'b', 'c'].map(id => ({ ...info, id, name: id, list: [] }))
    service.listDataOverwrite({ defaultList: [], loveList: [], userList })
    const before = getLibraryRevision()
    service.updateUserListsPosition(1, ['b'], 100)
    const timed = getLibraryRevision()
    const changes = getLibraryChanges(before, timed)
    assert.deepEqual([...changes.keys()], ['b'])
    assert.equal(changes.get('b').directory, true)
    service.updateUserListsPosition(0, ['b'], 200)
    const moved = getLibraryRevision()
    const positions = getLibraryChanges(timed, moved)
    assert.deepEqual([...positions.keys()].sort(), ['a', 'b'])
    for (const change of positions.values()) assert.equal(change.directory, true)
    service.updateUserLists(service.getAllUserList())
    assert.equal(getLibraryRevision(), moved)
  })

  await t.test('Y1 Worker 的完整和旧版 JSON、摘要与 Y0 一致，临时歌单不参与取数或换版', () => {
    service.trimSnapshotCache() // 隔离前面服务端快照已预热的其他歌单。
    const song = {
      name: '曲目"一"\n', singer: '歌手', interval: null, source: 'kw', id: '7',
      meta: { songId: 7, nested: { z: ['7', null, 7], a: { absent: undefined, empty: null } } },
    }
    const source = library().userList[0]
    const state = { ...source.sourceSyncState, localAddedIds: ['b', 'a'], localRemovedIds: ['d', 'c'], resetId: 'reset' }
    service.listDataOverwrite({
      defaultList: [{ ...song, id: 7 }], loveList: [song], tempList: [{ ...song, id: 'temp-only' }],
      userList: [
        { id: 'local', name: '本地 "list":[]', list: [{ ...song, name: '同 ID 另一版', interval: undefined }] },
        { ...source, list: ['a', 'b'].map(id => ({ ...song, id })), sourceSyncState: state },
        { ...info, list: [] },
      ],
    })
    const check = () => {
      const result = service.getVersionedListSnapshot({ includeJson: true, includeLegacy: true })
      const { revision, data } = service.getVersionedListData(true)
      assert.equal(result.revision, revision)
      assert.equal(result.fullJson, JSON.stringify(data))
      assert.equal(result.legacyJson, JSON.stringify(service.getListDataForSync(false)))
      assert.equal(result.legacyJson, JSON.stringify(listEvent.withoutSourceSyncState(data)))
      assert.equal(result.key, digest(data))
      assert.equal(result.legacyKey, legacyDigest(data))
      assert.notEqual(result.key, result.legacyKey)
      return result
    }
    const first = check()
    assert.equal(first.stats.cachedLists, 5)
    assert.equal(first.stats.missLists, 5)
    assert.equal(first.stats.readSongRows, 0)
    assert.ok(!first.fullJson.includes('temp-only'))
    const full = JSON.parse(first.fullJson)
    assert.equal(full.defaultList[0].id, '7.0')
    assert.equal(full.loveList[0].id, '7')
    assert.deepEqual(full.userList[1].sourceSyncState.localAddedIds, ['a', 'b'])
    assert.deepEqual(Object.keys(song), ['name', 'singer', 'interval', 'source', 'id', 'meta'])
    service.musicOverwrite('temp', [song])
    const { fullJson, legacyJson, stats, ...keys } = first
    const hot = { ...keys, stats: { ...stats, hitLists: 5, missLists: 0 } }
    assert.deepEqual(service.getVersionedListSnapshot(), hot)
    assert.deepEqual(service.getVersionedListSnapshot({ includeLegacy: true }), hot)
    assert.deepEqual(service.getVersionedListSnapshot({ includeJson: true }), { ...hot, fullJson })
    const fullBytes = new TextEncoder().encode(fullJson)
    const bytesOnly = service.getVersionedListSnapshot({ includeBytes: true })
    assert.deepEqual(bytesOnly, { ...hot, fullBytes })
    assert.equal(bytesOnly.fullBytes.buffer.byteLength, fullBytes.byteLength)
    bytesOnly.fullBytes.fill(0)
    const both = service.getVersionedListSnapshot({ includeBytes: true, includeJson: true, includeLegacy: true })
    assert.deepEqual(both, { ...hot, fullJson, legacyJson, fullBytes })
    assert.notEqual(both.fullBytes.buffer, bytesOnly.fullBytes.buffer)
    assert.deepEqual(check(), { ...hot, fullJson, legacyJson })

    service.trimMusicLists(null, null)
    const cold = check()
    assert.equal(cold.stats.hitLists, 5)
    assert.equal(cold.stats.readSongRows, 0)
    assert.equal(cold.fullJson, first.fullJson)
    assert.equal(cold.legacyJson, first.legacyJson)
    assert.equal(JSON.parse(cold.fullJson).userList[0].list[0].interval, null)
    const { saveSourceListSyncState } = require('@main/worker/dbService/modules/list/dbHelper')
    saveSourceListSyncState({ listId: source.id, state: { ...state, updatedAt: 2 } })
    const next = check()
    assert.equal(next.stats.hitLists, 4)
    assert.notEqual(next.key, cold.key)
    assert.equal(next.legacyKey, cold.legacyKey)
    assert.equal(next.legacyJson, cold.legacyJson)
  })
})
