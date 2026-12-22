const test = require('node:test')
const assert = require('node:assert/strict')
const { groupSongs, resolveGroup } = require('@renderer/store/search/music/groups')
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

test('相同版本可以合并，标题、专辑或隐藏字段有额外版本限定时不能并入原版', () => {
  for (const marker of ['Live', '演唱会', '伴奏', 'Instrumental', '翻唱', 'Cover', 'DJ Remix', 'Remastered 2024', '重制版', 'Demo', '不插电', 'Acoustic', 'Radio Edit', '加速版', '清唱']) {
    for (const modified of [{ name: '平凡之路 (' + marker + ')' }, { album: '猎户星座 ' + marker }]) {
      assert.equal(groupSongs([song('kw', 1), song('wy', 2, modified)]).groups.size, 0, marker)
    }
    const versions = new Map([['wy_2', { versionHints: ['', marker] }]])
    assert.equal(groupSongs([song('kw', 1), song('wy', 2)], versions).groups.size, 0, marker)
  }
  const pair = [song('kw', 1), song('wy', 2)]
  assert.equal(groupSongs(pair, new Map([['wy_2', { versionHints: ['Alive', 'Instinct'] }]])).groups.size, 1)
  assert.equal(groupSongs(pair, new Map([['wy_2', { edition: '2018 特别收录' }]])).groups.size, 0)
  const remixes = pair.map(track => ({ ...track, name: '平凡之路 (Remix)' }))
  assert.equal(groupSongs(remixes).groups.size, 0)
  const piano = song('kw', 1, { name: '平凡之路（钢琴版）', album: '爱哭的孩子有糖吃' })
  const same = song('tx', 2, { name: '平凡之路 (钢琴版)', album: '爱哭的孩子有糖吃' })
  const guitar = song('kg', 3, { name: '平凡之路 (吉他版)', album: '爱哭的孩子有糖吃' })
  assert.deepEqual(groupSongs([piano, guitar, same]).list, [piano, guitar])
  assert.equal(groupSongs([piano, same], new Map([[same.id, { versionHints: ['2024 Remaster'] }]])).groups.size, 0)
})

test('同节目按期数匹配，保留季、场次、串烧、额外版本和不同歌手', () => {
  const live = (src, album, name = '平凡之路 (Live)') => song(src, 1, { name, album, singer: '华晨宇', interval: '06:53' })
  const first = live('kw', '歌手第二季 第11期')
  const second = live('kg', '歌手第二季 第十一期')
  const third = live('tx', '歌手第二季第１１期', '平凡之路（现场版）')
  const hints = new Map([[second.id, { versionHints: [second.name, 'Live'] }]])
  assert.deepEqual(groupSongs([first, second, third], hints).groups.get(first.id), [first, second, third])
  for (const other of [
    live('wy', '歌手第三季 第11期'), live('wy', '歌手第二季 第十二期'), live('wy', '歌手2018 第11期'),
    live('wy', first.meta.albumName, '平凡之路'), live('wy', first.meta.albumName, '平凡之路 + 另一首 (Live)'),
    live('wy', first.meta.albumName, '平凡之路 (Live Remix)'), { ...second, singer: '朴树' },
  ]) assert.equal(groupSongs([first, other]).groups.size, 0)
  for (const [chinese, number] of [['十', '10'], ['九', '9'], ['二十', '20'], ['二十三', '23']]) {
    assert.equal(groupSongs([live('tx', '节目 第' + chinese + '期'), live('kw', '节目 第' + number + '期')]).groups.size, 1)
  }
  const hidden = live('wy', first.meta.albumName, '平凡之路')
  assert.equal(groupSongs([first, hidden], new Map([[hidden.id, { versionHints: ['(Live)'] }]])).groups.size, 1)
  assert.equal(groupSongs([first, second], new Map([[second.id, null]])).groups.size, 0)
  for (const album of ['', 'Live', '猎户星座', '演唱会', '单曲发行']) {
    assert.equal(groupSongs([live('kw', album), live('kg', album)]).groups.size, 0, album)
  }
})

test('同秒数的录音室、专场、跨年现场不互相折叠，保留同场的多平台版本', () => {
  const show = '朴树 猎户星座·专场'
  const party = '“用奋斗点亮幸福”江苏卫视2019跨年演唱会'
  const tracks = [
    song('kw', 1), song('kg', 2, { name: '平凡之路 (Live)', album: show }),
    song('kw', 3, { name: '平凡之路 (Live)', album: party }),
    song('wy', 4, { name: '平凡之路 (Live版)', album: show }),
    song('tx', 5, { name: '平凡之路 (Live)', album: party }),
    song('wy', 6, { name: '平凡之路 (Live)', album: '2015江苏卫视新年演唱会' }),
  ]
  const aliases = new Map([['kw_3', { versionHints: ['《江苏卫视2019用奋斗点亮幸福跨年演唱会》|《江苏卫视2019跨年演唱会》'] }]])
  const result = groupSongs(tracks, aliases)
  assert.deepEqual([...result.groups.values()], [[tracks[1], tracks[3]], [tracks[2], tracks[4]]])
  assert.deepEqual(result.list, [tracks[0], tracks[1], tracks[2], tracks[5]])
  aliases.set('kw_3', { versionHints: ['《其他卫视2019跨年演唱会》|《江苏卫视2019跨年演唱会》'] })
  assert.equal(groupSongs([tracks[2], tracks[4]], aliases).groups.size, 0)
})

test('巡演专辑统一间隔号与括号前空格，保留城市与场次', () => {
  const stop = (source, album) => song(source, 1, { name: '平凡之路 (Live)', album, interval: '05:04' })
  const shanghai = stop('kg', '乐人·Live：朴树“好好地II”巡回演唱会上海站 (Live)')
  const same = stop('wy', '乐人・Live：朴树“好好地II”巡回演唱会上海站(Live)')
  const other = stop('kw', '乐人·Live：朴树“好好地II”巡回演唱会北京站 (Live)')
  assert.deepEqual(groupSongs([shanghai, other, same]).groups.get(shanghai.id), [shanghai, same])
})

test('电影特别版核对片名、时长和文件规格，不能只靠歌名或相同电影名兜底', () => {
  const track = (src, size, interval = '03:07') => {
    const s = song(src, 1, { singer: '沈腾', album: '平凡之路', interval })
    s.meta._qualitys = { '320k': { size: '7.17 MiB' }, flac: { size } }
    return s
  }
  const hints = new Map([
    ['kw_1', { versionHints: ['《飞驰人生》电影'] }],
    ['kg_1', { versionHints: ['平凡之路', '', '《飞驰人生》电影特别版'] }],
    ['tx_1', { versionHints: ['平凡之路', '《飞驰人生》电影特别版'] }],
    ['mg_1', { versionHints: ['《另一部》电影特别版'] }],
  ])
  const kw = track('kw', '35.26MB')
  const kg = track('kg', '18.05 MiB')
  const tx = track('tx', '35.26 MiB')
  const other = track('mg', '35.26 MiB')
  assert.deepEqual(groupSongs([kw, kg, tx, other], hints).groups.get(kw.id), [kw, kg, tx])
  for (const uncertain of [track('kw', null), track('kw', '35.25 MiB'), track('kw', '35.26MB', '03:08'), other, track('wy', '35.26MB')]) {
    assert.equal(groupSongs([uncertain, tx], hints).groups.size, 0)
  }
})

test('同专辑同版本的时长最多相差 10 秒，按原搜索顺序保留各来源', () => {
  const a = song('kw', 1, { interval: '05:05' })
  const b = song('wy', 2, { interval: '04:55' })
  const c = song('kg', 3)
  for (const list of [[a, b], [b, a], [c, a, b]]) {
    const result = groupSongs(list)
    assert.deepEqual(result.list, [list[0]])
    assert.deepEqual(result.groups.get(list[0].id), list)
  }
  assert.equal(groupSongs([a, { ...b, interval: '04:54' }]).groups.size, 0)
  assert.equal(groupSongs([a, b], new Map([[b.id, { versionHints: ['伴奏'] }]])).groups.size, 0)
  assert.equal(groupSongs([a, song('wy', 2, { album: '精选集' })]).groups.size, 0)
})

test('相邻时差不超过 10 秒但总跨度超限时，只保留原本明确的小组', () => {
  const a = song('kw', 1)
  const b = song('wy', 2, { interval: '05:03' })
  const c = song('kg', 3, { interval: '05:11' })
  const d = song('tx', 4, { interval: '05:12' })
  const result = groupSongs([d, b, a, c])
  assert.deepEqual(result.list, [d, b])
  assert.deepEqual(result.groups.get(d.id), [d, c])
  assert.deepEqual(result.groups.get(b.id), [b, a])
  const middle = song('wy', 5, { interval: '05:07' })
  for (const list of [[a, middle, d], [d, a, middle]]) assert.deepEqual(groupSongs(list).list, list)
})

test('同一平台有多个候选时，只保留 2 秒内没有歧义的分组', () => {
  const a = song('kw', 1)
  const b = song('wy', 2, { interval: '05:03' })
  const duplicate = song('wy', 5, { interval: '05:09' })
  assert.deepEqual(groupSongs([a, b, duplicate]).list, [a, duplicate])
  const close = song('wy', 3)
  assert.deepEqual(groupSongs([a, b, close]).list, [a, b, close])
})

test('信息不足或只有同平台候选时不折叠', () => {
  for (const field of [{ album: '' }, { album: '未知专辑' }, { singer: '群星' }, { singer: '' }, { name: '' },
    ...['--/--', '00:00', '04:61', null, 0].map(interval => ({ interval }))]) {
    assert.equal(groupSongs([song('kw', 1, field), song('wy', 2, field)]).groups.size, 0)
  }
  const a = song('kw', 1)
  const b = song('wy', 2, { interval: '05:03' })
  for (const list of [[a, song('wy', 0)], [a, song('kw', 10)]]) {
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
        name: text, singer: '朴树', source: id, songmid: page, albumName: '猎户星座', interval: id === 'wy' ? '05:11' : '05:01',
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
