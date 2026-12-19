const test = require('node:test')
const assert = require('node:assert/strict')
const { createService } = require('@main/modules/netease')
const { recommend, randomSeed } = require('@main/modules/netease/heartMode')
const http = require('@common/utils/request')
const crypto = require('@common/utils/wyCrypto')
const signal = new AbortController().signal
const auth = { MUSIC_U: 'sample' }
const response = (body, statusCode = 200) => ({ statusCode, raw: Buffer.from(JSON.stringify(body)), headers: {} })
const song = id => ({ id, name: 'song', dt: 1234, privilege: { id, maxbr: 0 } })

test('红心随机种子与歌单外种子，149 个唯一 ID 乱序补全 50 项', async t => {
  const data = Array.from({ length: 149 }, (_, i) => ({
    id: i + 1, recommended: i % 2 === 0, songInfo: i < 99 ? song(i + 1) : undefined,
  }))
  data.push({ id: '01', recommended: false })
  data[99].songInfo = { id: 100 }
  data[100].songInfo = song(90)
  const params = []
  const orig = crypto.eapi
  t.mock.method(crypto, 'eapi', (url, p) => { params.push(p); return orig(url, p) })
  const requests = []
  const web = crypto.weapi
  t.mock.method(crypto, 'weapi', p => { requests.push(JSON.parse(p.c)); return web(p) })
  http.request = async(url, opts) => {
    assert.match(opts.headers.Cookie, /MUSIC_U=sample/)
    if (url.endsWith('playlist/detail')) return response({ code: 200, playlist: { trackIds: [{ id: -1 }, { id: 8 }] } })
    if (url.endsWith('intelligence/list')) return response({ code: 200, data })
    assert.ok(url.endsWith('/weapi/v3/song/detail'))
    const songs = requests.at(-1).map(({ id }) => song(id))
    return response({ code: 200, privileges: songs.map(s => s.privilege), songs: songs.reverse() })
  }
  assert.equal((await randomSeed('77', 9, auth, signal)).tracks[0].id, '8')
  const tracks = await recommend('77', '555', auth, signal)
  const { header, e_r, ...body } = params[1]
  assert.deepEqual(body, { playlistId: '77', songId: '555', startMusicId: '555', type: 'fromPlayOne', count: 20 })
  assert.equal(requests[1].length, 50)
  assert.deepEqual(tracks.map(t => [t.songInfo.id, t.recommended]), data.slice(0, 149).map(t => [t.id, t.recommended]))
})
test('HTTP、业务码、格式异常、空结果与部分失败', async() => {
  const run = () => recommend('77', '555', auth, signal)
  for (const [reply, reason] of [[response({}, 302), 'http'], [response({ code: 400 }), 'business'], [response({ code: 400, message: '不支持该歌单类型' }), 'liked'], [response({ code: 500 }), 'business'], [response({ code: 200 }), 'invalid'], [response({ code: 301 }), 'login']]) {
    http.request = async() => reply
    await assert.rejects(run, { message: reason })
  }
  http.request = async() => response({ code: 200, data: [] })
  assert.deepEqual(await run(), [])
  http.request = async url => url.endsWith('detail') ? response({}, 503) : response({ code: 200, data: [{ id: 1 }, { id: 2, songInfo: song(2) }] })
  assert.deepEqual((await run()).map(t => t.id), ['2'])
})

const mockService = async(t, handle) => {
  const service = createService({ load: async() => ({ cookies: auth, persistent: true }), clear() {} })
  t.mock.method(crypto, 'eapi', (url, p) => p)
  t.mock.method(crypto, 'weapi', p => p)
  t.mock.method(http, 'request', async(url, opts) => {
    assert.match(opts.headers.Cookie, /MUSIC_U=sample/)
    const route = url.split(/\/(?:we|e)api\//)[1]
    const item = await handle(route, opts.form, opts.signal)
    return response({ code: 200, ...item })
  })
  assert.ok((await service({ op: 'status' })).account.ready)
  return service
}
const profile = (userId = 9) => ({ profile: { userId, nickname: 'Test' } })
const playlist = id => ({ playlist: [{ id, creator: { userId: 9 }, specialType: 5 }] })
const detail = songs => ({ songs, privileges: songs.map(s => s.privilege) })
test('一次拉取红心 ID，随机分批不重复，坏详情后仍可继续，游标只能使用一次', async t => {
  const ids = Array.from({ length: 1050 }, (_, i) => ({ id: i + 1 }))
  const pages = []
  let reads = 0
  t.mock.method(Math, 'random', () => 0.5)
  const service = await mockService(t, (route, params) => {
    if (route === 'nuser/account/get') return profile()
    if (route === 'user/playlist') return playlist(5)
    if (route === 'v6/playlist/detail') {
      reads++
      return { playlist: { trackIds: [...ids, { id: '01' }, { id: -1 }, null] } }
    }
    const page = JSON.parse(params.c).map(item => item.id)
    pages.push(page)
    return pages.length === 1 ? detail([]) : detail(page.map(song).reverse())
  })
  let result = await service({ op: 'seed' })
  const first = result.cursor
  assert.ok(first)
  while (result.cursor) {
    result = await service({ op: 'seed', cursor: result.cursor })
    assert.deepEqual(result.tracks.map(t => t.songInfo.id), pages.at(-1))
  }
  assert.equal((await service({ op: 'seed', cursor: first })).error, 'cancel')
  assert.equal((await service({ op: 'seed', cursor: '1' })).error, 'invalid')
  assert.equal(reads, 1)
  assert.ok(pages.every(p => p.length > 0 && p.length <= 1000))
  const order = pages.flat()
  assert.notEqual(order[0], 1)
  assert.deepEqual(order.sort((a, b) => a - b), ids.map(i => i.id))
})
test('取消取种会中止详情请求并使游标失效', async t => {
  let finish, pending
  const service = await mockService(t, (route, params, signal) => {
    if (route === 'nuser/account/get') return profile()
    if (route === 'user/playlist') return playlist(5)
    if (route === 'v6/playlist/detail') return { playlist: { trackIds: Array.from({ length: 1100 }, (_, i) => ({ id: i + 1 })) } }
    if (!pending) {
      pending = signal
      return detail([song(JSON.parse(params.c)[0].id)])
    }
    pending = signal
    return new Promise(resolve => { finish = resolve })
  })
  const { cursor } = await service({ op: 'seed' })
  assert.ok(cursor)
  const next = service({ op: 'seed', cursor })
  await new Promise(resolve => setImmediate(resolve))
  await service({ op: 'cancel' })
  assert.ok(pending.aborted)
  finish(detail([]))
  assert.equal((await next).error, 'cancel')
  assert.equal((await service({ op: 'seed', cursor })).error, 'cancel')
})
for (const op of ['seed', 'recommend']) {
  test(op + ' 明确歌单错误才核对账号、重新识别红心并重试一次', async t => {
    const ids = []
    let checks = 0
    let lists = 0
    let fail = { code: 400, msg: '参数不正确' }
    const service = await mockService(t, (route, params) => {
      if (route === 'nuser/account/get') { checks++; return profile() }
      if (route === 'user/playlist') return playlist(++lists)
      if (route === 'v3/song/detail') return detail([song(7)])
      ids.push(params.playlistId ?? params.id)
      if (fail) return fail
      return op === 'seed' ? { playlist: { trackIds: [{ id: 7 }] } } : { data: [{ id: 7, songInfo: song(7) }] }
    })
    const run = () => service(op === 'seed' ? { op } : { op, id: '123' })
    const other = await run()
    assert.equal(other.error, 'business')
    assert.ok(other.account.ready)
    assert.deepEqual([checks, lists, ids], [1, 1, ['1']])
    fail = { code: 400, msg: '不支持该歌单类型' }
    const stale = await run()
    assert.equal(stale.error, 'liked')
    assert.equal(stale.account.ready, false)
    assert.deepEqual([checks, lists, ids], [2, 2, ['1', '1', '2']])
    await service({ op: 'refresh' })
    fail = null
    assert.equal((await run()).tracks[0].id, '7')
    assert.equal(ids.at(-1), '3')
  })
}
test('歌单恢复在同账号下使用新红心重试，账号变更时不重放旧种子', async t => {
  let uid = 9
  let lists = 0
  const ids = []
  const service = await mockService(t, (route, params) => {
    if (route === 'nuser/account/get') return profile(uid)
    if (route === 'user/playlist') return playlist(++lists)
    ids.push(params.playlistId)
    if (ids.length === 2) return { data: [{ id: 1, songInfo: song(1) }] }
    return { code: 404, message: '歌单不存在' }
  })
  const run = () => service({ op: 'recommend', id: '5' })
  const result = await run()
  assert.equal(result.tracks[0].id, '1')
  assert.equal(result.retried, true)
  assert.deepEqual(ids, ['1', '2'])
  uid++
  const changed = await run()
  assert.equal(changed.error, 'liked')
  assert.equal(changed.account.ready, false)
  assert.notEqual(changed.account.revision, result.account.revision)
  assert.deepEqual(ids, ['1', '2', '2'])
  assert.equal(lists, 2)
})
test('红心详情归属不符时先重新识别，绝不使用旧歌单的种子', async t => {
  let lists = 0
  const fetched = []
  const service = await mockService(t, (route, params) => {
    if (route === 'nuser/account/get') return profile()
    if (route === 'user/playlist') return playlist(++lists)
    if (route === 'v6/playlist/detail') {
      const id = Number(params.id)
      return { playlist: { id, creator: { userId: id === 1 ? 42 : 9 }, specialType: 5, trackIds: [{ id }] } }
    }
    const songs = JSON.parse(params.c).map(({ id }) => song(id))
    fetched.push(...songs.map(s => s.id))
    return detail(songs)
  })
  const reply = await service({ op: 'seed' })
  assert.equal(reply.tracks[0].id, '2')
  assert.deepEqual(fetched, [2])
})
test('第二次补充遇到红心歌单错误不会额外发起推荐', async t => {
  let calls = 0
  const service = await mockService(t, route => {
    if (route === 'nuser/account/get') return profile()
    if (route === 'user/playlist') return playlist(5)
    calls++
    return { code: 400, message: '不支持该歌单类型' }
  })
  const reply = await service({ op: 'recommend', id: '1', lastAttempt: true })
  assert.equal(reply.error, 'liked')
  assert.equal(calls, 1)
})
