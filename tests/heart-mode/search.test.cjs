const test = require('node:test')
const assert = require('node:assert/strict')
const { groupSongs, resolveGroup, playbackForRelease } = require('@renderer/store/search/music/groups')
const { withPlaybackSources, getPlaybackSources, tryPlaybackSources } = require('@renderer/core/music/playbackSources')
const { requestMsg } = require('@renderer/utils/message')

const song = (source, id, options = {}) => {
  const { album = '猎户星座', qualities = ['128k', '320k'], ...info } = options
  return {
    source, id: source + '_' + id, name: '平凡之路', singer: '朴树', interval: '05:01', ...info,
    meta: { songId: id, albumName: album, _qualitys: Object.fromEntries(qualities.map(q => [q, { size: null }])) },
  }
}

test('单曲按接口能力过滤最高档，手选不影响自动偏好和普通换源', () => {
  const kw = song('kw', 1, { qualities: ['128k', '192k', '320k', 'flac', 'wav', 'flac24bit'] })
  const supported = { kw: ['128k', '192k', '320k', 'flac', 'wav'] }
  const manual = resolveGroup([kw], supported, '128k', 'kw:320k')
  assert.equal(manual.highest, 'flac')
  assert.equal(manual.automatic.quality, '128k')
  assert.equal(manual.selected.quality, '320k')
  assert.equal(manual.playback[0].allowSearchFallback, true)
  assert.equal(manual.releases[0].lines, 2)
  assert.deepEqual(manual.releases[0].cells.get('lossless').map(c => c.quality), ['flac', 'wav'])
  assert.equal(resolveGroup([kw], supported, '128k').selected.quality, '128k')
  const unavailable = resolveGroup([kw], {}, 'flac')
  assert.equal(unavailable.highest, undefined)
  assert.equal(unavailable.releases[0].cells.size, 0)
})

test('指定发行播放独立解析首源和同专辑回退，保留主行手选和红心目标', () => {
  const kw = song('kw', 1, { album: '甲' })
  const other = song('kw', 2, { album: '乙' })
  const wy = song('wy', 3, { album: '甲' })
  const alternate = song('wy', 4, { album: '乙' })
  const browse = song('tx', 5)
  const group = resolveGroup([kw, other, wy, alternate, browse], { kw: ['128k', '320k'], wy: ['128k'] }, '128k', 'kw:320k:kw_1')
  assert.equal(playbackForRelease(group, kw), group.playback)
  const playback = playbackForRelease(group, other)
  assert.deepEqual(playback.map(item => [item.song.id, item.quality]), [['kw_2', '128k'], ['wy_4', '128k'], ['tx_5', undefined]])
  assert.equal(playbackForRelease(group, browse), undefined)
  assert.equal(group.netease, wy)
  assert.equal(group.selected.quality, '320k')
  assert.equal(group.selected.song, kw)
  const sameSource = resolveGroup([kw, other], { kw: ['128k'] }, '128k')
  assert.equal(sameSource.count, 1)
  assert.equal(sameSource.releases.length, 2)
  assert.equal(sameSource.playback[0].allowSearchFallback, undefined)
})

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

const evidence = (tracks, hq = 12042645, lossless = [49149340]) =>
  new Map(tracks.map(t => [t.id, { recordingBytes: { hq, lossless } }]))

test('不同专辑可依据两档原始字节数合并，舍入后的大小、时长或单一档位不足以认定同曲', () => {
  const a = song('kg', 1)
  const b = song('mg', 2, { album: '另一张精选集' })
  const pair = [a, b]
  for (const s of pair) s.meta._qualitys = { '320k': { size: '11.48 MiB' }, flac: { size: '46.87 MiB' } }
  assert.equal(groupSongs(pair).groups.size, 0)
  const info = evidence(pair)
  info.get(b.id).recordingBytes = { hq: '12042645', lossless: ['49149340', '106736782'] }
  assert.deepEqual(groupSongs(pair, info).groups.get(a.id), pair)
  assert.deepEqual(groupSongs([b, a], info).groups.get(b.id), [b, a])
  assert.equal(groupSongs([a, { ...b, interval: '05:02' }], info).groups.size, 0)
  for (const recordingBytes of [
    { hq: 12042646, lossless: [49149340] }, { hq: 12042645, lossless: [49149341] },
    { hq: 12042645 }, { hq: 12042645, lossless: [null, 0] }, { hq: '12042645x', lossless: [49149340] },
  ]) {
    info.set(b.id, { recordingBytes })
    assert.equal(groupSongs(pair, info).groups.size, 0)
  }
  for (const hq of [0, -1, null, '0', true, 2 ** 53]) {
    assert.equal(groupSongs(pair, evidence(pair, hq)).groups.size, 0)
  }
})

test('即使文件规格相同，也不跨歌手、合作名单、版本或冲突的词曲署名合并', () => {
  const a = song('kg', 1)
  const b = song('tx', 2, { album: '精选集' })
  const info = evidence([a, b])
  for (const change of [
    { singer: '周深' }, { singer: '朴树、周深' }, { name: '平凡之路（伴奏）' },
    ...['演唱会', '翻唱集锦', '2024 重制', 'Demo', 'Remix', '伴奏', '实体CD版', '3D环绕'].map(album => ({ album })),
  ]) assert.equal(groupSongs([a, song('tx', 2, change)], info).groups.size, 0, JSON.stringify(change))
  for (const hint of ['Live', '清唱', 'Acoustic', '重录版', 'DJ', '3D环绕']) {
    info.get(b.id).versionHints = [hint]
    assert.equal(groupSongs([a, b], info).groups.size, 0, hint)
  }
  for (const [left, right] of [['原唱：甲', '原唱: 乙'], ['作词：甲', '词:乙'], ['词曲：甲', '作曲：乙'], ['作者：甲', '作者：乙']]) {
    info.get(a.id).versionHints = [left]
    info.get(b.id).versionHints = [right]
    assert.equal(groupSongs([a, b], info).groups.size, 0)
    assert.equal(groupSongs([a, song('tx', 2), song('wy', 3)], info).groups.size, 0)
  }
})

test('实体发行与同一期赛制名简写要求时长和两档大小一致，保留普通版和其他季、期、赛制', () => {
  const track = (source, album, name = '平凡之路') => {
    const s = song(source, 1, { album, name })
    s.meta._qualitys = { '128k': { size: '4.59 MB' }, '320k': { size: '11.48 MiB' } }
    return s
  }
  const a = track('kg', '猎户星座实体CD版')
  const b = track('wy', '猎户星座 (实体专辑版)')
  const digital = track('tx', '猎户星座')
  assert.deepEqual(groupSongs([a, digital, b]).list, [a, digital])
  assert.equal(groupSongs([a, { ...b, interval: '05:02' }]).groups.size, 0)
  b.meta._qualitys['128k'].size = '4.60 MB'
  assert.equal(groupSongs([a, b]).groups.size, 0)
  const show = (source, album) => track(source, album, '平凡之路 (Live)')
  const bare = show('wy', '歌手第四季 第九期')
  const full = show('tx', '歌手第四季 第9期：踢馆赛')
  const other = show('kg', '歌手第四季 第9期：排位赛')
  assert.deepEqual(groupSongs([bare, full]).list, [bare])
  assert.equal(groupSongs([full, bare, other]).groups.size, 0)
  for (const album of ['歌手第三季 第9期', '歌手第四季 第10期', '歌手第四季 第9期：重唱']) {
    assert.equal(groupSongs([full, show('kg', album)]).groups.size, 0)
  }
})

test('同一场演出仅一边省略年份时核对原始字节，不能将年份或城市不同的演出合并', () => {
  const show = (source, album) => song(source, 1, { name: '平凡之路 (Live)', album })
  const a = show('kg', '歌手2017 歌王之战')
  const b = show('tx', '歌手 歌王之战')
  const c = show('wy', '歌手2018 歌王之战')
  const info = evidence([a, b, c])
  assert.equal(groupSongs([a, b]).groups.size, 0)
  assert.equal(groupSongs([a, b], info).groups.size, 1)
  assert.equal(groupSongs([a, c], info).groups.size, 0)
  assert.equal(groupSongs([b, a, c], info).groups.size, 0)
  assert.equal(groupSongs([show('kg', '巡演2017 上海站'), show('tx', '巡演 北京站')], info).groups.size, 0)
  assert.equal(groupSongs([show('kg', ''), show('tx', '')], info).groups.size, 0)
})

test('跨专辑要求每对成员相符，同源歧义或仅部分成员吻合时保留原有同专辑分组', () => {
  const a = song('kg', 1)
  const b = song('tx', 2)
  const c = song('mg', 3, { album: '精选集' })
  const d = song('mg', 4, { album: '另一张精选集' })
  const info = evidence([a, b, c, d])
  assert.deepEqual(groupSongs([a, c, b], info).groups.get(a.id), [a, c, b])
  assert.deepEqual(groupSongs([c, a, b, d], info).list, [c, a, d])
  info.delete(b.id)
  assert.deepEqual(groupSongs([c, a, b], info).list, [c, a])
})

const fileHash = '0123456789abcdef0123456789abcdef'
const withHash = (track, quality = 'flac', hash = fileHash) => {
  track.meta._qualitys[quality] = { hash, size: '46.87 MiB' }
  return track
}

test('跨专辑匹配不拆散相差 10 秒的同专辑分组，也不把容差扩大到其他专辑', () => {
  const regular = withHash(song('kg', 1))
  const cd = withHash(song('kg', 2, { album: '猎户星座实体CD版' }))
  const wy = song('wy', 3, { interval: '05:11' })
  const { list, groups } = groupSongs([regular, cd, wy])
  assert.deepEqual(list, [regular, cd])
  assert.deepEqual(groups.get(regular.id), [regular, wy])
})

test('相同无损哈希合并普通发行与实体发行，仍可选回每条记录，电影原声带单独显示', () => {
  const regular = withHash(song('kg', 1))
  const cd = withHash(song('kg', 2, { album: '猎户星座实体CD版' }), 'flac', fileHash.toUpperCase())
  const ost = withHash(song('kg', 3, { album: '后会无期 电影原声带' }), 'flac', '1' + fileHash.slice(1))
  const wy = song('wy', 4, { interval: '05:02' })
  const wyCd = song('wy', 5, { album: '猎户星座 (实体专辑版)' })
  for (const s of [cd, wyCd]) {
    s.meta._qualitys['128k'].size = '4.59 MiB'
    s.meta._qualitys['320k'].size = '11.48 MiB'
  }
  const tracks = [wy, regular, cd, ost, wyCd]
  const { list, groups } = groupSongs(tracks)
  assert.deepEqual(list, [wy, ost])
  const members = groups.get(wy.id)
  assert.deepEqual(members, [wy, regular, cd, wyCd])
  assert.deepEqual(groupSongs([cd, regular]).list, [cd])
  for (const supported of [{}, { kg: ['flac'], wy: ['320k'] }]) {
    const auto = resolveGroup(members, supported, 'flac')
    assert.equal(auto.count, 2)
    assert.equal(new Set(auto.choices.map(item => item.key)).size, 4)
    for (const option of auto.choices) {
      assert.equal(option.album, option.song.meta.albumName)
      const chosen = resolveGroup(members, supported, 'flac', option.key)
      assert.equal(chosen.selected.song, option.song)
      assert.equal(chosen.netease, [cd, wyCd].includes(option.song) ? wyCd : wy)
      assert.equal(chosen.playback[0].song, option.song)
      assert.equal(chosen.playback.length, 2)
      assert.notEqual(chosen.playback[1].song.source, option.song.source)
    }
  }
})

test('同档有损哈希可以识别同平台重复发行，不覆盖标题、歌手、版本或作者冲突', () => {
  const track = (id, fields = {}) => withHash(song('kg', id, { album: '专辑' + id, ...fields }), '320k')
  const a = track(1)
  const b = track(2)
  assert.deepEqual(groupSongs([a, b]).list, [a])
  assert.equal(resolveGroup([a, b], {}, '320k').count, 1)
  for (const fields of [{ singer: '周深' }, { singer: '朴树、周深' }, { interval: '05:02' },
    { album: '猎户星座重制版' }, { album: '某音乐节现场' }, { album: '伴奏' }, { name: '平凡之路 (Live)' }]) {
    assert.equal(groupSongs([a, track(2, fields)]).groups.size, 0, JSON.stringify(fields))
  }
  const versions = ['舒缓版', '翻唱版'].map((v, i) => track(i, { singer: '打扰一下乐团', name: '平凡之路 (' + v + ')' }))
  assert.equal(groupSongs(versions).groups.size, 0)
  const shows = [2017, 2019].map(year => track(year, { album: year + '跨年演唱会', name: '平凡之路 (Live)' }))
  assert.equal(groupSongs(shows).groups.size, 0)
  const hints = new Map([[a.id, { versionHints: ['作词：甲'] }], [b.id, { versionHints: ['作词：乙'] }]])
  assert.equal(groupSongs([a, b], hints).groups.size, 0)
  hints.set(b.id, { versionHints: ['清唱版'] })
  assert.equal(groupSongs([a, b], hints).groups.size, 0)
  withHash(a, 'flac', '1' + fileHash.slice(1))
  withHash(b, 'flac', '2' + fileHash.slice(1))
  assert.equal(groupSongs([a, b]).groups.size, 0)
})

test('哈希必须完整有效、音质相同、大小无冲突，不能通过多个音质链式合并', () => {
  const track = (id, quality, hash) => withHash(song('kg', id, { album: '专辑' + id }), quality, hash)
  for (const bad of [null, '', 'abc', '0'.repeat(32), 'f'.repeat(32), 'd41d8cd98f00b204e9800998ecf8427e', 'x'.repeat(32)]) {
    assert.equal(groupSongs([track(1, 'flac', bad), track(2, 'flac', bad)]).groups.size, 0)
  }
  const a = track(1, 'flac')
  const b = track(2, 'flac')
  const c = track(3, '320k')
  assert.equal(groupSongs([a, c]).groups.size, 0)
  withHash(b, '320k')
  assert.equal(groupSongs([a, b, c]).groups.size, 0)
  assert.equal(groupSongs([c, a, b]).groups.size, 0)
  b.meta._qualitys.flac.size = '40.12 MiB'
  assert.equal(groupSongs([a, b]).groups.size, 0)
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
  assert.equal(calls.length, 3)
  assert.equal((await search('平凡之路', 2, 'all'))[0].id, 'kw_2')
  assert.equal(listInfos.all.groups.size, 0)
  assert.equal(calls.length, 6)
  await search('', 1, 'all')
  assert.equal(listInfos.all.groups, undefined)
})
