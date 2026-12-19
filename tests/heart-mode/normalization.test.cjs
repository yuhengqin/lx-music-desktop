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
  bodies.push({ code: 200, data: { resources: [] } }, { code: 200, playlist: { trackIds: [], tracks: [], creator: { nickname: 'Test' } }, privileges: [] }, { code: 200, lrc: { lyric: '[00:01.00]test' } })
  assert.deepEqual((await require('@renderer/utils/musicSdk/wy/musicSearch').default.search('test')).list, [])
  assert.deepEqual((await require('@renderer/utils/musicSdk/wy/songList').default.getListDetail('9', 1)).list, [])
  assert.match((await require('@renderer/utils/musicSdk/wy/lyric').default(8).promise).lyric, /test/)
})
