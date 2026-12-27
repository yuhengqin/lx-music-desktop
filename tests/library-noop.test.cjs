const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const tables = require('@main/worker/dbService/tables').default
const { PLAYER_EVENT_NAME: names } = require('@common/ipcNames')
const { Event } = require('@main/event/ListEvent')
const { registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
const { registerRendererEvents } = require('@main/modules/commonRenderers/list/winRendererEvent')

const handlers = new Map()
const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
let db, lists, changed
const broadcasts = []
const actions = []
stub('@main/worker/dbService/db', { getDB: () => db })
stub('@common/mainIpc', { mainHandle: (name, handle) => handlers.set(name, handle) })
stub('@common/rendererIpc', { rendererInvoke: async(name, params) => structuredClone(await handlers.get(name)({ params: structuredClone(params) })) })
require('@main/modules/commonRenderers/list/rendererEvent').default()
const { rendererInvoke } = require('@common/rendererIpc')
const { createCacheWrites } = require('@renderer/store/list/cacheWrites')
const { getPlaylistRevision, getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
const listModule = require.resolve('@main/worker/dbService/modules/list')
const song = id => ({ id, name: id, singer: 'artist', source: 'kw', interval: null, meta: { songId: id } })
const source = { id: 'source', name: 'source', source: 'kw', sourceListId: '42', locationUpdateTime: null }
const key = { listId: source.id, source: source.source, sourceListId: source.sourceListId }
const edit = removedIds => ({ ...key, addedIds: [], removedIds })

test.beforeEach(() => {
  db = new Database(':memory:')
  for (const sql of tables.values()) db.exec(sql)
  delete require.cache[listModule]
  lists = require(listModule)
  lists.createUserLists(0, [source])
  global.lx = { event_list: new Event(), worker: { dbService: lists }, appSetting: { 'list.addMusicLocationType': 'bottom' } }
  changed = broadcasts.length = actions.length = 0
  global.lx.event_list.on('list_changed', () => { changed++ })
  registerRendererEvents((name, params) => broadcasts.push({ name, params }))
  registerListActionEvent(action => actions.push(action))
})
test.afterEach(() => {
  delete global.lx
  db.close()
})

test('没有实际变更时本机写入立即确认，不发缓存、同步或全库变更通知', async() => {
  const listId = 'love'
  const expectedRevision = getPlaylistRevision(listId)
  const library = getLibraryRevision()
  const writes = createCacheWrites()
  for (const [name, data] of [
    [names.list_music_remove, { listId, ids: ['missing'], expectedRevision }],
    [names.list_music_update_position, { listId, ids: [], position: 0, expectedRevision }],
    [names.list_music_clear, { items: [listId] }],
    [names.list_music_remove, { listId, ids: [] }],
    [names.list_music_update_position, { listId, ids: ['missing'], position: 0 }],
    [names.list_music_clear, { items: [] }],
    [names.list_music_update, { items: [] }],
    [names.list_music_move, { fromId: listId, toId: 'default', musicInfos: [], addMusicLocationType: 'top', expectedRevision }],
  ]) {
    assert.deepEqual(await rendererInvoke(name, { ...data, requestId: 'noop' }), { changed: false, value: undefined }, name)
    assert.equal(await writes.invoke(name, data), undefined)
  }
  assert.equal(getPlaylistRevision(listId), expectedRevision)
  assert.equal(getLibraryRevision(), library)
  assert.deepEqual(broadcasts, [])
  assert.deepEqual(actions, [])
  assert.equal(changed, 0)
})

test('L2 热来源歌单重复增删零写入、零通知，普通单曲新增只插入歌曲和排序', async() => {
  lists.updateSourceList({ ...key, musicInfos: [song('a')], mode: 'merge' }, 'bottom')
  lists.musicsAdd(source.id, [song('b')], 'top')
  const version = getPlaylistRevision(source.id)
  const library = getLibraryRevision()
  const written = []
  db.function('record_change', (table, op) => { written.push([table, op]) })
  for (const table of ['my_list', 'my_list_music_info', 'my_list_music_info_order', 'my_list_source_sync']) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TEMP TRIGGER count_${table}_${op} AFTER ${op} ON ${table}
        BEGIN SELECT record_change('${table}', '${op}'); END`)
    }
  }
  const duplicate = { id: source.id, musicInfos: [song('b'), song('a')], addMusicLocationType: 'top' }
  const missing = { listId: source.id, ids: ['missing'], expectedRevision: version }
  for (const [name, data] of [[names.list_music_add, duplicate], [names.list_music_remove, missing]]) {
    assert.deepEqual(await rendererInvoke(name, { ...data, requestId: 'noop' }), { changed: false, value: undefined })
  }
  assert.equal(getPlaylistRevision(source.id), version)
  assert.equal(getLibraryRevision(), library)
  assert.deepEqual(broadcasts, [])
  assert.deepEqual(actions, [])
  assert.equal(changed, 0)
  assert.deepEqual(written, [])
  lists.musicsAdd('love', [song('one'), song('one')], 'bottom')
  assert.deepEqual(written, [['my_list_music_info', 'INSERT'], ['my_list_music_info_order', 'INSERT']])
})

test('移动两端均未变化、更新未命中时不通知，仅单端变化和部分命中仍要通知', async() => {
  const musicInfo = song('x')
  const move = { fromId: 'default', toId: 'love', musicInfos: [musicInfo], addMusicLocationType: 'top' }
  const miss = { id: 'default', musicInfo }
  lists.musicOverwrite('love', [musicInfo])
  const expectedRevision = getPlaylistRevision('default')
  const revision = getLibraryRevision()
  const moved = await rendererInvoke(names.list_music_move, { ...move, expectedRevision, requestId: 'move' })
  const updated = await rendererInvoke(names.list_music_update, { items: [miss], requestId: 'update' })
  assert.equal(getLibraryRevision(), revision)
  assert.deepEqual([moved, updated], [{ changed: false, value: undefined }, { changed: false, value: undefined }])
  assert.equal(changed, 0)
  assert.deepEqual(broadcasts, [])
  assert.deepEqual(actions, [])

  lists.musicOverwrite('default', [musicInfo])
  await assert.rejects(rendererInvoke(names.list_music_move, { ...move, expectedRevision, requestId: 'stale' }), /PLAYLIST_STALE/)
  await rendererInvoke(names.list_music_move, { ...move, requestId: 'removeOnly' })
  assert.deepEqual(lists.getListMusics('default'), [])
  await rendererInvoke(names.list_music_move, { ...move, musicInfos: [song('new')], requestId: 'addOnly' })
  const rename = { id: 'love', musicInfo: { ...musicInfo, name: 'edited' } }
  await rendererInvoke(names.list_music_update, { items: [miss, rename], requestId: 'update' })
  assert.deepEqual(lists.getListMusics('love'), [song('new'), rename.musicInfo])
  assert.deepEqual(broadcasts.map(event => event.params.requestId), ['removeOnly', 'addOnly', 'update'])
  assert.equal(actions.length, 3)
  assert.equal(changed, 3)
})

test('删除、调序和跨单移动不能因空批跳过版本或目标校验', async() => {
  const listId = 'love'
  const expectedRevision = getPlaylistRevision(listId)
  lists.musicOverwrite(listId, [song('a')])
  const move = { fromId: listId, toId: 'default', musicInfos: [], addMusicLocationType: 'top' }
  for (const [name, data] of [
    [names.list_music_remove, { listId, ids: ['missing'] }],
    [names.list_music_remove, { listId, ids: [] }],
    [names.list_music_update_position, { listId, ids: [], position: 0 }],
    [names.list_music_move, move],
  ]) await assert.rejects(rendererInvoke(name, { ...data, expectedRevision, requestId: 'stale' }), /PLAYLIST_STALE/)
  await assert.rejects(rendererInvoke(names.list_music_move, { ...move, toId: 'gone' }), /no longer exists/)
  assert.equal(changed, 0)
  assert.deepEqual(broadcasts, [])
})

test('原位调序按实际选区和同序号的行顺序判断，不整单取数或产生来源编辑', async t => {
  const listId = source.id
  const ids = ['a', 'b', 'c', 'd', 'e']
  lists.musicOverwrite(listId, ids.map(song))
  db.exec('UPDATE my_list_music_info_order SET "order"=1')
  const revision = getPlaylistRevision(listId)
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  t.mock.method(helper, 'queryMusicIds', () => assert.fail('空操作不应加载整单 ID'))
  t.mock.method(helper, 'queryMusicInfoByListId', () => assert.fail('空操作不应加载整单歌曲'))
  for (const [position, selection] of [[0, ids], [1, ['b', 'missing', 'c', 'b']], [-1, ['c', 'd']], [99, ['d', 'e']]]) {
    const result = await rendererInvoke(names.list_music_update_position, { listId, position, ids: selection, requestId: 'same' })
    assert.deepEqual(result, { changed: false, value: undefined })
  }
  assert.deepEqual(lists.musicsRemove(listId, ['missing']), edit([]))
  assert.equal(getPlaylistRevision(listId), revision)
  assert.equal(lists.getSourceListSyncState(listId), undefined)
  assert.equal(changed, 0)
  assert.deepEqual(broadcasts, [])
})

test('旧数组调用和数据库入口保留返回值，命中歌曲行仍按原约定更新', async() => {
  const item = { id: 'love', musicInfo: song('x') }
  assert.equal(await rendererInvoke(names.list_music_update, [item]), undefined)
  assert.equal(await rendererInvoke(names.list_music_clear, ['love']), undefined)
  assert.equal(lists.musicsRemove('love', ['x']), undefined)
  assert.equal(lists.musicsPositionUpdate('love', 0, []), undefined)
  assert.equal(lists.musicsUpdate([item]), undefined)
  assert.deepEqual(lists.musicsMove('love', 'default', [], 'top'), [])
  assert.deepEqual(lists.musicsClear([source.id]), [edit([])])
  assert.equal(changed, 0)
  lists.musicOverwrite('love', [item.musicInfo])
  assert.equal(await rendererInvoke(names.list_music_update, [item]), undefined)
  assert.deepEqual(broadcasts, [{ name: names.list_music_update, params: [item] }])
  assert.equal(changed, 1)
})

test('有效调序、部分命中删除和混合清空各确认一次，保留空来源歌单的同步范围', async() => {
  const listId = 'love'
  lists.musicOverwrite(listId, ['a', 'b', 'c'].map(song))
  for (const [name, data, ids] of [
    [names.list_music_update_position, { listId, ids: ['missing', 'c'], position: 0 }, ['c', 'a', 'b']],
    [names.list_music_remove, { listId, ids: ['missing', 'a', 'a'] }, ['c', 'b']],
    [names.list_music_clear, { items: ['default', listId, source.id] }, []],
  ]) {
    const revision = getPlaylistRevision(listId)
    assert.equal(await rendererInvoke(name, { ...data, requestId: name }), undefined)
    assert.notEqual(getPlaylistRevision(listId), revision)
    assert.deepEqual(lists.getListMusics(listId).map(item => item.id), ids)
    assert.deepEqual(broadcasts.splice(0), [{ name, params: { ...data, requestId: name } }])
  }
  assert.equal(changed, 3)
  assert.equal(actions.length, 3)
  assert.deepEqual(actions.at(-1), { action: 'list_music_clear', data: ['default', listId, source.id], sourceEdits: [edit([])] })
})

test('远程删除与定向清空可只改变手动意图，重复回放不再通知，不删除本机新增歌曲', async() => {
  lists.updateSourceList({ ...key, musicInfos: [song('local')], mode: 'merge' }, 'bottom')
  for (const action of [
    { action: 'list_music_remove', data: { listId: source.id, ids: [] }, sourceEdits: [edit(['a'])] },
    { action: 'list_music_clear', data: [source.id], sourceEdits: [edit(['b'])] },
  ]) {
    const before = getPlaylistRevision(source.id)
    assert.deepEqual(await handleRemoteListAction(action), action)
    const after = getPlaylistRevision(source.id)
    assert.notEqual(after, before)
    assert.deepEqual(await handleRemoteListAction(action), action)
    assert.equal(getPlaylistRevision(source.id), after)
    assert.deepEqual(broadcasts.splice(0), [{ name: names.list_music_remove, params: { listId: source.id, ids: [], requestId: undefined } }])
  }
  assert.deepEqual(lists.getSourceListSyncState(source.id).localRemovedIds, ['a', 'b'])
  assert.deepEqual(lists.getListMusics(source.id), [song('local')])
  assert.equal(changed, 2)
  assert.deepEqual(actions, [])
})

test('远程移动只更改来源意图也要通知，重复回放保留原同步应答', async() => {
  lists.musicOverwrite('love', [song('x')])
  const action = {
    action: 'list_music_move',
    data: { fromId: source.id, toId: 'love', musicInfos: [song('x')], addMusicLocationType: 'top' },
    sourceEdits: [edit(['x'])],
  }
  assert.deepEqual(await handleRemoteListAction(action), action)
  assert.deepEqual(lists.getSourceListSyncState(source.id).localRemovedIds, ['x'])
  assert.deepEqual(broadcasts.map(event => event.name), [names.list_music_remove, names.list_music_add])
  assert.deepEqual(await handleRemoteListAction(action), action)
  assert.equal(broadcasts.length, 2)
  assert.equal(changed, 1)
  assert.deepEqual(actions, [])
})

test('远程空调序仍应用随附的来源顺序，只通知实际变更', async() => {
  lists.updateSourceList({ ...key, musicInfos: ['a', 'b'].map(song), mode: 'merge' }, 'bottom')
  const action = {
    action: 'list_music_update_position',
    data: { listId: source.id, position: 0, ids: [] },
    sourceOrders: [{ ...key, ids: ['b', 'a'], preserveLocalOrder: true }],
  }
  assert.deepEqual(await handleRemoteListAction(action, true), action)
  assert.deepEqual(lists.getListMusics(source.id), ['b', 'a'].map(song))
  assert.equal(lists.getSourceListSyncState(source.id).preserveLocalOrder, true)
  assert.deepEqual(broadcasts.map(event => event.name), [names.list_music_overwrite])
  assert.equal(changed, 1)
  assert.deepEqual(actions, [])
})
