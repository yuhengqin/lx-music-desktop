const test = require('node:test')
const assert = require('node:assert/strict')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const flush = () => new Promise(resolve => setImmediate(resolve))
let respond
const calls = []
const user = revision => ({ ready: true, nickname: 'Test', persistent: true, revision })
const tracks = (...ids) => ({
  likedIds: ids.map(String),
  tracks: ids.map(id => ({
    id: String(id), songInfo: { id, dt: 10000, name: 'T' + id, privilege: { id, maxbr: 0 } },
  })),
})
stub('@renderer/utils/index', { formatPlayTime: () => '00:10' })
stub('@renderer/utils/request', {})
stub('@renderer/core/dislikeList', { hasDislike: () => true })
stub('@renderer/utils/ipc', {
  netease: async cmd => {
    calls.push(cmd)
    return { account: user(cmd.revision), ...await respond(cmd) }
  },
})
const { account, accountError, checkAccount } = require('@renderer/store/heartMode/account')
const { cachedLikes, likedIds, likedSongs, syncedLikeDetails, viewingLikes, loadLikes, loadingLikes, offline, restoreLikes, savingLike, toggleLike, watchLikes } = require('@renderer/store/heartMode/likes')
const song = { id: 'wy_5', source: 'wy', meta: { songId: 5 } }
test.beforeEach(t => {
  calls.length = 0
  global.window = new EventTarget()
  t.after(() => { delete global.window })
  offline.value = false
  accountError.value = undefined
  account.value = { ready: false, revision: 0, nickname: null, persistent: false }
  viewingLikes.value = false
  t.after(watchLikes())
})

test('登录仅读取红心状态，进入页面读取完整列表，展示不受 LX 不喜欢规则影响', async() => {
  const first = Promise.withResolvers()
  respond = cmd => cmd.details ? tracks(3, 5) : first.promise
  account.value = user(1)
  assert.deepEqual(calls, [{ op: 'likes', revision: 1, details: false }])
  viewingLikes.value = true
  await loadLikes()
  first.resolve({ likedIds: ['7'] })
  await flush()
  assert.deepEqual([...likedIds.value], ['3', '5'])
  assert.deepEqual(likedSongs.value.map(m => m.id), ['wy_3', 'wy_5'])
  assert.equal(loadingLikes.value, false)
  await toggleLike({ ...song, source: 'kw' })
  assert.equal(calls.length, 2)
})

test('下载项使用原曲 ID，写入未确认时拒绝重复点击，切换同名账号后不接受旧响应', async() => {
  const pending = Promise.withResolvers()
  respond = cmd => cmd.op === 'setLike' ? pending.promise : tracks(cmd.revision)
  viewingLikes.value = true
  account.value = user(1)
  await flush()
  const result = toggleLike({ progress: 100, metadata: { musicInfo: song } })
  await toggleLike(song)
  assert.equal(savingLike.value, '5')
  assert.equal(likedIds.value.has('5'), false)
  assert.deepEqual(calls.slice(1), [{ op: 'setLike', id: '5', like: true, revision: 1 }])
  account.value = user(2)
  assert.equal(likedSongs.value, undefined)
  assert.equal(likedIds.value, undefined)
  await flush()
  pending.resolve({})
  await result
  assert.deepEqual([...likedIds.value], ['2'])
  assert.deepEqual(likedSongs.value.map(m => m.id), ['wy_2'])
  assert.equal(savingLike.value, undefined)
})

test('超时只回读一次，以实际红心状态为准，登录过期清除列表并报告失败', async() => {
  respond = () => tracks(5)
  viewingLikes.value = true
  account.value = user(1)
  await flush()
  respond = cmd => cmd.op === 'setLike' ? Promise.reject(new Error('timeout')) : tracks()
  assert.equal(await toggleLike(song), 'unconfirmed')
  await flush()
  assert.deepEqual(calls.map(c => c.op), ['likes', 'setLike', 'likes'])
  assert.equal(calls[1].like, false)
  assert.deepEqual(likedSongs.value, [])
  assert.equal(likedIds.value.size, 0)
  respond = () => ({ error: 'login', account: { revision: 1, nickname: null, ready: false } })
  assert.equal(await toggleLike(song), 'login')
  assert.equal(likedIds.value, undefined)
  assert.equal(likedSongs.value, undefined)
  assert.equal(account.value.ready, false)
})

test('首次同步失败按间隔重试，成功后停止，业务拒绝不自动重发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  respond = () => ({ error: 'network' })
  account.value = user(1)
  await flush()
  assert.equal(likedIds.value, undefined)
  t.mock.timers.tick(1999)
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls.length, 2)
  respond = () => tracks(5)
  t.mock.timers.tick(4999)
  assert.equal(calls.length, 2)
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual([...likedIds.value], ['5'])
  t.mock.timers.tick(300000)
  assert.equal(calls.length, 3)
  respond = () => ({ error: 'business' })
  await loadLikes()
  await flush()
  t.mock.timers.tick(300000)
  assert.equal(calls.length, 4)
})

test('没有联网通知时自动恢复已保存账号，离线重启先展示缓存，再同步同账号的新列表', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cached = { owner: 'A', ...tracks(5, 7) }
  cached.tracks[0].songInfo.alia = ['伴奏']
  const pending = Promise.withResolvers()
  const saved = { ready: false, revision: 0, persistent: true, nickname: null }
  const verified = { ...user(1), resumeKey: 'A' }
  respond = cmd => {
    if (cmd.op === 'cachedLikes') return { cachedLikes: cached }
    if (cmd.op === 'status') return { account: saved, error: 'network' }
    if (cmd.op === 'refresh') return { account: verified }
    return pending.promise
  }
  viewingLikes.value = true
  await restoreLikes()
  await checkAccount()
  await flush()
  assert.deepEqual([...likedIds.value], ['5', '7'])
  assert.equal(cachedLikes.value, true)
  await toggleLike(song)
  t.mock.timers.tick(2000)
  await flush()
  assert.deepEqual(calls.map(c => c.op), ['cachedLikes', 'status', 'refresh', 'likes'])
  assert.equal(calls.at(-1).details, true)
  assert.equal(cachedLikes.value, true)
  assert.deepEqual(likedSongs.value.map(m => m.id), ['wy_5', 'wy_7'])
  assert.deepEqual([...syncedLikeDetails.value.values()], [['伴奏']])
  pending.resolve(tracks(7, 8))
  await flush()
  assert.deepEqual([...likedIds.value], ['7', '8'])
  assert.equal(cachedLikes.value, false)
  window.dispatchEvent(new Event('offline'))
  assert.equal(cachedLikes.value, true)
  await toggleLike(song)
  await loadLikes()
  t.mock.timers.tick(300000)
  assert.equal(calls.length, 4)
  respond = () => tracks()
  window.dispatchEvent(new Event('online'))
  await flush()
  assert.equal(calls.length, 5)
  assert.equal(likedIds.value.size, 0)
  assert.deepEqual(likedSongs.value, [])
  assert.equal(cachedLikes.value, false)
})

test('写入超时且回读断网时只读展示上次状态，恢复联网只回读一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  respond = () => tracks(5)
  account.value = user(1)
  await flush()
  respond = () => ({ error: 'network' })
  assert.equal(await toggleLike(song), 'unconfirmed')
  await flush()
  assert.ok(likedIds.value.has('5'))
  assert.equal(cachedLikes.value, true)
  await toggleLike(song)
  window.dispatchEvent(new Event('offline'))
  t.mock.timers.tick(300000)
  respond = () => tracks()
  window.dispatchEvent(new Event('online'))
  await flush()
  assert.equal(likedIds.value.size, 0)
  assert.deepEqual(calls.map(c => c.op), ['likes', 'setLike', 'likes', 'likes'])
})

test('启动校验确认登录过期，即使账号版本仍为零也要清除缓存', async() => {
  respond = cmd => cmd.op === 'cachedLikes' ? { cachedLikes: { owner: 'A', ...tracks(5) } }
    : { error: 'login', account: { ready: false, persistent: false, revision: 0, nickname: null } }
  await restoreLikes()
  assert.ok(likedIds.value.has('5'))
  await checkAccount()
  assert.equal(likedIds.value, undefined)
  assert.equal(likedSongs.value, undefined)
})

test('换号后忽略迟到的缓存，退出后不再自动重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = Promise.withResolvers()
  respond = cmd => cmd.op === 'cachedLikes' ? old.promise : { error: 'network' }
  const restore = restoreLikes()
  account.value = { ...user(1), resumeKey: 'B' }
  old.resolve({ cachedLikes: { owner: 'A', ...tracks(5) } })
  await restore
  await flush()
  assert.equal(likedIds.value, undefined)
  account.value = { ready: false, persistent: false, revision: 1, nickname: null }
  await flush()
  t.mock.timers.tick(300000)
  window.dispatchEvent(new Event('online'))
  assert.deepEqual(calls.map(c => c.op), ['cachedLikes', 'likes'])
})

test('恢复联网不打断正在提交的红心，重复联网通知仅在写入完成后回读', async() => {
  const write = Promise.withResolvers()
  respond = () => tracks()
  account.value = user(1)
  await flush()
  respond = cmd => cmd.op === 'setLike' ? write.promise : tracks(5, 7)
  const saving = toggleLike(song)
  window.dispatchEvent(new Event('offline'))
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('online'))
  assert.deepEqual(calls.map(c => c.op), ['likes', 'setLike'])
  write.resolve({})
  await saving
  await flush()
  assert.deepEqual(calls.map(c => c.op), ['likes', 'setLike', 'likes'])
  assert.deepEqual([...likedIds.value], ['5', '7'])
  assert.equal(cachedLikes.value, false)
})

test('HTTP 异常最多自动重试三次，网络恢复后立即再同步', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  respond = () => ({ error: 'http' })
  account.value = user(1)
  await flush()
  for (const ms of [2000, 5000, 15000, 300000]) {
    t.mock.timers.tick(ms)
    await flush()
  }
  assert.equal(calls.length, 4)
  respond = () => tracks(7)
  window.dispatchEvent(new Event('online'))
  await flush()
  assert.deepEqual([...likedIds.value], ['7'])
})

test('副标题仅取自当前账号已同步的非云盘详情，取消喜欢保留行目标，重新同步或换号后清除', async() => {
  const data = tracks(5, 6)
  data.tracks[0].songInfo.alia = ['原唱：乙']
  data.tracks[1].songInfo.pc = { sn: '云盘', ar: '乙', alb: '专辑' }
  respond = cmd => cmd.op === 'likes' ? data : {}
  account.value = { ...user(1), resumeKey: 'A' }
  await flush()
  const original = likedSongs.value[0]
  assert.deepEqual([...syncedLikeDetails.value], [[original, ['原唱：乙']]])
  await toggleLike(original)
  assert.equal(likedIds.value.has('5'), false)
  assert.ok(syncedLikeDetails.value.has(original))
  respond = () => ({ likedIds: ['6'] })
  await loadLikes()
  assert.equal(syncedLikeDetails.value.size, 0)
  respond = () => data
  await loadLikes()
  assert.equal(syncedLikeDetails.value.size, 1)
  account.value = { ...user(2), resumeKey: 'B' }
  assert.equal(syncedLikeDetails.value, undefined)
  await flush()
})
