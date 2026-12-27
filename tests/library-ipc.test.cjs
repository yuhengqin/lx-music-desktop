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

test('清空已提交但广播超时，立即失效整表和在途分页，迟到的清空不能覆盖新歌', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  lists.musicOverwrite('default', [track('a')])
  store.allMusicList.delete('default')
  const before = await store.getListMusics('default')
  const start = changes.length
  const args = { type: 'page', listId: 'default', offset: 0, limit: 100 }
  const gate = Promise.withResolvers()
  t.mock.method(service, 'queryPlaylist', async request => {
    const page = await queryPlaylist(request)
    await gate.promise
    return page
  }, { times: 1 })
  const stale = query(args)
  await nextTurn()
  const rejected = assert.rejects(store.clearListMusics(['default']), /Missing cache update/)
  await nextTurn()
  const late = pending.shift()
  assert.deepEqual(lists.getListMusics('default'), [])
  t.mock.timers.tick(9999)
  assert.equal(store.allMusicList.get('default'), before)
  assert.deepEqual(before.map(item => item.id), ['a'])
  assert.equal(changes.length, start)
  t.mock.timers.tick(1)
  await rejected
  assert.equal(store.allMusicList.has('default'), false)
  assert.deepEqual(changes.slice(start), [['default']])
  assert.deepEqual(await store.getListMusics('default'), [])
  assert.equal((await query(args)).total, 0)
  gate.resolve()
  await assert.rejects(stale, isStalePlaylistError)

  await confirmed(store.addListMusics({ id: 'default', musicInfos: [track('b')], addMusicLocationType: 'top' }))
  late()
  late()
  assert.deepEqual((await store.getListMusics('default')).map(item => item.id), ['b'])
  assert.deepEqual(changes.slice(start), [['default'], ['default']])
})

async function missBroadcast(t, task, ids) {
  const rejected = assert.rejects(task, /Missing cache update/)
  await nextTurn()
  assert.equal(pending.length, 1)
  const late = pending.shift()
  const start = changes.length
  t.mock.timers.tick(10_000)
  for (const id of ids) assert.equal(store.allMusicList.has(id), false, id)
  assert.deepEqual(changes.slice(start), [ids])
  await rejected
  return late
}

test('L2 来源删除已提交但通知迟到，重新加入和后续编辑沿用最新提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const id = 'late-source'
  const info = { id, name: id, source: 'wy', sourceListId: '42', locationUpdateTime: null }
  lists.createUserLists(0, [info])
  lists.updateSourceList({ ...info, listId: id, musicInfos: [track('a'), track('b')], mode: 'merge' }, 'bottom')
  lists.musicsAdd(id, [track('first')], 'top')
  await store.getUserLists()
  await store.getListMusics(id)
  const previous = getPlaylistRevision(id)
  const late = await missBroadcast(t, store.removeListMusics({ listId: id, ids: ['a'], expectedRevision: previous }), [id])
  assert.notEqual(getPlaylistRevision(id), previous)
  assert.deepEqual(lists.getSourceListSyncState(id).localRemovedIds, ['a'])
  await store.getListMusics(id)
  await confirmed(store.addListMusics({ id, musicInfos: [track('a')], addMusicLocationType: 'bottom' }))
  const latest = getPlaylistRevision(id)
  late()
  assert.equal(getPlaylistRevision(id), latest)
  await confirmed(store.removeListMusics({ listId: id, ids: ['b'], expectedRevision: latest }))
  const state = lists.getSourceListSyncState(id)
  assert.deepEqual(state.appliedIds, ['first', 'a'])
  assert.deepEqual(state.localAddedIds, ['a', 'first'])
  assert.deepEqual(state.localRemovedIds, ['b'])
  assert.deepEqual((await store.getListMusics(id)).map(item => item.id), state.appliedIds)
})

test('移动超时使两侧和整表在途读取失效，批量更新与清空按请求时的歌单去重通知', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ids = ['default', 'love']
  for (const id of ids) store.allMusicList.delete(id)
  lists.musicOverwrite('default', [track('a'), track('b')])
  lists.musicOverwrite('love', [track('c')])
  const temp = await store.getListMusics('temp')
  await store.getListMusics('default')
  const gate = Promise.withResolvers()
  t.mock.method(service, 'getListMusics', async id => {
    const old = structuredClone(lists.getListMusics(id))
    await gate.promise
    return old
  }, { times: 1 })
  const loading = store.getListMusics('love')
  const move = await missBroadcast(t, store.moveListMusics({
    fromId: 'default', toId: 'love', musicInfos: [track('a')], addMusicLocationType: 'top',
  }), ids)
  gate.resolve()
  assert.deepEqual((await loading).map(song => song.id), ['a', 'c'])
  assert.deepEqual((await store.getListMusics('default')).map(song => song.id), ['b'])

  const items = ['b', 'a', 'c'].map((id, index) => ({
    id: index ? 'love' : 'default', musicInfo: { ...track(id), name: 'new-' + id },
  }))
  const updating = store.updateListMusics(items)
  items.length = 0
  const update = await missBroadcast(t, updating, ids)
  for (const id of ids) assert.ok((await store.getListMusics(id)).every(song => song.name === 'new-' + song.id))
  const targets = [...ids, 'default']
  const clearing = store.clearListMusics(targets)
  targets.length = 0
  const clear = await missBroadcast(t, clearing, ids)
  for (const id of ids) assert.deepEqual(await store.getListMusics(id), [])
  const start = changes.length
  for (const late of [move, update, clear]) late()
  assert.equal(changes.length, start)
  assert.equal(store.allMusicList.get('temp'), temp)
})

test('增删、排序、换源和覆盖超时后重新读库，不重放关联增量或大批量重置信号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const listId = 'default'
  lists.musicOverwrite(listId, [track('a'), track('b')])
  store.allMusicList.delete(listId)
  const late = []
  const check = async task => {
    late.push(await missBroadcast(t, task, [listId]))
    assert.deepEqual(await store.getListMusics(listId), lists.getListMusics(listId))
  }
  await store.getListMusics(listId)
  await check(store.addListMusics({ id: listId, musicInfos: [track('c')], addMusicLocationType: 'bottom' }))
  await check(store.removeListMusics({ listId, ids: ['a'] }))
  await check(store.updateListMusicsPosition({ listId, ids: ['c'], position: 0 }))
  const replacing = store.replaceListMusic({ listId, oldId: 'c', musicInfo: track('d'), replaceDuplicate: false })
  await nextTurn()
  // 换源的移除和新增不带请求号，只有最后的定位通知负责确认。
  pending.shift()()
  pending.shift()()
  await check(replacing)
  await check(store.overwriteListMusics({ listId, musicInfos: Array.from({ length: 501 }, (_, i) => track(String(i))) }))
  await confirmed(store.overwriteListMusics({ listId, musicInfos: [track('latest')] }))
  const start = changes.length
  for (const deliver of late) deliver()
  assert.equal(changes.length, start)
  assert.deepEqual(store.allMusicList.get(listId), [track('latest')])
})

for (const mode of ['keep', 'remove']) {
  test('来源更新和解除关联超时修正目录，旧回执不影响重新收藏 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const listId = 'remote-' + mode
    const info = { id: listId, name: 'remote', source: 'wy', sourceListId: '42', locationUpdateTime: 123 }
    lists.createUserLists(0, [info])
    await store.getUserLists()
    await store.getListMusics(listId)
    const ref = { listId, source: info.source, sourceListId: info.sourceListId }
    const update = await missBroadcast(t, store.updateSourceListMusics({ ...ref, mode: 'merge', musicInfos: [track('s')] }), [listId])
    assert.deepEqual(await store.getListMusics(listId), [track('s')])
    const data = require('@renderer/utils/data')
    const position = t.mock.method(data, 'removeListPosition')
    const autoUpdate = t.mock.method(data, 'removeListUpdateInfo')
    const uncollect = await missBroadcast(t, store.uncollectSourceList({ ...ref, name: info.name, mode, expectedMusicIds: ['s'] }), [listId])
    assert.equal(position.mock.callCount(), Number(mode === 'remove'))
    assert.equal(autoUpdate.mock.callCount(), 1)
    const current = () => store.userLists.find(list => list.id === listId)
    const next = { ...info, sourceListId: '99' }
    if (mode === 'remove') {
      assert.equal(current(), undefined)
      await global.lx.event_list.list_create(0, [next])
    } else {
      assert.equal(current().source, undefined)
      assert.equal(current().sourceListId, undefined)
      assert.equal(current().locationUpdateTime, 123)
      assert.deepEqual(await store.getListMusics(listId), [track('s')])
      await global.lx.event_list.list_update([next])
    }
    pending.shift()()
    await confirmed(store.overwriteListMusics({ listId, musicInfos: [track('latest')] }))
    const start = changes.length
    update()
    uncollect()
    uncollect()
    assert.equal(changes.length, start)
    assert.equal(current().sourceListId, '99')
    assert.deepEqual(store.allMusicList.get(listId), [track('latest')])
  })
}

for (const [mode, timeout] of [['keep', false], ['remove', false], ['keep', true], ['remove', true]]) {
  test('等待解除关联时同一 ID 重新收藏，旧通知不清掉新来源 ' + mode + (timeout ? ' 超时' : ' 期限内'), async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const info = { id: 'relinked-' + mode + timeout, name: 'remote', source: 'wy', sourceListId: '42', locationUpdateTime: 1 }
    lists.createUserLists(0, [info])
    await store.getUserLists()
    const task = store.uncollectSourceList({ ...info, listId: info.id, mode, expectedMusicIds: [] })
    await nextTurn()
    const late = pending.shift()
    const next = { ...info, locationUpdateTime: 2 }
    if (mode === 'remove') await global.lx.event_list.list_create(0, [next])
    else await global.lx.event_list.list_update([next])
    pending.shift()()
    await store.getListMusics(info.id)
    const start = changes.length
    if (timeout) {
      t.mock.timers.tick(10_000)
      await assert.rejects(task, /Missing cache update/)
    } else {
      late()
      assert.equal(await task, true)
    }
    late()
    assert.deepEqual(store.userLists.filter(list => list.id === info.id), [next])
    assert.equal(store.allMusicList.has(info.id), false)
    assert.deepEqual(changes.slice(start), [[info.id]])
  })
}

test('退出取消与关闭监听不触发超时回调，未知请求、迟到的拒绝和回执都不生效', async t => {
  const { createCacheWrites, withQuitSignal, CacheWriteInterrupted } = require('@renderer/store/list/cacheWrites')
  const writes = createCacheWrites()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const quit = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const invoke = t.mock.method(require('@common/rendererIpc'), 'rendererInvoke', () => reply.promise)
  const unexpected = t.mock.fn()
  const task = writes.invoke('quit', {}, withQuitSignal(quit.promise, () => unexpected()), { invalidate: unexpected })
  await writes.apply('unknown', unexpected)
  quit.resolve()
  await assert.rejects(task, CacheWriteInterrupted)
  reply.reject(new Error('late IPC failure'))
  await writes.apply(invoke.mock.calls[0].arguments[1].requestId, unexpected)
  invoke.mock.mockImplementation(async() => {})
  const closing = writes.invoke('close', {}, unexpected, { invalidate: unexpected })
  await nextTurn()
  writes.close()
  await assert.rejects(closing, /List listener closed/)
  t.mock.timers.tick(10_000)
  await writes.apply(invoke.mock.calls[1].arguments[1].requestId, unexpected)
  assert.equal(unexpected.mock.callCount(), 0)
})
