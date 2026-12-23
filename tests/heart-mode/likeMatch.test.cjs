const test = require('node:test')
const assert = require('node:assert/strict')
const { toNewMusicInfo } = require('@common/utils/tools')
const { withPlaybackSources, getPlaybackSources, tryPlaybackSources } = require('@renderer/core/music/playbackSources')
const { groupSongs, resolveGroup } = require('@renderer/store/search/music/groups')
const sdk = { wy: { musicSearch: {} } }
const search = sdk.wy.musicSearch
require.cache[require.resolve('@renderer/utils/musicSdk')] = { exports: sdk, loaded: true }
const { indexLikeMatches, indexLikedSongs, likeLookup, findLikeMatch } = require('@renderer/store/heartMode/likeMatch')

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

test('同专辑网易云版本仅供浏览时，播放可回退到另一发行，红心仍跟随所选专辑', async() => {
  const hash = '0123456789abcdef0123456789abcdef'
  const albumName = '苏格拉没有底实体CD版'
  const kg = { hash, _types: { flac: { hash, size: '32.17 MiB' } } }
  const regular = song('kg', 1, kg)
  const cd = song('kg', 2, { ...kg, albumName })
  const wy = song('wy', 3, { interval: '03:53' })
  const wyCd = song('wy', 4, { interval: '03:53', albumName, _types: { '320k': {} } })
  const list = [regular, cd, wy, wyCd]
  indexLikeMatches(list, new Map())
  const members = groupSongs(list).groups.get(regular.id)
  assert.deepEqual(members, list)
  const resolve = choice => resolveGroup(members, { kg: ['flac'], wy: ['320k'] }, 'flac', choice)
  const group = resolve()
  assert.equal(group.selected.song, regular)
  assert.equal(group.netease, wy)
  const playing = withPlaybackSources(regular, group.playback)
  assert.equal(likeLookup(playing), group.netease)
  const tried = []
  await tryPlaybackSources(getPlaybackSources(playing), async({ song }) => {
    tried.push(song)
    if (song === regular) throw new Error('offline')
    return 'ok'
  })
  assert.deepEqual(tried, [regular, wyCd])
  assert.equal(likeLookup(playing), wy)
  const manual = resolve(group.choices.find(option => option.song === cd).key)
  assert.equal(manual.netease, wyCd)
  assert.equal(likeLookup(withPlaybackSources(cd, manual.playback)), wyCd)
  assert.equal(likeLookup(playing), wy)
  assert.equal(getPlaybackSources(regular), undefined)
})

test('红心排除同一角色署名冲突的候选，再优先匹配时长，允许缺少单方署名', () => {
  const tx = song('tx', 1)
  const exact = song('wy', 2, { interval: tx.interval })
  const near = song('wy', 3)
  for (const [left, right] of [['作词：甲', '词：乙'], ['词曲：甲', '作曲：乙'], ['原唱：甲', '原唱：乙'], ['作者：甲', '作者：乙']]) {
    const versions = new Map([[tx.id, { edition: left }], [exact.id, { versionHints: [right] }]])
    assert.equal(groupSongs([tx, exact], versions).groups.size, 0)
    assert.equal(page([tx, exact], versions), undefined, left)
    assert.equal(page([tx, exact, near], versions), near)
    assert.equal(page([tx, near], versions), near)
  }
  const versions = new Map([[tx.id, { edition: '作词：甲、乙' }], [exact.id, { versionHints: ['词:乙/甲'] }]])
  assert.equal(page([tx, exact], versions), exact)
})

test('定向检索和复用同名缓存都按当前曲目的署名筛选红心', async() => {
  const name = '同名歌曲'
  let calls = 0
  search.searchForLike = async() => {
    calls++
    return { list: [
      hit('wy', 41, { name, interval: '03:53', versionHints: ['作词：甲'] }),
      hit('wy', 42, { name, versionHints: ['作词：乙'] }),
    ] }
  }
  const lookup = author => {
    const tx = song('tx', 1, { name })
    return page([tx], new Map([[tx.id, { edition: '词：' + author }]]))
  }
  assert.equal((await findLikeMatch(lookup('乙'), new AbortController().signal)).id, 'wy_42')
  assert.equal(lookup('甲').id, 'wy_41')
  assert.equal(lookup('丙'), undefined)
  assert.equal(calls, 1)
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
  search.searchForLike = async options => {
    calls.push(options)
    return {
      list: [
        hit('wy', 11, { albumName: '其他专辑' }), hit('wy', 12, { versionHints: ['Live'] }),
        hit('wy', 13, { singer: '许嵩、乙' }), hit('wy', 14),
      ],
    }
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
  assert.deepEqual(calls, ['降温 许嵩'])
})

test('最多同时查询四首，排队期间离开视口不发请求，失败可以重试', async() => {
  const gate = Promise.withResolvers()
  const calls = []
  search.searchForLike = async query => {
    calls.push(query.split(' ')[0])
    await gate.promise
    return null
  }
  const lookup = name => likeLookup(song('kw', name, { name }))
  const run = (name, controller = new AbortController()) => findLikeMatch(lookup(name), controller.signal)
  const cancel = new AbortController()
  const first = ['甲', '乙', '丙', '丁']
  const jobs = [...first.map(name => run(name)), run('庚', cancel), run('辛')]
  const started = calls.slice()
  cancel.abort()
  gate.resolve()
  await Promise.all(jobs)
  assert.deepEqual(started, first)
  assert.deepEqual(calls, [...first, '辛'])
  assert.equal(await run('甲'), 'failed')
  assert.deepEqual(calls, [...first, '辛', '甲'])
})

test('有效空结果表示未匹配，区别于请求失败并可复用缓存', async() => {
  const origin = song('kw', 81, { name: '没有对应版本' })
  search.searchForLike = async() => ({ list: [] })
  assert.equal(await findLikeMatch(likeLookup(origin), new AbortController().signal), undefined)
  assert.equal(likeLookup(origin), undefined)
})

test('已同步的红心只直配同一发行、唯一且时长精确的版本，保留隐藏版本和署名', () => {
  const name = '红心本地匹配'
  const mg = song('mg', 'A', { name })
  const wy = song('wy', 80, { name, interval: mg.interval })
  const versions = new Map([[wy, []]])
  const lookup = () => likeLookup(mg, indexLikedSongs(versions))
  assert.equal(lookup(), wy)
  const other = song('wy', 81, { name, interval: mg.interval })
  versions.set(other, [])
  assert.equal(lookup(), undefined)
  versions.clear()
  for (const fields of [{}, { interval: mg.interval, albumName: '其他专辑' }, { interval: mg.interval, singer: '许嵩、甲' }]) {
    const item = song('wy', 82, { name, ...fields })
    versions.set(item, [])
    assert.ok(lookup()?.query)
    versions.clear()
  }
  assert.ok(lookup()?.query)
  versions.set(wy, ['伴奏'])
  assert.ok(lookup()?.query)
  versions.set(wy, ['作词：乙'])
  indexLikeMatches([mg], new Map([[mg.id, { edition: '词：甲' }]]))
  assert.ok(lookup()?.query)
  indexLikeMatches([mg, wy, other], new Map())
  assert.equal(lookup(), undefined)
  indexLikeMatches([mg, other], new Map())
  assert.equal(lookup(), other)
})

const storeMappings = t => {
  const data = new Map()
  global.window = { localStorage: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  } }
  t.after(() => { delete global.window })
  return data
}
const restart = () => {
  delete require.cache[require.resolve('@renderer/store/heartMode/likeMatch')]
  return require('@renderer/store/heartMode/likeMatch')
}

test('重启后复核平台、歌曲、专辑、时长、隐藏版本和署名，七天后重新查询', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const data = storeMappings(t)
  const name = '重启后复用'
  const original = song('mg', 24, { name })
  const lookup = (api, item = original, hints = ['词：甲']) => {
    api.indexLikeMatches([item], new Map([[item.id, { versionHints: [undefined, ...hints, null] }]]))
    return api.likeLookup(item)
  }
  const api = restart()
  search.searchForLike = async() => ({ list: [
    hit('wy', 90, { name, versionHints: ['词：甲'] }),
    hit('wy', 91, { name, interval: original.interval, versionHints: ['伴奏'] }),
  ] })
  assert.equal((await api.findLikeMatch(lookup(api), new AbortController().signal)).id, 'wy_90')
  assert.equal(data.size, 1)
  const next = restart()
  assert.equal(lookup(next).id, 'wy_90')
  for (const item of [song('tx', 24, { name }), song('mg', 25, { name }),
    song('mg', 24, { name, copyrightId: 'other' }), song('mg', 24, { name, albumName: '其他专辑' }),
    song('mg', 24, { name, interval: '03:52' })]) {
    assert.ok(lookup(next, item)?.query)
  }
  for (const hints of [['词：乙'], ['伴奏'], []]) assert.ok(lookup(next, original, hints)?.query)
  const [[key, value]] = data
  const [saved] = JSON.parse(value)
  for (const invalid of [
    { ...saved, versionHints: ['词：乙'] }, { ...saved, versionHints: ['Live'] },
    { ...saved, song: { ...saved.song, id: 'wy_800' } }, { ...saved, expires: 'bad' },
    { ...saved, song: { ...saved.song, interval: '01:00' } }, null,
  ]) {
    data.set(key, JSON.stringify([invalid]))
    assert.ok(lookup(next)?.query)
  }
  data.set(key, value)
  t.mock.timers.tick(7 * 24 * 60 * 60_000)
  assert.ok(lookup(next)?.query)
})

test('本地详情和公开映射冲突时重新查证，不让不唯一的查询、失败或红心状态写入持久缓存', async t => {
  const data = storeMappings(t)
  const name = '曲库冲突'
  const original = song('mg', 27, { name })
  const other = song('wy', 99, { name, interval: original.interval })
  const liked = indexLikedSongs(new Map([[other, []]]))
  const api = restart()
  const run = async(api, index) => api.findLikeMatch(api.likeLookup(original, index), new AbortController().signal)
  assert.equal(api.likeLookup(original, liked), other)
  assert.equal(data.size, 0)
  search.searchForLike = async() => null
  assert.equal(await run(api), 'failed')
  assert.equal(data.size, 0)
  search.searchForLike = async() => ({ list: [hit('wy', 97, { name })] })
  assert.equal((await run(api)).id, 'wy_97')
  const second = restart()
  assert.ok(second.likeLookup(original, liked).query)
  search.searchForLike = async() => ({ list: [97, 99].map(id => hit('wy', id, { name, interval: original.interval })) })
  assert.equal(await run(second, liked), undefined)
  assert.equal(second.likeLookup(original, liked), undefined)
  assert.ok(restart().likeLookup(original)?.query)
})

test('本机存储不可用时保留网络匹配结果和内存复用', async t => {
  storeMappings(t)
  const warnings = t.mock.method(console, 'warn', () => {})
  window.localStorage.setItem = () => { throw new Error('quota') }
  const name = '写入失败'
  const api = restart()
  const original = song('mg', 28, { name })
  search.searchForLike = async() => ({ list: [hit('wy', 98, { name })] })
  assert.equal((await api.findLikeMatch(api.likeLookup(original), new AbortController().signal)).id, 'wy_98')
  assert.equal(api.likeLookup(original).id, 'wy_98')
  assert.equal(warnings.mock.callCount(), 1)
})

test('主题曲说明必须与另一端副标题互证，保留现场、作品、用途、署名和时长限制', () => {
  for (const [name, suffix, alias] of [
    ['雨幕', '游戏《新天龙八部》主题曲', '新天龙八部端游主题曲'],
    ['心有所向', '《经典咏流传·正青春》主题曲', '《经典咏流传·正青春》主题曲'],
  ]) {
    const mg = song('mg', 31, { name: name + ' （' + suffix + '）', albumName: name })
    const wy = song('wy', 32, { name, albumName: name, interval: '03:52' })
    const match = (versionHints, item = wy) => page([mg, item], new Map([
      [mg.id, { versionHints: [undefined, mg.name, '作词：甲'] }], [item.id, { versionHints }],
    ]))
    assert.equal(match([alias]), wy)
    assert.equal(likeLookup(mg), wy)
    assert.equal(match([alias, '作词：乙']), undefined)
    for (const other of [[], ['其他作品主题曲'], ['新天龙八部手游主题曲'], [alias.replace('主题曲', '片尾曲')],
      [alias, '伴奏'], [alias, 'Live'], [alias, '《其他》主题曲'], [alias, '新天龙八部手游主题曲']]) {
      assert.ok(match(other)?.query, JSON.stringify(other))
    }
    for (const variant of [{ interval: '03:50' }, { singer: '许嵩、乙' }, { name: name + '(纯音乐)' },
      { meta: { ...wy.meta, albumName: '其他专辑' } }]) assert.ok(match([alias], { ...wy, ...variant })?.query)
    assert.equal(groupSongs([mg, wy]).groups.size, 0)
  }
})

test('同名歌的作品名和用途相同时允许省略媒体类型，不能忽略明确冲突', () => {
  const mg = song('mg', 41, { name: '江湖', albumName: '江湖', interval: '04:28' })
  const wy = song('wy', 42, { name: '江湖', albumName: '江湖', interval: '04:28' })
  const match = (left, right) => page([mg, wy], new Map([
    [mg.id, { versionHints: [left] }], [wy.id, { versionHints: [right] }],
  ]))
  const title = '《画江湖之不良人》主题曲'
  assert.equal(match(title, '网剧' + title), wy)
  assert.equal(match('网剧' + title, title), wy)
  assert.ok(match('电影' + title, '网剧' + title)?.query)
  assert.ok(match(title, '《另一部作品》主题曲')?.query)
  assert.ok(match(title, title.replace('主题曲', '片尾曲'))?.query)
})

test('红心详情和重启缓存也要核对主题曲副标题，不能沿用另一部作品的映射', async t => {
  storeMappings(t)
  const api = restart()
  const fields = { name: '雨幕', albumName: '雨幕', interval: '04:00' }
  const mg = song('mg', 31, { ...fields, name: '雨幕 (游戏《新天龙八部》主题曲)' })
  const wy = song('wy', 32, fields)
  const hints = ['新天龙八部端游主题曲']
  const details = alias => api.indexLikedSongs(new Map([[wy, alias]]))
  assert.equal(api.likeLookup(mg, details(hints)), wy)
  assert.ok(api.likeLookup(mg, details([]))?.query)
  search.searchForLike = async() => ({ list: [hit('wy', 32, { ...fields, versionHints: hints })] })
  assert.equal((await api.findLikeMatch(api.likeLookup(mg), new AbortController().signal)).id, wy.id)
  const next = restart()
  assert.equal(next.likeLookup(mg).id, wy.id)
  assert.ok(next.likeLookup(mg, details(['新天龙八部手游主题曲']))?.query)
  assert.ok(next.likeLookup({ ...mg, name: '雨幕 (游戏《其他作品》主题曲)' })?.query)
})

test('节目期数可在歌名与副标题间移动，不能忽略节目、期数或版本限定', () => {
  const mg = song('mg', 19, { name: '纸上雪（诗画中国 第2期）', albumName: '纸上雪', interval: '04:21' })
  const wy = song('wy', 20, { name: '纸上雪', albumName: '纸上雪', interval: '04:21' })
  const episode = '诗画中国 第2期'
  const match = versionHints => page([mg, wy], new Map([
    [mg.id, { versionHints: [null, mg.name] }], [wy.id, { versionHints }],
  ]))
  assert.equal(match([episode]), wy)
  for (const hints of [[], ['诗画中国 第3期'], ['音乐会 第2期'], [episode, '现场'], [episode, '伴奏']]) {
    assert.ok(match(hints)?.query)
  }
})

test('首批 12 次后每 250 毫秒补一个名额，18 次查询在 1.5 秒内发出，离屏取消和缓存命中不占额度', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const api = restart()
  let calls = 0
  search.searchForLike = async() => { calls++; return { list: [] } }
  const run = (id, controller = new AbortController()) => api.findLikeMatch({
    query: api.likeLookup(song('mg', id, { name: '速率' + id })).query,
  }, controller.signal)
  for (let n = 1; n <= 12; n++) await run(n)
  const cancel = new AbortController()
  const queued = [run(13, cancel), ...[14, 15, 16, 17, 18, 19].map(id => run(id))]
  cancel.abort()
  assert.equal(api.likeLookup(song('mg', 1, { name: '速率1' })), undefined)
  for (let sent = 12; sent < 18; sent++) {
    t.mock.timers.tick(249)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, sent)
    t.mock.timers.tick(1)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, sent + 1)
  }
  await Promise.all(queued)
  assert.equal(calls, 18)
})

test('限流立即暂停队列，以最长冷却时间为准，不缓存失败也不自动重发', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const api = restart()
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers())
  let calls = 0
  search.searchForLike = () => gates[calls++].promise
  const run = id => api.findLikeMatch(api.likeLookup(song('mg', id, { name: '限流' + id })), new AbortController().signal)
  const pending = [1, 2, 3, 4, 5, 6].map(run)
  gates[0].resolve({ retryAfterMs: 60000 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(api.likeSearchPaused.value, true)
  assert.equal(await run(7), 'failed')
  gates[1].resolve({ retryAfterMs: 120000 })
  gates[2].resolve({ list: [] })
  gates[3].resolve({ retryAfterMs: 60000 })
  assert.deepEqual(await Promise.all(pending), ['failed', 'failed', undefined, 'failed', 'failed', 'failed'])
  t.mock.timers.tick(119999)
  assert.equal(api.likeSearchPaused.value, true)
  t.mock.timers.tick(1)
  assert.equal(api.likeSearchPaused.value, false)
  assert.equal(calls, 4)
  search.searchForLike = async() => { calls++; return { list: [] } }
  assert.equal(await run(1), undefined)
  assert.equal(calls, 5)
})
