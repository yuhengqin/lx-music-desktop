const assert = require('node:assert/strict')
const test = require('node:test')
const Database = require('better-sqlite3')

const tables = require('@main/worker/dbService/tables').default
const migrate = require('@main/worker/dbService/migrate').default
const verifyDB = require('@main/worker/dbService/verifyDB').default
const listModule = require.resolve('@main/worker/dbService/modules/list')
let db
let lists
require.cache[require.resolve('@main/worker/dbService/db')] = { exports: { getDB: () => db }, loaded: true }

const track = id => ({ id, name: id, singer: 'artist', source: 'kw', interval: '03:00', meta: { songId: id, albumName: '', qualitys: [], _qualitys: {} } })
const tracks = (...ids) => ids.map(track)
const trackIds = list => list.map(song => song.id)
const info = { id: 'playlist', name: '歌单', source: 'kw', sourceListId: '42', locationUpdateTime: null }
const legacyInfo = { ...info, id: 'legacy-playlist' }
const update = (musicInfos, mode = 'merge', sourceListId = info.sourceListId) => lists.updateSourceList({ listId: info.id, source: 'kw', sourceListId, musicInfos, mode }, 'bottom')

const reloadWorker = () => {
  delete require.cache[listModule]
  lists = require(listModule)
}

test.beforeEach(() => {
  db = new Database(':memory:')
  for (const [name, schema] of tables) if (!['my_list_source_sync', 'recent_play', 'music_url_cache', 'idx_music_url_id', 'idx_lyric_lookup', 'idx_music_list_lookup'].includes(name)) db.exec(schema)
  db.prepare('INSERT INTO db_info (field_name, field_value) VALUES (?, ?)').run('version', '2')
  db.prepare('INSERT INTO my_list (id, name, source, sourceListId, position, locationUpdateTime) VALUES (@id, @name, @source, @sourceListId, 0, @locationUpdateTime)').run(legacyInfo)
  for (const [order, song] of tracks('legacy', 'a').entries()) {
    db.prepare('INSERT INTO my_list_music_info (id, listId, name, singer, source, interval, meta) VALUES (@id, @listId, @name, @singer, @source, @interval, @meta)').run({ ...song, listId: legacyInfo.id, meta: JSON.stringify(song.meta) })
    db.prepare('INSERT INTO my_list_music_info_order (listId, musicInfoId, "order") VALUES (?, ?, ?)').run(legacyInfo.id, song.id, order)
  }
  migrate(db)
  reloadWorker()
})

test.afterEach(() => { db.close() })

test('数据库 v2 迁移保留旧歌单并在首次更新时建立快照', () => {
  // 旧数据库的数据没有来源快照，新版读取时仍保留原歌曲与顺序。
  assert.equal(verifyDB(db), true)
  assert.equal(db.prepare('SELECT field_value FROM db_info WHERE field_name = ?').pluck().get('version'), '6')
  assert.deepEqual(lists.getAllUserList(), [legacyInfo])
  assert.deepEqual(trackIds(lists.getListMusics(legacyInfo.id)), ['legacy', 'a'])
  assert.equal(lists.getSourceListSyncState(legacyInfo.id), undefined)
  assert.equal(lists.isLegacySourceList(legacyInfo.id), true)
  const updateLegacy = musicInfos => lists.updateSourceList({ listId: legacyInfo.id, source: 'kw', sourceListId: '42', musicInfos, mode: 'merge' }, 'bottom')
  const result = updateLegacy(tracks('a', 'b'))
  assert.deepEqual(trackIds(result.musicInfos), ['legacy', 'a', 'b'])
  assert.deepEqual(lists.getSourceListSyncState(legacyInfo.id), result.sourceSyncState)
  reloadWorker()
  assert.deepEqual(trackIds(lists.getListMusics(legacyInfo.id)), ['legacy', 'a', 'b'])
  assert.equal(lists.isLegacySourceList(legacyInfo.id), false)
  assert.deepEqual(lists.getSourceListSyncState(legacyInfo.id), result.sourceSyncState)
  assert.deepEqual(trackIds(updateLegacy(tracks('b', 'c')).musicInfos), ['legacy', 'b', 'c'])
})

test('保留本地歌单只解除关联，重启后名称、顺序、加删与位置均不变', () => {
  lists.createUserLists(0, [{ ...info }])
  update(tracks('a', 'b', 'c'))
  lists.musicsRemove(info.id, ['b'])
  lists.musicsAdd(info.id, tracks('local'), 'bottom')
  lists.musicsPositionUpdate(info.id, 0, ['c'])
  const target = { ...info, name: '我的歌单' }
  lists.updateUserLists([target])
  const keep = { listId: info.id, source: info.source, sourceListId: info.sourceListId, name: target.name, mode: 'keep' }
  const local = lists.uncollectSourceList(keep)
  assert.deepEqual(local, { ...target, source: null, sourceListId: null })
  assert.equal(db.prepare('SELECT count(*) FROM my_list_source_sync WHERE listId = ?').pluck().get(info.id), 0)
  reloadWorker()
  assert.deepEqual(lists.getAllUserList(), [local, legacyInfo])
  assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['c', 'a', 'local'])
  assert.throws(() => update(tracks('stale'), 'overwrite'), /source list changed/)
  assert.equal(lists.uncollectSourceList({ ...keep, mode: 'remove', expectedMusicIds: ['c', 'a', 'local'] }), false)
  assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['c', 'a', 'local'])
})

test('移除前核对来源、名称和弹窗打开时的歌曲顺序，拒绝过期确认', () => {
  lists.createUserLists(0, [{ ...info }])
  update(tracks('a', 'b'))
  const remove = { listId: info.id, name: info.name, source: info.source, sourceListId: info.sourceListId, mode: 'remove', expectedMusicIds: ['a', 'b'] }
  assert.equal(lists.uncollectSourceList({ ...remove, name: '更名前' }), false)
  assert.equal(lists.uncollectSourceList({ ...remove, sourceListId: 'other' }), false)
  lists.musicsPositionUpdate(info.id, 0, ['b'])
  assert.equal(lists.uncollectSourceList(remove), false)
  lists.musicsAdd(info.id, tracks('late'), 'bottom')
  assert.equal(lists.uncollectSourceList({ ...remove, expectedMusicIds: ['b', 'a'] }), false)
  assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['b', 'a', 'late'])
  assert.ok(lists.getSourceListSyncState(info.id))
  assert.equal(lists.uncollectSourceList({ ...remove, expectedMusicIds: ['b', 'a', 'late'] }), 'removed')
  reloadWorker()
  assert.deepEqual(lists.getAllUserList(), [legacyInfo])
  assert.deepEqual(lists.getListMusics(info.id), [])
  assert.equal(lists.getSourceListSyncState(info.id), undefined)
})

test('新建空歌单、普通本地歌单和已更新过的空来源都不属于待首次合并的旧歌单', () => {
  const local = { id: 'local', name: '本地歌单', locationUpdateTime: null }
  lists.createUserLists(0, [info, local])
  lists.musicsAdd(local.id, tracks('a'), 'bottom')
  assert.equal(lists.isLegacySourceList(local.id), false)
  assert.equal(lists.isLegacySourceList(info.id), false)
  update([])
  lists.musicsAdd(info.id, tracks('a'), 'bottom')
  assert.equal(lists.isLegacySourceList(info.id), false)
})

test('本地编辑在数据库中参与合并，覆盖失败回滚歌曲和快照', () => {
  lists.createUserLists(0, [info])
  update(tracks('a', 'b', 'c'))
  lists.musicsAdd(info.id, tracks('local'), 'bottom')
  lists.musicsRemove(info.id, ['b'])
  const result = update(tracks('a', 'b', 'cloud'))
  assert.deepEqual(trackIds(result.musicInfos), ['a', 'cloud', 'local'])
  assert.throws(() => update([{ ...track('broken'), name: null }], 'overwrite'), /NOT NULL/)
  reloadWorker()
  assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['a', 'cloud', 'local'])
  assert.deepEqual(lists.getSourceListSyncState(info.id), result.sourceSyncState)
  assert.deepEqual(trackIds(update(tracks('new'), 'overwrite').musicInfos), ['new'])
  assert.deepEqual(lists.getSourceListSyncState(info.id).localRemovedIds, [])
})

test('删除后重新加入来源歌曲的明确操作在下次更新时仍受保护', () => {
  lists.createUserLists(0, [info])
  update(tracks('a', 'b'))
  lists.musicsRemove(info.id, ['b'])
  lists.musicsAdd(info.id, tracks('b'), 'bottom')
  reloadWorker()
  assert.deepEqual(trackIds(update(tracks('a')).musicInfos), ['a', 'b'])
})

test('删除或改变来源后忽略旧快照并拒绝过期更新请求', () => {
  lists.createUserLists(0, [info])
  update(tracks('a'))
  lists.updateUserLists([{ ...info, sourceListId: '99' }])
  assert.throws(() => update(tracks('stale')), /source list changed/)
  assert.equal(lists.getSourceListSyncState(info.id), undefined)
  update(tracks('b'), 'overwrite', '99')
  lists.removeUserLists([info.id])
  assert.throws(() => update(tracks('stale'), 'merge', '99'), /source list changed/)
  lists.createUserLists(0, [info])
  assert.deepEqual(trackIds(update(tracks('c')).musicInfos), ['c'])
})

test('完整列表恢复和设备覆盖事件可以同时恢复来源快照', () => {
  lists.createUserLists(0, [info])
  const original = update(tracks('a', 'b'))
  lists.musicsRemove(info.id, ['b'])
  const edited = update(tracks('a', 'b', 'c'))
  lists.listDataOverwrite({ defaultList: [], loveList: [], userList: [{ ...info, list: original.musicInfos, sourceSyncState: original.sourceSyncState }] })
  assert.deepEqual(lists.getSourceListData(info.id).sourceSyncState, original.sourceSyncState)
  lists.musicOverwrite(info.id, edited.musicInfos, edited.sourceSyncState)
  assert.deepEqual(trackIds(update(tracks('a', 'b', 'c', 'd')).musicInfos), ['a', 'c', 'd'])
  lists.listDataOverwrite({ defaultList: [], loveList: [], userList: [] })
  assert.equal(db.prepare('SELECT count(*) FROM my_list_source_sync').pluck().get(), 0)
})

test('恢复同一歌单的旧备份时清除不再适用的来源快照', () => {
  lists.createUserLists(0, [info])
  update(tracks('a', 'b'))
  lists.listDataOverwrite({ defaultList: [], loveList: [], userList: [{ ...info, list: tracks('a'), sourceSyncState: null }] })
  assert.equal(lists.getSourceListSyncState(info.id), undefined)
  assert.deepEqual(trackIds(update(tracks('b')).musicInfos), ['a', 'b'])

  update(tracks('a', 'b'), 'overwrite')
  lists.musicOverwrite(info.id, tracks('a'), null)
  assert.equal(lists.getSourceListSyncState(info.id), undefined)
  assert.deepEqual(trackIds(update(tracks('b')).musicInfos), ['a', 'b'])
})

test('设备同步传递来源快照，但旧版歌曲内容哈希的输入格式保持一致', async () => {
  const { Event } = require('@main/event/ListEvent')
  const { getLocalListData, registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
  global.lx = {
    worker: { dbService: { ...lists, getListMusics: async id => lists.getListMusics(id) } },
    event_list: new Event(),
    appSetting: { 'list.addMusicLocationType': 'bottom' },
  }
  lists.createUserLists(0, [info])
  const actions = []
  const unregister = registerListActionEvent(action => { actions.push(action) })
  try {
    await global.lx.event_list.list_source_update({ listId: info.id, source: info.source, sourceListId: info.sourceListId, musicInfos: tracks('a', 'b'), mode: 'merge' })
    const state = lists.getSourceListSyncState(info.id)
    assert.deepEqual(actions[0].data.sourceSyncState, state)
    const fullData = await getLocalListData(true)
    assert.deepEqual(fullData.userList.find(list => list.id === info.id).sourceSyncState, state)
    const legacyData = await getLocalListData()
    assert.ok(!Object.hasOwn(legacyData.userList.find(list => list.id === info.id), 'sourceSyncState'))
    lists.musicsRemove(info.id, ['b'])
    await handleRemoteListAction(actions[0])
    assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['a'])
    assert.deepEqual(lists.getSourceListSyncState(info.id).localRemovedIds, ['b'])
    assert.equal(actions.length, 1, '远程应用不应再次广播')
  } finally {
    unregister()
    delete global.lx
  }
})

test('历史歌单首次获取来源前的明确删除和加入参与后续更新', () => {
  lists.musicsRemove(legacyInfo.id, ['a'])
  lists.musicsAdd(legacyInfo.id, tracks('pin'), 'bottom')
  reloadWorker()
  assert.equal(lists.getSourceListSyncState(legacyInfo.id).hasRemoteSnapshot, false)
  assert.equal(lists.isLegacySourceList(legacyInfo.id), true)
  const result = lists.updateSourceList({ listId: legacyInfo.id, source: 'kw', sourceListId: '42', musicInfos: tracks('a', 'pin', 'new'), mode: 'merge' }, 'bottom')
  assert.deepEqual(trackIds(result.musicInfos), ['legacy', 'pin', 'new'])
  assert.deepEqual(result.sourceSyncState.localRemovedIds, ['a'])
  assert.deepEqual(result.sourceSyncState.localAddedIds, ['legacy', 'pin'])
})

test('两台设备实时来源更新与本地增删交错时，服务端与发起端保留共同结果', async () => {
  const { Event } = require('@main/event/ListEvent')
  const { getLocalListData, registerListActionEvent, handleRemoteListAction, getListSyncActionsForPeer } = require('@main/modules/sync/listEvent')
  global.lx = { worker: { dbService: { ...lists } }, event_list: new Event(), appSetting: { 'list.addMusicLocationType': 'bottom' } }
  const actions = []
  const unregister = registerListActionEvent(action => { actions.push(structuredClone(action)) })
  const capture = () => structuredClone(lists.getListDataForSync(true))
  try {
    lists.createUserLists(0, [info])
    update(tracks('a', 'b'))
    const common = capture()
    await global.lx.event_list.list_source_update({ listId: info.id, source: 'kw', sourceListId: '42', musicInfos: tracks('a', 'cloud'), mode: 'merge' })
    const client = capture()
    const sourceAction = actions.pop()
    const legacyActions = getListSyncActionsForPeer(sourceAction, false)
    assert.deepEqual(legacyActions.map(action => action.action), ['list_music_add', 'list_music_remove'])
    assert.deepEqual(legacyActions[1].data.ids, ['b'])

    lists.listDataOverwrite(common)
    lists.musicsAdd(info.id, tracks('local'), 'bottom')
    lists.musicsRemove(info.id, ['b'])
    const resolved = await handleRemoteListAction(sourceAction)
    const server = capture()
    const serverState = lists.getSourceListSyncState(info.id)
    assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['a', 'cloud', 'local'])
    assert.deepEqual(serverState.localAddedIds, ['local'])
    assert.deepEqual(serverState.localRemovedIds, ['b'])
    const full = await getLocalListData(true)
    lists.listDataOverwrite(client)
    await handleRemoteListAction(resolved, true)
    assert.deepEqual(await getLocalListData(true), full)
    assert.deepEqual(trackIds(update(tracks('b', 'cloud')).musicInfos), ['cloud', 'local'])
    lists.listDataOverwrite(server)
    assert.equal(actions.length, 0)
  } finally {
    unregister()
    delete global.lx
  }
})

test('同步手动加入、清空与移动时对端已存在或并发增加的歌曲不会丢失意图', async () => {
  const { Event } = require('@main/event/ListEvent')
  const { registerListActionEvent, handleRemoteListAction, getListSyncActionsForPeer } = require('@main/modules/sync/listEvent')
  global.lx = { worker: { dbService: { ...lists } }, event_list: new Event(), appSetting: { 'list.addMusicLocationType': 'bottom' } }
  const actions = []
  const unregister = registerListActionEvent(action => { actions.push(structuredClone(action)) })
  try {
    lists.createUserLists(0, [info])
    update(tracks('a'))
    await global.lx.event_list.list_music_add(info.id, tracks('pin'), 'bottom')
    const add = actions.pop()
    update(tracks('a', 'pin'), 'overwrite')
    await handleRemoteListAction(add)
    assert.deepEqual(lists.getSourceListSyncState(info.id).localAddedIds, ['pin'])
    assert.deepEqual(trackIds(update(tracks('a')).musicInfos), ['a', 'pin'])
    await global.lx.event_list.list_music_clear([info.id])
    const clear = actions.pop()
    assert.deepEqual(getListSyncActionsForPeer(clear, false).map(action => action.action), ['list_music_remove'])
    update(tracks('a', 'pin', 'concurrent'), 'overwrite')
    await handleRemoteListAction(clear)
    assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['concurrent'])
    assert.deepEqual(lists.getSourceListSyncState(info.id).localRemovedIds, ['a', 'pin'])
    const target = { ...info, id: 'target', sourceListId: '99' }
    lists.createUserLists(0, [target])
    await global.lx.event_list.list_music_move(info.id, target.id, tracks('concurrent'), 'bottom')
    const move = actions.pop()
    assert.deepEqual(move.sourceEdits.map(edit => [edit.listId, edit.addedIds, edit.removedIds]), [[info.id, [], ['concurrent']], [target.id, ['concurrent'], []]])
    assert.deepEqual(trackIds(lists.getListMusics(target.id)), ['concurrent'])
    assert.deepEqual(lists.getSourceListSyncState(target.id).localAddedIds, ['concurrent'])
  } finally {
    unregister()
    delete global.lx
  }
})

const crypto = require('node:crypto')
const digest = value => crypto.createHash('md5').update(JSON.stringify(value)).digest('hex')

class TestSnapshots {
  constructor() {
    this.info = { latest: null, list: [], time: 0, clients: {} }
    this.data = new Map()
  }
  async getSnapshotInfo() { return this.info }
  async saveSnapshot(key, value) { this.data.set(key, JSON.parse(value)) }
  saveSnapshotInfo(info) { this.info = info }
  async getSnapshot(key) { return structuredClone(this.data.get(key)) }
  async getDeviceCurrentSnapshotKey(id) { return this.info.clients[id] }
  async updateDeviceSnapshotKey(id, key) { this.info.clients[id] = key }
}
const stubModule = (name, exports) => { require.cache[require.resolve(name)] = { exports, loaded: true } }
stubModule('@main/modules/sync/server/modules/list/snapshotDataManage', { SnapshotDataManage: TestSnapshots })
const { ListManage } = require('@main/modules/sync/server/modules/list/manage')

const setupListEvent = () => {
  const { Event } = require('@main/event/ListEvent')
  global.lx = { worker: { dbService: { ...lists } }, event_list: new Event(), appSetting: { 'list.addMusicLocationType': 'bottom' } }
}

test('共同快照只接受实际内容和来源状态一致的确认，旧确认不能覆盖新确认', async () => {
  setupListEvent()
  try {
    lists.createUserLists(0, [info])
    update(tracks('a', 'b'))
    lists.musicsRemove(info.id, ['b'])
    update(tracks('a'))
    const manager = new ListManage({})
    const original = await manager.createSnapshot()
    await manager.updateDeviceSnapshotKey('peer', original)
    const legacy = await manager.getLegacySnapshotKey(original)
    let resolveOld
    const oldReply = new Promise(resolve => { resolveOld = resolve })
    const socket = { keyInfo: { clientId: 'peer' }, feature: { list: { sourceListSync: true } }, remoteQueueList: { list_sync_get_md5: async include => { assert.equal(include, true); return oldReply } } }
    const pending = manager.confirmDeviceSnapshot(socket, original)
    update(tracks('a'), 'overwrite')
    const next = await manager.createSnapshot()
    assert.notEqual(next, original)
    assert.equal(await manager.getLegacySnapshotKey(next), legacy)
    socket.remoteQueueList.list_sync_get_md5 = async() => original
    assert.equal(await manager.confirmDeviceSnapshot(socket, next), false)
    assert.equal(await manager.getDeviceCurrentSnapshotKey('peer'), original)
    socket.remoteQueueList.list_sync_get_md5 = async() => next
    assert.equal(await manager.confirmDeviceSnapshot(socket, next), true)
    resolveOld(original)
    assert.equal(await pending, false)
    assert.equal(await manager.getDeviceCurrentSnapshotKey('peer'), next)
    const oldSocket = { keyInfo: { clientId: 'legacy' }, feature: { list: {} }, remoteQueueList: { list_sync_get_md5: async(...args) => { assert.equal(args.length, 0); return legacy } } }
    assert.equal(await manager.confirmDeviceSnapshot(oldSocket, next), true)
  } finally {
    delete global.lx
  }
})

test('设备完整同步的条件写入拒绝覆盖快照读取以后新增的歌曲和意图', () => {
  lists.createUserLists(0, [info])
  update(tracks('a'))
  const before = structuredClone(lists.getListDataForSync(true))
  const expected = digest(before)
  lists.musicsAdd(info.id, tracks('during-sync'), 'bottom')
  const latest = structuredClone(lists.getListDataForSync(true))
  assert.throws(() => lists.listDataOverwrite(before, expected), /list changed during sync/)
  reloadWorker()
  assert.deepEqual(lists.getListDataForSync(true), latest)
  lists.listDataOverwrite(before, digest(latest))
  assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['a'])
})

test('实际重连处理器在对端并发编辑时重新合并，不提前确认旧结果', async () => {
  setupListEvent()
  const { accountSourceListEdits, buildUserListInfoFull } = require('@common/utils/listSync')
  const capture = () => structuredClone(lists.getListDataForSync(true))
  const manager = new ListManage({})
  stubModule('@main/modules/sync/server/user', {
    getUserSpace: () => ({ listManage: manager }),
    getUserConfig: () => ({ 'list.addMusicLocationType': 'bottom' }),
  })
  stubModule('@main/modules/winMain', {})
  const { sync } = require('@main/modules/sync/server/modules/list/sync/sync')
  try {
    lists.createUserLists(0, [info])
    update(tracks('a'))
    const common = capture()
    const key = await manager.createSnapshot()
    await manager.updateDeviceSnapshotKey('peer', key)
    lists.musicsAdd(info.id, tracks('pin'), 'bottom')
    update(tracks('a', 'pin'))
    const server = capture()
    lists.listDataOverwrite(common)
    update(tracks('a', 'cloud'))
    let remote = capture()
    remote.userList.find(list => list.id === info.id).sourceSyncState.updatedAt = server.userList.find(list => list.id === info.id).sourceSyncState.updatedAt + 1
    lists.listDataOverwrite(server)
    let writes = 0
    let finished = false
    const socket = {
      keyInfo: { clientId: 'peer', deviceName: 'peer' }, userInfo: { name: 'default' }, feature: { list: { skipSnapshot: false, sourceListSync: true } },
      moduleReadys: { list: false }, onClose: () => () => {}, broadcast: () => {}, close: () => assert.fail('重连不应失败'),
      remoteQueueList: {
        async list_sync_get_md5() { return digest(remote) },
        async list_sync_get_list_data() { return structuredClone(remote) },
        async list_sync_set_list_data(data, expected) {
          if (!writes++) {
            const list = remote.userList.find(list => list.id === info.id)
            list.list.push(track('during-sync'))
            list.sourceSyncState = accountSourceListEdits(list.sourceSyncState, trackIds(list.list), 'bottom')
          }
          if (digest(remote) !== expected) throw new Error('list changed during sync')
          remote = structuredClone({ ...data, userList: data.userList.map(list => buildUserListInfoFull({ ...list, sourceSyncState: list.sourceSyncState ?? undefined })) })
        },
        async list_sync_finished() { finished = true },
      },
    }
    await sync(socket)
    assert.equal(writes, 2)
    assert.equal(finished, true)
    assert.equal(socket.moduleReadys.list, true)
    assert.deepEqual(new Set(trackIds(lists.getListMusics(info.id))), new Set(['a', 'cloud', 'pin', 'during-sync']))
    assert.equal(await manager.getDeviceCurrentSnapshotKey('peer'), digest(capture()))
    assert.equal(digest(remote), digest(capture()))
    assert.deepEqual(lists.getSourceListSyncState(info.id).localAddedIds, ['during-sync', 'pin'])
  } finally {
    delete global.lx
  }
})

test('服务端顺序修正保留尚未同步的本地新增、排除意图及来源排序状态', async () => {
  setupListEvent()
  try {
    const { getSourceListOrders, withSourceListOrders, handleRemoteListAction } = require('@main/modules/sync/listEvent')
    lists.createUserLists(0, [info])
    update(tracks('a', 'b'))
    lists.musicsAdd(info.id, tracks('first', 'second'), 'bottom')
    const action = { action: 'list_music_add', data: { id: info.id, musicInfos: tracks('second'), addMusicLocationType: 'bottom' } }
    const orders = getSourceListOrders(action, lists.getListDataForSync(true))
    lists.musicsPositionUpdate(info.id, 0, []) // 无实际移动，不建立本地排序意图。
    lists.musicsRemove(info.id, ['b'])
    lists.musicsAdd(info.id, tracks('pending'), 'bottom')
    // 服务端可能还持有已被客户端删除的旧歌曲，也可能已经接收另一端的新增。
    const [corrected] = withSourceListOrders([], [{ ...orders[0], ids: ['a', 'b', 'second', 'first', 'unknown'] }])
    await handleRemoteListAction(corrected, true)
    reloadWorker()
    const state = lists.getSourceListSyncState(info.id)
    assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['a', 'second', 'first', 'pending'])
    assert.deepEqual(state.appliedIds, ['a', 'second', 'first', 'pending'])
    assert.deepEqual(state.localAddedIds, ['first', 'pending', 'second'])
    assert.deepEqual(state.localRemovedIds, ['b'])
    assert.equal(state.preserveLocalOrder, false)
  } finally {
    delete global.lx
  }
})

test('旧端仅来源歌单顺序不同可以推进增删共同基线，集合不同则拒绝', async () => {
  setupListEvent()
  try {
    lists.createUserLists(0, [info])
    update(tracks('a', 'b'))
    const manager = new ListManage({})
    const key = await manager.createSnapshot()
    const { withoutSourceSyncState } = require('@main/modules/sync/listEvent')
    const remote = withoutSourceSyncState(structuredClone(lists.getListDataForSync(true)))
    remote.userList.find(list => list.id === info.id).list.reverse()
    const peer = { keyInfo: { clientId: 'old' }, feature: { list: {} }, remoteQueueList: {
      async list_sync_get_md5() { return digest(remote) },
      async list_sync_get_list_data() { return remote },
    } }
    assert.equal(await manager.confirmDeviceSnapshot(peer, key), false, '歌曲顺序不同不能报告内容完全相同')
    assert.equal(await manager.getDeviceCurrentSnapshotKey('old'), key)
    lists.musicsAdd(info.id, tracks('new'), 'bottom')
    const next = await manager.createSnapshot()
    assert.equal(await manager.confirmDeviceSnapshot(peer, next), false)
    assert.equal(await manager.getDeviceCurrentSnapshotKey('old'), key, '旧端缺少新增歌曲时不能推进共同基线')
  } finally {
    delete global.lx
  }
})
