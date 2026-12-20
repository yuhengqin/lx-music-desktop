const test = require('node:test')
const assert = require('node:assert/strict')
const { groupSongs, hasVersionHint, resolveGroup } = require('@renderer/store/search/music/groups')
const { withPlaybackSources, getPlaybackSources, tryPlaybackSources } = require('@renderer/core/music/playbackSources')
const { requestMsg } = require('@renderer/utils/message')

const song = (source, id, options = {}) => {
  const { album = '猎户星座', qualities = ['128k', '320k'], ...info } = options
  return {
    source, id: source + '_' + id, name: '平凡之路', singer: '朴树', interval: '05:01', ...info,
    meta: { songId: id, albumName: album, _qualitys: Object.fromEntries(qualities.map(q => [q, { size: null }])) },
  }
}

test('聚合搜索按第一条结果折叠，保留原始 ID、专辑、歌手和全部平台', () => {
  const songs = [
    song('kw', 1), song('kw', 2, { singer: '周深' }), song('kg', 3),
    song('kg', 4, { album: '猎户星座实体CD版' }), song('kg', 5, { album: '后会无期 电影原声带' }),
    song('tx', 6), song('mg', 7, { interval: '05:02' }), song('wy', 8, { interval: '05:03' }),
  ]
  const original = structuredClone(songs)
  const { groups, list } = groupSongs(songs)
  assert.deepEqual(list.map(s => s.id), ['kw_1', 'kw_2', 'kg_4', 'kg_5'])
  assert.deepEqual(groups.get('kw_1').map(s => s.id), ['kw_1', 'kg_3', 'tx_6', 'mg_7', 'wy_8'])
  assert.deepEqual(songs, original)
  assert.equal(groupSongs([songs[0]]).groups.size, 0)
})

test('只统一全半角、大小写、空白和完整歌手名单的顺序', () => {
  const a = song('kw', 1, { name: 'Ｄａｙ  １（春）', singer: '甲、乙' })
  const b = song('wy', 2, { name: 'day 1(春)', singer: '乙、 甲' })
  assert.equal(groupSongs([a, b]).list.length, 1)
  for (const modified of [{ singer: '甲' }, { singer: '乙、丙' }, { name: 'day 1' }, { name: 'day 1(秋)' }, { name: 'day1(春)' }]) {
    assert.equal(groupSongs([a, { ...b, ...modified }]).groups.size, 0)
  }
})

test('歌名、专辑、副标题或别名包含版本信息时保留独立结果，包括同名现场录音', () => {
  for (const marker of ['Live', '演唱会', '伴奏', 'Instrumental', '翻唱', 'Cover', 'DJ Remix', 'Remastered 2024', '重制版', 'Demo', '不插电', 'Acoustic', 'Radio Edit', '加速版', '清唱']) {
    assert.equal(hasVersionHint(['', marker]), true, marker)
    for (const modified of [{ name: '平凡之路 (' + marker + ')' }, { album: '猎户星座 ' + marker }]) {
      const second = song('wy', 2, modified)
      assert.equal(groupSongs([song('kw', 1), second]).groups.size, 0)
      assert.equal(groupSongs([song('kw', 1, modified), second]).groups.size, 0, marker)
    }
  }
  assert.equal(hasVersionHint(['Alive', 'Instinct']), false)
  assert.equal(hasVersionHint([], '2018 特别收录'), true)
  const excluded = new Set(['wy_2'])
  assert.equal(groupSongs([song('kw', 1), song('wy', 2)], excluded).groups.size, 0)
})

test('信息不足或候选存在歧义时不折叠，时长不通过中间曲目传递', () => {
  for (const field of [{ album: '' }, { album: '未知专辑' }, { singer: '群星' }, { singer: '' }, { name: '' },
    ...['--/--', '00:00', '04:61', null, 0].map(interval => ({ interval }))]) {
    assert.equal(groupSongs([song('kw', 1, field), song('wy', 2, field)]).groups.size, 0)
  }
  const a = song('kw', 1)
  const b = song('wy', 2, { interval: '05:03' })
  const c = song('kg', 3, { interval: '05:05' })
  for (const list of [[a, song('wy', 0)], [a, song('kw', 10)], [a, b, song('wy', 20)], [a, c], [a, b, c], [c, a, b]]) {
    assert.deepEqual(groupSongs(list).list, list)
  }
  assert.equal(groupSongs([a, b, song('wy', 3, { interval: '05:30' })]).list.length, 2)
})

test('优先能播放且可用音质高的来源，同档偏好网易云，手选失效后自动恢复', () => {
  const kw = song('kw', 1, { qualities: ['flac24bit', 'flac', '128k'] })
  const wy = song('wy', 2)
  const tx = song('tx', 3)
  const supported = { kw: ['flac', '128k'], tx: ['320k'], wy: ['320k', '128k'] }
  const choose = (choice, api = supported) => resolveGroup([kw, tx, wy], api, '128k', choice)
  const auto = choose()
  assert.equal(auto.selected.song, kw)
  assert.equal(auto.selected.quality, '128k')
  assert.equal(auto.netease, wy)
  assert.equal(auto.choices.some(o => o.quality === 'flac24bit'), false)
  assert.equal(choose('', { tx: ['320k'], wy: ['320k'] }).selected.song, wy)
  assert.equal(choose('wy:320k').selected.quality, '320k')
  assert.equal(choose('wy:320k', { kw: ['flac'] }).selected.song, kw)
  assert.equal(choose('tx:', { kw: ['flac'] }).selected.quality, undefined)
  assert.equal(choose('', {}).choices.length, 3)
  assert.equal(choose('', {}).playback.some(option => option.quality), false)
})

test('手选音质仅绑定本次播放，在同组可用平台间回退，取消或限流时停止', async() => {
  const kw = song('kw', 1)
  const wy = song('wy', 2)
  const group = resolveGroup([kw, wy, song('tx', 3)], { kw: ['128k', '320k'], wy: ['128k'] }, '128k', 'kw:320k')
  const copy = withPlaybackSources(kw, group.playback)
  assert.equal(copy.id, kw.id)
  assert.equal(getPlaybackSources(kw), undefined)
  assert.equal(getPlaybackSources(structuredClone(copy)), undefined)
  assert.equal(withPlaybackSources(wy, group.playback), wy)
  const tried = []
  const url = await tryPlaybackSources(getPlaybackSources(copy), async({ song, quality }) => {
    tried.push([song.id, quality])
    if (song === kw) throw new Error('offline')
    return 'ok'
  })
  assert.equal(url, 'ok')
  assert.deepEqual(tried, [['kw_1', '320k'], ['wy_2', '128k']])
  for (const reason of [requestMsg.cancelRequest, requestMsg.tooManyRequests]) {
    let count = 0
    await assert.rejects(tryPlaybackSources(group.playback, async() => { count++; throw new Error(reason) }), { message: reason })
    assert.equal(count, 1)
  }
})

test('搜索入口只折叠当前聚合页，副标题和单平台结果不被折叠，翻页清除旧分组', async() => {
  const calls = []
  const sdk = { sources: ['kw', 'wy', 'tx'].map(id => ({ id })) }
  for (const { id } of sdk.sources) {
    sdk[id] = { musicSearch: { search: async(text, page, limit) => {
      calls.push([id, text, page])
      const raw = {
        name: text, singer: '朴树', source: id, songmid: page, albumName: '猎户星座', interval: '05:01',
        types: [], _types: {}, versionHints: id === 'tx' ? ['Live'] : [],
      }
      return { source: id, allPage: 2, total: 60, limit, list: page === 1 || id === 'kw' ? [raw] : [] }
    } } }
  }
  const stub = (name, exports) => { require.cache[require.resolve(name)] = { exports, loaded: true } }
  stub('@renderer/utils/musicSdk', sdk)
  stub('@renderer/utils', { ...require('@common/utils/tools'), deduplicationList: list => list })
  global.window = { i18n: { t: key => key } }
  const { search, listInfos } = require('@renderer/store/search/music')
  const results = await search('平凡之路', 1, 'all')
  assert.equal(calls.length, 3)
  assert.equal(results.length, 2)
  assert.equal(listInfos.all.groups.size, 1)
  assert.deepEqual([...listInfos.all.groups.values()][0].map(s => s.source).sort(), ['kw', 'wy'])
  assert.ok(results.every(s => !('versionHints' in s)))
  assert.equal(listInfos.all.total, 60)
  assert.equal((await search('平凡之路', 1, 'wy'))[0].id, 'wy_1')
  assert.equal(listInfos.wy.groups, undefined)
  assert.equal(calls.length, 4)
  assert.equal((await search('平凡之路', 2, 'all'))[0].id, 'kw_2')
  assert.equal(listInfos.all.groups.size, 0)
  assert.equal(calls.length, 7)
  await search('', 1, 'all')
  assert.equal(listInfos.all.groups, undefined)
})
