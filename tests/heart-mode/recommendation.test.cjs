const test = require('node:test')
const assert = require('node:assert/strict')
const { recommend, randomSeed } = require('@main/modules/netease/heartMode')
const http = require('@common/utils/request')
const crypto = require('@common/utils/wyCrypto')
const signal = new AbortController().signal
const auth = { MUSIC_U: 'sample' }
const response = (body, statusCode = 200) => ({ statusCode, raw: Buffer.from(JSON.stringify(body)), headers: {} })
const song = id => ({ id, name: 'song', dt: 1234, privilege: { id, maxbr: 0 } })

test('红心随机种子与歌单外种子，149 个唯一 ID 乱序补全 50 项', async () => {
  const data = Array.from({ length: 149 }, (_, i) => ({
    id: i + 1, recommended: i % 2 === 0, songInfo: i < 99 ? song(i + 1) : undefined,
  }))
  data.push({ id: '01', recommended: false })
  data[99].songInfo = { id: 100 }
  data[100].songInfo = song(90)
  const params = []
  const orig = crypto.eapi
  crypto.eapi = (url, p) => { params.push(p); return orig(url, p) }
  const requests = []
  const web = crypto.weapi
  crypto.weapi = p => { requests.push(JSON.parse(p.c)); return web(p) }
  http.request = async (url, opts) => {
    assert.match(opts.headers.Cookie, /MUSIC_U=sample/)
    if (url.endsWith('playlist/detail')) return response({ code: 200, playlist: { trackIds: [{ id: -1 }, { id: 8 }] } })
    if (url.endsWith('intelligence/list')) return response({ code: 200, data })
    assert.ok(url.endsWith('/weapi/v3/song/detail'))
    const songs = requests.at(-1).map(({ id }) => song(id))
    return response({ code: 200, privileges: songs.map(s => s.privilege), songs: songs.reverse() })
  }
  assert.equal((await randomSeed('77', auth, signal))[0].id, '8')
  const tracks = await recommend('77', '555', auth, signal)
  const { header, e_r, ...body } = params[1]
  assert.deepEqual(body, { playlistId: '77', songId: '555', startMusicId: '555', type: 'fromPlayOne', count: 20 })
  assert.equal(requests[1].length, 50)
  assert.deepEqual(tracks.map(t => [t.songInfo.id, t.recommended]), data.slice(0, 149).map(t => [t.id, t.recommended]))
})
test('HTTP、业务码、格式异常、空结果与部分失败', async () => {
  const run = () => recommend('77', '555', auth, signal)
  for (const [reply, reason] of [[response({}, 302), 'http'], [response({ code: 400 }), 'liked'], [response({ code: 500 }), 'business'], [response({ code: 200 }), 'invalid'], [response({ code: 301 }), 'login']]) {
    http.request = async () => reply
    await assert.rejects(run, { message: reason })
  }
  http.request = async () => response({ code: 200, data: [] })
  assert.deepEqual(await run(), [])
  http.request = async url => url.endsWith('detail') ? response({}, 503) : response({ code: 200, data: [{ id: 1 }, { id: 2, songInfo: song(2) }] })
  assert.deepEqual((await run()).map(t => t.id), ['2'])
})
