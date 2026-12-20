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
const { account } = require('@renderer/store/heartMode/account')
const { likedIds, likedSongs, viewingLikes, loadLikes, loadingLikes, savingLike, toggleLike, watchLikes } = require('@renderer/store/heartMode/likes')
const song = { id: 'wy_5', source: 'wy', meta: { songId: 5 } }
test.beforeEach(t => {
  calls.length = 0
  account.value = { ready: false, revision: 0, nickname: null }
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
