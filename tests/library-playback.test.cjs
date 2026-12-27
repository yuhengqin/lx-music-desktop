const assert = require('node:assert/strict')
const test = require('node:test')
const { EventEmitter } = require('node:events')
const { setImmediate: flush } = require('node:timers/promises')
const vue = require('vue')
const { AppEvent } = require('@renderer/event/appEvent')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const bus = new AppEvent()
global.window = { app_event: bus, key_event: new EventEmitter(), i18n: { t: key => key }, lxData: {}, lx: { apiInitPromise: [Promise.resolve(true), true] } }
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
let ids, blocked, revision, intercept, write, resolveUrl, saved
const queries = []
const loads = []
const alerts = []
const cacheWrites = []
const preparations = []
const records = []
const stoppedAttempts = []
const candidate = ({ anchorId, direction, wrap, rules }) => {
  const anchor = ids.indexOf(anchorId)
  const empty = status => ({ status, index: -1, track: null })
  if (!ids.length) return empty('all_blocked')
  if (anchor < 0) return empty('anchor_missing')
  const allowed = id => !rules || !blocked.has(id)
  const step = direction === 'next' ? 1 : -1
  for (let distance = 1; distance <= ids.length; distance++) {
    let index = anchor + step * distance
    if (!wrap && (index < 0 || index >= ids.length)) break
    index = (index + ids.length) % ids.length
    if (allowed(ids[index])) return { status: 'found', index, track: song(ids[index]) }
  }
  return empty(ids.some(allowed) ? 'end' : 'all_blocked')
}
const query = async request => {
  const { type, id, offset, limit } = request
  const index = ids.indexOf(id)
  const response = { type, revision }
  if (request.revision && request.revision !== revision) throw new Error('PLAYLIST_STALE')
  switch (type) {
    case 'summary': return { ...response, total: ids.length }
    case 'candidate': return { ...response, total: ids.length, ...candidate(request) }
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
  async addDislikeInfo(infos) {
    for (const { name } of infos) blocked.add(name)
    dislikeInfo.rules = [...blocked].join('\n')
  },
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
stub('@renderer/utils', { getRandom: () => 0, setTitle() {} })
stub('@renderer/utils/musicSdk', { init() {} })
stub('@renderer/utils/musicSdk/wy/heartMode', { unwrapMusicInfo: item => item })
stub('@renderer/core/useApp/useInitUserApi', () => async() => {})
stub('@renderer/core/player/heartMode', { exitHeart() {}, cancelPreparation() {}, onHeartPlaying() {}, watchHeartAccount() {} })
stub('@renderer/core/player/heartResume', { watchHeartResume() {} })
stub('@renderer/core/player/utils', { setPowerSaveBlocker() {} })
stub('@renderer/plugins/i18n', { useI18n: () => window.i18n.t })
const hooks = '@renderer/core/useApp/usePlayer/'
for (const name of ['useMediaSessionInfo', 'useLyric', 'useVolume', 'useMaxOutputChannelCount', 'useSoundEffect', 'usePlaybackRate']) {
  stub(hooks + name, () => {})
}
stub('@renderer/plugins/Dialog', { dialog: msg => alerts.push(msg) })
stub('@renderer/utils/ipc', {
  getPlayInfo: async() => saved,
  getHeartQueue: async() => null,
  savePlayInfo() {},
  async recordRecentPlay({ musicInfo }) { records.push(musicInfo.id) },
  async getMusicUrlCache() { return null },
  async saveMusicUrlCache(entry) { cacheWrites.push(entry); return true },
})
// 只替代媒体设备。起播、进度、预载、曲尾及最近播放都走播放器的事件订阅。
const events = new EventEmitter()
let clock = 0
let running = false
const media = {
  activeResourceAttemptId: -1,
  async setResource(url, attempt) {
    loads.push(url)
    media.activeResourceAttemptId = attempt
    clock = 0
    running = true
  },
  setStop() {
    if (media.activeResourceAttemptId !== -1) stoppedAttempts.push(media.activeResourceAttemptId)
    running = false
    media.activeResourceAttemptId = -1
  },
  setPause() { running = false },
  isEmpty: () => media.activeResourceAttemptId === -1,
  getDuration: () => 100,
  getCurrentTime: () => clock,
  setCurrentTime: time => { clock = time },
  getOutputDeviceId: () => 'default',
  releaseStandbyResource() {},
  prepareStandbyResource: async() => ({ status: 'ready', deviceId: 'default' }),
}
for (const name of ['Playing', 'Pause', 'Ended', 'Error', 'Loadeddata', 'Loadstart', 'Canplay', 'Emptied', 'Waiting', 'Timeupdate', 'VisibilityChange']) {
  media['on' + name] = fn => events.on(name, fn)
}
stub('@renderer/plugins/player', media)
const tick = seconds => {
  if (running) clock += seconds
  events.emit('Timeupdate', media.activeResourceAttemptId)
}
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
const { playProgress } = require('@renderer/store/player/playProgress')
const { addTempPlayList } = require('@renderer/store/player/action')
const { sequence, ensureSequence } = require('@renderer/store/player/sequence')
const { invalidatePlaylistReads } = require('@renderer/store/list/playlistQuery')
const { clearUrlCache, bumpProviderRevision } = require('@renderer/core/music/urlCache')
const player = require('@renderer/core/player')
const { queueOpen, queueRevision, originalMusicId, ordinaryCandidate, queueView, moveQueueRow, removeQueueRow } = require('@renderer/core/player/playQueue')
const { useQueueWindow } = require('@renderer/core/player/queueWindow')
const usePlay = require('@renderer/components/material/OnlineList/usePlay').default
const init = require('@renderer/core/useApp/useDataInit').default()
require(hooks + 'usePlayerEvent').default()
require('@renderer/store/player/recentPlays').useRecentPlays()
require(hooks + 'usePlayer').default()
const current = () => playMusicInfo.musicInfo?.id
const preview = async() => (await player.getNextPlayMusicInfo())?.musicInfo.id
// 候选查询用例默认刚超过 500 首，保留 a、b、c 的相邻关系和从 a 回绕到 d 的路径。
const orderedIds = (total = 501) => ['a', 'b', 'c', ...Array.from({ length: total - 4 }, (_, i) => String(i)), 'd']
const update = next => {
  ids = next
  revision += 'x'
  invalidatePlaylistReads(['default'])
  bus.myListUpdate(['default'])
}

test.beforeEach(async() => {
  player.clearPlayQueue()
  // 等清空队列发完异步 stop，再复用尝试编号，避免上个用例的事件命中新播放。
  await new Promise(resolve => setTimeout(resolve, 0))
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
  stoppedAttempts.length = 0
  queries.length = loads.length = alerts.length = preparations.length = cacheWrites.length = records.length = 0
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
    // 跳播入口来自已展开的队列，保留完整顺序下按 ID 异步读取的竞态。
    await ensureSequence()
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
  ids = orderedIds()
  await player.playListById('default', 'a')
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'candidate' ? gate.promise : null
  const next = player.playNext(true)
  await flush()
  assert.equal(queries.at(-1).type, 'candidate')
  const result = await query(queries.at(-1))
  addTempPlayList([{ listId: null, musicInfo: song('insert') }])
  gate.resolve(result)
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

test('小歌单顺播到 b，重排到首位后不经预览直接删除 b，续播 a', async() => {
  await player.playListById('default', 'a')
  await player.playNext(true)
  assert.equal(current(), 'b')
  assert.equal(playInfo.playIndex, 1)
  update(['b', 'a', 'c', 'd'])
  await flush()
  assert.equal(current(), 'b')
  assert.equal(playInfo.playIndex, 0)
  update(['a', 'c', 'd'])
  await flush()
  assert.equal(current(), 'a')
  assert.equal(playInfo.playIndex, 0)
  assert.deepEqual(loads, ['normal-a', 'normal-b', 'normal-a'])
})

test('小歌单顺播到 b，原位替换前一首 a 为 x 后删除 b，续播 c', async() => {
  await player.playListById('default', 'a')
  await player.playNext(true)
  assert.equal(current(), 'b')
  update(['x', 'b', 'c', 'd'])
  await flush()
  assert.equal(sequence.value.positions.get('b'), 1)
  assert.deepEqual(loads, ['normal-a', 'normal-b'])
  update(['x', 'c', 'd'])
  await flush()
  assert.equal(current(), 'c')
  assert.equal(playInfo.playIndex, 1)
  assert.deepEqual(loads, ['normal-a', 'normal-b', 'normal-c'])
})

test('更新顺序在途时再次重排，迟到的旧顺序不能覆盖新位置', async() => {
  await player.playListById('default', 'a')
  await player.playNext(true)
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'ids' ? gate.promise : null
  update(['x', 'b', 'c', 'd'])
  await flush()
  assert.equal(queries.at(-1).type, 'ids')
  const old = await query(queries.at(-1))
  intercept = undefined
  update(['b', 'x', 'c', 'd'])
  await flush()
  gate.resolve(old)
  await flush()
  assert.equal(playInfo.playIndex, 0)
  update(['x', 'c', 'd'])
  await flush()
  assert.deepEqual(loads, ['normal-a', 'normal-b', 'normal-x'])
})

test('小歌单更新时队列正在展开，位置核对共享同一次 ID 读取', async() => {
  await player.playListById('default', 'a')
  await player.playNext(true)
  const gate = Promise.withResolvers()
  const before = queries.length
  intercept = req => req.type === 'ids' ? gate.promise : null
  update(['x', 'b', 'c', 'd'])
  const opening = ensureSequence()
  await flush()
  const reads = queries.slice(before).filter(q => q.type === 'ids')
  assert.equal(reads.length, 1)
  gate.resolve(await query(reads[0]))
  await opening
  await flush()
  assert.deepEqual(sequence.value.ids, ids)
  intercept = undefined
  update(['x', 'c', 'd'])
  await flush()
  assert.equal(current(), 'c')
})

test('小歌单仅更新歌曲字段后批量删除 a、b，仍按完整顺序从 b 续播 c', async() => {
  await player.playListById('default', 'a')
  await player.playNext(true)
  assert.equal(current(), 'b')
  update(ids)
  await flush()
  assert.equal(current(), 'b')
  assert.equal(sequence.value.positions.get('b'), 1)
  assert.deepEqual(sequence.value.ids, [])
  update(['c', 'd'])
  await flush()
  assert.equal(current(), 'c')
  assert.equal(playInfo.playIndex, 0)
  assert.deepEqual(loads, ['normal-a', 'normal-b', 'normal-c'])
})

test('小歌单末曲 d 播完前已追加 e，通知未送达也会核对版本并续播 e', async() => {
  await player.playListById('default', 'c')
  await player.playNext(true)
  assert.equal(current(), 'd')
  assert.ok(sequence.value.hot.has('d'))
  ids = [...ids, 'e']
  revision = 'r2'
  await player.playNext(true, { naturalEnd: true })
  await flush()
  assert.equal(current(), 'e')
  assert.equal(playInfo.playIndex, 4)
  assert.deepEqual(loads, ['normal-c', 'normal-d', 'normal-e'])
  assert.deepEqual(queries.filter(q => q.type === 'track').map(q => [q.id, q.revision]), [
    ['c', undefined], ['d', 'r1'], ['d', 'r1'], ['e', 'r2'],
  ])
})

for (const kind of ['found', 'all_blocked', 'end']) {
  test('分页候选 ' + kind + ' 已预览，变更通知迟到时仍按最新歌单续播', async() => {
    ids = orderedIds()
    await player.playListById('default', kind === 'end' ? 'd' : 'a')
    if (kind === 'all_blocked') blockAll()
    const expected = kind === 'found' ? 'b' : undefined
    assert.equal(await preview(), expected)
    assert.equal(await preview(), expected)
    assert.deepEqual(queries.map(q => q.type), ['track', 'candidate'])
    ids = kind === 'found' ? ids.filter(id => id !== 'b') : [...ids, 'e']
    revision = 'r2'
    await player.playNext(true, { naturalEnd: true })
    await flush()
    const target = kind === 'found' ? 'c' : 'e'
    assert.equal(current(), target)
    assert.equal(loads.at(-1), 'normal-' + target)
    assert.equal(loads.length, 2)
  })
}

let playlistDB
const usePlaylistDB = t => {
  const db = playlistDB = new (require('better-sqlite3'))(':memory:')
  t.after(() => db.close())
  for (const sql of require('@main/worker/dbService/tables').default.values()) db.exec(sql)
  stub('@main/worker/dbService/db', { getDB: () => playlistDB })
  const lists = require('@main/worker/dbService/modules/list')
  intercept = require('@main/worker/dbService/modules/playlistQueries').queryPlaylist
  return lists
}

// 查询已在 Worker 完成，只延迟第一条匹配的 IPC 回复，期间不发歌单变更通知。
const holdPlaylistReply = type => {
  const read = intercept
  const reply = Promise.withResolvers()
  const captured = Promise.withResolvers()
  intercept = async req => {
    const result = await read(req)
    if (req.type === type) {
      intercept = read
      captured.resolve(result)
      await reply.promise
    }
    return result
  }
  return { captured: captured.promise, release: reply.resolve }
}

for (const byId of [true, false]) {
  test('再次按' + (byId ? ' ID ' : '下标') + '点播不能复用删除前的定位回复', async t => {
    const lists = usePlaylistDB(t)
    lists.musicOverwrite('default', ids.map(song))
    const { captured, release } = holdPlaylistReply(byId ? 'track' : 'page')
    const click = () => player.playStoredTrack('default', byId ? 'b' : 1)
    const first = click()
    await captured
    lists.musicsRemove('default', ['b'])
    const second = click()
    await flush()
    release()
    assert.deepEqual(await Promise.all([first, second]), [false, !byId])
    await flush()
    assert.deepEqual(loads, byId ? [] : ['normal-c'])
  })
}

test('已展开歌单的预览仍在读下一首时，切歌不能消费删除前的单曲回复', async t => {
  const lists = usePlaylistDB(t)
  lists.musicOverwrite('default', ids.map(song))
  await player.playListById('default', 'a')
  await ensureSequence()
  const { captured, release } = holdPlaylistReply('track')
  const pending = preview()
  assert.equal((await captured).track.id, 'b')
  lists.musicsRemove('default', ['b'])
  const ended = player.playNext(true, { naturalEnd: true })
  await flush()
  release()
  await Promise.all([ended, pending])
  await flush()
  assert.deepEqual(loads, ['normal-a', 'normal-c'])
})

for (const kind of ['found', 'all_blocked', 'end']) {
  test('曲尾遇到仍在途的 ' + kind + ' 预览，通知迟到也按最新提交续播', async t => {
    const lists = usePlaylistDB(t)
    ids = orderedIds(502)
    lists.musicOverwrite('default', ids.map(song))
    await player.playListById('default', kind === 'end' ? 'd' : 'a')
    if (kind === 'all_blocked') blockAll()
    const { captured, release } = holdPlaylistReply('candidate')
    const pending = preview()
    assert.equal((await captured).status, kind)
    if (kind === 'found') lists.musicsRemove('default', ['b'])
    else lists.musicsAdd('default', [song('e')], 'bottom')
    const ended = player.playNext(true, { naturalEnd: true })
    await flush()
    release()
    await Promise.all([ended, pending])
    await flush()
    const target = kind === 'found' ? 'c' : 'e'
    assert.equal(current(), target)
    assert.deepEqual(loads, [kind === 'end' ? 'normal-d' : 'normal-a', 'normal-' + target])
  })
}

test('小歌单直接点播后未展开队列，删除当前曲与前序曲仍播放第一个存活后继', async t => {
  const lists = usePlaylistDB(t)
  lists.musicOverwrite('default', ids.map(song))
  await player.playListById('default', 'b')
  await flush()
  assert.equal(sequence.value.ready, false)
  lists.musicsRemove('default', ['a', 'b'])
  update(['c', 'd'])
  await flush()
  assert.equal(current(), 'c')
  assert.deepEqual(loads, ['normal-b', 'normal-c'])
})

test('已展开的队列点击预览命中的热歌曲，删除通知迟到也不得播放', async() => {
  ids = orderedIds(501)
  await player.playListById('default', 'a')
  assert.equal(await preview(), 'b')
  await ensureSequence()
  assert.ok(sequence.value.hot.has('b'))
  ids = ids.filter(id => id !== 'b')
  revision = 'r2'
  await player.jumpQueue('list:b')
  await flush()
  assert.equal(current(), 'a')
  assert.deepEqual(loads, ['normal-a'])
  await ensureSequence()
  await player.jumpQueue('list:c')
  await flush()
  assert.equal(current(), 'c')
})

test('插播期间原曲被删除，预览全屏蔽后追加歌曲，通知迟到仍能续播', async() => {
  await player.playListById('default', 'b')
  await flush()
  addTempPlayList([{ listId: null, musicInfo: song('x') }])
  await player.playNext(true)
  await flush()
  assert.equal(current(), 'x')
  update(['a', 'c', 'd'])
  await flush()
  blockAll()
  assert.equal(await preview(), undefined)
  ids.push('e')
  revision = 'r3'
  await player.playNext(true, { naturalEnd: true })
  await flush()
  assert.equal(current(), 'e')
  assert.deepEqual(loads, ['normal-b', 'normal-x', 'normal-e'])
})

test('分页播放同时删除当前曲和前序曲，按存活的前驱数量续播，跳过屏蔽曲', async t => {
  const lists = usePlaylistDB(t)
  for (const direct of [false, true]) {
    ids = orderedIds(503)
    lists.musicOverwrite('default', ids.map(song))
    blocked = new Set(direct ? ['b', '0'] : ['d'])
    dislikeInfo.rules = [...blocked].join('\n')
    await player.playListById('default', direct ? 'c' : 'a')
    if (!direct) await player.playNext(true)
    assert.equal(current(), direct ? 'c' : 'b')
    assert.equal(sequence.value.ready, false)
    lists.musicsRemove('default', direct ? ['a', 'c'] : ['a', 'b'])
    update(ids.filter(id => id !== 'a' && id !== (direct ? 'c' : 'b')))
    for (let i = 0; i < 8 && current() !== (direct ? '1' : 'c'); i++) await flush()
    assert.equal(current(), direct ? '1' : 'c')
    assert.equal(playInfo.playIndex, direct ? 2 : 0)
  }
})

test('小歌单整单屏蔽后新增可播歌曲，实际停播前重新核对版本', async() => {
  await player.playListById('default', 'b')
  blockAll()
  assert.equal(await preview(), undefined)
  assert.deepEqual(queries.map(q => q.type), ['track', 'ids'])
  ids = [...ids, 'e']
  revision = 'r2'
  await player.playNext(true)
  await flush()
  assert.equal(current(), 'e')
  assert.deepEqual(loads, ['normal-b', 'normal-e'])
})

test('末曲核验期间主动点播，迟到的换版错误不能清除新歌的定位', async() => {
  await player.playListById('default', 'd')
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'track' && req.id === 'd' ? gate.promise : null
  const next = player.playNext(true)
  await flush()
  assert.equal(queries.at(-1).id, 'd')
  revision = 'r2'
  await player.playListById('default', 'a')
  gate.reject(Error('PLAYLIST_STALE'))
  await next
  assert.equal(current(), 'a')
  assert.equal(sequence.value.revision, 'r2')
  assert.ok(sequence.value.hot.has('a'))
  assert.deepEqual(loads, ['normal-d', 'normal-a'])
})

test('小歌单删除 a 的通知尚未送达，从 b 切上一首时核对版本并回绕到 d', async() => {
  await player.playListById('default', 'a')
  await player.playNext(true)
  assert.equal(current(), 'b')
  assert.ok(sequence.value.hot.has('a'))
  ids = ['b', 'c', 'd']
  revision = 'r2'
  await player.playPrev()
  await flush()
  assert.equal(current(), 'd')
  assert.equal(playInfo.playIndex, 2)
  assert.deepEqual(loads, ['normal-a', 'normal-b', 'normal-d'])
  assert.deepEqual(queries.filter(q => q.type === 'track').map(q => [q.id, q.revision]), [
    ['a', undefined], ['b', 'r1'], ['a', 'r1'], ['d', 'r2'],
  ])
})

for (const [count, expected] of [[2, 'c'], [3, 'd']]) {
  test('小歌单从 a 顺播到 b 后批量删除前 ' + count + ' 首，继续播放 ' + expected, async() => {
    await player.playListById('default', 'a')
    await player.playNext(true)
    assert.equal(current(), 'b')
    update(ids.slice(count))
    await flush()
    assert.equal(current(), expected)
    assert.equal(playInfo.playIndex, 0)
    assert.deepEqual(loads, ['normal-a', 'normal-b', 'normal-' + expected])
  })
}

for (const total of [500, 501]) {
  test('歌单更新到 ' + total + ' 首后按最新总数决定是否读取整单 ID', async() => {
    ids = orderedIds(total === 500 ? 501 : 500)
    await player.playListById('default', 'a')
    await player.playNext(true)
    const before = queries.length
    update(orderedIds(total))
    await flush()
    assert.equal(sequence.value.positions.get('b'), 1)
    assert.equal(queries.slice(before).filter(q => q.type === 'ids').length, Number(total === 500))
    await player.playNext(true)
    assert.equal(current(), 'c')
    if (total === 501) assert.equal(queries.at(-1).type, 'candidate')
  })

  test(total + ' 首歌单屏蔽 b 后按' + (total === 500 ? '完整顺序' : '候选查询') + '切到 c', async() => {
    ids = orderedIds(total)
    blocked.add('b')
    dislikeInfo.rules = 'b'
    await player.playListById('default', 'a')
    await player.playNext(true)
    assert.equal(current(), 'c')
    assert.deepEqual(queries.map(q => q.type), total === 500 ? ['track', 'ids', 'track'] : ['track', 'candidate'])
  })
}

test('换版时丢弃旧候选并重新定位，修改屏蔽规则后淘汰预览', async() => {
  ids = orderedIds()
  await player.playListById('default', 'a')
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'candidate' && req.revision === 'r1' ? gate.promise : null
  const next = player.playNext()
  await flush()
  assert.equal(queries.at(-1).type, 'candidate')
  const result = await query(queries.at(-1))
  update(['a', 'c', 'b', 'd'])
  gate.resolve(result)
  await next
  assert.equal(current(), 'c')
  assert.equal(await preview(), 'b')
  blocked.add('b')
  dislikeInfo.rules = 'b'
  const beforePreview = queries.length
  assert.equal(await preview(), 'd')
  await player.playNext(true)
  assert.equal(current(), 'd')
  assert.deepEqual(queries.slice(beforePreview), [
    { type: 'ids', listId: 'default', rules: 'b' },
    { type: 'track', listId: 'default', id: 'd', revision },
    { type: 'track', listId: 'default', id: 'd', revision },
  ])
})

test('五万首分页歌单点击不喜欢保留版本、总数和锚点，只淘汰旧规则的候选', async() => {
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  await player.playListById('default', '20000')
  assert.equal(await preview(), '20001')
  blocked.add('20001')
  await player.dislikeMusic()
  assert.equal(current(), '20002')
  const source = sequence.value
  assert.equal(source.ready, false)
  assert.equal(source.revision, 'r1')
  assert.equal(source.total, 50000)
  assert.equal(source.rules, '20001\n20000')
  assert.equal(source.positions.get('20000'), 20000)
  assert.equal(source.positions.get('20002'), 20002)
  assert.equal(playInfo.playIndex, 20002)
  assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'candidate'])
  assert.equal(queries[2].rules, source.rules)
  assert.equal(queries[2].anchorId, '20000')
  assert.equal(queries[2].revision, 'r1')
  await player.playPrev()
  assert.equal(current(), '19999')
  assert.equal(queries.at(-1).direction, 'prev')
  assert.equal(queries.at(-1).wrap, true)
})

test('不喜欢写入期间重新点歌，旧曲的写入完成不能跳过新歌', async t => {
  const gate = Promise.withResolvers()
  const dislike = require('@renderer/core/dislikeList')
  const add = dislike.addDislikeInfo
  t.mock.method(dislike, 'addDislikeInfo', async infos => {
    await gate.promise
    await add(infos)
  })
  await player.playListById('default', 'a')
  const pending = player.dislikeMusic()
  await player.playListById('default', 'c')
  gate.resolve()
  await pending
  assert.equal(dislikeInfo.rules, 'a')
  assert.equal(current(), 'c')
  assert.deepEqual(queries.map(q => q.type), ['track', 'track'])
})

test('同一锚点按队列版本复用候选，顺序模式末尾仅后半段被屏蔽不能清空队列', async() => {
  ids = orderedIds()
  await player.playListById('default', 'b')
  assert.deepEqual(await Promise.all([preview(), preview()]), ['c', 'c'])
  assert.equal(queries.length, 2)
  queueRevision.value++
  assert.equal(await preview(), 'c')
  assert.equal(queries.length, 3)
  blocked = new Set(ids.slice(1))
  dislikeInfo.rules = [...blocked].join('\n')
  state.playedList.push({ ...playMusicInfo })
  assert.equal(await preview(), undefined)
  await player.playNext(true)
  assert.equal(current(), 'b')
  assert.equal(originalMusicId(), 'b')
  assert.equal(state.playedList.length, 1)
  assert.equal(queries.length, 5)
  assert.deepEqual(queries.at(-1), { type: 'summary', listId: 'default', revision })
  await player.playNext()
  assert.equal(current(), 'a')
  appSetting['player.togglePlayMethod'] = 'listLoop'
  assert.equal(await preview(), 'a')
  await player.playNext(true)
  assert.equal(current(), 'a')
  assert.deepEqual(queries.filter(q => q.type === 'candidate').map(q => q.wrap), [false, false, false, true, true])
})

test('按候选切歌后展开队列先读到新版，锚点已删除仍按最后一次实际播放位置续播', async() => {
  ids = orderedIds()
  await player.playListById('default', 'a')
  await player.playNext(true)
  assert.equal(current(), 'b')
  ids = ids.filter(id => id !== 'b')
  revision = 'r2'
  await ensureSequence()
  assert.equal(await preview(), 'c')
  await player.playNext(true)
  assert.equal(current(), 'c')
  assert.equal(playInfo.playerPlayIndex, 1)
})

for (const first of ['预览', '直接切歌']) {
  test('分页锚点已删，' + first + '遇到 anchor_missing 后按原下标跳过屏蔽项续播', async() => {
    ids = orderedIds()
    blocked.add('a')
    dislikeInfo.rules = 'a'
    await player.playListById('default', 'b')
    ids = ids.filter(id => id !== 'b')
    if (first === '预览') {
      assert.equal(await preview(), undefined)
      assert.equal(current(), 'b')
      assert.equal(originalMusicId(), 'b')
      assert.deepEqual(queries.map(q => q.type), ['track', 'candidate'])
    }
    await player.playNext(true)
    assert.equal(current(), 'c')
    assert.equal(playInfo.playIndex, 1)
    assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'ids', 'track'])
  })
}

for (const fault of ['换版', '连续过期', '读取失败']) {
  test('实际候选' + fault + '，只允许一次重新定位，读取失败不清队列', async t => {
    ids = orderedIds()
    const errors = t.mock.method(console, 'error', () => {})
    const warnings = t.mock.method(console, 'warn', () => {})
    await player.playListById('default', 'a')
    ids = ['a', 'd', 'b', 'c']
    revision = 'r2'
    if (fault === '连续过期') intercept = () => Promise.reject(new Error('PLAYLIST_STALE'))
    if (fault === '读取失败') {
      intercept = () => Promise.reject(new Error('PLAYLIST_INCONSISTENT'))
      assert.equal(await preview(), undefined)
      assert.equal(warnings.mock.callCount(), 1)
      assert.equal(current(), 'a')
      assert.equal(errors.mock.callCount(), 0)
    }
    await player.playNext()
    if (fault === '换版') {
      assert.equal(current(), 'd')
      assert.equal(errors.mock.callCount(), 0)
      assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'ids', 'track'])
    } else {
      assert.equal(current(), 'a')
      assert.equal(playInfo.playerListId, 'default')
      assert.equal(state.statusText.value, 'list__load_failed')
      assert.equal(errors.mock.callCount(), 1)
      assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', fault === '连续过期' ? 'ids' : 'candidate'])
    }
  })
}

test('五万首连续屏蔽 9999 首，重复预览和自动切歌共享一个候选，不移动预览游标', async() => {
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  blocked = new Set(ids.slice(20001, 30000))
  dislikeInfo.rules = 'blocked'
  await player.playListById('default', '20000')
  for (let i = 0; i < 100; i++) assert.equal(await preview(), '30000')
  assert.equal(originalMusicId(), '20000')
  assert.equal(playInfo.playIndex, 20000)
  assert.equal(sequence.value.ready, false)
  await player.playNext(true)
  assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'summary'])
  assert.deepEqual(queries[1], {
    type: 'candidate', listId: 'default', revision: 'r1', rules: 'blocked', anchorId: '20000', direction: 'next', wrap: false,
  })
  assert.equal(playInfo.playIndex, 30000)
  assert.equal(playInfo.playerPlayIndex, 30000)
  assert.equal(current(), '30000')
})

test('密集屏蔽展开队列后沿完整顺序切歌，原位置、当前项和总数一致', async t => {
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  blocked = new Set(ids.slice(20001, 30000))
  dislikeInfo.rules = 'blocked'
  await player.playListById('default', '20000')
  assert.equal(await preview(), '30000')
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const model = scope.run(useQueueWindow)
  queueOpen.value = true
  await flush()
  assert.equal(model.ready.value, true)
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
  assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'ids'])
  await player.playNext(true)
  assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'ids', 'track'])
  assert.equal(playInfo.playIndex, 30000)
  assert.equal(sequence.value.local, undefined)
  assert.equal(model.pages.value.total, 40001)
  assert.equal(model.view.value.currentIndex, 20001)
  assert.equal(model.pages.value.get(20001).song.id, '30000')
  await player.playPrev()
  assert.equal(current(), '20000')
  assert.equal(playInfo.playerPlayIndex, 20000)
  assert.equal(model.view.value.currentIndex, 20000)
  moveQueueRow('list:49999', 'list:30000')
  assert.equal(await preview(), '49999')
  await player.playNext()
  assert.equal(playInfo.playIndex, 49999)
  assert.deepEqual(queries.slice(3), ['30000', '20000', '49999', '49999'].map(id => ({
    type: 'track', listId: 'default', id, revision: 'r1',
  })))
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
  ids = orderedIds()
  await player.playListById('default', 'c')
  const gate = Promise.withResolvers()
  intercept = req => req.type === 'candidate' ? gate.promise : null
  const previous = player.playPrev()
  await flush()
  assert.equal(queries.at(-1).direction, 'prev')
  await player.playNext(true, { naturalEnd: true })
  gate.resolve(await query(queries.at(-1)))
  await previous
  assert.equal(current(), 'b')
})

const startBeforePreload = async() => {
  ids = orderedIds()
  await player.playListById('default', 'a')
  await flush()
  events.emit('Loadeddata', media.activeResourceAttemptId)
  events.emit('Playing', media.activeResourceAttemptId)
  tick(89)
  assert.equal(playProgress.maxPlayTime, 100)
  assert.equal(playProgress.nowPlayTime, 89)
  assert.equal(state.isPlay.value, true)
  assert.deepEqual(records, ['a'])
  // 非空历史可以区分预览保持不变和误调用清空。
  state.playedList.push({ ...playMusicInfo })
}
const blockAll = () => {
  blocked = new Set(ids)
  dislikeInfo.rules = ids.join('\n')
}

for (const action of ['主动预览', '曲尾预载']) {
  test('整单屏蔽时' + action + '不取址、不暂停或停止、不切歌、不动历史，当前时钟继续前进', async t => {
    await startBeforePreload()
    const attempt = attempts.current
    const version = queueRevision.value
    const history = state.playedList.slice()
    const calls = [
      t.mock.method(require('@renderer/core/music'), 'getMusicUrl'),
      ...['setPause', 'setStop', 'prepareStandbyResource'].map(key => t.mock.method(media, key)),
      ...['pause', 'stop', 'musicToggled', 'playbackStarted'].map(key => t.mock.method(bus, key)),
    ]
    blockAll()
    if (action === '主动预览') assert.equal(await preview(), undefined)
    tick(2)
    await flush()
    assert.equal(playProgress.nowPlayTime, 91)
    tick(5)
    await flush()
    assert.equal(playProgress.nowPlayTime, 96)
    assert.equal(state.isPlay.value, true)
    assert.equal(state.recovery.paused, false)
    assert.equal(attempts.current, attempt)
    assert.equal(queueRevision.value, version)
    assert.equal(current(), 'a')
    assert.equal(originalMusicId(), 'a')
    assert.equal(playInfo.playIndex, 0)
    assert.deepEqual(state.playedList, history)
    assert.deepEqual(records, ['a'])
    assert.deepEqual(loads, ['normal-a'])
    for (const call of calls) assert.equal(call.mock.callCount(), 0)
    assert.deepEqual(queries.map(q => q.type), ['track', 'candidate'])
    assert.equal(queries[1].rules, dislikeInfo.rules)
  })
}

for (const action of ['真实曲尾', '手动下一首']) {
  test('整单屏蔽时预载不停止，' + action + '只停止一次', async t => {
    await startBeforePreload()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    blockAll()
    const stopped = t.mock.method(bus, 'stop')
    tick(3)
    await flush()
    assert.equal(current(), 'a')
    assert.equal(stopped.mock.callCount(), 0)
    const attempt = media.activeResourceAttemptId
    if (action === '真实曲尾') {
      tick(8)
      assert.equal(playProgress.nowPlayTime, 100)
      events.emit('Ended', attempt)
      events.emit('Ended', attempt)
    } else await player.playNext()
    await flush()
    t.mock.timers.tick(0)
    assert.equal(stopped.mock.callCount(), 1)
    assert.deepEqual(stoppedAttempts, [attempt])
    assert.equal(current(), undefined)
    assert.equal(playInfo.playerListId, null)
    assert.equal(state.playedList.length, 0)
    assert.equal(state.isPlay.value, false)
    assert.deepEqual(records, ['a'])
    assert.deepEqual(loads, ['normal-a'])
    assert.deepEqual(queries.filter(q => q.type === 'candidate').map(q => q.wrap), action === '真实曲尾' ? [false] : [false, true])
  })
}

for (const action of ['解除屏蔽', '重新点歌']) {
  test('整单不可播结果返回前' + action + '，过期预览不能停止或覆盖新歌曲', async t => {
    await startBeforePreload()
    blockAll()
    const gate = Promise.withResolvers()
    intercept = req => req.type === 'candidate' && req.rules ? gate.promise : null
    const stopped = t.mock.method(bus, 'stop')
    const pending = preview()
    tick(3)
    await flush()
    assert.equal(queries.at(-1).type, 'candidate')
    const old = await query(queries.at(-1))
    assert.equal(old.status, 'all_blocked')
    if (action === '解除屏蔽') {
      blocked.clear()
      dislikeInfo.rules = ''
      assert.equal(await preview(), 'b')
      await player.playNext(true)
    } else await player.playListById('default', 'd')
    await flush()
    const expected = action === '解除屏蔽' ? 'b' : 'd'
    events.emit('Playing', media.activeResourceAttemptId)
    gate.resolve(old)
    assert.equal(await pending, undefined)
    await flush()
    assert.equal(current(), expected)
    assert.equal(stopped.mock.callCount(), 0)
    assert.equal(state.isPlay.value, true)
    assert.deepEqual(records, ['a', expected])
    assert.deepEqual(loads, ['normal-a', 'normal-' + expected])
  })
}

test('整单被屏蔽立即取消未接管的取址，迟到地址不能创建备用媒体', async t => {
  await startBeforePreload()
  const gate = Promise.withResolvers()
  const lookup = t.mock.method(require('@renderer/core/music'), 'getMusicUrl', () => gate.promise)
  const standby = t.mock.method(media, 'prepareStandbyResource')
  tick(3)
  await flush()
  const { signal, musicInfo } = lookup.mock.calls[0].arguments[0]
  assert.equal(musicInfo.id, 'b')
  blockAll()
  assert.equal(await preview(), undefined)
  assert.equal(signal.aborted, true)
  gate.resolve('old')
  await flush()
  assert.equal(standby.mock.callCount(), 0)
  assert.equal(current(), 'a')
  assert.equal(state.isPlay.value, true)
})

for (const action of ['屏蔽目标', '切换音源', '插播', '删歌', '切换模式', '连按前后曲', '刷新播放尝试']) {
  test('候选预览和预载等待期间' + action + '，迟到目标不得取址或起播', async t => {
    await startBeforePreload()
    const lookup = t.mock.method(require('@renderer/core/music'), 'getMusicUrl')
    const gate = Promise.withResolvers()
    intercept = req => req.type === 'candidate' ? gate.promise : null
    const pending = preview()
    tick(3)
    await flush()
    assert.deepEqual(queries.map(q => q.type), ['track', 'candidate'])
    const old = await query(queries.at(-1))
    assert.equal(old.track.id, 'b')
    let next
    if (action === '屏蔽目标') {
      blocked.add('b')
      dislikeInfo.rules = 'b'
    } else if (action === '切换音源') bumpProviderRevision(appSetting['common.apiSource'])
    else if (action === '插播') addTempPlayList([{ listId: null, musicInfo: song('insert') }])
    else if (action === '删歌') update(['a', 'c', 'd'])
    else if (action === '切换模式') appSetting['player.togglePlayMethod'] = 'singleLoop'
    else if (action === '刷新播放尝试') player.setMusicUrl(playMusicInfo.musicInfo, true)
    else {
      next = player.playNext()
      await flush()
      assert.equal(queries.at(-1).direction, 'next')
      intercept = undefined
      await player.playPrev()
      assert.equal(current(), 'd')
    }
    intercept = undefined
    gate.resolve(old)
    assert.equal(await pending, undefined)
    await next
    await flush()
    assert.equal(lookup.mock.calls.some(call => call.arguments[0].musicInfo.id === 'b'), false)
    assert.ok(!loads.includes('normal-b'))
    assert.equal(current(), action === '连按前后曲' ? 'd' : 'a')
    if (action === '屏蔽目标' || action === '插播' || action === '删歌' || action === '切换模式') {
      await player.playNext(true)
      assert.equal(current(), { 屏蔽目标: 'c', 插播: 'insert', 删歌: 'c', 切换模式: 'a' }[action])
    }
  })
}

for (const action of ['解除屏蔽', '屏蔽目标', '切换模式']) {
  test('实际自动切歌在途' + action + '，提交前重新复核候选及停止条件', async() => {
    ids = orderedIds()
    await player.playListById('default', 'a')
    if (action === '解除屏蔽') blockAll()
    const gate = Promise.withResolvers()
    intercept = req => req.type === 'candidate' ? gate.promise : null
    const next = player.playNext(true)
    await flush()
    assert.equal(queries.at(-1).type, 'candidate')
    const old = await query(queries.at(-1))
    if (action === '解除屏蔽') {
      blocked.clear()
      dislikeInfo.rules = ''
    } else if (action === '屏蔽目标') {
      blocked.add('b')
      dislikeInfo.rules = 'b'
    } else appSetting['player.togglePlayMethod'] = 'singleLoop'
    intercept = undefined
    gate.resolve(old)
    await next
    await flush()
    const expected = { 解除屏蔽: 'b', 屏蔽目标: 'c', 切换模式: 'a' }[action]
    assert.equal(current(), expected)
    assert.deepEqual(loads, ['normal-a', 'normal-' + expected])
  })
}

test('预加载后同源同 ID 更换发行，交接时淘汰旧地址', async t => {
  const standby = t.mock.method(require('@renderer/plugins/player'), 'prepareStandbyResource')
  const hook = require('@renderer/core/useApp/usePlayer/usePreloadNextMusic')
  await player.playListById('default', 'a')
  await flush()
  playProgress.maxPlayTime = 100
  tick(98)
  await flush()
  assert.equal(standby.mock.callCount(), 1)
  const candidate = sequence.value.hot.get('b')
  assert.ok(candidate)
  candidate.meta.albumId = 'other'
  assert.equal(hook.consumeReadyPreload(candidate), null)
})

test('大歌单顺序播放不读取整轮 ID，自动到尾保留当前曲、手动和列表循环回绕', async() => {
  ids = Array.from({ length: 50000 }, (_, i) => String(i))
  await player.playListById('default', '49998')
  assert.equal(await preview(), '49999')
  await player.playNext()
  assert.equal(playInfo.playIndex, 49999)
  assert.deepEqual(queries.map(q => q.type), ['track', 'candidate', 'candidate'])
  assert.deepEqual(queries.slice(1).map(q => q.wrap), [false, true])
  assert.equal(await preview(), undefined)
  await player.playNext(true)
  assert.equal(current(), '49999')
  assert.equal(playInfo.playerListId, 'default')
  assert.equal(queries.length, 5)
  assert.deepEqual(queries.at(-1), { type: 'summary', listId: 'default', revision })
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
  assert.ok(sequence.value.candidates.length <= 4)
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

test('分页歌单删除当前曲和前序曲后紧接尾加，通知合并时不跳过存活后继', async t => {
  const lists = usePlaylistDB(t)
  ids = orderedIds(503)
  lists.musicOverwrite('default', ids.map(song))
  await player.playListById('default', 'b')
  await flush()
  lists.musicsRemove('default', ['a', 'b'])
  lists.musicsAdd('default', [song('tail')], 'bottom')
  update([...ids.slice(2), 'tail'])
  for (let i = 0; i < 8 && current() !== 'c'; i++) await flush()
  assert.deepEqual(loads, ['normal-b', 'normal-c'])
  assert.equal(playInfo.playIndex, 0)
})
