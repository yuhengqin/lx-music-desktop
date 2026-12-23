const test = require('node:test')
const assert = require('node:assert/strict')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
stub('@renderer/utils/index', { formatPlayTime: () => '00:10', formatPlayCount: String })
stub('@renderer/core/dislikeList', { hasDislike: m => m.name === 'skip' || m.singer.toLocaleLowerCase() === 'skip' })
const bodies = []
stub('@renderer/utils/request', {
  httpFetch(url, options) {
    assert.ok(options.form.params)
    return { promise: Promise.resolve({ statusCode: 200, body: bodies.shift() }) }
  },
})
const { normalize, seedId } = require('@renderer/utils/musicSdk/wy/heartMode')
const detail = require('@renderer/utils/musicSdk/wy/musicDetail').default
test('云盘、缺失权限、重复、下载解包、种子与不喜欢过滤', () => {
  assert.deepEqual(detail.filterList({ songs: [{ id: 2 }], privileges: [] }), [])
  const items = [1, 2, 3, 4, 4].map(id => ({
    id,
    recommended: false,
    songInfo: {
      id,
      name: id === 2 ? 'skip' : 'name',
      privilege: id === 1 ? undefined : { id, maxbr: 0 },
      pc: id === 4 ? { sn: 'cloud', ar: 'singer' } : undefined,
    },
  }))
  const list = normalize(items, new Set(['3']))
  assert.equal(list.length, 1)
  const { musicInfo, recommended } = list[0]
  assert.equal(recommended, false)
  assert.equal(musicInfo.name, 'cloud')
  assert.deepEqual(musicInfo.meta._qualitys, {})
  assert.equal(seedId({ progress: 1, metadata: { musicInfo } }), '4')
  for (const id of ['wy_4', 'love', 0, -2, '2.1']) assert.equal(seedId({ source: 'wy', meta: { songId: id } }), null)
  assert.equal(seedId({ ...musicInfo, source: 'kg' }), null)
})
test('坏云盘歌曲的歌手和歌名不进入不喜欢判断，保留前后的可用歌曲', () => {
  const items = ['A', 123, ['bad'], 'skip', 'B'].map((ar, i) => ({
    id: i + 1, songInfo: { id: i + 1, pc: { sn: 'title', ar }, privilege: { id: i + 1, maxbr: 0 } },
  }))
  items.push({ id: 6, songInfo: { id: 6, pc: { sn: 123, ar: 'C' }, privilege: { id: 6, maxbr: 0 } } })
  assert.deepEqual(normalize(items).map(t => t.musicInfo.singer), ['A', 'B'])
})
test('既有网易云搜索、歌单和歌词经原 SDK 加密请求', async() => {
  bodies.push({ code: 200, data: { resources: [] } }, { code: 200, result: { songCount: 0 } }, { code: 200, playlist: { trackIds: [], tracks: [], creator: { nickname: 'Test' } }, privileges: [] }, { code: 200, lrc: { lyric: '[00:01.00]test' } })
  assert.deepEqual((await require('@renderer/utils/musicSdk/wy/musicSearch').default.search('test')).list, [])
  assert.deepEqual((await require('@renderer/utils/musicSdk/wy/songList').default.getListDetail('9', 1)).list, [])
  assert.match((await require('@renderer/utils/musicSdk/wy/lyric').default(8).promise).lyric, /test/)
})

test('定向匹配优先使用单曲搜索，空结果补查一次云搜索，其他业务错误不重试', async() => {
  const search = require('@renderer/utils/musicSdk/wy/musicSearch').default
  const song = { id: 42, name: 'Title', ar: [{ name: 'Singer' }], privilege: { id: 42 }, dt: 10000 }
  const match = async() => search.searchForMatch('Title Singer', 25)
  bodies.push({ code: 200, data: { resources: [{ baseInfo: { simpleSongData: song } }] } })
  assert.equal((await match()).list[0].songmid, 42)
  bodies.push({ code: 200, data: { resources: [] } }, { code: 200, result: { songs: [null, { ...song, id: 0 }, song] } })
  assert.deepEqual((await match()).list.map(t => t.songmid), [42])
  bodies.push({ code: 400, message: '参数错误' }, { code: 200, result: { songs: [song] } })
  assert.equal(await match(), null)
  assert.equal(bodies.length, 1)
  bodies.pop()
})

test('网易云正常单曲搜索不补查，空列表及指定 400 仅补查同一页，保留版本别名和总数', async t => {
  const search = require('@renderer/utils/musicSdk/wy/musicSearch').default
  const song = { id: 42, name: 'Title', ar: [{ name: 'Singer' }], al: { name: 'Album' }, alia: ['Live'], privilege: { id: 42 }, dt: 10000 }
  const cloud = t.mock.method(search, 'cloudSearch', async() => ({
    code: 200, result: { songs: [null, { ...song, id: -1 }, song], songCount: 61 },
  }))
  bodies.push({ code: 200, data: { resources: [{ baseInfo: { simpleSongData: song } }], totalCount: 61 } })
  const normal = await search.search('Title', 2, 25)
  assert.equal(normal.allPage, 3)
  assert.equal(normal.limit, 25)
  assert.deepEqual(normal.list[0].versionHints, ['Live'])
  assert.equal(cloud.mock.callCount(), 0)
  for (const body of [{ code: 400, message: '搜索结果空，请稍后重试' }, { code: 200, data: { resources: [] } }]) {
    bodies.push(body)
    assert.deepEqual(await search.search('Title', 2, 25), normal)
  }
  assert.deepEqual(cloud.mock.calls.map(c => c.arguments), [['Title', 2, 25], ['Title', 2, 25]])
  for (const body of [{ code: 400, message: '参数错误' }, { code: 429 }, { code: 200, data: {} }]) {
    bodies.push(body)
    await assert.rejects(search.search('Title'), /搜索失败/)
  }
  assert.equal(cloud.mock.callCount(), 2)
  assert.equal(bodies.length, 0)
})

test('网易云云搜索业务失败或缺少分页数据时不会静默返回成功', async() => {
  const search = require('@renderer/utils/musicSdk/wy/musicSearch').default
  for (const body of [{ code: 503 }, { code: 200, result: { songs: [] } }, { code: 200, result: { songCount: 3 } }]) {
    bodies.push({ code: 400, message: '搜索结果空' }, body)
    await assert.rejects(search.search('Title'), /搜索失败|结果总数/)
    assert.equal(bodies.length, 0)
  }
})

test('红心独立使用云搜索，识别 HTTP 及业务限流，不向第二个接口重发', async t => {
  const search = require('@renderer/utils/musicSdk/wy/musicSearch').default
  const song = { id: 41, name: '雨幕', ar: [{ name: '许嵩' }], alia: ['新天龙八部端游主题曲'], privilege: { id: 41 }, dt: 10000 }
  const lookup = () => search.searchForLike('雨幕 许嵩')
  bodies.push({ code: 200, result: { songs: [song] } }, { code: 405, message: '操作频繁，请稍候再试' },
    { code: 429 }, { code: 500 }, { code: 200, result: { songCount: 0 } })
  assert.equal((await lookup()).list[0].songmid, 41)
  assert.equal((await lookup()).retryAfterMs, 60000)
  assert.equal((await lookup()).retryAfterMs, 60000)
  assert.equal(await lookup(), null)
  assert.deepEqual((await lookup()).list, [])
  assert.equal(bodies.length, 0)
  const response = { statusCode: 429, headers: { 'retry-after': '120' }, body: 'Busy' }
  t.mock.method(require('@renderer/utils/request'), 'httpFetch', () => ({ promise: Promise.resolve(response) }))
  assert.equal((await lookup()).retryAfterMs, 120000)
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  response.statusCode = 503
  response.headers['retry-after'] = new Date(190000).toUTCString()
  assert.equal((await lookup()).retryAfterMs, 90000)
  delete response.headers['retry-after']
  assert.equal(await lookup(), null)
})
