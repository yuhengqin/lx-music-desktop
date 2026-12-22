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
  for (const [name, schema] of tables) if (name !== 'my_list_source_sync') db.exec(schema)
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
  assert.equal(db.prepare('SELECT field_value FROM db_info WHERE field_name = ?').pluck().get('version'), '3')
  assert.deepEqual(lists.getAllUserList(), [legacyInfo])
  assert.deepEqual(trackIds(lists.getListMusics(legacyInfo.id)), ['legacy', 'a'])
  assert.equal(lists.getSourceListSyncState(legacyInfo.id), undefined)
  const updateLegacy = musicInfos => lists.updateSourceList({ listId: legacyInfo.id, source: 'kw', sourceListId: '42', musicInfos, mode: 'merge' }, 'bottom')
  const result = updateLegacy(tracks('a', 'b'))
  assert.deepEqual(trackIds(result.musicInfos), ['legacy', 'a', 'b'])
  assert.deepEqual(lists.getSourceListSyncState(legacyInfo.id), result.sourceSyncState)
  reloadWorker()
  assert.deepEqual(trackIds(lists.getListMusics(legacyInfo.id)), ['legacy', 'a', 'b'])
  assert.deepEqual(lists.getSourceListSyncState(legacyInfo.id), result.sourceSyncState)
  assert.deepEqual(trackIds(updateLegacy(tracks('b', 'c')).musicInfos), ['legacy', 'b', 'c'])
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
    assert.deepEqual(trackIds(lists.getListMusics(info.id)), ['a', 'b'])
    assert.deepEqual(lists.getSourceListSyncState(info.id), state)
    assert.equal(actions.length, 1, '远程应用不应再次广播')
  } finally {
    unregister()
    delete global.lx
  }
})
