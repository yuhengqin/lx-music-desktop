const test = require('node:test')
const assert = require('node:assert/strict')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')
const listCache = require('@renderer/store/list/listManage/cache')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }

const mountBackground = (t, cache, rendererInvoke, releaseIdleWorker) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let unmount
  global.document = Object.assign(new EventTarget(), { hidden: false })
  global.window = { lx: { worker: { main: 'main', download: 'download' } } }
  t.after(() => { delete global.window; delete global.document })
  stub('@common/utils/vueTools', { onBeforeUnmount(fn) { unmount = fn } })
  stub('@common/rendererIpc', { rendererInvoke })
  stub('@renderer/store/player/state', { playInfo: { playerListId: 'playing' } })
  stub('@renderer/store/list/listManage/cache', cache)
  stub('@renderer/worker/utils', { releaseIdleWorker })
  delete require.cache[require.resolve('@renderer/core/useApp/useBackground')]
  require('@renderer/core/useApp/useBackground').default()
  const hide = hidden => {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  return { hide, unmount }
}

test('短暂隐藏不清缓存，持续隐藏分时回收，显示和卸载取消后续检查', t => {
  const events = []
  let search = 'view'
  const { hide, unmount } = mountBackground(t, { trimListCache: () => 'view', getActiveSearchId: () => search },
    async(name, params) => { events.push([name, params]) }, async name => { events.push(name) })
  hide(true)
  t.mock.timers.tick(29000)
  hide(false)
  t.mock.timers.tick(120000)
  assert.deepEqual(events, [])
  hide(true)
  t.mock.timers.tick(30000)
  const trim = [PLAYER_EVENT_NAME.list_trim, { playing: 'playing', display: 'view', search: 'view' }]
  assert.deepEqual(events, [trim])
  search = null
  t.mock.timers.tick(90000)
  const closed = [PLAYER_EVENT_NAME.list_trim, { playing: 'playing', display: 'view', search: null }]
  assert.deepEqual(events, [trim, closed, 'main', 'download'])
  unmount()
  t.mock.timers.tick(120000)
  assert.equal(events.length, 4)
})

let db
let worker
const openWorker = t => {
  const Database = require('better-sqlite3')
  db = new Database(':memory:')
  t.after(() => db.close())
  for (const sql of require('@main/worker/dbService/tables').default.values()) db.exec(sql)
  if (worker) return
  stub('@main/worker/dbService/db', { getDB: () => db })
  stub('@main/worker/utils/worker', { exposeWorker(api) { worker = api } })
  require('@main/worker/dbService')
}

test('L2 数据库 Worker 的 trimPlaylistCaches 释放来源编辑缓存，下一笔先完整核对', t => {
  openWorker(t)
  const info = { id: 'idle', name: 'idle', source: 'kw', sourceListId: '42', locationUpdateTime: null }
  const add = id => worker.musicsAdd(info.id, [{ id, name: id, singer: '', interval: null, source: 'kw', meta: {} }], 'bottom')
  worker.createUserLists(0, [info])
  worker.updateSourceList({ ...info, listId: info.id, musicInfos: [], mode: 'overwrite' }, 'bottom')
  add('a')
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  const reads = t.mock.method(helper, 'queryMusicIds')
  add('b')
  assert.equal(reads.mock.callCount(), 0)
  const version = worker.getLibraryRevision()
  worker.trimPlaylistCaches('playing', 'view', 'view')
  assert.equal(worker.getLibraryRevision(), version)
  add('c')
  assert.equal(reads.mock.callCount(), 1)
  add('d')
  assert.equal(reads.mock.callCount(), 1)
  assert.deepEqual(worker.getSourceListSyncState(info.id).appliedIds, ['a', 'b', 'c', 'd'])
})

test('Y1 隐藏 30 秒后 trimPlaylistCaches 释放全部快照片段，保留播放列表也不会保留片段', t => {
  openWorker(t)
  const { getSnapshotCacheStats } = require('@main/worker/dbService/modules/list/snapshotCache')
  worker.musicOverwrite('default', [{ id: 'a', name: '歌曲', singer: '', interval: null, source: 'kw', meta: {} }])
  const { hide, unmount } = mountBackground(t, { trimListCache: () => 'default', getActiveSearchId: () => null },
    async(name, params) => worker.trimPlaylistCaches(params.playing, params.display, params.search), async() => {})
  const { stats, ...first } = worker.getVersionedListSnapshot({ includeJson: true })
  assert.equal(stats.cachedLists, 2)
  assert.ok(stats.cacheBytes > 4)
  hide(true)
  t.mock.timers.tick(29999)
  assert.equal(getSnapshotCacheStats().cacheBytes, stats.cacheBytes)
  t.mock.timers.tick(1)
  assert.deepEqual(getSnapshotCacheStats(), { cacheBytes: 0, cachedLists: 0 })
  const { stats: after, ...rebuilt } = worker.getVersionedListSnapshot({ includeJson: true })
  assert.equal(after.missLists, 2)
  assert.deepEqual(rebuilt, first)
  unmount()
})

test('S2 停留在歌单不保护预热索引，隐藏 30、120、150 秒后重建，打开的搜索仍可恢复', async t => {
  openWorker(t)
  const listId = 'default'
  const trims = []
  const releases = []
  const { hide, unmount } = mountBackground(t, listCache, async(name, params) => {
    trims.push([name, params.display, params.search])
    worker.trimPlaylistCaches(params.playing, params.display, params.search)
  }, async name => { releases.push(name) })
  const releaseDisplay = listCache.setActiveDisplayListId(listId)
  t.after(releaseDisplay)
  const tracks = Array.from({ length: 1100 }, (_, i) => ({
    id: 'id' + i, name: '歌曲' + i, singer: '', interval: null, source: 'kw', meta: { songId: i },
  }))
  worker.musicsAdd(listId, tracks, 'bottom')
  const { revision } = await worker.queryPlaylist({ type: 'summary', listId })
  const prepare = { type: 'prepareSearch', listId, revision }
  const { PlaylistOrder } = require('@main/worker/dbService/modules/query/playlistOrder')
  const read = t.mock.method(PlaylistOrder.prototype, 'read')
  const blocks = () => read.mock.calls.filter(call => call.arguments[0] === 'search').length
  for (const seconds of [30, 120, 150]) {
    worker.trimPlaylistCaches(null, null, null)
    const before = blocks()
    await worker.queryPlaylist({ ...prepare, speculativeToken: 'idle-' + seconds })
    assert.equal(blocks(), before + 3)
    assert.equal(listCache.getActiveSearchId(), null)
    hide(true)
    t.mock.timers.tick(30000)
    if (seconds >= 120) t.mock.timers.tick(90000)
    if (seconds === 150) t.mock.timers.tick(30000)
    hide(false)
    assert.deepEqual(trims.splice(0), Array(seconds >= 120 ? 2 : 1).fill([PLAYER_EVENT_NAME.list_trim, listId, null]))
    assert.deepEqual(releases.splice(0), seconds >= 120 ? ['main', 'download'] : [])
    assert.equal((await worker.queryPlaylist(prepare)).indexed, tracks.length)
    assert.equal(blocks(), before + 6)
  }
  const closeSearch = listCache.keepSearchIndex(listId)
  const before = blocks()
  hide(true)
  t.mock.timers.tick(30000)
  t.mock.timers.tick(90000)
  t.mock.timers.tick(30000)
  hide(false)
  const result = await worker.queryPlaylist({ type: 'search', listId, revision, text: '歌曲1099', offset: 0, limit: 1 })
  assert.deepEqual(result.indices, [1099])
  assert.equal(blocks(), before)
  closeSearch()
  unmount()
})
