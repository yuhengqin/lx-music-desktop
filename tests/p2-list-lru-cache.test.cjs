const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Database = require('better-sqlite3')
const { LIST_IDS } = require('@common/constants')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')
const { searchListMusicCached } = require('@renderer/worker/main/list')

const track = id => ({ id, name: id, singer: 'artist', source: 'kw', interval: '03:00', meta: { songId: id, albumName: '', qualitys: [], _qualitys: {} } })
const tracks = id => [1, 2, 3].map(i => track(id + '-' + i))
const ids = Array.from({ length: 15 }, (_, i) => 'browse-' + i)
const stored = new Map()
const reads = []
const ipc = {
  async rendererInvoke(name, id) {
    assert.equal(name, PLAYER_EVENT_NAME.list_music_get)
    reads.push(id)
    return structuredClone(stored.get(id) ?? tracks(id))
  },
}
function mock(name, exports) {
  require.cache[require.resolve(name)] = { loaded: true, exports }
}

global.window = { lxData: {} }
mock('@common/rendererIpc', ipc)
mock('@renderer/utils/data', {})
mock('@renderer/store/setting', {})
const { playInfo, playMusicInfo, tempPlayList } = require('@renderer/store/player/state')
const cache = require('@renderer/store/list/listManage')
const { allMusicList, getListMusics } = cache
const { getListMusicsFromCache } = require('@renderer/store/list/action')

test.beforeEach(() => {
  allMusicList.clear()
  cache.resetListCacheState()
  stored.clear()
  reads.length = 0
  tempPlayList.length = 0
})

test('访问十五个歌单后按最近使用顺序淘汰，未命中时重新读取完整歌曲', async() => {
  assert.equal(cache.getListCacheLimit(), 12)
  for (const id of ids) await getListMusics(id)
  assert.deepEqual([...allMusicList.keys()], ids.slice(3))
  assert.deepEqual(getListMusicsFromCache(ids[0]), [])
  const fourth = allMusicList.get(ids[3])
  assert.equal(getListMusicsFromCache(ids[3]), fourth)
  assert.equal(await getListMusics(ids[4]), allMusicList.get(ids[4]))
  assert.deepEqual(await getListMusics(ids[0]), tracks(ids[0]))
  assert.deepEqual(reads, [...ids, ids[0]])
  assert.equal(allMusicList.get(ids[3]), fourth)
  assert.ok(!allMusicList.has(ids[5]))
})

test('临时播放 B、展示 C 并浏览其他歌单后，A 的队列、位置和下一首保持不变', async() => {
  Object.assign(playInfo, { playerListId: 'list_A', playIndex: 1, playerPlayIndex: 1 })
  playMusicInfo.listId = 'list_B'
  tempPlayList.push({ listId: 'list_B', musicInfo: tracks('list_B')[0] })
  cache.registerProtectedListIdsProvider(() => [playInfo.playerListId, playMusicInfo.listId, ...tempPlayList.map(item => item.listId)])
  cache.setActiveDisplayListId('list_C')
  const protectedLists = new Map()
  for (const id of ['list_A', 'list_B', 'list_C', LIST_IDS.LOVE, LIST_IDS.TEMP]) protectedLists.set(id, await getListMusics(id))
  for (const id of ids) await getListMusics(id)
  assert.equal(allMusicList.size, 12)
  for (const [id, list] of protectedLists) {
    assert.equal(allMusicList.get(id), list)
    assert.deepEqual(list, tracks(id))
  }
  const queue = await getListMusics(playInfo.playerListId)
  assert.equal(queue, protectedLists.get('list_A'))
  assert.equal(playInfo.playIndex, 1)
  assert.equal(playInfo.playerPlayIndex, 1)
  assert.equal(queue[playInfo.playerPlayIndex + 1].id, 'list_A-3')
})

test('保护项超过上限时全部保留，旧页面释放不影响新页面', async() => {
  const releaseOld = cache.setActiveDisplayListId('page')
  const release = cache.setActiveDisplayListId('page')
  releaseOld()
  for (const id of ['page', LIST_IDS.LOVE, LIST_IDS.TEMP]) await getListMusics(id)
  cache.setListCacheLimit(0)
  assert.equal(cache.getListCacheLimit(), 1)
  assert.equal(allMusicList.size, 3)
  release()
  assert.deepEqual([...allMusicList.keys()], [LIST_IDS.LOVE, LIST_IDS.TEMP])
})

test('同一歌单并发排序和同步，重复释放及同步失败不会提前解除保护或遗留锁定', async t => {
  cache.setListCacheLimit(2)
  const list = await getListMusics('edit')
  const sort = Promise.withResolvers()
  const listeners = new Map()
  ipc.rendererOn = (name, fn) => listeners.set(name, fn)
  ipc.rendererOff = name => listeners.delete(name)
  t.after(cache.registerListAction({}))
  const sync = Promise.withResolvers()
  const secondSync = Promise.withResolvers()
  const pending = [sync, secondSync]
  const read = ipc.rendererInvoke
  t.mock.method(ipc, 'rendererInvoke', async(name, data) => {
    if (name === PLAYER_EVENT_NAME.list_source_update) {
      const updatedAt = await pending.shift().promise
      listeners.get(PLAYER_EVENT_NAME.list_music_overwrite)({
        params: { listId: data.listId, requestId: data.requestId, musicInfos: tracks(data.listId).reverse() },
      })
      return updatedAt
    }
    if (name === PLAYER_EVENT_NAME.list_music_update_position) {
      await sort.promise
      listeners.get(name)({ params: data })
      return
    }
    return read(name, data)
  })
  const unpin = cache.pinListCache('edit')
  const sorting = cache.updateListMusicsPosition({ listId: 'edit', position: 0, ids: ['edit-3', 'edit-2'] })
  const syncing = cache.updateSourceListMusics({ listId: 'edit' })
  const secondWrite = cache.updateSourceListMusics({ listId: 'edit' })
  unpin()
  unpin()
  sync.reject(new Error('同步失败'))
  await assert.rejects(syncing, /同步失败/)
  for (const id of ids) await getListMusics(id)
  assert.equal(allMusicList.get('edit'), list)
  sort.resolve()
  await sorting
  assert.deepEqual(list, tracks('edit').reverse())
  await getListMusics('other')
  await getListMusics('another')
  assert.equal(allMusicList.get('edit'), list)
  secondSync.resolve(3)
  assert.equal(await secondWrite, 3)
  await getListMusics('last')
  // 来源更新的实际通知会刷新访问顺序，再访问一张歌单才淘汰刚解除保护的条目。
  await getListMusics('after-release')
  assert.ok(!allMusicList.has('edit'))
})

test('已淘汰的歌单编辑后重新读取并换版搜索', async() => {
  cache.setListCacheLimit(1)
  const query = { listId: 'edit', version: 1, text: '新歌' }
  const search = list => searchListMusicCached({ ...query, items: list.map(({ id, name, singer, meta }) => ({ id, name, singer, albumName: meta.albumName })) })
  assert.deepEqual(search(await getListMusics('edit')).results, [])
  await getListMusics('other')
  assert.ok(!allMusicList.has('edit'))
  stored.set('edit', [...tracks('edit'), track('新歌')])
  const updated = await getListMusics('edit')
  assert.deepEqual(updated, stored.get('edit'))
  query.version++
  assert.equal(searchListMusicCached(query).hit, false)
  assert.deepEqual(search(updated).results, [{ id: '新歌', index: 3 }])
})

test('SQLite 全量覆盖和同步读取保持上限，淘汰后增删、移动、改名、排序及清空均落盘', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-list-lru-'))
  const db = new Database(path.join(dir, 'lists.sqlite'))
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  for (const schema of require('@main/worker/dbService/tables').default.values()) db.exec(schema)
  mock('@main/worker/dbService/db', { getDB: () => db })
  const lists = require('@main/worker/dbService/modules/list')
  const userList = ids.map(id => ({ id, name: id, source: null, sourceListId: null, locationUpdateTime: null, list: tracks(id) }))
  const defaultList = tracks('default')
  const loveList = tracks('love')
  lists.setMusicListCacheLimit(12)
  lists.listDataOverwrite({ defaultList, loveList, tempList: [], userList })
  assert.equal(lists.getMusicListCacheSize(), 12)
  const get = lists.getListMusics
  for (const id of ids) assert.deepEqual(get(id), tracks(id))
  assert.equal(lists.getMusicListCacheSize(), 12)
  assert.equal(get(LIST_IDS.DEFAULT), defaultList)
  assert.equal(get(LIST_IDS.LOVE), loveList)
  const [a, b] = ids
  const first = get(a)
  assert.notEqual(first, userList[0].list)
  assert.deepEqual(first, tracks(a))
  const second = get(b)
  for (const id of ids.slice(2, 10)) get(id)
  assert.equal(get(a), first)
  get(ids[10])
  assert.equal(get(a), first)
  assert.notEqual(get(b), second)
  assert.deepEqual(lists.getListDataForSync(false).userList.map(item => item.list), ids.map(tracks))

  // 每次操作前后都淘汰两个目标，强制从 SQLite 回读。
  function evictTargets() {
    for (const id of ids.slice(2)) get(id)
    assert.equal(lists.getMusicListCacheSize(), 12)
  }
  const expected = tracks(a)
  const extra = track('extra')
  evictTargets()
  lists.musicsAdd(a, [extra], 'bottom')
  expected.push(extra)
  evictTargets()
  assert.deepEqual(get(a), expected)
  evictTargets()
  lists.musicsRemove(a, [expected[1].id])
  expected.splice(1, 1)
  evictTargets()
  assert.deepEqual(get(a), expected)
  evictTargets()
  lists.musicsMove(a, b, [extra], 'top')
  expected.pop()
  evictTargets()
  assert.deepEqual(get(a), expected)
  assert.deepEqual(get(b), [extra, ...tracks(b)])
  evictTargets()
  expected[0].name = '改名'
  lists.musicsUpdate([{ id: a, musicInfo: expected[0] }])
  evictTargets()
  assert.deepEqual(get(a), expected)
  evictTargets()
  lists.musicsPositionUpdate(a, 0, [expected[1].id])
  evictTargets()
  assert.deepEqual(get(a), expected.reverse())
  evictTargets()
  lists.musicsClear([a, b])
  evictTargets()
  assert.deepEqual(get(a), [])
  assert.deepEqual(get(b), [])
  lists.setMusicListCacheLimit(1)
  assert.equal(lists.getMusicListCacheSize(), 2)
  assert.equal(get(LIST_IDS.DEFAULT), defaultList)
  assert.equal(get(LIST_IDS.LOVE), loveList)
})

test('移动歌单的渲染通知沿用写库时间及 ID 顺序，已删除的歌单安全跳过', t => {
  const listeners = new Map()
  ipc.rendererOn = (name, fn) => listeners.set(name, fn)
  ipc.rendererOff = name => listeners.delete(name)
  t.after(cache.registerListAction({}))
  const { userLists } = cache
  userLists.splice(0, userLists.length, ...['a', 'b', 'c'].map(id => ({ id, name: id, locationUpdateTime: null })))
  listeners.get(PLAYER_EVENT_NAME.list_update_position)({ params: { position: 0, ids: ['b', 'removed', 'c'], locationUpdateTime: 456 } })
  assert.deepEqual(userLists.map(({ id, locationUpdateTime }) => [id, locationUpdateTime]), [['b', 456], ['c', 456], ['a', null]])
})

test('后台只释放可重建的非活动歌单，保留播放、当前页面、临时和未完成写入', async() => {
  for (const id of ['old', 'view', 'playing', 'writing', LIST_IDS.TEMP]) await getListMusics(id)
  cache.registerProtectedListIdsProvider(() => ['playing'])
  cache.setActiveDisplayListId('view')
  const release = cache.pinListCache('writing')
  assert.equal(cache.trimListCache(), 'view')
  assert.deepEqual([...allMusicList.keys()], ['view', 'playing', 'writing', LIST_IDS.TEMP])
  release()
  cache.trimListCache()
  assert.equal(allMusicList.has('writing'), false)
  assert.deepEqual(await getListMusics('old'), tracks('old'))
})

test('关闭搜索框只释放搜索保护，当前歌单和新打开的搜索互不影响', () => {
  cache.setActiveDisplayListId('view')
  assert.equal(cache.getActiveSearchId(), null)
  const release = cache.keepSearchIndex('view')
  assert.equal(cache.getActiveSearchId(), 'view')
  const close = cache.keepSearchIndex('another')
  release()
  assert.equal(cache.getActiveSearchId(), 'another')
  close()
  assert.equal(cache.getActiveSearchId(), null)
  assert.equal(cache.trimListCache(), 'view')
})
