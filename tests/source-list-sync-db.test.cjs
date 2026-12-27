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
  assert.equal(db.prepare('SELECT field_value FROM db_info WHERE field_name = ?').pluck().get('version'), '7')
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

// L1 固定 v7 的逐步结果。期望值独立于被测的编辑和合并算法，不能从写入回执反推。
const replayIds = text => text ? text.split(' ') : []
const replayTracks = ids => ids.map(id => id === 'r' ? { ...track(id), source: 'wy' } : track(id))
function replayState(applied, added, removed, preserveLocalOrder, remote = 'a b c d', updatedAt = 100, resetId = 'original') {
  return {
    source: info.source,
    sourceListId: info.sourceListId,
    updatedAt,
    remoteIds: replayIds(remote),
    appliedIds: replayIds(applied),
    localAddedIds: replayIds(added),
    localRemovedIds: replayIds(removed),
    preserveLocalOrder,
    ...(remote === null ? { hasRemoteSnapshot: false } : {}),
    ...(resetId ? { resetId } : {}),
  }
}

// 状态语句失败与真正的 COMMIT 失败分别注入。延迟外键只在最外层提交时检查。
function installReplayFaults() {
  let mode
  db.pragma('foreign_keys = ON')
  db.function('l1_fault', () => mode)
  db.exec(`CREATE TEMP TABLE l1_parent (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE l1_child (id REFERENCES l1_parent(id) DEFERRABLE INITIALLY DEFERRED)`)
  for (const op of ['INSERT', 'UPDATE']) {
    db.exec(`CREATE TEMP TRIGGER l1_${op} AFTER ${op} ON main.my_list_source_sync BEGIN
      SELECT RAISE(ABORT, 'L1 state write') WHERE l1_fault() = 'state';
      INSERT INTO l1_child SELECT 1 WHERE l1_fault() = 'commit';
    END`)
  }
  return value => { mode = value }
}

const observeSourceReads = t => {
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  const ids = t.mock.method(helper, 'queryMusicIds')
  const state = t.mock.method(helper, 'querySourceListSyncState')
  const account = t.mock.method(require('@common/utils/listSync'), 'accountSourceListEdits')
  return () => [ids, state, account].map(fn => fn.mock.callCount())
}

test('L2 首次完整核对，命中时仅按实际增删记账，状态字节与原算法相同', t => {
  const { accountSourceListEdits } = require('@common/utils/listSync')
  const { id } = info
  const quoted = '引号"\\\nremoteIds'
  const remoteIds = ['c', quoted, 'a']
  let expected = {
    resetId: 'reset"\\', remoteIds, hasRemoteSnapshot: true,
    source: info.source, sourceListId: info.sourceListId, updatedAt: 100, preserveLocalOrder: true,
    appliedIds: ['a', 'c'], localAddedIds: [], localRemovedIds: ['zz', quoted, 'bb'],
  }
  lists.createUserLists(0, [info])
  lists.musicOverwrite(id, tracks('a', 'c'), expected)
  const raw = db.prepare('SELECT state FROM my_list_source_sync WHERE listId=?').pluck()
  const reads = observeSourceReads(t)
  const check = (after, location = 'bottom') => {
    expected = accountSourceListEdits(accountSourceListEdits(expected, expected.appliedIds, location), after, location)
    assert.equal(raw.get(id), JSON.stringify(expected))
    assert.deepEqual(reads(), [1, 1, 2])
  }
  lists.musicsAdd(id, tracks('first'), 'bottom')
  check(['a', 'c', 'first'])
  const cached = lists.getListMusics(id)
  const added = lists.musicsAdd(id, tracks(quoted, 'a', 'z', quoted), 'top')
  assert.deepEqual(added.addedIds, [quoted, 'z'])
  check([quoted, 'z', 'a', 'c', 'first'], 'top')
  const removed = lists.musicsRemove(id, ['first', 'missing', 'z', 'a', 'a'])
  assert.deepEqual(removed.removedIds, ['z', 'a', 'first'])
  check([quoted, 'c'])
  lists.musicsAdd(id, tracks('a', 'z', 'bb'), 'bottom')
  check([quoted, 'c', 'a', 'z', 'bb'])
  assert.equal(lists.getListMusics(id), cached)
  assert.deepEqual(trackIds(cached), expected.appliedIds)
})

test('L2 状态写入和 COMMIT 失败后，下一笔不同的增删仍命中回滚前的缓存', t => {
  const { getLibraryRevision, getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
  const { id } = info
  lists.createUserLists(0, [info])
  lists.musicOverwrite(id, tracks('a', 'b'), replayState('a b', '', '', false, 'a b'))
  lists.musicsAdd(id, tracks('pin'), 'top')
  const fault = installReplayFaults()
  const reads = observeSourceReads(t)
  const revisions = () => [getLibraryRevision(), getPlaylistRevision(id)]
  const before = revisions()
  for (const [mode, error] of [['state', /L1 state write/], ['commit', /FOREIGN KEY/]]) {
    fault(mode)
    assert.throws(() => lists.musicsAdd(id, tracks('lost'), 'top'), error)
    assert.throws(() => lists.musicsRemove(id, ['a', 'pin']), error)
    assert.equal(db.inTransaction, false)
    assert.deepEqual(revisions(), before)
    assert.deepEqual(trackIds(lists.getListMusics(id)), ['pin', 'a', 'b'])
  }
  fault(null)
  lists.musicsRemove(id, ['b'])
  lists.musicsAdd(id, tracks('ok'), 'bottom')
  assert.deepEqual(reads(), [0, 0, 0])
  assert.deepEqual(lists.getSourceListSyncState(id), replayState('pin a ok', 'ok pin', 'b', false, 'a b'))
})

test('L2 外层事务回滚不发布增删，也不改写已返回的歌曲数组', t => {
  const { id } = info
  lists.createUserLists(0, [info])
  lists.musicOverwrite(id, tracks('a'), replayState('a', '', '', false, 'a'))
  lists.musicsAdd(id, tracks('first'), 'bottom')
  const loaded = lists.getListMusics(id)
  assert.throws(db.transaction(() => {
    lists.musicsAdd(id, tracks('lost'), 'top')
    lists.musicsRemove(id, ['a'])
    throw new Error('outer rollback')
  }), /outer rollback/)
  assert.deepEqual(trackIds(loaded), ['a', 'first'])
  const reads = observeSourceReads(t)
  lists.musicsAdd(id, tracks('ok'), 'top')
  assert.deepEqual(reads(), [0, 0, 0])
  assert.deepEqual(trackIds(lists.getListMusics(id)), ['ok', 'a', 'first'])
  assert.deepEqual(lists.getSourceListSyncState(id), replayState('ok a first', 'first ok', '', false, 'a'))
})

test('L2 不重载模块重开数据库、同 ID 同来源重建时均重新核对', t => {
  const { id } = info
  lists.createUserLists(0, [info])
  lists.musicOverwrite(id, tracks('a', 'b'), replayState('a b', '', '', false, 'a b'))
  lists.musicsAdd(id, tracks('old'), 'top')
  const reads = observeSourceReads(t)
  const image = db.serialize()
  db.close()
  db = new Database(image)
  lists.musicsRemove(id, ['a'])
  lists.musicsAdd(id, tracks('next'), 'bottom')
  assert.deepEqual(reads(), [1, 1, 2])
  lists.removeUserLists([id])
  lists.createUserLists(0, [info])
  lists.musicsAdd(id, tracks('fresh'), 'top')
  assert.deepEqual(reads(), [2, 2, 4])
  assert.deepEqual(lists.getSourceListSyncState(id), replayState('fresh', 'fresh', '', false, null, 1, null))
})

test('L2 目录、覆盖、备份、来源更新、跨单及复杂编辑后，下次本地增删重新核对', t => {
  const { id } = info
  const target = legacyInfo.id
  const key = { listId: id, source: info.source, sourceListId: info.sourceListId }
  const initial = { ...info, list: tracks('a', 'b'), sourceSyncState: replayState('a b', '', '', false, 'a b') }
  const other = { ...legacyInfo, list: tracks('x'), sourceSyncState: replayState('x', '', '', false, 'x') }
  const restore = () => lists.listDataOverwrite({ defaultList: [], loveList: [], userList: structuredClone([initial, other]) })
  const reads = t.mock.method(require('@main/worker/dbService/modules/list/dbHelper'), 'queryMusicIds')
  for (const [name, change, affected = [id]] of [
    ['updateUserLists', () => lists.updateUserLists([{ ...info, name: '改名' }])],
    ['musicOverwrite', () => lists.musicOverwrite(id, tracks('a', 'c'))],
    ['listDataOverwrite', restore, [id, target]],
    ['importListBackup', () => lists.importListBackup({ lists: [structuredClone(initial)], part: { expectedName: info.name, position: 0 } }), [id, target]],
    ['updateSourceList', () => update(tracks('a', 'c'))],
    ['applyRemoteSourceListUpdate', () => lists.applyRemoteSourceListUpdate({
      listId: id, musicInfos: tracks('b', 'c'), sourceSyncState: replayState('b c', '', '', false, 'b c', 200),
      sourceMerge: { ids: ['a', 'b'], state: initial.sourceSyncState, mode: 'merge' },
    }, 'bottom', false)],
    ['applySourceListOrder', () => lists.applySourceListOrder({ ...key, ids: ['b', 'a'], preserveLocalOrder: true }, 'bottom')],
    ['musicsMove', () => lists.musicsMove(id, target, tracks('a'), 'top'), [id, target]],
    ['musicReplace', () => lists.musicReplace({ listId: id, oldId: 'b', musicInfo: track('c'), replaceDuplicate: false })],
    ['musicsPositionUpdate', () => lists.musicsPositionUpdate(id, 0, ['b'])],
    ['musicsClear', () => lists.musicsClear([id, target]), [id, target]],
    ['remoteEdit', () => lists.musicsAdd(id, tracks('a'), 'bottom', { ...key, addedIds: ['a'], removedIds: ['z'] })],
  ]) {
    restore()
    for (const listId of [id, target]) lists.musicsAdd(listId, tracks('pin'), 'top')
    change()
    const start = reads.mock.callCount()
    for (const listId of [id, target]) {
      lists.musicsAdd(listId, tracks('next'), 'bottom')
      lists.musicsRemove(listId, ['next'])
      assert.deepEqual(lists.getSourceListSyncState(listId).appliedIds, trackIds(lists.getListMusics(listId)), name)
    }
    assert.deepEqual(reads.mock.calls.slice(start).map(call => call.arguments[0]), affected, name)
  }
})

test('L2 缓存按最近提交淘汰，超出内存预算的单张快照不驻留', t => {
  const items = Array.from({ length: lists.DEFAULT_DB_LIST_CACHE_LIMIT + 1 }, (_, i) => ({ ...info, id: 'list-' + i }))
  lists.createUserLists(0, items)
  for (const { id } of items) {
    lists.musicOverwrite(id, tracks('a'), replayState('a', '', '', false, 'a'))
    lists.musicsAdd(id, tracks('first'), 'top')
  }
  const reads = observeSourceReads(t)
  lists.musicsAdd(items.at(-1).id, tracks('hit'), 'bottom')
  assert.deepEqual(reads(), [0, 0, 0])
  lists.musicsAdd(items[0].id, tracks('miss'), 'bottom')
  assert.deepEqual(reads(), [1, 1, 2])
  const big = { ...replayState('a', '', '', false), remoteIds: ['x'.repeat(4 * 1024 * 1024)] }
  lists.musicOverwrite(items[0].id, tracks('a'), big)
  lists.musicsAdd(items[0].id, tracks('b'), 'bottom')
  lists.musicsRemove(items[0].id, ['b'])
  assert.deepEqual(reads(), [3, 3, 6])
  lists.musicsRemove(items.at(-1).id, ['hit'])
  assert.deepEqual(reads(), [3, 3, 6])
})

test('L2 同一连接等长重排、仅来源变化和未知基线都回到完整核对', t => {
  const { id } = info
  lists.createUserLists(0, [info])
  lists.musicOverwrite(id, tracks('a', 'b'), replayState('a b', '', '', false, 'a b'))
  lists.musicsAdd(id, tracks('pin'), 'bottom')
  const reads = observeSourceReads(t)
  db.prepare('UPDATE my_list_music_info_order SET "order"=-1 WHERE listId=? AND musicInfoId=?').run(id, 'b')
  lists.musicsAdd(id, tracks('new'), 'bottom')
  assert.deepEqual(reads(), [1, 1, 2])
  const raw = db.prepare('SELECT state FROM my_list_source_sync WHERE listId=?').pluck()
  const reordered = replayState('b a pin new', 'new pin', '', true, 'a b')
  assert.deepEqual(JSON.parse(raw.get(id)), reordered)
  assert.deepEqual(trackIds(lists.getListMusics(id)), reordered.appliedIds)
  const changeState = db.prepare('UPDATE my_list_source_sync SET state=? WHERE listId=?')
  changeState.run(JSON.stringify({ ...reordered, localRemovedIds: ['x'] }), id)
  lists.musicsRemove(id, ['a'])
  assert.deepEqual(reads(), [2, 2, 4])
  assert.deepEqual(JSON.parse(raw.get(id)), replayState('b pin new', 'new pin', 'a x', true, 'a b'))
  changeState.run(JSON.stringify(replayState('b pin new', 'new pin', 'a x', true, null)), id)
  lists.musicsAdd(id, tracks('legacy'), 'top')
  lists.musicsRemove(id, ['b'])
  assert.deepEqual(reads(), [4, 4, 8])
  assert.deepEqual(JSON.parse(raw.get(id)), replayState('legacy pin new', 'legacy new pin', 'a b x', true, null))
})

test('L2 首次编辑前同连接直接改写歌曲、排序和来源，已发布的版本仍能使缓存失效', () => {
  const { getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
  const { id } = info
  lists.createUserLists(-1, [info])
  lists.musicOverwrite(id, tracks('a', 'b'), replayState('a b', '', '', false, 'a b'))
  const original = getPlaylistRevision(id)
  db.prepare('UPDATE my_list_music_info SET name=? WHERE listId=? AND id=?').run('新歌名', id, 'b')
  db.prepare('UPDATE my_list_music_info_order SET "order"=-1 WHERE listId=? AND musicInfoId=?').run(id, 'b')
  db.prepare('UPDATE my_list SET sourceListId=? WHERE id=?').run('99', id)
  assert.notEqual(getPlaylistRevision(id), original)
  assert.equal(lists.musicsAdd(id, tracks('c'), 'bottom').sourceListId, '99')
  assert.deepEqual(trackIds(lists.getListMusics(id)), ['b', 'a', 'c'])
  assert.equal(lists.getListMusics(id)[0].name, '新歌名')
  assert.deepEqual(lists.getSourceListSyncState(id).appliedIds, ['b', 'a', 'c'])
})

test('L2 纯目录改名不换歌单版本，追加和移动均沿用同连接最新名称', () => {
  const { getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
  const { id } = info
  lists.createUserLists(-1, [info])
  const rename = db.prepare('UPDATE my_list SET name=? WHERE id=?')
  const revision = getPlaylistRevision(id)
  rename.run('追加前改名', id)
  assert.equal(getPlaylistRevision(id), revision)
  lists.musicsAdd(id, tracks('a'), 'bottom')
  assert.equal(lists.getListDataForSync(true).userList.find(item => item.id === id).name, '追加前改名')
  rename.run('移动前改名', id)
  lists.updateUserListsPosition(0, [id], 1234)
  assert.equal(db.prepare('SELECT name FROM my_list WHERE id=?').pluck().get(id), '移动前改名')
  assert.equal(lists.getAllUserList()[0].name, '移动前改名')
})

test('L2 1500 张普通歌单下连续追加 100 次不重读目录，同连接改名和换来源仍立即刷新', t => {
  const { createListQueryStatement } = require('@main/worker/dbService/modules/list/statements')
  const local = Array.from({ length: 1500 }, (_, i) => ({ id: 'local-' + i, name: String(i), locationUpdateTime: null }))
  lists.createUserLists(-1, [...local, info])
  lists.musicOverwrite(info.id, tracks('a'), replayState('a', '', '', false, 'a'))
  lists.getAllUserList()
  const reads = t.mock.method(createListQueryStatement(), 'all')
  for (let i = 0; i < 100; i++) lists.musicsAdd(info.id, tracks('add-' + i), 'bottom')
  assert.equal(lists.getSourceListSyncState(info.id).appliedIds.length, 101)
  assert.equal(reads.mock.callCount(), 0)

  db.prepare('UPDATE my_list SET name=? WHERE id=?').run('新名称', info.id)
  assert.equal(lists.getAllUserList().at(-1).name, '新名称')
  assert.equal(reads.mock.callCount(), 1)
  db.prepare('UPDATE my_list SET sourceListId=? WHERE id=?').run('99', info.id)
  assert.equal(lists.musicsAdd(info.id, tracks('last'), 'bottom').sourceListId, '99')
  assert.equal(lists.getAllUserList().at(-1).sourceListId, '99')
  assert.equal(reads.mock.callCount(), 2)
})

test('L2 普通歌单缓存后同连接重排，首次关联来源再追加保留实际顺序', () => {
  const { id } = info
  lists.createUserLists(-1, [{ ...info, source: null, sourceListId: null }])
  lists.musicOverwrite(id, tracks('a', 'b'))
  assert.deepEqual(trackIds(lists.getListMusics(id)), ['a', 'b'])
  db.prepare('UPDATE my_list_music_info_order SET "order"=-1 WHERE listId=? AND musicInfoId=?').run(id, 'b')
  lists.updateUserLists([info])
  assert.equal(lists.musicsAdd(id, tracks('c'), 'bottom').sourceListId, '42')
  assert.deepEqual(trackIds(lists.getListMusics(id)), ['b', 'a', 'c'])
  assert.deepEqual(lists.getSourceListSyncState(id).appliedIds, ['b', 'a', 'c'])
})

test('L2 冷启动只回读歌曲不掩盖缺失的排序行，首次追加修复来源顺序', t => {
  const { id } = legacyInfo
  const { queryMusicIds } = require('@main/worker/dbService/modules/list/dbHelper')
  lists.musicOverwrite(id, tracks('a', 'b'))
  lists.trimMusicLists(null, null)
  db.prepare('DELETE FROM my_list_music_info_order WHERE listId=? AND musicInfoId=?').run(id, 'a')
  assert.deepEqual(trackIds(lists.getListMusics(id)), ['a', 'b'])
  assert.deepEqual(queryMusicIds(id), ['b'])
  t.mock.method(console, 'warn', () => {})
  lists.musicsAdd(id, tracks('c'), 'bottom')
  assert.deepEqual(queryMusicIds(id), ['a', 'b', 'c'])
  assert.deepEqual(lists.getSourceListSyncState(id).appliedIds, ['a', 'b', 'c'])
  assert.deepEqual(trackIds(lists.getListMusics(id)), ['a', 'b', 'c'])
})

test('L2 清空收藏事务内首次读取的目录不会遮蔽随后更换的来源 ID', () => {
  const { id } = legacyInfo
  lists.musicsClear(['love'])
  db.prepare('UPDATE my_list SET sourceListId=? WHERE id=?').run('99', id)
  const edit = lists.musicsAdd(id, tracks('new'), 'bottom')
  assert.equal(edit.sourceListId, '99')
  assert.equal(lists.getSourceListSyncState(id).sourceListId, '99')
  assert.deepEqual(lists.getSourceListSyncState(id).localAddedIds, ['new'])
})

for (const rename of [true, false]) {
  test('L2 ' + (rename ? '歌单改名' : '更新歌曲信息') + '不掩盖此前同连接的重排', () => {
    const { id } = info
    lists.createUserLists(-1, [info])
    lists.musicOverwrite(id, tracks('a', 'b'), replayState('a b', '', '', false, 'a b'))
    lists.musicsAdd(id, tracks('c'), 'bottom')
    db.prepare('UPDATE my_list_music_info_order SET "order"=-1 WHERE listId=? AND musicInfoId=?').run(id, 'b')
    if (rename) lists.updateUserLists([{ ...info, name: '改名' }])
    else lists.musicsUpdate([{ id, musicInfo: { ...track('c'), name: '新歌名' } }])
    lists.musicsAdd(id, tracks('d'), 'bottom')
    assert.deepEqual(trackIds(lists.getListMusics(id)), ['b', 'a', 'c', 'd'])
    assert.deepEqual(lists.getSourceListSyncState(id).appliedIds, ['b', 'a', 'c', 'd'])
  })
}

for (const directory of [true, false]) {
  test('L2 旧库首次编辑能识别同连接改写，' + (directory ? '先读目录' : '只读歌曲'), () => {
    const { id } = legacyInfo
    if (directory) lists.getAllUserList()
    lists.getListMusics(id)
    db.prepare('UPDATE my_list SET sourceListId=? WHERE id=?').run('99', id)
    db.prepare('UPDATE my_list_music_info SET name=? WHERE listId=? AND id=?').run('新歌名', id, 'legacy')
    assert.equal(lists.musicsAdd(id, tracks('new'), 'bottom').sourceListId, '99')
    assert.equal(lists.getListMusics(id)[0].name, '新歌名')
  })
}

for (const trim of [false, true]) {
  test('L2 重新校验缺失的排序行与变更的来源身份 ' + (trim ? '已释放缓存' : '版本失配'), t => {
    const { id } = info
    lists.createUserLists(0, [info])
    lists.musicOverwrite(id, tracks('a', 'b'), replayState('a b', '', '', false, 'a b'))
    lists.musicsAdd(id, tracks('first'), 'bottom')
    t.mock.method(console, 'warn', () => {})
    if (trim) lists.trimSourceListEdits()
    db.prepare('DELETE FROM my_list_music_info_order WHERE listId=? AND musicInfoId=?').run(id, 'b')
    lists.musicsAdd(id, tracks('next'), 'bottom')
    const repaired = ['b', 'a', 'first', 'next']
    assert.deepEqual(lists.getSourceListSyncState(id).appliedIds, repaired)
    assert.deepEqual(trackIds(lists.getListMusics(id)), repaired)
    if (trim) lists.trimSourceListEdits()
    db.prepare('UPDATE my_list SET sourceListId=? WHERE id=?').run('99', id)
    assert.equal(lists.musicsRemove(id, ['a']).sourceListId, '99')
    const current = lists.getSourceListSyncState(id)
    assert.equal(current.sourceListId, '99')
    assert.equal(current.hasRemoteSnapshot, false)
    assert.deepEqual(current.localAddedIds, [])
    assert.deepEqual(current.localRemovedIds, ['a'])
  })
}

for (const restart of [false, true]) {
  test('L1 来源编辑、远端重放、备份恢复与下一轮合并逐步对照 ' + (restart ? '逐步重开' : '连续编辑与回滚'), t => {
    const { parseBackup } = require('@common/utils/backup')
    const { getLibraryRevision, getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
    const { queryMusicIds, querySourceListSyncState } = require('@main/worker/dbService/modules/list/dbHelper')
    let now = 100
    let session = 0
    t.mock.method(Date, 'now', () => now)
    const uuid = t.mock.method(crypto, 'randomUUID', () => 'session-' + ++session)
    const fault = restart ? null : installReplayFaults()
    const id = info.id
    const target = legacyInfo.id
    const key = { listId: id, source: info.source, sourceListId: info.sourceListId }
    lists.createUserLists(0, [info])

    const versions = () => [getLibraryRevision(), getPlaylistRevision(id), getPlaylistRevision(target)]
    const check = (label, state, other) => {
      for (const [listId, expected] of [[id, state], [target, other]]) {
        const ids = expected?.appliedIds ?? (listId === target ? ['legacy', 'a'] : [])
        assert.deepEqual(lists.getListMusics(listId), replayTracks(ids), label + ' 歌曲 ' + listId)
        assert.deepEqual(lists.getSourceListSyncState(listId), expected, label + ' 来源 ' + listId)
        assert.deepEqual(queryMusicIds(listId), ids, label + ' 排序表 ' + listId)
        assert.deepEqual(querySourceListSyncState(listId), expected, label + ' 状态表 ' + listId)
      }
    }
    let previous
    let previousTarget
    function step(label, write, state, other = previousTarget, touched = [id]) {
      const before = versions()
      const noop = touched.length === 0
      if (fault && !noop) {
        for (const [mode, error] of [['state', /L1 state write/], ['commit', /FOREIGN KEY/]]) {
          fault(mode)
          assert.throws(write, error, label)
          fault(null)
          assert.equal(db.inTransaction, false)
          assert.deepEqual(versions(), before, label + ' 失败不推进版本')
          check(label + ' 回滚', previous, previousTarget)
        }
      }
      const total = db.prepare('SELECT total_changes()').pluck()
      const start = total.get()
      const result = write()
      if (noop) {
        assert.equal(result.changed, false, label)
        assert.equal(total.get(), start, label)
        assert.deepEqual(versions(), before, label)
      } else {
        const after = versions()
        assert.notEqual(after[0], before[0], label)
        assert.equal(after[1] !== before[1], touched.includes(id), label)
        assert.equal(after[2] !== before[2], touched.includes(target), label)
      }
      check(label, state, other)
      if (restart) {
        const image = db.serialize()
        db.close()
        db = new Database(image)
        reloadWorker()
        check(label + ' 重开', state, other)
      }
      previous = state
      previousTarget = other
    }

    const initial = replayState('a b c d', '', '', false)
    step('建立快照', () => {
      uuid.mock.mockImplementationOnce(() => 'original')
      return update(tracks('a', 'b', 'c', 'd'), 'overwrite')
    }, initial)
    step('置顶', () => lists.musicsAdd(id, tracks('h'), 'top'), replayState('h a b c d', 'h', '', false))
    step('追加', () => lists.musicsAdd(id, tracks('t'), 'bottom'), replayState('h a b c d t', 'h t', '', false))
    step('批量置顶去重', () => lists.musicsAdd(id, [...tracks('z', 'h', 'e'), { ...track('z'), name: '另一发行' }], 'top'),
      replayState('z e h a b c d t', 'e h t z', '', false))
    step('移除', () => lists.musicsRemove(id, ['b']), replayState('z e h a c d t', 'e h t z', 'b', false))
    step('加回', () => lists.musicsAdd(id, tracks('b'), 'bottom'), replayState('z e h a c d t b', 'b e h t z', '', false))
    step('重复添加', () => lists.musicsAddWithResult(id, tracks('b', 'e', 'b'), 'top'), previous, previousTarget, [])
    step('原位换源', () => lists.musicReplace({ listId: id, oldId: 'c', musicInfo: replayTracks(['r'])[0], replaceDuplicate: false }),
      replayState('z e h a r d t b', 'b e h r t z', 'c', true))
    step('跨单移动', () => lists.musicsMove(id, target, tracks('d', 'e'), 'top'),
      replayState('z h a r t b', 'b h r t z', 'c d e', true),
      replayState('d e legacy a', 'd e', '', true, null, 1, null), [id, target])
    step('多选重排', () => lists.musicsPositionUpdate(id, 0, ['b', 'r']), replayState('b r z h a t', 'b h r t z', 'c d e', true))

    const saved = lists.getListDataForSync(true).userList.find(list => list.id === id)
    const backup = JSON.stringify({ type: 'playListPart_v2', data: saved })
    const intent = { ...key, addedIds: ['a'], removedIds: ['x'] }
    const replay = () => lists.musicsAddWithResult(id, tracks('a'), 'bottom', intent)
    step('只改远端手动意图', replay, replayState('b r z h a t', 'a b h r t z', 'c d e x', true))
    step('同一意图重放', replay, previous, previousTarget, [])
    const incoming = {
      listId: id,
      musicInfos: tracks('d', 'c', 'n', 'x'),
      sourceSyncState: replayState('d c n x', '', '', false, 'd c n x', 200),
      sourceMerge: { ids: [...initial.appliedIds], state: initial, mode: 'merge' },
    }
    step('远端快照重放', () => lists.applyRemoteSourceListUpdate(incoming, 'bottom', false),
      replayState('b r z h a t n', 'a b h r t z', 'c d e x', true, 'd c n x', 200))
    // v7 的单歌单恢复会重写目录，另一张歌单的版本也推进，但歌曲与快照不变。
    step('备份恢复', () => {
      const parsed = parseBackup(JSON.parse(backup), 'part')
      uuid.mock.mockImplementationOnce(() => 'restored')
      return lists.importListBackup({ lists: parsed.lists, part: { expectedName: info.name, position: 0 } })
    }, replayState('b r z h a t', 'b h r t z', 'c d e', true, 'a b c d', 100, 'restored'), previousTarget, [id, target])
    now = 300
    step('恢复后合并', () => update(tracks('n', 'd', 'c', 'x', 'w')),
      replayState('b r z h t n x w', 'b h r t z', 'c d e', true, 'n d c x w', 300, 'restored'))
    step('目标单首次合并', () => lists.updateSourceList({ ...key, listId: target, musicInfos: tracks('a', 'd', 'k'), mode: 'merge' }, 'bottom'),
      previous, replayState('d e legacy a k', 'd e legacy', '', true, 'a d k', 300, null), [target])
  })
}

const digest = value => crypto.createHash('md5').update(JSON.stringify(value)).digest('hex')

const reopenLibrary = () => {
  const image = db.serialize()
  db.close()
  db = new Database(image)
  reloadWorker()
}

const snapshotFixture = () => {
  const input = {
    name: '曲目', singer: 'artist', interval: null, source: 'kw', id: 'kw_7',
    meta: { songId: 7, albumId: '007', albumName: '', picUrl: null, qualitys: [{ type: '128k', size: null }], _qualitys: { '128k': { size: null } } },
  }
  const { id, name, singer, source, interval, meta } = input
  const canonical = { id, name, singer, source, interval, meta }
  const sourceSyncState = {
    source: 'kw', sourceListId: '42', updatedAt: 123, remoteIds: [id], appliedIds: [id],
    localAddedIds: [], localRemovedIds: [], preserveLocalOrder: false,
  }
  return { input, canonical, sourceSyncState }
}

const checkSnapshotViews = (expected, fullMD5, legacyMD5) => {
  const { withoutSourceSyncState } = require('@main/modules/sync/listEvent')
  const full = lists.getListDataForSync(true)
  const legacy = lists.getListDataForSync(false)
  const projected = withoutSourceSyncState(full)
  const expectedLegacy = { ...expected, userList: expected.userList.map(({ sourceSyncState, ...list }) => list) }
  for (const [actual, reference, md5] of [[full, expected, fullMD5], [legacy, expectedLegacy, legacyMD5], [projected, expectedLegacy, legacyMD5]]) {
    const bytes = JSON.stringify(actual)
    const expectedBytes = JSON.stringify(reference)
    assert.deepEqual(JSON.parse(bytes), JSON.parse(expectedBytes))
    assert.equal(bytes, expectedBytes)
    assert.equal(digest(actual), md5)
  }
  for (const data of [legacy, projected]) assert.ok(data.userList.every(list => !Object.hasOwn(list, 'sourceSyncState')))
  return full
}

test('Y0 方案 C：非规范写入的热读、淘汰后冷读与关库重开均使用 SQLite 冷读字节', () => {
  const { getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
  const { input, canonical, sourceSyncState } = snapshotFixture()
  const expected = { defaultList: [], loveList: [], userList: [{ ...info, list: [canonical], sourceSyncState }] }
  const check = () => checkSnapshotViews(expected, '43844e0c940753470970cb25b19c577b', '5b6739973f0120c944ee3992924937e5')
  lists.listDataOverwrite({ defaultList: [], loveList: [], userList: [{ ...info, list: [] }] })
  lists.musicOverwrite(info.id, [input], sourceSyncState)
  const revision = getLibraryRevision()
  const cached = lists.getListMusics(info.id)
  const hot = check()
  assert.equal(lists.getListMusics(info.id), cached)
  assert.equal(cached[0], input)
  assert.deepEqual(Object.keys(input), ['name', 'singer', 'interval', 'source', 'id', 'meta'])
  assert.equal(hot.userList[0].list[0].meta, input.meta)

  lists.trimMusicLists(null, null)
  assert.deepEqual(check(), hot)
  assert.equal(getLibraryRevision(), revision)
  reopenLibrary()
  assert.notEqual(getLibraryRevision(), revision)
  assert.deepEqual(check(), hot)
  lists.listDataOverwrite(hot, digest(hot))
  check()
})

test('Y0 内置歌单按冷读键序输出，目录补齐空字段时保留缓存原值', () => {
  const { input, canonical } = snapshotFixture()
  const local = { id: 'local', name: '本地' }
  lists.listDataOverwrite({ defaultList: [input], loveList: [{ ...input, id: '7' }], userList: [{ ...local, list: [] }] })
  const expected = {
    defaultList: [canonical], loveList: [{ ...canonical, id: '7' }],
    userList: [{ ...local, source: null, sourceListId: null, locationUpdateTime: null, list: [] }],
  }
  const check = () => checkSnapshotViews(expected, digest(expected), digest(expected))
  check()
  assert.deepEqual(lists.getAllUserList(), [local])
  assert.equal(lists.getListMusics('default')[0], input)
  lists.trimMusicLists(null, null)
  check()
  reopenLibrary()
  check()

  // 与 SQLite 的 TEXT 绑定保持一致，数字 ID 不与同名字符串冲突。
  lists.musicOverwrite('default', [{ ...input, id: 7 }])
  const data = lists.getListDataForSync(true)
  assert.equal(data.defaultList[0].id, '7.0')
  assert.equal(data.loveList[0].id, '7')
})

test('Y0 快照保留同 ID 的不同内容、嵌套元数据和目录调整，过期摘要不能覆盖真实编辑', () => {
  const { LIST_SYNC_CHANGED } = require('@common/constants_sync')
  const { canonical, sourceSyncState } = snapshotFixture()
  const local = { id: 'other', name: '本地', source: null, sourceListId: null, locationUpdateTime: null }
  const other = {
    ...canonical, name: '另一个版本',
    meta: { songId: '7', albumName: '', albumId: 7, picUrl: undefined, qualitys: [], _qualitys: {}, nested: { id: 7, ids: ['7', null, 7], absent: undefined } },
  }
  const source = { ...info, list: [canonical], sourceSyncState }
  const before = { defaultList: [canonical], loveList: [], userList: [source, { ...local, list: [other] }] }
  lists.listDataOverwrite(structuredClone({ ...before, userList: [source, { ...local, list: [] }] }))
  lists.musicsAdd(local.id, [other], 'bottom')
  checkSnapshotViews(before, '7eea7ec233ea9ac4e2dd3b7921a0260f', 'f6f6680142bd47d32a8ee67305eba31b')
  lists.updateUserListsPosition(0, [local.id], 567)
  assert.throws(() => lists.listDataOverwrite(before, digest(before)), { message: LIST_SYNC_CHANGED })
  const moved = { ...before, userList: [{ ...local, locationUpdateTime: 567, list: [other] }, source] }
  const checkMoved = () => checkSnapshotViews(moved, 'ebe4103f6fec55c5a1263454f4831d5b', 'a33f176377920400ed6c7bf3c7cf881e')
  checkMoved()
  assert.equal(lists.getListMusics(local.id)[0], other)
  assert.ok(Object.hasOwn(other.meta.nested, 'absent'))
  lists.trimMusicLists(null, null)
  checkMoved()
  reopenLibrary()
  const full = checkMoved()
  assert.ok(!Object.hasOwn(full.userList[0].list[0].meta.nested, 'absent'))
  lists.musicsUpdate([{ id: local.id, musicInfo: { ...other, name: '同 ID 改名' } }])
  assert.throws(() => lists.listDataOverwrite(before, digest(moved)), { message: LIST_SYNC_CHANGED })
  reopenLibrary()
  assert.equal(lists.getListMusics(local.id)[0].name, '同 ID 改名')
})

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
const snapshotsModule = '@main/modules/sync/server/modules/list/snapshotDataManage'
stubModule(snapshotsModule, { ...require(snapshotsModule), SnapshotDataManage: TestSnapshots })
const { ListManage } = require('@main/modules/sync/server/modules/list/manage')

const setupListEvent = () => {
  const { Event } = require('@main/event/ListEvent')
  global.lx = { worker: { dbService: { ...lists } }, event_list: new Event(), appSetting: { 'list.addMusicLocationType': 'bottom' } }
}

test('Y2 客户端两种摘要均取自本机 Worker，只有旧接口需要完整歌曲', async t => {
  const { LIST_SYNC_CHANGED } = require('@common/constants_sync')
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const service = global.lx.worker.dbService
  lists.createUserLists(0, [info])
  update(tracks('a', 'b'))
  const full = digest(lists.getListDataForSync(true))
  const legacy = digest(lists.getListDataForSync(false))
  assert.notEqual(full, legacy)
  assert.equal(lists.getListDataMD5(true), full)
  assert.equal(lists.getListDataMD5(false), legacy)
  const reads = t.mock.method(service, 'getListDataForSync')
  const orders = t.mock.method(service, 'getVersionedSourceListOrders')
  const md5 = t.mock.method(service, 'getListDataMD5')
  assert.equal(await client.list_sync_get_md5({}), legacy)
  assert.equal(await client.list_sync_get_md5({}, true), full)
  assert.deepEqual(md5.mock.calls.map(call => call.arguments), [[false], [true]])
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(orders.mock.callCount(), 0)
  lists.musicsRemove(info.id, ['b'])
  assert.notEqual(await client.list_sync_get_md5({}, true), full)
  assert.throws(() => lists.listDataOverwrite(lists.getListDataForSync(true), full), { message: LIST_SYNC_CHANGED })
  delete service.getListDataMD5
  for (const include of [false, true]) assert.equal(await client.list_sync_get_md5({}, include), lists.getListDataMD5(include))
  assert.deepEqual(reads.mock.calls.map(call => call.arguments), [[false], [true]])
})

test('Y2 来源顺序仅查本版已选来源，去重并跳过普通歌单、删除项和内置列表', t => {
  const { getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  const local = { id: 'local', name: '普通', locationUpdateTime: null }
  lists.createUserLists(0, [info, local, { ...info, id: 'deleted' }])
  lists.removeUserLists(['deleted'])
  update(tracks('a', 'b', 'c'))
  lists.musicsPositionUpdate(info.id, 0, ['c'])
  lists.trimMusicLists(null, null)
  const revision = getLibraryRevision()
  const songs = t.mock.method(helper, 'queryMusicInfoByListId')
  const states = t.mock.method(helper, 'querySourceListSyncState')
  const ids = [info.id, 'local', info.id, 'deleted', 'default', 'love', legacyInfo.id]
  assert.deepEqual(lists.getVersionedSourceListOrders(revision, ids), { revision, orders: [
    { listId: info.id, source: 'kw', sourceListId: '42', ids: ['c', 'a', 'b'], preserveLocalOrder: true },
    { listId: legacyInfo.id, source: 'kw', sourceListId: '42', ids: ['legacy', 'a'], preserveLocalOrder: false },
  ] })
  assert.deepEqual(states.mock.calls.map(call => call.arguments[0]), [info.id, legacyInfo.id])
  assert.equal(songs.mock.callCount(), 0)
  assert.deepEqual(lists.getVersionedSourceListOrders(revision, ['deleted', 'local']), { revision, orders: [] })
  db.prepare('DELETE FROM my_list_music_info_order WHERE listId = ? AND musicInfoId = ?').run(info.id, 'b')
  assert.equal(lists.getVersionedSourceListOrders(revision, ids), null)
  assert.equal(states.mock.callCount(), 2)
  const next = getLibraryRevision()
  assert.deepEqual(lists.getVersionedSourceListOrders(next, [info.id]).orders[0].ids, ['b', 'c', 'a'])
  assert.equal(songs.mock.callCount(), 0)
  const query = helper.querySourceListSyncState
  t.mock.method(helper, 'querySourceListSyncState', listId => {
    db.prepare('UPDATE my_list SET name = ? WHERE id = ?').run('补查中提交', listId)
    return query(listId)
  }, { times: 1 })
  assert.equal(lists.getVersionedSourceListOrders(next, [info.id]), null)
  assert.notEqual(getLibraryRevision(), next)
})

test('L2 首次重复添加保留歌曲字段顺序、同步字节和条件写入基线', t => {
  const { getLibraryRevision, getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
  const { id } = info
  lists.createUserLists(-1, [info])
  // 入库对象以 name 开头，重新从歌曲表读取则以 id 开头。
  lists.musicOverwrite(id, [{ name: 'a', ...track('a') }], replayState('a', '', '', false, 'a'))
  const cached = lists.getListMusics(id)
  const before = structuredClone(lists.getListDataForSync(true))
  const expected = digest(before)
  const revisions = () => [getLibraryRevision(), getPlaylistRevision(id)]
  const version = revisions()
  const changes = db.prepare('SELECT total_changes()').pluck()
  const writes = changes.get()
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  const directory = t.mock.method(helper, 'queryAllUserList')
  const songs = t.mock.method(helper, 'queryMusicInfoByListId')
  assert.equal(lists.musicsAddWithResult(id, tracks('a'), 'top').changed, false)
  assert.equal(lists.musicsRemoveWithResult(id, ['missing']).changed, false)
  assert.equal(changes.get(), writes)
  assert.deepEqual(revisions(), version)
  assert.equal(JSON.stringify(lists.getListDataForSync(true)), JSON.stringify(before))
  assert.equal(lists.getListMusics(id), cached)
  assert.equal(directory.mock.callCount(), 0)
  assert.equal(songs.mock.callCount(), 0)
  lists.listDataOverwrite(before, expected)
  assert.equal(digest(lists.getListDataForSync(true)), expected)
})

const captureListActions = t => {
  setupListEvent()
  const { registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
  const actions = []
  const unregister = registerListActionEvent(action => actions.push(JSON.parse(JSON.stringify(action))))
  t.after(() => {
    unregister()
    delete global.lx
  })
  return { actions, handleRemoteListAction }
}

const assertConfirmedSnapshot = async expected => {
  const manager = new ListManage({})
  const { data, key } = await manager.createSnapshotWithData()
  assert.equal(JSON.stringify(data), JSON.stringify(expected))
  assert.equal(key, digest(expected))
  assert.equal(await manager.confirmDeviceSnapshot({
    keyInfo: { clientId: 'peer' }, feature: { list: { sourceListSync: true } },
    remoteQueueList: { list_sync_get_md5: async() => digest(expected) },
  }, key), true)
  assert.equal(await manager.getDeviceCurrentSnapshotKey('peer'), key)
}

test('覆盖恢复同来源歌单与对端等值 list_update 都补齐相邻普通歌单的空来源，摘要可确认', async t => {
  const { actions, handleRemoteListAction } = captureListActions(t)
  const local = { id: 'local', name: '本地歌单', locationUpdateTime: null }
  lists.createUserLists(-1, [local])
  lists.createUserLists(lists.getAllUserList().length, [info])
  update(tracks('old'))
  const before = structuredClone(lists.getListDataForSync(true))
  // 方案 C 仅在同步输出补齐空来源，仍用缺省字段的原目录验证对端回读。
  assert.deepEqual(lists.getAllUserList().at(-2), local)
  assert.deepEqual(before.userList.at(-2), { ...local, source: null, sourceListId: null, list: [] })
  await global.lx.event_list.list_backup_import({
    lists: [{ ...info, list: tracks('restored') }],
    part: { expectedName: info.name, position: 0 },
  })
  const restored = structuredClone(lists.getListDataForSync(true))
  assert.deepEqual(actions.map(item => item.action), ['list_update', 'list_music_overwrite'])
  assert.deepEqual(actions[0].data, [info])
  assert.equal(restored.userList.at(-2).source, null)
  assert.equal(restored.userList.at(-2).sourceListId, null)
  assert.deepEqual(lists.getAllUserList().at(-2), { ...local, source: null, sourceListId: null })

  before.userList.splice(-2, 1, { ...local, list: [] })
  lists.listDataOverwrite(before)
  for (const action of actions) await handleRemoteListAction(action)
  assert.deepEqual(lists.getAllUserList().at(-2), { ...local, source: null, sourceListId: null })
  await assertConfirmedSnapshot(restored)
})

test('追加来源歌单后已提交其他编辑，后续来源重置不补写普通歌单的缺省字段', () => {
  const local = { id: 'local', name: '本地歌单', locationUpdateTime: null }
  lists.createUserLists(-1, [local])
  lists.createUserLists(lists.getAllUserList().length, [info])
  lists.musicsAdd(local.id, tracks('added'), 'bottom')
  lists.musicOverwrite(info.id, tracks('a'), replayState('a', '', '', false, 'a'))
  assert.deepEqual(lists.getAllUserList().at(-2), local)
  assert.deepEqual(lists.getListDataForSync(true).userList.at(-2), { ...local, source: null, sourceListId: null, list: tracks('added') })
})

for (const mode of ['单歌单', '批量', '来源歌单']) {
  test('连续两次导入新歌单（' + mode + '）保留原歌曲数组和 name 开头的键序，与对端重放摘要一致', async t => {
    const { actions, handleRemoteListAction } = captureListActions(t)
    const part = mode !== '批量'
    const linked = mode === '来源歌单'
    const original = { name: 'a', ...track('a') }
    lists.createUserLists(-1, [{ id: 'local', name: '本地歌单', locationUpdateTime: null }])
    lists.musicOverwrite(legacyInfo.id, [original])
    const cached = lists.getListMusics(legacyInfo.id)
    const before = structuredClone(lists.getListDataForSync(true))
    for (const id of ['new-1', 'new-2']) {
      const source = linked ? { source: 'kw', sourceListId: id } : {}
      await global.lx.event_list.list_backup_import({
        lists: [{ id, name: id, ...source, locationUpdateTime: null, list: tracks(id) }],
        part: part ? { expectedName: null, position: -1 } : undefined,
      })
    }
    assert.equal(lists.getListMusics(legacyInfo.id), cached)
    const restored = structuredClone(lists.getListDataForSync(true))
    // 方案 C 保留热缓存的键序，快照始终按冷读键序生成。
    assert.equal(JSON.stringify(cached), JSON.stringify([original]))
    assert.equal(JSON.stringify(restored.userList[0].list), JSON.stringify(tracks('a')))
    assert.deepEqual(restored.userList.slice(1).map(item => item.id), ['local', 'new-1', 'new-2'])
    assert.equal(restored.userList[1].source, null)
    assert.equal(restored.userList[1].sourceListId, null)
    for (const item of restored.userList.slice(2)) {
      assert.equal(item.source, linked ? 'kw' : null)
      assert.equal(item.sourceListId, linked ? item.id : null)
    }
    assert.deepEqual(actions.map(item => item.action), part
      ? ['list_create', 'list_music_overwrite', 'list_create', 'list_music_overwrite']
      : ['list_music_overwrite', 'list_music_overwrite'])

    lists.listDataOverwrite(before)
    for (const action of actions) await handleRemoteListAction(action)
    await assertConfirmedSnapshot(restored)
  })
}

test('连续导入不掩盖写前的歌曲字段变化和导入事务内的排序变化', () => {
  lists.createUserLists(-1, [info])
  lists.musicOverwrite(info.id, tracks('a', 'b'))
  lists.musicOverwrite(legacyInfo.id, tracks('x', 'y'))
  const add = id => lists.importListBackup({ lists: [{ id, name: id, locationUpdateTime: null, list: [] }] })
  add('first')
  db.prepare('UPDATE my_list_music_info SET name=? WHERE listId=? AND id=?').run('外部改名', info.id, 'a')
  db.exec(`CREATE TEMP TRIGGER reorder_on_import AFTER INSERT ON my_list WHEN NEW.id='second'
    BEGIN UPDATE my_list_music_info_order SET "order"=-1 WHERE listId='legacy-playlist' AND musicInfoId='y'; END`)
  add('second')
  assert.equal(lists.getListMusics(info.id)[0].name, '外部改名')
  assert.deepEqual(trackIds(lists.getListMusics(legacyInfo.id)), ['y', 'x'])
})

test('L2 来源歌单原位换源与对端移除再添加保留未编辑歌曲的字段顺序，摘要可确认', async t => {
  const { actions, handleRemoteListAction } = captureListActions(t)
  const first = { name: 'a', ...track('a') }
  lists.createUserLists(-1, [info])
  lists.musicOverwrite(info.id, [first, track('b')], replayState('a b', '', '', false, 'a b'))
  const before = structuredClone(lists.getListDataForSync(true))
  await global.lx.event_list.list_music_replace({ listId: info.id, oldId: 'b', musicInfo: track('c'), replaceDuplicate: false })
  const local = structuredClone(lists.getListDataForSync(true))
  // 方案 C 下换源仍保留未编辑歌曲的原键序，只有快照统一键序。
  assert.equal(JSON.stringify(lists.getListMusics(info.id)), JSON.stringify([first, track('c')]))
  assert.equal(JSON.stringify(local.userList.at(-1).list), JSON.stringify(tracks('a', 'c')))
  assert.deepEqual(actions.map(item => item.action), ['list_music_remove', 'list_music_add', 'list_music_update_position'])

  lists.listDataOverwrite(before)
  // 换的是末曲，移除再添加后就应与本端一致，无需等待定位事件。
  await handleRemoteListAction(actions[0])
  await handleRemoteListAction(actions[1])
  await assertConfirmedSnapshot(local)
})

const checkIncrementalSnapshots = async(t, nameFirst) => {
  const { actions, handleRemoteListAction } = captureListActions(t)
  lists.createUserLists(-1, [info])
  lists.musicOverwrite(info.id, tracks('a'), replayState('a', '', '', false, 'a'))
  const before = structuredClone(lists.getListDataForSync(true))
  const cached = lists.getListMusics(info.id)
  const original = cached[0]
  const added = nameFirst ? ['b', 'c'].map(id => ({ name: id, ...track(id) })) : tracks('b', 'c')
  for (const music of added) await global.lx.event_list.list_music_add(info.id, [structuredClone(music)], 'bottom')
  assert.deepEqual(actions.map(item => item.action), ['list_music_add', 'list_music_add'])
  // v0.0.12 将收到的歌曲原样追加到缓存，来源状态按两次手动添加计算。
  const legacy = structuredClone(before)
  const target = legacy.userList.at(-1)
  for (const action of actions) target.list.push(...action.data.musicInfos)
  assert.equal(JSON.stringify(target.list), JSON.stringify([track('a'), ...added]))
  target.sourceSyncState = replayState('a b c', 'b c', '', false, 'a')
  const expected = structuredClone(legacy)
  if (nameFirst) {
    expected.userList.at(-1).list = tracks('a', 'b', 'c')
    assert.notEqual(digest(expected), digest(legacy))
  }
  await assertConfirmedSnapshot(expected)
  assert.equal(lists.getListMusics(info.id), cached)
  assert.equal(cached[0], original)
  assert.equal(JSON.stringify(cached), JSON.stringify(target.list))

  lists.listDataOverwrite(before)
  for (const action of actions) await handleRemoteListAction(action)
  await assertConfirmedSnapshot(expected)
}

test('L2 来源歌单连续追加标准键序歌曲，与 v0.0.12 双向增量同步的摘要一致', t => checkIncrementalSnapshots(t, false))
test('L2 方案 C：连续追加以 name 开头的歌曲，双向重放均按冷读键序确认快照', t => checkIncrementalSnapshots(t, true))

test('L2 释放来源编辑缓存后重复追加保留歌曲缓存，原摘要仍能用于条件覆盖', () => {
  const { getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
  lists.createUserLists(-1, [info])
  lists.musicOverwrite(info.id, [{ name: 'a', ...track('a') }], replayState('a', '', '', false, 'a'))
  const cached = lists.getListMusics(info.id)
  lists.musicsAdd(info.id, tracks('b'), 'bottom')
  const current = structuredClone(lists.getListDataForSync(true))
  const expected = digest(current)
  const revision = getLibraryRevision()
  lists.trimSourceListEdits()
  const changes = db.prepare('SELECT total_changes()').pluck()
  const writes = changes.get()
  assert.equal(lists.musicsAddWithResult(info.id, tracks('b'), 'bottom').changed, false)
  assert.equal(changes.get(), writes)
  assert.equal(lists.getListMusics(info.id), cached)
  assert.equal(getLibraryRevision(), revision)
  assert.equal(digest(lists.getListDataForSync(true)), expected)
  lists.listDataOverwrite(current, expected)
  assert.equal(digest(lists.getListDataForSync(true)), expected)
})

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

function loadSync(manager) {
  stubModule('@main/modules/sync/server/user', {
    getUserSpace: () => ({ listManage: manager }),
    getUserConfig: () => ({ 'list.addMusicLocationType': 'bottom' }),
  })
  stubModule('@main/modules/winMain', {})
  const module = require.resolve('@main/modules/sync/server/modules/list/sync/sync')
  delete require.cache[module]
  return require(module).sync
}

for (const delivered of [1, 2]) {
  test('普通歌单换源到已有歌曲，收到第 ' + delivered + ' 条后断线重连仍保留目标曲', async t => {
    setupListEvent()
    t.after(() => { delete global.lx })
    const { registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
    const manager = new ListManage({})
    const sync = loadSync(manager)
    const capture = () => structuredClone(lists.getListDataForSync(true))
    lists.listDataOverwrite({ defaultList: [], loveList: [], userList: [
      { id: 'local', name: 'local', locationUpdateTime: null, list: tracks('A', 'B', 'C') },
    ] })
    const common = capture()
    await manager.updateDeviceSnapshotKey('peer', await manager.createSnapshot())
    const actions = []
    registerListActionEvent(action => actions.push(structuredClone(action)))
    const musicInfo = { ...track('C'), name: '新版本' }
    await global.lx.event_list.list_music_replace({ listId: 'local', oldId: 'A', musicInfo, replaceDuplicate: true })
    const server = capture()
    lists.listDataOverwrite(common)
    for (const action of actions.slice(0, delivered)) await handleRemoteListAction(action)
    let remote = capture()
    lists.listDataOverwrite(server)
    await sync({
      keyInfo: { clientId: 'peer' }, userInfo: { name: 'default' }, feature: { list: { sourceListSync: true } },
      moduleReadys: { list: false }, onClose() {}, broadcast() {}, close() { assert.fail('重连失败') },
      remoteQueueList: {
        async list_sync_get_md5() { return digest(remote) },
        async list_sync_get_list_data() { return structuredClone(remote) },
        async list_sync_set_list_data(data, expected) {
          assert.equal(expected, digest(remote))
          remote = structuredClone(data)
        },
        async list_sync_finished() {},
      },
    })
    assert.deepEqual([trackIds(lists.getListMusics('local')), trackIds(remote.userList[0].list)], [['C', 'B'], ['C', 'B']])
    assert.deepEqual(remote.userList[0].list[0], musicInfo)
    assert.equal(await manager.getDeviceCurrentSnapshotKey('peer'), digest(capture()))
  })
}

test('实际重连处理器在对端并发编辑时重新合并，不提前确认旧结果', async () => {
  setupListEvent()
  const { accountSourceListEdits, buildUserListInfoFull } = require('@common/utils/listSync')
  const capture = () => structuredClone(lists.getListDataForSync(true))
  const manager = new ListManage({})
  const sync = loadSync(manager)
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

test('默认缓存下反复快照不会轮流淘汰 11 个用户歌单，未缓存的歌单仍参与条件写入校验', async t => {
  assert.equal(lists.DEFAULT_DB_LIST_CACHE_LIMIT, 12)
  const userList = Array.from({ length: 11 }, (_, i) => ({ ...legacyInfo, id: 'sync-' + i, source: null, sourceListId: null, list: tracks('track-' + i) }))
  const before = { defaultList: tracks('default'), loveList: tracks('love'), userList }
  lists.listDataOverwrite(structuredClone(before))
  setupListEvent()
  t.after(() => { delete global.lx })
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  const read = t.mock.method(helper, 'queryMusicInfoByListId')
  const manager = new ListManage({})
  const original = await manager.createSnapshot()
  assert.equal(original, digest(before))
  read.mock.resetCalls()
  for (let i = 0; i < 3; i++) assert.equal(await manager.createSnapshot(), original)
  assert.ok(read.mock.callCount() <= 3, '三次快照读取歌曲表 ' + read.mock.callCount() + ' 次')
  assert.equal(lists.getMusicListCacheSize(), 12)
  assert.deepEqual(lists.getListDataForSync(false), before)
  lists.musicsAdd('sync-0', tracks('concurrent'), 'bottom')
  const current = await manager.createSnapshot()
  assert.notEqual(current, original)
  assert.throws(() => lists.listDataOverwrite(before, original), /list changed during sync/)
  assert.deepEqual(trackIds(lists.getListMusics('sync-0')), ['track-0', 'concurrent'])
  assert.equal(await manager.createSnapshot(), current)
})

test('移动歌单只生成一个时间戳，跨端、渲染通知及重启后保持相同顺序和时间', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
  const { registerRendererEvents } = require('@main/modules/commonRenderers/list/winRendererEvent')
  lists.createUserLists(-1, [info, { ...info, id: 'third' }])
  const before = structuredClone(lists.getListDataForSync(true))
  const actions = []
  const renderer = []
  registerListActionEvent(action => actions.push(structuredClone(action)))
  registerRendererEvents((name, data) => renderer.push(data))
  const now = t.mock.method(Date, 'now', () => 1200)
  await global.lx.event_list.list_update_position(0, [info.id, 'third'])
  const after = structuredClone(lists.getListDataForSync(true))
  assert.deepEqual(after.userList.map(item => [item.id, item.locationUpdateTime]), [[info.id, 1200], ['third', 1200], [legacyInfo.id, null]])
  assert.equal(actions[0].data.locationUpdateTime, 1200)
  assert.deepEqual(renderer[0], actions[0].data)
  now.mock.mockImplementation(() => 2300)
  lists.listDataOverwrite(before)
  await handleRemoteListAction(actions[0])
  assert.deepEqual(renderer[1], renderer[0])
  assert.equal(actions.length, 1)
  reloadWorker()
  assert.deepEqual(lists.getListDataForSync(true), after)
  assert.equal(digest(lists.getListDataForSync(true)), digest(after))
})

test('旧版无时间戳的移动仍可处理，拒绝无效时间戳且不污染缓存', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { handleRemoteListAction } = require('@main/modules/sync/listEvent')
  lists.createUserLists(-1, [info])
  t.mock.method(Date, 'now', () => 5500)
  const action = { action: 'list_update_position', data: { ids: [info.id], position: 0 } }
  const resolved = await handleRemoteListAction(action)
  assert.equal(resolved.data.locationUpdateTime, 5500)
  const after = lists.getAllUserList()
  assert.equal(after[0].locationUpdateTime, 5500)
  for (const time of [-1, NaN, 'invalid']) {
    await assert.rejects(handleRemoteListAction({ ...action, data: { ...action.data, position: 1, locationUpdateTime: time } }), /locationUpdateTime/)
  }
  assert.deepEqual(lists.getAllUserList(), after)
  db.exec("CREATE TRIGGER reject_move BEFORE UPDATE OF locationUpdateTime ON my_list BEGIN SELECT RAISE(ABORT, 'move failed'); END")
  await assert.rejects(global.lx.event_list.list_update_position(1, [info.id], false, 6000), /move failed/)
  assert.deepEqual(lists.getAllUserList(), after)
  reloadWorker()
  assert.deepEqual(lists.getAllUserList(), after)
})

test('新版只发移动操作，与单个旧端采用相同的移动时间，迟到回执不覆盖本地移动', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { sendListSyncAction } = require('@main/modules/sync/listEvent')
  const action = { action: 'list_update_position', data: { ids: [legacyInfo.id], position: 0, locationUpdateTime: 1000 } }
  lists.updateUserListsPosition(0, action.data.ids, 1000)
  const sent = []
  let time = 1000
  let peerName = legacyInfo.name
  const socket = {
    feature: { list: {} },
    moduleReadys: { list: true },
    broadcast() {},
    remoteQueueList: {
      async onListSyncAction(action) { sent.push(action); return time },
      async list_sync_get_list_data() { return { userList: [{ ...legacyInfo, name: peerName, locationUpdateTime: 1200, list: [] }] } },
    },
  }
  await sendListSyncAction(socket, action)
  assert.deepEqual(sent.splice(0), [action])
  time = undefined
  await sendListSyncAction(socket, action)
  assert.deepEqual(sent.splice(0), [action])
  assert.equal(lists.getAllUserList()[0].locationUpdateTime, 1200)
  peerName = '对端修改'
  await sendListSyncAction(socket, action)
  assert.deepEqual(sent.splice(0), [action])
  peerName = legacyInfo.name
  lists.updateUserListsPosition(0, action.data.ids, 2000)
  await sendListSyncAction(socket, action)
  assert.deepEqual(sent, [action])
  assert.equal(lists.getAllUserList()[0].locationUpdateTime, 2000)
})

test('新客户端移动等待旧服务端回执时，对端改名和取消收藏不能被本地旧信息覆盖', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { sendListSyncAction, handleRemoteListAction } = require('@main/modules/sync/listEvent')
  lists.createUserLists(-1, [info])
  const move = { action: 'list_update_position', data: { ids: [info.id], position: 0, locationUpdateTime: 1200 } }
  await global.lx.event_list.list_update_position(0, [info.id], false, 1200)
  const applied = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const sent = []
  let remote = lists.getAllUserList()[0]
  const socket = {
    isReady: true,
    sourceListSync: false,
    moduleReadys: { list: true },
    remote: {
      // v0.0.10 可能已把新名计入设备基线，此时主动合并会把本地旧名当作再次改名。
      async onFeatureChanged() { remote = lists.getAllUserList()[0] },
    },
    close(code) { sent.push(code) },
    remoteQueueList: {
      async onListSyncAction(action) {
        sent.push(action)
        if (action.action === 'list_update_position') {
          remote.locationUpdateTime = 2300
          applied.resolve()
          await reply.promise
        } else if (action.action === 'list_update') remote = action.data[0]
      },
    },
  }
  const pending = sendListSyncAction(socket, move)
  await applied.promise
  const renamed = { ...remote, name: '服务端新名', source: null, sourceListId: null }
  remote = renamed
  reply.resolve()
  await pending
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(remote, renamed)
  assert.deepEqual(sent, [move])
  await handleRemoteListAction({ action: 'list_update', data: [renamed] }, true)
  assert.deepEqual(lists.getAllUserList()[0], renamed)
})

test('旧服务端先改名再处理移动，迟到的空时间不抹掉本次本地移动时间', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const socket = { moduleReadys: { list: true }, sourceListSync: false }
  const original = lists.getAllUserList()[0]
  await global.lx.event_list.list_update_position(0, [original.id], false, 1200)
  await client.onListSyncAction(socket, { action: 'list_update', data: [{ ...original, name: '新名' }] })
  assert.deepEqual(lists.getAllUserList()[0], { ...original, name: '新名', locationUpdateTime: 1200 })
})

test('旧客户端先移动时已采纳其时间，服务端不回写可能过期的元数据', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { updateLegacyListPosition } = require('@main/modules/sync/listEvent')
  const moved = { ids: [legacyInfo.id], position: 0, locationUpdateTime: 1200 }
  const before = lists.getAllUserList()[0]
  const renamed = { ...before, name: '服务端新名' }
  lists.updateUserLists([renamed])
  lists.updateUserListsPosition(0, moved.ids, moved.locationUpdateTime)
  const peer = [{ ...before, locationUpdateTime: 1200 }]
  const sent = []
  let current = renamed
  const socket = {
    feature: { list: {} },
    moduleReadys: { list: true },
    remoteQueueList: {
      async list_sync_get_list_data() { return { userList: [current] } },
      async onListSyncAction(action) { sent.push(action) },
    },
  }
  await updateLegacyListPosition(socket, moved, peer)
  assert.deepEqual(sent, [])
  assert.deepEqual(lists.getAllUserList()[0], { ...renamed, locationUpdateTime: 1200 })
  current = { ...renamed, name: '旧客户端再次改名' }
  await updateLegacyListPosition(socket, moved, peer)
  assert.deepEqual(sent, [])
})

test('旧服务端发起不带时间的移动，新客户端不回写未经核对的名称和来源', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  lists.createUserLists(-1, [info])
  const original = lists.getAllUserList()[1]
  const sent = []
  const socket = {
    isReady: true,
    sourceListSync: false,
    moduleReadys: { list: true },
    remoteQueueList: { async onListSyncAction(action) { sent.push(action) } },
  }
  t.mock.method(Date, 'now', () => 3400)
  const time = await client.onListSyncAction(socket, { action: 'list_update_position', data: { ids: [info.id], position: 0 } })
  assert.equal(time, 3400)
  assert.deepEqual(lists.getAllUserList()[0], { ...original, locationUpdateTime: 3400 })
  assert.deepEqual(sent, [])
})

test('支持条件合并的旧服务端双向移动时取回实际位置时间，不回写旧名称', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const { sendListSyncAction } = require('@main/modules/sync/listEvent')
  lists.createUserLists(-1, [info])
  const original = lists.getAllUserList()[1]
  for (const fromServer of [false, true]) {
    const done = Promise.withResolvers()
    const name = '对端改名-' + fromServer
    const position = fromServer ? 1 : 0
    const sent = []
    const socket = {
      isReady: true,
      sourceListSync: true,
      moduleReadys: { list: true },
      remoteQueueList: { async onListSyncAction(action) { sent.push(action) } },
      remote: {
        async onFeatureChanged(features) {
          const data = structuredClone(await client.list_sync_get_list_data(socket))
          const expected = digest(data)
          Object.assign(data.userList[position], { name, locationUpdateTime: 4500 })
          await client.list_sync_set_list_data(socket, data, expected)
          await client.list_sync_finished(socket)
          done.resolve(features)
        },
      },
      close(code) { done.reject(new Error('意外断开 ' + code)) },
      onClose() { assert.fail('已有连接不能重复注册关闭事件') },
    }
    const move = { action: 'list_update_position', data: { ids: [info.id], position } }
    if (fromServer) await client.onListSyncAction(socket, move)
    else {
      move.data.locationUpdateTime = 1200
      await global.lx.event_list.list_update_position(position, move.data.ids, false, 1200)
      await sendListSyncAction(socket, move)
    }
    assert.deepEqual(sent, fromServer ? [] : [move])
    assert.deepEqual(await done.promise, { list: { skipSnapshot: false, sourceListSync: true } })
    assert.deepEqual(lists.getAllUserList()[position], { ...original, name, locationUpdateTime: 4500 })
  }
})

test('旧服务端校时期间继续移动，前次合并结束后仍按顺序交付位置操作', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const { sendListSyncAction } = require('@main/modules/sync/listEvent')
  lists.createUserLists(-1, [info])
  const done = Promise.withResolvers()
  const positions = []
  let refreshes = 0
  const move = async position => {
    const ids = [info.id]
    await global.lx.event_list.list_update_position(position, ids, false, 1200 + position)
    await sendListSyncAction(socket, { action: 'list_update_position', data: { position, ids, locationUpdateTime: 1200 + position } })
  }
  const socket = {
    isReady: true,
    sourceListSync: true,
    moduleReadys: { list: true },
    remoteQueueList: { async onListSyncAction(action) { positions.push(action.data.position) } },
    remote: {
      async onFeatureChanged() {
        if (++refreshes === 1) await move(1)
        await client.list_sync_get_list_data(socket)
        await client.list_sync_finished(socket)
        if (refreshes === 2) done.resolve()
      },
    },
    close(code) { done.reject(new Error('意外断开 ' + code)) },
  }
  await move(0)
  await done.promise
  assert.deepEqual(positions, [0, 1])
})

test('旧服务端校时缺少条件写入版本时保留并发编辑，未完成合并则重新对账', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const closed = Promise.withResolvers()
  const socket = {
    isReady: true,
    sourceListSync: true,
    moduleReadys: { list: true },
    remote: {
      async onFeatureChanged() {
        const data = structuredClone(await client.list_sync_get_list_data(socket))
        await global.lx.event_list.list_update([{ ...lists.getAllUserList()[0], name: '读取后编辑' }])
        await assert.rejects(client.list_sync_set_list_data(socket, data), /list changed during sync/)
        // 旧服务端在合并失败时也返回成功，但不会调用 list_sync_finished。
      },
    },
    close: closed.resolve,
  }
  await client.onListSyncAction(socket, { action: 'list_update_position', data: { ids: [legacyInfo.id], position: 0 } })
  assert.equal(await closed.promise, 4101)
  assert.equal(socket.moduleReadys.list, false)
  assert.equal(lists.getAllUserList()[0].name, '读取后编辑')
})

test('实时同步快照写入失败时停止就绪连接，未启用该模块的设备不受影响', async t => {
  const { EventEmitter } = require('node:events')
  const userModule = require.resolve('@main/modules/sync/server/user')
  const original = require.cache[userModule]
  const previous = global.lx
  const closed = []
  const client = ready => ({ moduleReadys: { list: ready }, feature: { list: {} }, close: code => closed.push([ready, code]) })
  const ensureSnapshot = t.mock.fn(async() => { throw new Error('disk full') })
  require.cache[userModule] = { loaded: true, exports: { getUserSpace: () => ({
    listManage: { ensureSnapshot },
  }) } }
  const local = require('@main/modules/sync/server/modules/list/sync/localEvent')
  global.lx = { event_list: new EventEmitter() }
  t.after(() => {
    local.unregisterEvent()
    global.lx = previous
    if (original) require.cache[userModule] = original
    else delete require.cache[userModule]
  })
  t.mock.method(console, 'log', () => {})
  local.registerEvent({ clients: new Set([client(true), client(false), client(true)]) })
  global.lx.event_list.emit('list_update_position', 0, ['list'], false, 123)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ensureSnapshot.mock.callCount(), 1)
  assert.deepEqual(closed, [[true, 4100], [true, 4100]])
})

test('旧端省略来源字段的改名能落库，发往旧端时两个 SQL 参数均存在', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { handleRemoteListAction, sendListSyncAction } = require('@main/modules/sync/listEvent')
  const data = { id: 'local', name: 'before', locationUpdateTime: null }
  lists.createUserLists(-1, [data])
  const message = { action: 'list_update', data: [{ ...data, name: 'after' }] }
  await handleRemoteListAction(message)
  assert.equal(lists.getAllUserList().find(i => i.id === data.id).name, 'after')
  const sent = []
  await sendListSyncAction({ remoteQueueList: { async onListSyncAction(action) { sent.push(JSON.parse(JSON.stringify(action))) } } }, message)
  assert.deepEqual(sent[0].data, [{ ...message.data[0], source: null, sourceListId: null }])
})

test('旧客户端在回读后改名并解除收藏，移动时不再写回该客户端的整份旧信息', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const { sendListSyncAction } = require('@main/modules/sync/listEvent')
  const move = { action: 'list_update_position', data: { ids: [legacyInfo.id], position: 0, locationUpdateTime: 1000 } }
  lists.updateUserListsPosition(0, move.data.ids, 1000)
  let remote = { ...legacyInfo, locationUpdateTime: 1300 }
  const changed = { ...remote, name: '刚改名', source: null, sourceListId: null }
  const sent = []
  const socket = {
    feature: { list: {} },
    moduleReadys: { list: true },
    broadcast() {},
    remoteQueueList: {
      async onListSyncAction(action) {
        sent.push(action)
        if (action.action === 'list_update' && action.data.length) remote = structuredClone(action.data[0])
      },
      async list_sync_get_list_data() {
        const result = structuredClone(remote)
        remote = changed
        return { userList: [result] }
      },
    },
  }
  await sendListSyncAction(socket, move)
  assert.deepEqual(remote, changed)
  assert.deepEqual(sent, [move])
  assert.equal(lists.getAllUserList()[0].locationUpdateTime, 1300)
})

test('采用旧端移动时间时保留本地并发改名，不覆盖更新的移动，也不广播整行', async t => {
  setupListEvent()
  const { registerListActionEvent, sendListSyncAction } = require('@main/modules/sync/listEvent')
  const move = { action: 'list_update_position', data: { ids: [legacyInfo.id], position: 0, locationUpdateTime: 1000 } }
  const delivered = []
  const notifications = []
  const remove = registerListActionEvent(action => delivered.push(action))
  t.after(() => { remove(); delete global.lx })
  global.lx.event_list.on('list_update', items => notifications.push(...items))
  const socket = {
    feature: { list: {} },
    moduleReadys: { list: true },
    broadcast() {},
    remoteQueueList: {
      async onListSyncAction(action) { assert.deepEqual(action, move) },
      async list_sync_get_list_data() { return { userList: [{ ...legacyInfo, locationUpdateTime: 1300 }] } },
    },
  }
  lists.getAllUserList()
  for (const newerMove of [false, true]) {
    lists.updateUserLists([{ ...legacyInfo, locationUpdateTime: 1000 }])
    const actual = { ...legacyInfo, name: '本地新名', source: null, sourceListId: null, locationUpdateTime: newerMove ? 2000 : 1000 }
    t.mock.method(global.lx.worker.dbService, 'getAllUserList', async() => {
      const previous = lists.getAllUserList()
      lists.updateUserLists([actual])
      return previous
    }, { times: 1 })
    await sendListSyncAction(socket, move)
    const expected = { ...actual, locationUpdateTime: newerMove ? 2000 : 1300 }
    assert.deepEqual(lists.getAllUserList()[0], expected)
    if (!newerMove) assert.deepEqual(notifications, [expected])
    assert.equal(notifications.length, 1)
    assert.deepEqual(delivered, [])
  }
})

for (const sourceListSync of [false, true]) {
  test('多端在线只认可自己观察到的旧客户端移动时间，其他改动仍不能提前确认 ' + sourceListSync, async t => {
    setupListEvent()
    t.after(() => { delete global.lx })
    const { sendListSyncAction } = require('@main/modules/sync/listEvent')
    const manager = new ListManage({})
    const move = { action: 'list_update_position', data: { ids: [legacyInfo.id], position: 0, locationUpdateTime: 1000 } }
    lists.updateUserListsPosition(0, move.data.ids, 1000)
    const key = await manager.createSnapshot()
    const remote = structuredClone(lists.getListDataForSync(sourceListSync))
    remote.userList[0].locationUpdateTime = 1300
    const socket = {
      keyInfo: { clientId: 'legacy' },
      userInfo: { name: 'default' },
      feature: { list: { sourceListSync } },
      moduleReadys: { list: true },
      broadcast(cb) { cb({ moduleReadys: { list: true }, userInfo: this.userInfo, keyInfo: { clientId: 'other' } }) },
      remoteQueueList: {
        async onListSyncAction(action) { assert.deepEqual(action, move) },
        async list_sync_get_list_data() { return structuredClone(remote) },
        async list_sync_get_md5() { return digest(remote) },
      },
    }
    await sendListSyncAction(socket, move)
    assert.equal(lists.getAllUserList()[0].locationUpdateTime, 1000)
    assert.equal(await manager.confirmDeviceSnapshot(socket, key), true)
    assert.equal(await manager.getDeviceCurrentSnapshotKey('legacy'), key)
    for (const change of [{ name: '另一名称' }, { locationUpdateTime: 1301 }, { source: null, sourceListId: null }]) {
      const peer = remote.userList[0]
      remote.userList[0] = { ...peer, ...change }
      assert.equal(await manager.confirmDeviceSnapshot(socket, key), false)
      remote.userList[0] = peer
    }
    lists.musicsAdd(legacyInfo.id, tracks('new'), 'bottom')
    assert.equal(await manager.confirmDeviceSnapshot(socket, await manager.createSnapshot()), false)
    assert.equal(await manager.getDeviceCurrentSnapshotKey('legacy'), key)
  })
}

test('旧端数字歌曲与同名字符串 ID 共存，删除意图重启后仍然生效', async t => {
  const { handleRemoteListAction } = captureListActions(t)
  lists.createUserLists(0, [info])
  update(tracks('a', '7'))
  await handleRemoteListAction({ action: 'list_music_add', data: {
    id: info.id, musicInfos: [{ ...track('数字'), id: 7 }], addMusicLocationType: 'bottom',
  } })
  await global.lx.event_list.list_music_remove(info.id, ['a'])
  reopenLibrary()
  const saved = lists.getSourceListSyncState(info.id)
  const result = update(tracks('a', '7'))
  assert.deepEqual(trackIds(result.musicInfos), ['7', '7.0'])
  assert.deepEqual(saved.localRemovedIds, ['a'])
  assert.deepEqual(saved.appliedIds, ['7', '7.0'])
  assert.deepEqual(saved.localAddedIds, ['7.0'])
})

test('数字歌单 ID 的追加和删除同时失效完整视图、客户端摘要与服务端片段', async t => {
  const { handleRemoteListAction } = captureListActions(t)
  const { getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
  const data = { defaultList: [], loveList: [], userList: [{ id: 42, name: '旧歌单', list: tracks('a') }] }
  await handleRemoteListAction({ action: 'list_data_overwrite', data })
  const initial = lists.getVersionedListSnapshot({ includeJson: true })
  const first = getPlaylistRevision(42)
  await handleRemoteListAction({ action: 'list_music_add', data: { id: 42, musicInfos: tracks('b'), addMusicLocationType: 'bottom' } })
  const check = expected => {
    const full = lists.getListDataForSync(true)
    const snapshot = lists.getVersionedListSnapshot({ includeJson: true })
    assert.deepEqual(trackIds(JSON.parse(snapshot.fullJson).userList[0].list), expected)
    assert.equal(snapshot.fullJson, JSON.stringify(full))
    assert.equal(lists.getListDataMD5(true), digest(full))
    return snapshot
  }
  const changed = check(['a', 'b'])
  assert.notEqual(changed.key, initial.key)
  assert.notEqual(getPlaylistRevision(42), first)
  await handleRemoteListAction({ action: 'list_music_remove', data: { listId: 42, ids: ['a'] } })
  const last = check(['b'])
  lists.trimMusicLists(null, null)
  lists.trimSnapshotCache()
  assert.equal(check(['b']).fullJson, last.fullJson)
  reopenLibrary()
  assert.equal(check(['b']).fullJson, last.fullJson)
})

test('历史数字歌曲和未写时长的热读、清缓存和重开库快照逐字节一致', () => {
  const song = { ...track('数字'), id: 7, interval: undefined }
  lists.musicOverwrite('default', [song, track('7')])
  const read = () => lists.getVersionedListSnapshot({ includeJson: true, includeLegacy: true })
  const hot = read()
  lists.trimMusicLists(null, null)
  lists.trimSnapshotCache()
  const cold = read()
  assert.equal(hot.fullJson, cold.fullJson)
  assert.equal(hot.legacyJson, cold.legacyJson)
  assert.equal(hot.key, cold.key)
  assert.equal(song.id, 7)
  assert.equal(song.interval, undefined)
  reopenLibrary()
  assert.equal(read().fullJson, hot.fullJson)
  lists.listDataOverwrite(lists.getListDataForSync(true), hot.key)
})

for (const listBackupSync of [false, true]) {
  test('旧桌面服务端 ' + (listBackupSync ? 'v0.0.12' : 'v0.0.11') + ' 缺省来源和歌曲键序经清缓存后仍按实值确认，拒绝过期覆盖', async t => {
    setupListEvent()
    t.after(() => { delete global.lx })
    stubModule('@main/modules/winMain', {})
    stubModule('@main/modules/sync/log', { info() {} })
    const { getEnabledFeatures } = require('@main/modules/sync/client/sync/handler').default
    const client = require('@main/modules/sync/client/modules/list/handler').default
    const socket = { moduleReadys: { list: true } }
    await getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1, ...(listBackupSync && { listBackupSync: 1 }) })
    const first = { name: 'a', ...track('a') }
    const old = { defaultList: [first], loveList: [], userList: [{ id: 'local', name: '旧歌单', locationUpdateTime: null, list: [first] }] }
    await client.list_sync_set_list_data(socket, structuredClone(old), lists.getListDataMD5(true))
    lists.trimMusicLists(null, null)
    lists.trimSnapshotCache()
    assert.equal(await client.list_sync_get_md5(socket, true), digest(old))
    assert.equal(JSON.stringify(await client.list_sync_get_list_data(socket)), JSON.stringify(old))
    assert.notEqual(lists.getListDataMD5(true), digest(old))
    const modern = {}
    await getEnabledFeatures(modern, 'desktop-app', require('@main/modules/sync/server/modules').featureVersion)
    assert.equal(await client.list_sync_get_md5(modern, true), lists.getListDataMD5(true))

    const extra = { singer: 'artist', ...track('b') }
    await client.onListSyncAction(socket, { action: 'list_music_add', data: { id: 'local', musicInfos: [extra], addMusicLocationType: 'bottom' } })
    old.userList[0].list.push(extra)
    lists.trimMusicLists(null, null)
    assert.equal(await client.list_sync_get_md5(socket, true), digest(old))
    const expected = digest(old)
    await client.list_sync_set_list_data(socket, structuredClone(old), expected)
    lists.musicsUpdate([{ id: 'local', musicInfo: { ...first, name: '改名' } }])
    assert.notEqual(await client.list_sync_get_md5(socket, true), expected)
    await assert.rejects(client.list_sync_set_list_data(socket, old, expected), /list changed during sync/)
    assert.equal(lists.getListMusics('local')[0].name, '改名')
    const latest = await client.list_sync_get_md5(socket, true)
    const write = global.lx.worker.dbService.listDataOverwrite
    t.mock.method(global.lx.worker.dbService, 'listDataOverwrite', (...args) => {
      lists.musicsAdd('local', tracks('racing'), 'bottom')
      return write(...args)
    }, { times: 1 })
    await assert.rejects(client.list_sync_set_list_data(socket, old, latest), /list changed during sync/)
    assert.deepEqual(trackIds(lists.getListMusics('local')), ['a', 'b', 'racing'])
  })
}

test('数字来源歌单的远端清空和增删仅作用于对端确认的 ID，缓存和冷读一致', async t => {
  const { handleRemoteListAction } = captureListActions(t)
  const notices = []
  global.lx.event_list.on('list_data_overwrite', data => notices.push(['init', data.userList[0].id]))
  global.lx.event_list.on('list_music_remove', (id, ids) => notices.push(['remove', id, ids]))
  global.lx.event_list.on('list_music_add', (id, songs) => notices.push(['add', id, trackIds(songs)]))
  const data = { defaultList: [], loveList: [], userList: [{ ...info, id: 42, list: tracks('a', 'b') }] }
  await handleRemoteListAction({ action: 'list_data_overwrite', data })
  const edit = { listId: 42, source: 'kw', sourceListId: '42', addedIds: [], removedIds: ['a'] }
  await handleRemoteListAction({ action: 'list_music_clear', data: [42], sourceEdits: [edit] })
  assert.deepEqual(trackIds(lists.getListMusics(42)), ['b'])
  const added = { ...track('seven'), id: 7 }
  await handleRemoteListAction({ action: 'list_music_add', data: { id: 42, musicInfos: [added], addMusicLocationType: 'bottom' },
    sourceEdits: [{ ...edit, addedIds: [7], removedIds: [] }] })
  assert.deepEqual(trackIds(lists.getListMusics(42)), ['b', '7.0'])
  await handleRemoteListAction({ action: 'list_music_clear', data: [42], sourceEdits: [{ ...edit, removedIds: [7] }] })
  assert.deepEqual(trackIds(lists.getListMusics(42)), ['b'])
  assert.deepEqual(notices, [
    ['init', '42.0'], ['remove', '42.0', ['a']], ['add', '42.0', ['7.0']], ['remove', '42.0', ['7.0']],
  ])
  const current = lists.getListDataMD5(true)
  reopenLibrary()
  assert.deepEqual(trackIds(lists.getListMusics(42)), ['b'])
  assert.equal(lists.getListDataMD5(true), current)
})

test('旧服务端数字 ID 只在对应连接还原，清缓存与字符串同名曲不串用', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const socket = { moduleReadys: { list: true } }
  await require('@main/modules/sync/client/sync/handler').default.getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1 })
  const old = { defaultList: [], loveList: [], userList: [{ id: 42, name: 'local', locationUpdateTime: null, list: [{ ...track('历史'), id: 7 }, track('7')] }] }
  await client.list_sync_set_list_data(socket, structuredClone(old), lists.getListDataMD5(true))
  lists.trimMusicLists(null, null)
  assert.equal(await client.list_sync_get_md5(socket, true), digest(old))
  assert.equal(JSON.stringify(await client.list_sync_get_list_data(socket)), JSON.stringify(old))
  await client.onListSyncAction(socket, { action: 'list_music_remove', data: { listId: 42, ids: [7] } })
  old.userList[0].list.shift()
  assert.equal(await client.list_sync_get_md5(socket, true), digest(old))
  assert.deepEqual(lists.getListMusics(42), tracks('7'))
})

test('旧客户端仅有格式差异时按原摘要对齐，实际字段变化和竞态不能覆盖或确认', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  const manager = new ListManage({})
  const key = await manager.createSnapshot()
  const local = lists.getListDataForSync(true)
  const old = structuredClone(local)
  const first = old.userList[0].list[0]
  old.userList[0].list[0] = { name: first.name, ...first }
  let peer = structuredClone(old)
  let writes = 0
  const socket = {
    keyInfo: { clientId: 'legacy-format', isMobile: false },
    feature: { list: { sourceListSync: true } },
    remoteQueueList: {
      async list_sync_get_md5() { return digest(peer) },
      async list_sync_get_list_data() { return structuredClone(peer) },
      async list_sync_set_list_data(data, expected) {
        writes++
        assert.equal(expected, digest(old))
        if (writes === 1) peer.userList[0].name = '并发改名'
        if (expected !== digest(peer)) throw new Error('list changed during sync')
        peer = structuredClone(data)
      },
    },
  }
  peer.userList[0].list[0].meta.albumName = '另一发行'
  assert.equal(await manager.confirmDeviceSnapshot(socket, key), false)
  assert.equal(writes, 0)
  peer = structuredClone(old)
  await assert.rejects(manager.confirmDeviceSnapshot(socket, key), /list changed during sync/)
  assert.equal(peer.userList[0].name, '并发改名')
  assert.notEqual(await manager.getDeviceCurrentSnapshotKey(socket.keyInfo.clientId), key)
  peer = structuredClone(old)
  assert.equal(await manager.confirmDeviceSnapshot(socket, key), true)
  assert.equal(await manager.getDeviceCurrentSnapshotKey(socket.keyInfo.clientId), key)
  assert.equal(JSON.stringify(peer), JSON.stringify(local))
  assert.equal(writes, 2)
})

test('旧端跨连接只恢复已确认的数字身份，不泄漏到其他配对或新版，删除后清理', async t => {
  const path = require('node:path')
  const fs = require('node:fs')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-legacy-ids-'))
  setupListEvent()
  global.lxDataPath = dir
  t.after(() => {
    delete global.lx
    delete global.lxDataPath
    fs.rmSync(dir, { recursive: true, force: true })
  })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const { getEnabledFeatures } = require('@main/modules/sync/client/sync/handler').default
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const connect = async(clientId, canonicalList) => {
    const socket = { moduleReadys: { list: true }, data: { keyInfo: { clientId } } }
    await getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1, canonicalList })
    return socket
  }
  const first = await connect('one')
  const old = { defaultList: [], loveList: [], userList: [{ ...info, id: 42, list: [{ ...track('secret-name'), id: 7 }, track('7')] }] }
  await client.list_sync_set_list_data(first, structuredClone(old), lists.getListDataMD5(true))
  assert.equal(await client.list_sync_get_md5(first, true), digest(old))
  const files = () => fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.json'))
  assert.equal(files().length, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, files()[0]), 'utf8')), { lists: [42], songs: [['42.0', [7]]] })
  reopenLibrary()
  setupListEvent()
  const second = await connect('one')
  const read = async socket => {
    const [list] = (await client.list_sync_get_list_data(socket)).userList
    return [list.id, trackIds(list.list)]
  }
  assert.deepEqual(await read(second), [42, [7, '7']])
  assert.deepEqual(await read(await connect('two')), ['42.0', ['7.0', '7']])
  assert.deepEqual(await read(await connect('one', 1)), ['42.0', ['7.0', '7']])
  await client.onListSyncAction(second, { action: 'list_remove', data: [42] })
  await client.list_sync_get_md5(second, true)
  assert.deepEqual(files(), [])
})

for (const scenario of ['冷读', '确认中断', '无共同基线', '本机重新加入', '过期覆盖', '提交时重新加入',
  '确认后重新加入', '确认中断后换曲', '确认中断后再次删除', '删除时并发新增', '歌单改为来源歌单', '批量删除']) {
  test('v0.0.12 数字成员离线删除，旧服务端' + scenario, async t => {
    const fs = require('node:fs')
    const path = require('node:path')
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-cold-ids-'))
    setupListEvent()
    global.lx.worker.dbService.queryPlaylist = require('@main/worker/dbService/modules/playlistQueries').queryPlaylist
    global.lxDataPath = dir
    t.after(() => {
      delete global.lx
      delete global.lxDataPath
      fs.rmSync(dir, { recursive: true, force: true })
    })
    stubModule('@main/modules/winMain', {})
    stubModule('@main/modules/sync/log', { info() {} })
    const { getEnabledFeatures } = require('@main/modules/sync/client/sync/handler').default
    const client = require('@main/modules/sync/client/modules/list/handler').default
    const connect = async() => {
      const socket = { moduleReadys: { list: false }, data: { keyInfo: { clientId: 'old' } }, onClose() {} }
      await getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1, listBackupSync: 1 })
      return socket
    }
    const numeric = { ...track('numeric'), id: 7 }
    const text = { ...numeric, id: '7.0' }
    const extra = scenario === '批量删除' ? Array.from({ length: 500 }, (_, i) => ({ ...track('extra'), id: i + 8 })) : []
    const data = { defaultList: [numeric, track('7')], loveList: [], userList: [
      { id: 'local', name: 'local', source: null, sourceListId: null, locationUpdateTime: null, list: [numeric, ...extra] },
    ] }
    const first = await connect()
    await client.list_sync_set_list_data(first, structuredClone(data), lists.getListDataMD5(true))
    assert.equal(await client.list_sync_get_md5(first, true), digest(data))
    lists.musicsRemove('default', ['7.0'])
    const cold = data.userList[0].list.map(song => ({ ...song, id: song.id + '.0' }))
    lists.musicsRemove('local', trackIds(cold))
    if (scenario === '本机重新加入') lists.musicsAdd('local', [text], 'bottom')
    let socket = await connect()
    if (scenario !== '无共同基线') await client.list_sync_get_md5(socket, true)
    const expected = digest(await client.list_sync_get_list_data(socket))
    const merged = { ...data, defaultList: [text, track('7'), track('new')], userList: [{ ...data.userList[0], list: cold }] }
    if (scenario === '提交时重新加入') {
      const write = global.lx.event_list.list_data_overwrite.bind(global.lx.event_list)
      t.mock.method(global.lx.event_list, 'list_data_overwrite', async(...args) => {
        lists.musicsAdd('local', [text], 'bottom')
        await write(...args)
      }, { times: 1 })
      await assert.rejects(client.list_sync_set_list_data(socket, structuredClone(merged), expected), /list changed during sync/)
      const retry = await connect()
      await client.list_sync_get_md5(retry, true)
      const latest = await client.list_sync_get_list_data(retry)
      await client.list_sync_set_list_data(retry, structuredClone(merged), digest(latest))
      await client.list_sync_get_md5(retry, true)
      await assert.rejects(client.list_sync_finished(retry), /list changed during sync/)
      assert.deepEqual(trackIds(lists.getListMusics('local')), ['7.0'])
      return
    }
    if (scenario === '过期覆盖') {
      lists.musicsAdd('default', [track('during')], 'bottom')
      await assert.rejects(client.list_sync_set_list_data(socket, structuredClone(merged), expected), /list changed during sync/)
      assert.deepEqual(trackIds(lists.getListMusics('default')), ['7', 'during'])
      return
    }
    await client.list_sync_set_list_data(socket, structuredClone(merged), expected)
    assert.equal(await client.list_sync_get_md5(socket, true), digest(merged), '先真实确认旧端第一次合并')
    if (scenario === '无共同基线') {
      await client.list_sync_finished(socket)
      require('@main/modules/sync/client/modules/list/localEvent').unregisterEvent()
      assert.deepEqual(trackIds(lists.getListMusics('default')), ['7.0', '7', 'new'])
      return
    }
    const changed = scenario === '确认后重新加入' || scenario === '确认中断后换曲'
    const removedAgain = scenario === '确认中断后再次删除'
    if (changed || removedAgain) lists.musicsRemove('local', ['7.0'])
    if (changed) lists.musicsAdd('local', [{ ...text, name: 'new title' }], 'bottom')
    if (scenario.startsWith('确认中断')) {
      socket = await connect()
      assert.equal(await client.list_sync_get_md5(socket, true), lists.getListDataMD5(true))
      if (changed || removedAgain) {
        const latest = await client.list_sync_get_list_data(socket)
        await client.list_sync_set_list_data(socket, structuredClone(merged), digest(latest))
        await client.list_sync_get_md5(socket, true)
      }
    }
    const source = scenario === '歌单改为来源歌单'
    if (source) lists.updateUserLists([{ ...info, id: 'local' }])
    const overwrite = t.mock.method(global.lx.event_list, 'list_data_overwrite')
    const concurrent = scenario === '删除时并发新增'
    if (concurrent) {
      const remove = global.lx.event_list.list_music_remove.bind(global.lx.event_list)
      t.mock.method(global.lx.event_list, 'list_music_remove', async(...args) => {
        lists.musicsAdd('default', [track('during')], 'bottom')
        await remove(...args)
      }, { times: 1 })
      await assert.rejects(client.list_sync_finished(socket), /list changed during sync/)
      assert.deepEqual(trackIds(lists.getListMusics('default')), ['7.0', '7', 'new', 'during'])
    }
    await assert.rejects(client.list_sync_finished(socket), /list changed during sync/)
    assert.equal(overwrite.mock.callCount(), 0, '重放只删除目标歌曲，避免整库覆盖')
    assert.equal(socket.moduleReadys.list, false)
    assert.deepEqual(trackIds(lists.getListMusics('default')), concurrent ? ['7', 'new', 'during'] : ['7', 'new'])
    assert.deepEqual(trackIds(lists.getListMusics('local')), changed || source || scenario === '本机重新加入' ? ['7.0'] : [])
    if (scenario === '确认后重新加入') assert.equal(lists.getListMusics('local')[0].name, 'new title')
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.json')), [])
    await client.list_sync_finished(socket)
    require('@main/modules/sync/client/modules/list/localEvent').unregisterEvent()
    assert.equal(socket.moduleReadys.list, true)
  })
}

test('旧端数字零时长只在原线格式中还原，后续时长变化仍参与确认', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const socket = { moduleReadys: { list: true } }
  await require('@main/modules/sync/client/sync/handler').default.getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1 })
  const old = { defaultList: [{ ...track('zero'), interval: 0 }], loveList: [], userList: [] }
  await client.list_sync_set_list_data(socket, old, lists.getListDataMD5(true))
  lists.trimMusicLists(null, null)
  assert.equal(lists.getListMusics('default')[0].interval, null)
  assert.equal(await client.list_sync_get_md5(socket, true), digest(old))
  lists.musicsUpdate([{ id: 'default', musicInfo: track('zero') }])
  assert.notEqual(await client.list_sync_get_md5(socket, true), digest(old))
  lists.musicsUpdate([{ id: 'default', musicInfo: old.defaultList[0] }])
  assert.equal(lists.getListMusics('default')[0].interval, null)
  assert.equal(await client.list_sync_get_md5(socket, true), digest(old))
})

test('旧端缓存复核在增量确认后合并请求，保留备份能力并阻止嵌套复核', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const { getEnabledFeatures } = require('@main/modules/sync/client/sync/handler').default
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const syncs = []
  const socket = {
    moduleReadys: { list: true }, isReady: true, close: assert.fail,
    remote: { async onFeatureChanged(options) {
      syncs.push(options.list)
      await client.list_sync_get_md5(socket, true)
      await client.list_sync_finished(socket)
    } },
  }
  await getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1, listBackupSync: 1 })
  const data = { defaultList: [{ name: 'a', ...track('a') }], loveList: [], userList: [] }
  await client.list_sync_set_list_data(socket, data, lists.getListDataMD5(true))
  // Worker 忙时，不能在旧端仍等待摘要的窗口提前令它暂停接收增量。
  const gate = Promise.withResolvers()
  t.mock.method(global.lx.worker.dbService, 'getListDataForSync', async() => {
    await gate.promise
    return lists.getListDataForSync(true)
  }, { times: 2 })
  const replies = Promise.all([client.list_sync_get_md5(socket, true), client.list_sync_get_md5(socket, true)])
  await tick()
  await tick()
  const early = syncs.length
  gate.resolve()
  await replies
  assert.equal(early, 0)
  await tick()
  await tick()
  assert.deepEqual(syncs, [{ skipSnapshot: false, sourceListSync: true, listBackupSync: true }])
  await client.list_sync_set_list_data(socket, { ...data, defaultList: tracks('a') }, digest(data))
  await client.list_sync_get_md5(socket, true)
  await tick()
  assert.equal(syncs.length, 1)
})

test('来源快照明确使用 .0 字符串时，重启、改名和下一次合并保留删除意图', () => {
  const sourceListId = '42.0'
  const sourceSyncState = {
    source: 'kw', sourceListId, updatedAt: 123, remoteIds: ['a', 'b'], appliedIds: ['a'],
    localAddedIds: [], localRemovedIds: ['b'], preserveLocalOrder: false,
  }
  lists.listDataOverwrite({
    defaultList: [], loveList: [],
    userList: [{ ...info, sourceListId, list: tracks('a'), sourceSyncState }],
  })
  const hot = lists.getVersionedListSnapshot({ includeJson: true, includeLegacy: true })
  reopenLibrary()
  const cold = lists.getVersionedListSnapshot({ includeJson: true, includeLegacy: true })
  assert.equal(cold.fullJson, hot.fullJson)
  assert.equal(cold.legacyJson, hot.legacyJson)
  lists.updateUserLists([{ ...lists.getAllUserList()[0], name: '新名称' }])
  assert.deepEqual(lists.getSourceListSyncState(info.id), sourceSyncState)
  assert.deepEqual(trackIds(update(tracks('a', 'b', 'c'), 'merge', sourceListId).musicInfos), ['a', 'c'])
})

test('没有来源快照的历史数值仍去掉 SQLite 的 .0 后缀，非数字来源 ID 原样保留', () => {
  db.prepare('UPDATE my_list SET sourceListId=? WHERE id=?').run('42.0', legacyInfo.id)
  lists.createUserLists(0, [{ ...info, sourceListId: 'group.0' }])
  reopenLibrary()
  assert.deepEqual(lists.getAllUserList().map(item => item.sourceListId), ['group.0', '42'])
})

test('同一歌曲对象写入两张歌单，更新一张后另一张的热读、片段和冷读仍然一致', () => {
  const { canonical } = snapshotFixture()
  const shared = [canonical]
  lists.listDataOverwrite({ defaultList: shared, loveList: shared, userList: [{ ...info, list: [canonical] }] })
  lists.getVersionedListSnapshot()
  lists.musicsUpdate([{ id: 'default', musicInfo: { ...canonical, name: '仅修改试听列表' } }])
  const snapshot = lists.getVersionedListSnapshot({ includeJson: true })
  const data = lists.getListDataForSync(true)
  assert.equal(data.defaultList[0].name, '仅修改试听列表')
  assert.equal(data.loveList[0].name, '曲目')
  assert.equal(data.userList[0].list[0].name, '曲目')
  assert.equal(snapshot.fullJson, JSON.stringify(data))
  lists.listDataOverwrite(data, snapshot.key)
  reopenLibrary()
  assert.equal(lists.getVersionedListSnapshot({ includeJson: true }).fullJson, snapshot.fullJson)
})

test('旧端数字歌单迟到的空时间改名保留本地移动时间', async t => {
  setupListEvent()
  t.after(() => { delete global.lx })
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const socket = { moduleReadys: { list: true }, sourceListSync: false }
  lists.createUserLists(0, [{ ...info, id: 42 }])
  const original = lists.getAllUserList()[0]
  await global.lx.event_list.list_update_position(0, [original.id], false, 1200)
  await client.onListSyncAction(socket, { action: 'list_update', data: [{ ...original, id: 42, name: '新名' }] })
  assert.deepEqual(lists.getAllUserList()[0], { ...original, name: '新名', locationUpdateTime: 1200 })
})

test('旧端查询上一次摘要时，尚未送达的新增不能记为数字歌单共同成员', async t => {
  setupListEvent()
  stubModule('@main/modules/winMain', {})
  stubModule('@main/modules/sync/log', { info() {} })
  const { getEnabledFeatures } = require('@main/modules/sync/client/sync/handler').default
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const { legacyFormat, LegacyFormat } = require('@main/modules/sync/legacyListFormat')
  const { unregisterEvent } = require('@main/modules/sync/client/modules/list/localEvent')
  const sent = Promise.withResolvers()
  const ack = Promise.withResolvers()
  const socket = {
    moduleReadys: { list: false }, onClose() {},
    remoteQueueList: { onListSyncAction() { sent.resolve(); return ack.promise } },
  }
  t.after(() => { ack.resolve(); unregisterEvent(); delete global.lx })
  await getEnabledFeatures(socket, 'desktop-app', { list: 1, sourceListSync: 1, listBackupSync: 1 })
  const initial = { defaultList: [], loveList: [], userList: [{ id: 42, name: 'local', source: null, sourceListId: null, locationUpdateTime: null, list: tracks('a', 'c') }] }
  await client.list_sync_set_list_data(socket, structuredClone(initial), lists.getListDataMD5(true))
  await client.list_sync_finished(socket)
  await global.lx.event_list.list_music_add('42.0', tracks('x'), 'bottom')
  await sent.promise
  await client.list_sync_get_md5(socket, true)
  const local = lists.getListDataForSync(true)
  const incoming = { ...initial, userList: [{ ...initial.userList[0], id: '42.0', list: tracks('a', 'y') }] }
  const reconnect = () => {
    const fresh = new LegacyFormat()
    fresh.restore(JSON.parse(legacyFormat(socket).aliases()))
    fresh.checkSnapshot()
    fresh.readForMerge(local)
    return fresh.coldEdits(local, incoming)
  }
  assert.deepEqual(trackIds(reconnect().replacements.get('42.0')?.list ?? []), ['a', 'y', 'x'])
  ack.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reconnect().replacements.size, 0, '已送达后对端删除的成员不复活')
})

test('数字目录的成员指纹只用于共同基线，旧配对缺少指纹时保留两端现有歌曲', () => {
  const { LegacyFormat } = require('@main/modules/sync/legacyListFormat')
  const file = '/local/private/path.flac'
  const data = (id, ...ids) => ({ defaultList: [], loveList: [], userList: [{ id, name: 'local', list: tracks(...ids) }] })
  const format = new LegacyFormat('client')
  format.replace(data(42, 'a', file, 'c'))
  const local = data('42.0', 'a', 'c', 'x')
  const remote = data('42.0', 'a', file, 'y')
  format.readForMerge(local)
  assert.deepEqual(format.coldEdits(local, remote), { replacements: new Map(), removals: undefined, readds: undefined })
  format.checkSnapshot()
  format.readForMerge(local)
  const { replacements, removals } = format.coldEdits(local, remote)
  assert.deepEqual(trackIds(replacements.get('42.0').list), ['a', file, 'y', 'x'])
  assert.equal(removals[0][1].length, 1)
  format.removals = removals
  const saved = format.aliases()
  assert.equal(saved.includes(file), false)
  const restored = new LegacyFormat('client')
  restored.restore(JSON.parse(saved))
  restored.checkSnapshot()
  restored.readForMerge(data('42.0', 'a', 'x'))
  assert.deepEqual(restored.removals, removals)
  const old = new LegacyFormat('client')
  old.restore({ lists: [42], songs: [] })
  old.checkSnapshot()
  old.readForMerge(local)
  const merged = old.coldEdits(local, remote)
  assert.deepEqual(trackIds(merged.replacements.get('42.0').list), ['a', file, 'y', 'c', 'x'])
  assert.equal(merged.removals, undefined)
})

test('仅旧服务端的普通在线删除同时发送数字和冷读键，不扩大来源编辑和反向同步', () => {
  const { LegacyFormat } = require('@main/modules/sync/legacyListFormat')
  const format = new LegacyFormat('client')
  format.replace({ defaultList: [{ ...track('numeric'), id: 7 }, track('7')], loveList: [], userList: [] })
  const message = { action: 'list_music_remove', data: { listId: 'default', ids: ['7.0'] } }
  assert.deepEqual(format.outgoing(message, true).data.ids, [7, '7.0'])
  assert.deepEqual(format.outgoing(message).data.ids, [7])
  const edit = { listId: 'default', addedIds: [], removedIds: ['7.0'] }
  const source = format.outgoing({ ...message, sourceEdits: [edit] }, true)
  assert.deepEqual(source.data.ids, [7])
  assert.deepEqual(source.sourceEdits[0].removedIds, [7])
  assert.deepEqual(message.data.ids, ['7.0'])
})

for (const scenario of ['确认中断', '重放换版', '已重新加入', '已重置', '无共同快照']) {
  test('数字来源歌单加回已共同删除的歌曲，' + scenario, async t => {
    setupListEvent()
    t.after(() => { delete global.lx })
    const { LegacyFormat } = require('@main/modules/sync/legacyListFormat')
    const service = global.lx.worker.dbService
    service.queryPlaylist = require('@main/worker/dbService/modules/playlistQueries').queryPlaylist
    const snapshot = {
      source: 'kw', sourceListId: '42', updatedAt: 123, remoteIds: ['a', 'b', 'c'], appliedIds: ['a'],
      localAddedIds: [], localRemovedIds: ['b', 'c'], preserveLocalOrder: false,
    }
    const data = (id, state) => ({ defaultList: [], loveList: [], userList: [
      { ...info, id, list: tracks(...state.appliedIds), sourceSyncState: state },
    ] })
    const initial = new LegacyFormat('client')
    initial.replace(data(42, snapshot))
    const pair = new LegacyFormat('client')
    pair.restore(JSON.parse(initial.aliases()))
    const add = (id, other) => data('42.0', { ...snapshot, appliedIds: ['a', id], localAddedIds: [id], localRemovedIds: [other] })
    const local = add('b', 'c')
    const remote = add('c', 'b')
    pair.checkSnapshot()
    pair.readForMerge(local)
    const edits = pair.coldEdits(local, remote)
    const result = { ...remote, userList: [...edits.replacements.values()] }
    assert.deepEqual(trackIds(result.userList[0].list), ['a', 'c'])
    pair.readds = edits.readds
    pair.replace(result)
    lists.listDataOverwrite(result)
    const next = new LegacyFormat('client')
    next.restore(JSON.parse(pair.aliases()))
    if (scenario !== '无共同快照') next.checkSnapshot()
    next.readForMerge(result)
    if (scenario === '已重置') lists.listDataOverwrite(data('42.0', { ...remote.userList[0].sourceSyncState, resetId: 'new' }))
    if (scenario === '已重新加入') lists.musicsAdd('42.0', [{ ...track('b'), name: 'new' }], 'bottom')
    if (scenario === '重放换版') {
      const write = global.lx.event_list.list_music_overwrite.bind(global.lx.event_list)
      t.mock.method(global.lx.event_list, 'list_music_overwrite', async(...args) => {
        lists.musicsAdd('42.0', tracks('x'), 'bottom')
        await write(...args)
      }, { times: 1 })
      await assert.rejects(next.replaySourceAdds(), /list changed during sync/)
      assert.equal(next.readds.length, 1)
    }
    await next.replaySourceAdds()
    const { musicInfos, sourceSyncState } = lists.getSourceListData('42.0')
    const skip = scenario === '已重置' || scenario === '无共同快照'
    assert.deepEqual(trackIds(musicInfos), skip ? ['a', 'c'] : scenario === '重放换版' ? ['a', 'c', 'x', 'b'] : ['a', 'c', 'b'])
    assert.deepEqual(sourceSyncState.localRemovedIds, skip ? ['b'] : [])
    if (scenario === '已重新加入') assert.equal(musicInfos.at(-1).name, 'new')
    assert.equal(next.aliases(), undefined)
  })
}
