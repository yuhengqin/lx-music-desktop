const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: nextTurn } = require('node:timers/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const db = require('@main/worker/dbService/db')
const lists = require('@main/worker/dbService/modules/list')
const { queryPlaylist } = require('@main/worker/dbService/modules/playlistQueries')
const { getPlaylistRevision, getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
const { Event } = require('@main/event/ListEvent')

const track = id => ({
  id,
  source: 'wy',
  name: id,
  singer: 'singer',
  interval: '02:30',
  meta: { songId: id, albumName: 'album', qualitys: [], _qualitys: {} },
})
const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
const handlers = new Map()
const listeners = new Map()
const pending = []
const changes = []
const service = { ...lists, queryPlaylist }
global.window = { lxData: {} }
global.lx = { worker: { dbService: service }, event_list: new Event(), appSetting: { 'list.addMusicLocationType': 'top' } }
stub('@common/mainIpc', { mainHandle: (id, listener) => handlers.set(id, listener) })
stub('@common/rendererIpc', {
  rendererOn: (id, listener) => listeners.set(id, listener),
  rendererOff: id => listeners.delete(id),
  rendererInvoke: async(id, params) => structuredClone(await handlers.get(id)({ params: structuredClone(params) })),
})
stub('@renderer/utils/data', { removeListPosition() {}, removeListUpdateInfo() {}, overwriteListPosition() {}, overwriteListUpdateInfo() {} })
require('@main/modules/commonRenderers/list/rendererEvent').default()
const detach = require('@main/modules/commonRenderers/list/winRendererEvent').registerRendererEvents((id, params) => {
  pending.push(() => listeners.get(id)({ params: structuredClone(params) }))
})
const store = require('@renderer/store/list/listManage')
const { queryPlaylist: query, isStalePlaylistError } = require('@renderer/store/list/playlistQuery')
const close = store.registerListAction(global.lx.appSetting, ids => changes.push(ids))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-library-ipc-'))
test.before(() => db.init(dir))
test.after(() => {
  close()
  detach()
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('事务失败不换版，临时歌单不影响设备快照，版本随连接隔离', () => {
  const version = getLibraryRevision()
  const old = getPlaylistRevision('default')
  const beforeTemp = getPlaylistRevision('temp')
  lists.musicOverwrite('temp', [track('tmp')])
  assert.notEqual(getPlaylistRevision('temp'), beforeTemp)
  assert.equal(getLibraryRevision(), version)
  const conn = db.getDB()
  assert.throws(conn.transaction(() => {
    conn.prepare('INSERT INTO my_list_music_info_order VALUES (?, ?, ?)').run('default', 'a', 1024)
    throw new Error('rollback')
  }), /rollback/)
  assert.equal(getPlaylistRevision('default'), old)
  assert.equal(getLibraryRevision(), version)
  db.close()
  db.init(dir)
  assert.notEqual(getLibraryRevision(), version)
  assert.notEqual(getPlaylistRevision('default'), old)
})

test('分页读取合并同范围在途请求，已提交的增量通知使迟到结果失效', async t => {
  const args = { type: 'page', listId: 'default', offset: 0, limit: 100 }
  const gate = Promise.withResolvers()
  let reads = 0
  t.mock.method(service, 'queryPlaylist', async request => {
    const result = await queryPlaylist(request)
    if (++reads === 1) await gate.promise
    return result
  })
  const first = query(args)
  const second = query({ ...args })
  await nextTurn()
  assert.equal(reads, 1)
  const old = getLibraryRevision()
  const write = store.addListMusics({ id: 'default', musicInfos: [track('a')], addMusicLocationType: 'top' })
  await nextTurn()
  pending.shift()()
  await write
  assert.notEqual(getLibraryRevision(), old)
  assert.deepEqual(changes.pop(), ['default'])
  assert.equal(store.allMusicList.has('default'), false)
  const latest = await query(args)
  assert.deepEqual(latest.rows.map(s => s.id), ['a'])
  gate.resolve()
  await Promise.all([first, second].map(async task => assert.rejects(task, isStalePlaylistError)))
  assert.equal(reads, 2)
})

test('重复添加无广播、无等待和版本变化，过期删除不能误删新歌', async t => {
  lists.musicOverwrite('default', [track('a')])
  const initial = getPlaylistRevision('default')
  let broadcasts = 0
  const changed = () => { broadcasts++ }
  global.lx.event_list.on('list_changed', changed)
  t.after(() => global.lx.event_list.off('list_changed', changed))
  await store.addListMusics({ id: 'default', musicInfos: [track('a')], addMusicLocationType: 'top' })
  assert.equal(broadcasts, 0)
  assert.equal(pending.length, 0)
  assert.equal(getPlaylistRevision('default'), initial)
  lists.musicsAdd('default', [track('b')], 'top')
  await assert.rejects(store.removeListMusics({ listId: 'default', ids: ['a'], expectedRevision: initial }), isStalePlaylistError)
  assert.deepEqual(lists.getListMusics('default').map(s => s.id), ['b', 'a'])
  assert.equal(broadcasts, 0)
})

async function confirmed(task) {
  let done = false
  const result = task.then(value => {
    done = true
    return value
  })
  await nextTurn()
  assert.equal(done, false)
  assert.equal(pending.length, 1)
  pending.shift()()
  return result
}

test('移动、更新和清空等本机操作等缓存确认，未加载整表的页面也收到变化', async() => {
  const item = track('b')
  lists.musicOverwrite('default', [item])
  await confirmed(store.moveListMusics({ fromId: 'default', toId: 'love', musicInfos: [item], addMusicLocationType: 'top' }))
  assert.deepEqual(changes.pop(), ['default', 'love'])
  await confirmed(store.updateListMusics([{ id: 'love', musicInfo: { ...item, name: 'renamed' } }]))
  assert.deepEqual(changes.pop(), ['love'])
  assert.equal((await query({ type: 'track', listId: 'love', id: 'b' })).track.name, 'renamed')
  await confirmed(store.clearListMusics(['love']))
  assert.deepEqual(changes.pop(), ['love'])
  assert.equal((await query({ type: 'summary', listId: 'love' })).total, 0)
})

test('来源更新与解除关联保留应答值，未解除时不等不存在的通知', async() => {
  const info = { id: 'remote', name: 'remote', source: 'wy', sourceListId: '42', locationUpdateTime: null }
  lists.createUserLists(0, [info])
  await store.getUserLists()
  const ref = { listId: info.id, source: info.source, sourceListId: info.sourceListId }
  const result = await confirmed(store.updateSourceListMusics({ ...ref, mode: 'merge', musicInfos: [track('s')] }))
  assert.equal(result, lists.getSourceListSyncState(info.id).updatedAt)
  const remove = { ...ref, name: info.name, mode: 'keep' }
  assert.equal(await confirmed(store.uncollectSourceList(remove)), true)
  assert.equal(await store.uncollectSourceList(remove), false)
  assert.equal(pending.length, 0)
})

test('目录插入、移动和时间对齐使快照过期，同时保留可用的歌曲游标', async() => {
  const info = id => ({ id, name: id, locationUpdateTime: null })
  lists.createUserLists(0, [info('one')])
  lists.musicsAdd('one', [track('one'), track('two')], 'bottom')
  const page = await query({ type: 'page', listId: 'one', offset: 0, limit: 1 })
  for (const change of [
    () => lists.createUserLists(0, [info('two')]),
    () => lists.updateUserListsPosition(0, ['one'], 1234),
    () => lists.alignListPositionTimes(1234, [{ id: 'one', index: 0, time: 1235 }]),
  ]) {
    const before = getLibraryRevision()
    change()
    assert.notEqual(getLibraryRevision(), before)
    const next = await query({ type: 'page', listId: 'one', revision: page.revision, cursor: page.next, offset: 1, limit: 1 })
    assert.equal(next.rows[0].id, 'two')
  }
  assert.equal(lists.getAllUserList()[0].locationUpdateTime, 1235)
  lists.updateUserLists([{ ...info('one'), source: 'wy', sourceListId: '22' }])
  assert.notEqual(getPlaylistRevision('one'), page.revision)
})

test('大批量写入只失效缓存，按新版本读回首屏，整库恢复保留临时播放', async() => {
  const songs = Array.from({ length: 600 }, (_, index) => track('s' + index))
  const previous = await store.getListMusics('love')
  assert.ok(previous)
  await confirmed(store.overwriteListMusics({ listId: 'love', musicInfos: songs }))
  assert.equal(store.allMusicList.has('love'), false)
  const page = await query({ type: 'page', listId: 'love', offset: 0, limit: 100 })
  assert.equal(page.total, songs.length)
  assert.deepEqual(page.rows.map(s => s.id), songs.slice(0, 100).map(s => s.id))
  const temp = await store.getListMusics('temp')
  await global.lx.event_list.list_data_overwrite({
    defaultList: [], loveList: [], userList: [{ id: 'long', name: 'long', locationUpdateTime: null, list: songs }],
  })
  pending.shift()()
  assert.equal(store.allMusicList.get('temp'), temp)
  assert.equal(store.allMusicList.has('long'), false)
  assert.deepEqual(store.userLists.map(list => list.id), ['long'])
  assert.equal('list' in store.userLists[0], false)
})

test('完整歌单超出预算时仍返回全部结果，写入保护释放后可淘汰', () => {
  const { setMusicList } = require('@renderer/store/list/listManage/action')
  const release = store.pinListCache('love')
  const songs = Array.from({ length: 10000 }, (_, index) => track('s' + index))
  assert.equal(setMusicList('love', songs), songs)
  assert.equal(store.allMusicList.get('love'), songs)
  release()
  assert.equal(store.allMusicList.has('love'), false)
  assert.equal(setMusicList('love', songs).length, 10000)
  assert.equal(store.allMusicList.has('love'), false)
})
