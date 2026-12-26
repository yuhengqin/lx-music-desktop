const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: flush } = require('node:timers/promises')
const vue = require('vue')
const { AppEvent } = require('@renderer/event/appEvent')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const bus = new AppEvent()
global.window = { app_event: bus, i18n: { t: key => key }, lxData: {}, lx: { apiInitPromise: [Promise.resolve(true), true] } }
const appSetting = vue.reactive({ 'player.togglePlayMethod': 'list', 'player.playQuality': '128k', 'player.isSavePlayTime': true })
const dislikeInfo = vue.shallowReactive({ rules: '' })
const account = vue.shallowRef({ revision: 1 })
const song = id => ({
  id,
  name: id,
  singer: 'Singer',
  source: 'wy',
  interval: '01:40',
  meta: { songId: id, albumName: 'Album', _qualitys: { '128k': {} }, picUrl: 'cover' },
})
let ids, blocked, revision, intercept, write, resolveUrl, saved, tick
const queries = []
const loads = []
const alerts = []
const cacheWrites = []
const preparations = []
const query = async request => {
  const { type, id, offset, limit } = request
  const index = ids.indexOf(id)
  const response = { type, revision }
  if (request.revision && request.revision !== revision) throw new Error('PLAYLIST_STALE')
  switch (type) {
    case 'ids': return { ...response, ids: ids.slice(), blockedIds: request.rules ? [...blocked] : [] }
    case 'index': return { ...response, index }
    case 'track': return { ...response, total: ids.length, index, track: index < 0 ? null : song(id) }
    case 'tracks':
      assert.ok(request.ids.length <= 500)
      return { ...response, tracks: request.ids.map(song) }
    case 'page':
      assert.ok(limit <= 500)
      return { ...response, total: ids.length, rows: ids.slice(offset, offset + limit).map(id => ({ id, name: id, source: 'wy', songId: id, albumName: 'Album' })) }
    default: assert.fail(type)
  }
}

stub('@common/utils/vueTools', { ...vue, onBeforeUnmount() {} })
stub('@common/rendererIpc', {
  async rendererInvoke(name, request) {
    assert.equal(name, PLAYER_EVENT_NAME.list_query)
    queries.push(request)
    return intercept?.(request) ?? query(request)
  },
})
stub('@common/utils', { throttle: fn => fn, log: { error: assert.fail } })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/store/heartMode/account', { account })
stub('@renderer/store/dislikeList', { dislikeInfo })
stub('@renderer/core/dislikeList', {
  hasDislike: music => blocked.has(music.id),
  initDislikeInfo() {},
  registerRemoteDislikeAction() {},
})
stub('@renderer/store/download/state', { downloadList: [] })
stub('@renderer/store/download/action', { getDownloadList: assert.fail })
stub('@renderer/store/list/state', { defaultList: { id: 'default' }, allMusicList: new Map() })
stub('@renderer/store/list/action', {
  getListMusics: assert.fail,
  getListMusicsFromCache: () => [],
  addListMusics: async(...args) => write(...args),
  getUserLists: async() => [],
  registerAction() {},
})
stub('@renderer/utils', { getRandom: () => 0 })
stub('@renderer/utils/musicSdk', { init() {} })
stub('@renderer/utils/musicSdk/wy/heartMode', { unwrapMusicInfo: item => item })
stub('@renderer/core/useApp/useInitUserApi', () => async() => {})
stub('@renderer/core/player/heartMode', { exitHeart() {}, cancelPreparation() {} })
stub('@renderer/core/player/heartResume', {})
stub('@renderer/plugins/Dialog', { dialog: msg => alerts.push(msg) })
stub('@renderer/utils/ipc', {
  getPlayInfo: async() => saved,
  getHeartQueue: async() => null,
  savePlayInfo() {},
  async getMusicUrlCache() { return null },
  async saveMusicUrlCache(entry) { cacheWrites.push(entry); return true },
})
stub('@renderer/plugins/player', {
  async setResource(url) { loads.push(url) },
  setStop() {},
  setPause() {},
  isEmpty: () => true,
  getCurrentTime: () => 98,
  getOutputDeviceId: () => 'default',
  releaseStandbyResource() {},
  prepareStandbyResource: async() => ({ status: 'ready', deviceId: 'default' }),
  onTimeupdate(fn) { tick = fn },
})
stub('@renderer/core/music', {
  getMusicUrl: async({ musicInfo }) => 'normal-' + musicInfo.id,
  getPicPath: async() => '',
  getLyricInfo: async() => ({ rawlrcInfo: {} }),
})
stub('@renderer/core/music/utils', {
  getPlayQuality: quality => quality,
  async handleGetOnlineMusicUrl(request) {
    preparations.push(request)
    return resolveUrl(request)
  },
})
const state = require('@renderer/store/player/state')
const { playMusicInfo, playInfo, attempts } = state
const { addTempPlayList } = require('@renderer/store/player/action')
const { sequence, ensureSequence } = require('@renderer/store/player/sequence')
const { invalidatePlaylistReads } = require('@renderer/store/list/playlistQuery')
const { clearUrlCache, bumpProviderRevision } = require('@renderer/core/music/urlCache')
const player = require('@renderer/core/player')
const { queueOpen, ordinaryCandidate, queueView, moveQueueRow, removeQueueRow } = require('@renderer/core/player/playQueue')
const { useQueueWindow } = require('@renderer/core/player/queueWindow')
const usePlay = require('@renderer/components/material/OnlineList/usePlay').default
const init = require('@renderer/core/useApp/useDataInit').default()
require('@renderer/core/useApp/usePlayer/useWatchList').default()
const current = () => playMusicInfo.musicInfo?.id
const preview = async() => (await player.getNextPlayMusicInfo())?.musicInfo.id
const update = next => {
  ids = next
  revision += 'x'
  invalidatePlaylistReads(['default'])
  bus.myListUpdate(['default'])
}

test.beforeEach(async() => {
  player.clearPlayQueue()
  queueOpen.value = false
  attempts.current = 0
  state.recovery.paused = false
  window.lx.isPlayedStop = false
  ids = ['a', 'b', 'c', 'd']
  revision = 'r1'
  blocked = new Set()
  dislikeInfo.rules = ''
  appSetting['player.togglePlayMethod'] = 'list'
  appSetting['player.playQuality'] = '128k'
  appSetting['player.startupAutoPlay'] = false
  account.value = { revision: 1 }
  intercept = write = resolveUrl = saved = undefined
  clearUrlCache()
  invalidatePlaylistReads()
  await flush()
  queries.length = loads.length = alerts.length = preparations.length = cacheWrites.length = 0
})

test('冷启动按 ID 单曲恢复，自动续播让位给后到的主动选曲', async() => {
  saved = { listId: 'default', musicId: 'c', index: 1, time: 36, maxTime: 100 }
  await init()
  assert.equal(current(), 'c')
  assert.equal(playInfo.playIndex, 2)
  assert.deepEqual(queries.map(q => q.type), ['track'])
  assert.deepEqual(loads, [])
  player.clearPlayQueue()
  attempts.current = 0
  appSetting['player.startupAutoPlay'] = true
  const delayed = Promise.withResolvers()
  intercept = req => req.id === 'c' ? delayed.promise : null
  const restoring = init()
  await flush()
  await player.playListById('default', 'd')
  delayed.resolve(await query({ type: 'track', id: 'c' }))
  await restoring
  await flush()
  assert.equal(current(), 'd')
  assert.deepEqual(loads, ['normal-d'])
})

test('冷启动跳过已删歌单，手动点播同一歌单仍提示读取失败', async t => {
  const errors = t.mock.method(console, 'error', () => {})
  saved = { listId: 'removed', musicId: 'c', index: 2, time: 36, maxTime: 100 }
  appSetting['player.startupAutoPlay'] = true
  intercept = () => Promise.reject(new Error('PLAYLIST_NOT_FOUND'))
  await init()
  assert.equal(queries[0].listId, 'removed')
  assert.equal(await player.playStoredTrack('removed', saved.index, { resume: saved }), false)
  assert.equal(current(), undefined)
  assert.equal(state.statusText.value, '')
  assert.equal(errors.mock.callCount(), 0)
  assert.equal(await player.playListById('removed', 'c'), false)
  assert.equal(state.statusText.value, 'list__load_failed')
  assert.equal(errors.mock.callCount(), 1)
  assert.deepEqual(loads, [])
})

test('启动恢复遇到其他读取错误仍提示失败', async t => {
  t.mock.method(console, 'error', () => {})
  intercept = () => Promise.reject(new Error('PLAYLIST_INCONSISTENT'))
  assert.equal(await player.playStoredTrack('default', 'a', { resume: { time: 36, maxTime: 100 } }), false)
  assert.equal(state.statusText.value, 'list__load_failed')
  assert.equal(current(), undefined)
})

test('下标取一行，版本过期后按原 ID 重定位，缺失不串歌', async() => {
  intercept = request => {
    if (request.type !== 'track' || !request.revision) return
    revision = 'r2'
    ids = ['b', 'c', 'a']
    return query(request)
  }
  await player.playList('default', 1)
  assert.equal(current(), 'b')
  assert.equal(playInfo.playIndex, 0)
  assert.deepEqual(queries.map(q => q.type), ['page', 'track', 'track'])
  assert.equal(queries[0].limit, 1)
  await player.playListById('default', 'removed')
  assert.equal(current(), 'b')
  await player.playStoredTrack('default', 700, { clamp: true })
  assert.equal(current(), 'a')
})

for (const grows of [true, false]) {
  test('-play 越界回查末行时歌单' + (grows ? '增长，重新使用原下标' : '缩短，重新定位末行') + '，随后重排仍按 ID 播放', async() => {
    intercept = request => {
      if (request.type === 'page' && request.revision === 'r1') {
        revision = 'r2'
        ids = grows ? ['a', 'b', 'c', 'd', 'e', 'f'] : ['a', 'e']
      } else if (request.type === 'track' && request.revision === 'r2') {
        revision = 'r3'
        ids = ['e', 'a', 'b', 'c', 'd', 'f']
      }
    }
    assert.equal(await player.playStoredTrack('default', 4, { clamp: true }), true)
    assert.equal(current(), 'e')
    assert.equal(playInfo.playIndex, 0)
    assert.deepEqual(queries.map(q => q.offset ?? q.id), grows ? [4, 3, 4, 'e', 'e'] : [4, 3, 4, 1, 'e', 'e'])
  })
}

test('-play 回查末行连续过期只重算一次，仍失败则提示', async t => {
  t.mock.method(console, 'error', () => {})
  intercept = request => {
    if (request.revision === 'r1') revision = 'r2'
    else if (request.revision === 'r2') revision = 'r3'
  }
  assert.equal(await player.playStoredTrack('default', 4, { clamp: true }), false)
  assert.deepEqual(queries.map(q => q.offset), [4, 3, 4, 3])
  assert.equal(state.statusText.value, 'list__load_failed')
  assert.equal(current(), undefined)
})

test('-play 回查末行时暂停，迟到的过期响应不重试也不报错', async() => {
  const gate = Promise.withResolvers()
  intercept = request => request.revision ? gate.promise : null
  const opening = player.playStoredTrack('default', 4, { clamp: true })
  await flush()
  player.pause()
  gate.reject(new Error('PLAYLIST_STALE'))
  assert.equal(await opening, false)
  assert.deepEqual(queries.map(q => q.offset), [4, 3])
  assert.equal(state.statusText.value, '')
  assert.equal(current(), undefined)
})

for (const action of ['点播', '暂停', '停止', '清空', '下一首']) {
  test('同单迟到查询不能覆盖' + action, async() => {
    await player.playListById('default', 'a')
    const gate = Promise.withResolvers()
    intercept = req => req.type === 'track' && req.id === 'd' ? gate.promise : null
    const old = player.playListById('default', 'd')
    if (action === '点播') await player.playListById('default', 'c')
    else if (action === '暂停') player.pause()
    else if (action === '停止') player.stop()
    else if (action === '清空') player.clearPlayQueue()
    else await player.playNext()
    gate.resolve(await query({ type: 'track', id: 'd' }))
    await old
    await flush()
    assert.equal(current(), { 点播: 'c', 暂停: 'a', 停止: 'a', 清空: undefined, 下一首: 'b' }[action])
    assert.ok(!loads.includes('normal-d'))
  })
}

for (const action of ['点播目标已删除', '跳播目标被移除', '在线点播写入失败']) {
  test(action + '，先发的自动切歌不能抢播', async t => {
    await player.playListById('default', 'a')
    const gate = Promise.withResolvers()
    intercept = req => req.type === 'track' && req.id === 'b' ? gate.promise : null
    const next = player.playNext(true)
    await flush()
    assert.equal(queries.at(-1).id, 'b')
    if (action === '点播目标已删除') {
      assert.equal(await player.playStoredTrack('default', 'removed'), false)
    } else if (action === '跳播目标被移除') {
      const jump = player.jumpQueue('list:d')
      assert.equal(queries.at(-1).id, 'd')
      removeQueueRow('list:d')
      await jump
    } else {
      t.mock.method(console, 'error', () => {})
      write = async() => { throw new Error('write failed') }
      resolveUrl = async() => null
      usePlay({ list: [song('d')] }, assert.fail).actions.play(0)
      await flush()
      assert.deepEqual(alerts, ['list__load_failed'])
    }
    gate.resolve(await query({ type: 'track', id: 'b' }))
    await next
    await flush()
    assert.equal(current(), 'a')
    assert.deepEqual(loads, ['normal-a'])
  })
}

for (const found of [true, false]) {
  test('点播后原曲才自然结束，等待点播' + (found ? '成功后让位' : '失败后继续原队列'), async() => {
    await player.playListById('default', 'a')
    const gate = Promise.withResolvers()
    const id = found ? 'd' : 'removed'
    intercept = req => req.id === id ? gate.promise : null
    const opening = player.playStoredTrack('default', id)
    const next = player.playNext(true, { naturalEnd: true })
    await flush()
    assert.equal(current(), 'a')
    assert.deepEqual(queries.map(q => q.id), ['a', id])
    gate.resolve(await query({ type: 'track', id }))
    assert.equal(await opening, found)
    await next
    await flush()
    assert.equal(current(), found ? 'd' : 'b')
    assert.deepEqual(loads, ['normal-a', found ? 'normal-d' : 'normal-b'])
  })
}

test('普通候选延迟时插播优先，预览、跳播迟到和队列编辑不抢播', async() => {
  await player.playListById('default', 'a')
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'track' && req.id === 'b' ? gate.promise : null
  const next = player.playNext(true)
  await flush()
  addTempPlayList([{ listId: null, musicInfo: song('insert') }])
  gate.resolve(await query({ type: 'track', id: 'b' }))
  await next
  assert.equal(current(), 'insert')
  assert.equal(await preview(), 'b')
  const later = Promise.withResolvers()
  intercept = req => req.type === 'track' && req.id === 'd' ? later.promise : null
  const jump = player.jumpQueue('list:d')
  removeQueueRow('list:d')
  later.resolve(await query({ type: 'track', id: 'd' }))
  await jump
  assert.equal(current(), 'insert')
  await player.playNext()
  assert.equal(current(), 'b')
})

test('同步重排只修正位置，移除锚点后沿旧位置继续，整单删除才结束', async() => {
  await player.playListById('default', 'b')
  assert.equal(await preview(), 'c')
  update(['b', 'a', 'c', 'd'])
  await flush()
  assert.equal(playInfo.playIndex, 0)
  assert.equal(await preview(), 'a')
  assert.deepEqual(loads, ['normal-b'])
  update(['a', 'c', 'd'])
  await flush()
  assert.equal(current(), 'a')
  intercept = () => Promise.reject(new Error('PLAYLIST_NOT_FOUND'))
  update([])
  await flush()
  assert.equal(current(), undefined)
})

test('换版时丢弃旧候选并重新定位，修改屏蔽规则后淘汰预览', async() => {
  await player.playListById('default', 'a')
  const gate = Promise.withResolvers()
  intercept = req => req.id === 'b' && req.revision === 'r1' ? gate.promise : null
  const next = player.playNext()
  await flush()
  update(['a', 'c', 'b', 'd'])
  gate.resolve({ type: 'track', revision: 'r1', track: song('b'), index: 1 })
  await next
  assert.equal(current(), 'c')
  assert.equal(await preview(), 'b')
  blocked.add('b')
  dislikeInfo.rules = 'b'
  assert.equal(await preview(), 'd')
  await player.playNext(true)
  assert.equal(current(), 'd')
  assert.equal(queries.at(-2).rules, 'b')
})

test('五万首有屏蔽歌单只读一次 ID 和相邻单曲，重复候选与预载不再跨进程', async t => {
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  blocked = new Set(ids.slice(20001, 30000))
  dislikeInfo.rules = 'blocked'
  await player.playListById('default', '20000')
  assert.equal(await preview(), '30000')
  const samples = []
  for (let i = 0; i < 100; i++) {
    const start = performance.now()
    const id = ordinaryCandidate(true, true).id
    samples.push(performance.now() - start)
    assert.equal(id, '30000')
    assert.equal(await preview(), id)
  }
  samples.sort((a, b) => a - b)
  t.diagnostic('5 万首候选，预热后 100 次，P50 ' + samples[49].toFixed(4) + ' ms，P95 ' + samples[94].toFixed(4) + ' ms，最大 ' + samples.at(-1).toFixed(4) + ' ms')
  const view = queueView()
  assert.equal(view.total, 40001)
  assert.equal(view.items.size, 1)
  assert.equal(view.keyAt(20001), 'list:30000')
  assert.equal(view.indexOf('list:30000'), 20001)
  await player.playNext(true)
  assert.deepEqual(queries.map(q => q.type), ['track', 'ids', 'track'])
  assert.equal(playInfo.playIndex, 30000)
  assert.equal(sequence.value.local, undefined)
})

test('队列只为可见范围取摘要，快速滚动后丢弃迟到页面，菜单再取完整歌曲', async t => {
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  await player.playListById('default', '25000')
  const model = scope.run(useQueueWindow)
  assert.equal(queries.length, 1)
  queueOpen.value = true
  await flush()
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'page' && req.offset === 0 ? gate.promise : null
  const pages = model.pages.value
  assert.equal(pages.total, 50000)
  pages.range(0, 12)
  pages.range(49988, 50000)
  await flush()
  gate.resolve(await query({ type: 'page', offset: 0, limit: 12 }))
  await flush()
  assert.equal(pages.get(0), undefined)
  assert.equal(pages.get(49999).song.id, '49999')
  assert.equal(pages.get(49999).song.meta.picUrl, undefined)
  assert.equal((await model.resolveSong('list:49999')).meta.picUrl, 'cover')
  assert.equal(queries.filter(q => q.type === 'track').length, 2)
  assert.deepEqual(queries.filter(q => q.type === 'page').map(q => q.limit), [12, 12])
  moveQueueRow('list:49999', 'list:25001')
  model.pages.value.range(25000, 25007)
  await flush()
  assert.equal(model.pages.value.get(25001).song.id, '49999')
  queueOpen.value = false
  await flush()
  assert.equal(await model.resolveSong('list:49999'), undefined)
})

test('分页随机队列预览、跳播、回退和跨轮只保留 ID，热缓存有界', async() => {
  ids = Array.from({ length: 32 }, (_, i) => String(i))
  appSetting['player.togglePlayMethod'] = 'random'
  await player.playListById('default', '5')
  await ensureSequence()
  const order = queueView().keys
  assert.equal(order[0], 'list:5')
  for (const key of order.slice(1)) {
    assert.equal('list:' + await preview(), key)
    await player.playNext()
    assert.equal('list:' + current(), key)
  }
  const first = await preview()
  await player.playNext()
  assert.equal(current(), first)
  await player.playPrev()
  assert.deepEqual(queueView().keys, order)
  assert.ok(sequence.value.hot.size <= 4)
  assert.equal(state.playedList.length, 0)
})

for (const action of ['成功', '换源', '过期', '暂停', '写失败', '新点播', '清缓存']) {
  test('在线点播并行准备和写入确认，' + action, async t => {
    const gate = Promise.withResolvers()
    write = () => gate.promise
    resolveUrl = async({ musicInfo, quality }) => ({
      musicInfo, quality, isFromCache: false, url: 'prepared', expiresAt: action === '过期' ? Date.now() - 1 : Date.now() + 60000,
    })
    const start = song('c')
    const { actions } = usePlay({ list: [start] }, assert.fail)
    actions.play(0)
    await flush()
    assert.equal(preparations.length, 1)
    assert.deepEqual(loads, [])
    assert.deepEqual(cacheWrites, [])
    assert.equal(current(), undefined)
    if (action === '换源') bumpProviderRevision('new')
    if (action === '暂停') player.pause()
    if (action === '新点播') await player.playListById('default', 'b')
    if (action === '清缓存') clearUrlCache()
    if (action === '写失败') {
      t.mock.method(console, 'error', () => {})
      gate.reject(new Error('write failed'))
    } else gate.resolve()
    await flush()
    const started = !['暂停', '写失败', '新点播'].includes(action)
    assert.equal(current(), started ? 'c' : action === '新点播' ? 'b' : undefined)
    assert.deepEqual(loads, started ? [action === '成功' ? 'prepared' : 'normal-c'] : action === '新点播' ? ['normal-b'] : [])
    assert.equal(cacheWrites.length, Number(action === '成功'))
    assert.equal(preparations[0].signal.aborted, true)
    assert.equal(alerts.length, Number(action === '写失败'))
  })
}

test('手动上一首读取期间的原曲结束通知不能覆盖手动选择', async() => {
  await player.playListById('default', 'c')
  const gate = Promise.withResolvers()
  intercept = req => req.id === 'b' ? gate.promise : null
  const previous = player.playPrev()
  await flush()
  await player.playNext(true, { naturalEnd: true })
  gate.resolve(await query({ type: 'track', id: 'b' }))
  await previous
  assert.equal(current(), 'b')
})

test('预加载后同源同 ID 更换发行，交接时淘汰旧地址', async t => {
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const standby = t.mock.method(require('@renderer/plugins/player'), 'prepareStandbyResource')
  const hook = require('@renderer/core/useApp/usePlayer/usePreloadNextMusic')
  scope.run(() => hook.default(account))
  await player.playListById('default', 'a')
  require('@renderer/store/player/playProgress').playProgress.maxPlayTime = 100
  tick()
  await flush()
  assert.equal(standby.mock.callCount(), 1)
  const candidate = sequence.value.hot.get('b')
  assert.ok(candidate)
  candidate.meta.albumId = 'other'
  assert.equal(hook.consumeReadyPreload(candidate), null)
})

test('大歌单顺序播放共享预览，不读取整轮 ID，自动到尾停止、手动和列表循环回绕', async() => {
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  await player.playListById('default', '49998')
  assert.equal(await preview(), '49999')
  await player.playNext()
  assert.equal(playInfo.playIndex, 49999)
  assert.deepEqual(queries.map(q => q.type), ['track', 'page', 'track'])
  assert.equal(await preview(), undefined)
  await player.playNext(true)
  assert.equal(current(), '49999')
  await player.playNext()
  assert.equal(current(), '0')
  await player.playPrev()
  assert.equal(current(), '49999')
  appSetting['player.togglePlayMethod'] = 'listLoop'
  await player.playNext(true)
  assert.equal(current(), '0')
  for (let i = 1; i <= 8; i++) {
    await player.playNext()
    assert.equal(playInfo.playIndex, i)
  }
  assert.ok(!queries.some(q => q.type === 'ids'))
  assert.ok(sequence.value.positions.size <= 4)
  assert.ok(sequence.value.hot.size <= 4)
})

for (const fail of [false, true]) {
  test('聚合点播并行准备手选音质，确认写入后' + (fail ? '按组回退' : '直接播放'), async() => {
    const gate = Promise.withResolvers()
    write = () => gate.promise
    resolveUrl = async({ musicInfo, quality }) => {
      if (fail) throw new Error('unavailable')
      return { musicInfo, quality, isFromCache: false, url: 'manual' }
    }
    const start = song('c')
    const playback = [{ song: start, quality: '320k' }, { song: song('d'), quality: '128k' }]
    usePlay({ list: [start], sourceGroups: new Map([['c', { playback }]]) }, assert.fail).actions.play(0)
    await flush()
    assert.equal(preparations[0].quality, '320k')
    assert.deepEqual(loads, [])
    assert.deepEqual(cacheWrites, [])
    gate.resolve()
    await flush()
    assert.equal(current(), 'c')
    assert.deepEqual(loads, [fail ? 'normal-d' : 'manual'])
    assert.equal(cacheWrites.length, Number(!fail))
  })
}
