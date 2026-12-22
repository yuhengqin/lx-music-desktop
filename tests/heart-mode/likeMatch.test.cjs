const test = require('node:test')
const assert = require('node:assert/strict')
const { toNewMusicInfo } = require('@common/utils/tools')
const { withPlaybackSources } = require('@renderer/core/music/playbackSources')
const { groupSongs } = require('@renderer/store/search/music/groups')
const sdk = {}
require.cache[require.resolve('@renderer/utils/musicSdk')] = { exports: sdk, loaded: true }
const { indexLikeMatches, likeLookup, findLikeMatch } = require('@renderer/store/heartMode/likeMatch')

const hit = (source, songmid, fields) => ({
  name: '降温',
  singer: '许嵩',
  albumName: '苏格拉没有底',
  interval: source === 'wy' ? '03:50' : '03:53',
  source,
  songmid,
  types: [],
  _types: {},
  ...fields,
})
const song = (...args) => toNewMusicInfo(hit(...args))
const page = (songs, versions = new Map()) => {
  indexLikeMatches(songs, versions)
  return likeLookup(songs[0])
}

test('降温相差三秒，五个平台折叠成一行，保留原曲目并共用网易云红心', () => {
  const others = ['kw', 'kg', 'tx', 'mg'].map((source, i) => song(source, i + 1))
  const wy = song('wy', 167727)
  const list = [...others, wy]
  const before = structuredClone(list)
  indexLikeMatches(list, new Map())
  const grouped = groupSongs(list)
  assert.deepEqual(grouped.list, [others[0]])
  assert.deepEqual(grouped.groups.get(others[0].id), list)
  for (const item of list) assert.equal(likeLookup(item), wy)
  const playing = withPlaybackSources(others[0], others.map(song => ({ song, quality: '128k' })))
  assert.equal(likeLookup(playing), wy)
  assert.deepEqual(list, before)
})

test('时长最多差五秒，精确时长优先，不猜测多个网易云 ID，原组对应关系优先', () => {
  const kw = song('kw', 1)
  const near = song('wy', 2, { interval: '03:48' })
  const exact = song('wy', 3, { interval: '03:53' })
  const another = song('wy', 4, { interval: '03:53' })
  assert.equal(page([kw, near]), near)
  assert.equal(page([kw, near, exact]), exact)
  assert.equal(page([kw, near, song('wy', 5)]), undefined)
  assert.equal(page([kw, exact, another]), undefined)
  assert.equal(likeLookup(withPlaybackSources(kw, [{ song: kw, quality: '128k' }, { song: near }])), near)
  assert.equal(likeLookup(exact), exact)
})

test('不借用异版、其他专辑、合唱名单不全或信息不足的红心，不匹配本地文件', () => {
  const kw = song('kw', 1)
  for (const fields of [
    { name: '降温(纯音乐)' }, { singer: '许嵩、甲' }, { singer: '小笨瓜' }, { albumName: '网络情歌十大才子' },
    { interval: '03:47' }, { interval: '03:60' }, { interval: '' }, { songmid: 'bad' },
  ]) assert.ok(page([kw, song('wy', 2, fields)])?.query)
  for (const fields of [{ singer: '群星' }, { interval: '00:00' }, { albumName: '单曲发行' }, { albumName: '' }, { name: '降温 (Live)' }]) {
    assert.equal(likeLookup(song('mg', 1, fields)), undefined)
  }
  const wy = song('wy', 2)
  for (const id of [kw.id, wy.id]) {
    const result = page([kw, wy], new Map([[id, { versionHints: ['伴奏'] }]]))
    assert.ok(result?.query)
  }
  assert.equal(page([kw, wy], new Map([[kw.id, null]])), undefined)
  assert.equal(likeLookup(song('local', 'test')), undefined)
  const duet = song('tx', 1, { singer: '甲、乙' })
  const same = song('wy', 3, { singer: '乙、 甲' })
  assert.equal(page([duet, same]), same)
})

test('定向检索检查全部版本，合并并发，缓存候选时仍按专辑和时长分别核对', async() => {
  const calls = []
  sdk.searchMusic = async options => {
    calls.push(options)
    return [{
      list: [
        hit('wy', 11, { albumName: '其他专辑' }), hit('wy', 12, { versionHints: ['Live'] }),
        hit('wy', 13, { singer: '许嵩、乙' }), hit('wy', 14),
      ],
    }]
  }
  const query = likeLookup(song('tx', 10))
  const controller = new AbortController()
  const a = findLikeMatch(query, controller.signal)
  const b = findLikeMatch(query, new AbortController().signal)
  controller.abort()
  assert.equal(await a, undefined)
  assert.equal((await b).id, 'wy_14')
  assert.equal(likeLookup(song('kg', 6, { albumName: '其他专辑' })).id, 'wy_11')
  assert.equal(likeLookup(song('kg', 7, { interval: '01:21' })), undefined)
  assert.deepEqual(calls, [{ name: '降温', singer: '许嵩', source: 'tx', targetSource: 'wy' }])
})

test('只并行两次查询，跳过离开的行，失败不当作无匹配缓存', async() => {
  const gate = Promise.withResolvers()
  const calls = []
  sdk.searchMusic = async({ name }) => {
    calls.push(name)
    await gate.promise
    return []
  }
  const lookup = name => likeLookup(song('kw', name, { name }))
  const run = (name, controller = new AbortController()) => findLikeMatch(lookup(name), controller.signal)
  const cancel = new AbortController()
  const jobs = [run('甲'), run('乙'), run('丙', cancel), run('丁')]
  assert.deepEqual(calls, ['甲', '乙'])
  cancel.abort()
  gate.resolve()
  await Promise.all(jobs)
  assert.deepEqual(calls, ['甲', '乙', '丁'])
  await run('甲')
  assert.deepEqual(calls, ['甲', '乙', '丁', '甲'])
})
