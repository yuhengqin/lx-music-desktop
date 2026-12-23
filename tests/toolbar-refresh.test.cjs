const test = require('node:test')
const assert = require('node:assert/strict')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }

const ctrl = {
  musicSearch: {},
  songlistSearch: {},
  songlistList: {},
  songlistDetail: {},
  boards: {},
  boardList: {},
}
const fail = async() => { throw new Error('offline') }
const callCount = {}
const track = (name, fn) => (...args) => {
  callCount[name] = (callCount[name] ?? 0) + 1
  return fn(...args)
}
const makeSdk = () => {
  const sdk = { sources: ['kw', 'kg'].map(id => ({ id })) }
  for (const id of ['kw', 'kg']) {
    sdk[id] = {
      musicSearch: { search: (...args) => ctrl.musicSearch[id](...args) },
      songList: {
        search: (...args) => ctrl.songlistSearch[id](...args),
        getList: (...args) => ctrl.songlistList[id](...args),
        getListDetail: (...args) => ctrl.songlistDetail[id](...args),
      },
      leaderboard: {
        getBoards: (...args) => ctrl.boards[id](...args),
        getList: (...args) => ctrl.boardList[id](...args),
      },
    }
  }
  return sdk
}
stub('@renderer/utils/musicSdk', makeSdk())
stub('@renderer/utils', { ...require('@common/utils/tools'), deduplicationList: list => list, formatPlayCount: String })
global.window = { i18n: { t: key => key } }

const music = require('@renderer/store/search/music')
const songlistSearch = require('@renderer/store/search/songlist')
const leaderboard = require('@renderer/store/leaderboard/action')
const leaderboardState = require('@renderer/store/leaderboard/state')
const songList = require('@renderer/store/songList/action')
const songListState = require('@renderer/store/songList/state')

const musicHit = (source, id, name = source + ' 曲 ' + id) => ({
  name, singer: '歌手' + id, source, songmid: id, albumName: '专辑' + id, interval: '03:00', types: [], _types: {}, versionHints: [],
})
const musicResult = (source, list, total = 60, limit = 30) => ({ source, list, total, limit, allPage: Math.max(1, Math.ceil(total / limit)) })
const listItem = (id, source = 'kw') => ({ id: String(id), name: '歌单' + id, author: '作者', img: '', source, play_count: '1', desc: '' })
const songlistResult = (source, list, total = 36, limit = 18) => ({ source, list, total, limit })
const boardInfo = (source) => ({ source, list: [{ id: source + '__1', name: '榜单一', bangid: '1' }, { id: source + '__2', name: '榜单二', bangid: '2' }] })
const boardDetail = (source, id, list) => ({ source, list, total: 100, limit: 30, page: 1 })

const deferred = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const resetMusic = source => {
  music.resetListInfo(source)
  music.listInfos[source].key = null
}
const resetSonglistSearch = source => {
  songlistSearch.resetListInfo(source)
  songlistSearch.listInfos[source].key = null
}

test('聚合搜索严格区分成功、部分失败、全部失败与成功空结果', async() => {
  resetMusic('all')
  ctrl.musicSearch.kw = async() => musicResult('kw', [musicHit('kw', 1)])
  ctrl.musicSearch.kg = async() => musicResult('kg', [musicHit('kg', 2)])

  let outcome = await music.searchWithOutcome('测试', 1, 'all')
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.list.length, 2)

  ctrl.musicSearch.kg = fail
  ctrl.musicSearch.kw = async() => musicResult('kw', [musicHit('kw', 3)])
  outcome = await music.searchWithOutcome('测试', 1, 'all', { force: true })
  assert.equal(outcome.status, 'partial')
  assert.deepEqual(outcome.failedSources, ['kg'])
  assert.deepEqual(outcome.list.map(song => song.id), ['kw_3'])
  assert.equal(music.listInfos.all.noItemLabel, '')

  ctrl.musicSearch.kw = fail
  ctrl.musicSearch.kg = fail
  const oldList = music.listInfos.all.list
  const oldPage = music.listInfos.all.page
  const oldTotal = music.listInfos.all.total
  outcome = await music.searchWithOutcome('测试', 1, 'all', { force: true })
  assert.equal(outcome.status, 'failed')
  assert.equal(music.listInfos.all.list, oldList, '全部失败时保留当前查询的旧列表')
  assert.equal(music.listInfos.all.page, oldPage)
  assert.equal(music.listInfos.all.total, oldTotal)
  assert.notEqual(music.listInfos.all.noItemLabel, 'no_item')

  // 有来源失败且其余来源成功但为空，也是刷新失败，不显示无匹配。
  ctrl.musicSearch.kw = async() => musicResult('kw', [], 0)
  ctrl.musicSearch.kg = fail
  outcome = await music.searchWithOutcome('测试', 1, 'all', { force: true })
  assert.equal(outcome.status, 'failed')
  assert.equal(music.listInfos.all.list, oldList)

  ctrl.musicSearch.kw = async() => musicResult('kw', [], 0)
  ctrl.musicSearch.kg = async() => musicResult('kg', [], 0)
  outcome = await music.searchWithOutcome('空查询', 1, 'all')
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.list.length, 0)
  assert.equal(music.listInfos.all.noItemLabel, 'no_item')
})

test('单平台搜索结果命中缓存，强制刷新会重新请求并在失败时保留旧数据', async() => {
  resetMusic('kw')
  let calls = 0
  let version = 1
  ctrl.musicSearch.kw = async() => { calls++; return musicResult('kw', [musicHit('kw', version++)], 60, 30) }
  let outcome = await music.searchWithOutcome('单平台', 1, 'kw')
  assert.equal(outcome.status, 'success')
  assert.equal(calls, 1)
  outcome = await music.searchWithOutcome('单平台', 1, 'kw')
  assert.equal(outcome.status, 'success')
  assert.equal(calls, 1, '普通同条件查询命中缓存')
  outcome = await music.searchWithOutcome('单平台', 1, 'kw', { force: true })
  assert.equal(calls, 2)
  assert.equal(outcome.list[0].id, 'kw_2')

  const oldList = music.listInfos.kw.list
  ctrl.musicSearch.kw = fail
  outcome = await music.searchWithOutcome('单平台', 1, 'kw', { force: true })
  assert.equal(outcome.status, 'failed')
  assert.equal(music.listInfos.kw.list, oldList)
  assert.equal(music.listInfos.kw.page, 1)
  assert.equal(music.listInfos.kw.noItemLabel, '')

  resetMusic('kw')
  outcome = await music.searchWithOutcome('没有缓存', 1, 'kw', { force: true })
  assert.equal(outcome.status, 'failed')
  assert.equal(music.listInfos.kw.noItemLabel, 'list__load_failed')
  assert.notEqual(music.listInfos.kw.noItemLabel, 'no_item')
})

test('同一查询的并发请求只让最后一次写入，旧响应返回 stale', async() => {
  resetMusic('all')
  const first = deferred()
  const second = deferred()
  const queue = [first, second]
  ctrl.musicSearch.kw = async() => (await queue.shift().promise)
  ctrl.musicSearch.kg = async() => musicResult('kg', [])

  const a = music.searchWithOutcome('并发', 1, 'all')
  const b = music.searchWithOutcome('并发', 1, 'all')
  second.resolve(musicResult('kw', [musicHit('kw', 22)]))
  const outcomeB = await b
  assert.equal(outcomeB.status, 'success')
  assert.deepEqual(music.listInfos.all.list.map(song => song.id), ['kw_22'])
  first.resolve(musicResult('kw', [musicHit('kw', 11)]))
  const outcomeA = await a
  assert.equal(outcomeA.status, 'stale')
  assert.deepEqual(music.listInfos.all.list.map(song => song.id), ['kw_22'])
})

// 第 1 页已有数据，切到第 2 页时保留第 1 页的行，不能把它们当成第 2 页的缓存。
for (const [name, provider, load, state, result] of [
  ['单平台歌曲', ctrl.musicSearch, page => music.searchWithOutcome('重入', page, 'kw'), music.listInfos.kw,
    page => musicResult('kw', [musicHit('kw', page)])],
  ['单平台歌单', ctrl.songlistSearch, page => songlistSearch.searchWithOutcome('重入', page, 'kw'), songlistSearch.listInfos.kw,
    page => songlistResult('kw', [listItem(page)])],
  ['排行榜', ctrl.boardList, page => leaderboard.getAndSetListDetail('kw__88', page), leaderboardState.listDetailInfo,
    page => boardDetail('kw', 'kw__88', [musicHit('kw', page)])],
  ['在线歌单', ctrl.songlistList, page => songList.getAndSetList('kw', '重入', 'new', page), songListState.listInfo,
    page => songlistResult('kw', [listItem(page)])],
  ['歌单详情', ctrl.songlistDetail, page => songList.getAndSetListDetail('88', 'kw', page), songListState.listDetailInfo,
    page => ({ ...boardDetail('kw', '88', [musicHit('kw', page)]), info: { name: '重入' } })],
]) {
  test(name + '在请求结束前返回时只复用已加载的页', async() => {
    provider.kw = async() => result(1)
    await load(1)
    const firstKey = state.key
    const pending = deferred()
    provider.kw = async() => { await pending.promise; return result(2) }
    const abandoned = load(2)
    assert.equal(state.noItemLabel, 'list__loading')
    const back = load(1)
    pending.resolve()
    await Promise.all([abandoned, back])
    assert.equal(state.page, 1)
    assert.equal(state.list[0].name, result(1).list[0].name)
    assert.equal(state.key, firstKey)
    assert.equal(state.noItemLabel, '', '退回原页时恢复已缓存的行')

    const next = deferred()
    provider.kw = async() => { await next.promise; return result(2) }
    const initial = load(2)
    const reentered = load(2)
    next.resolve()
    await Promise.all([initial, reentered])
    assert.equal(state.noItemLabel, '', '重返加载中的页面后要退出加载状态')
    assert.equal(state.page, 2)
    assert.notEqual(state.key, firstKey)
    assert.equal(state.list[0].name, result(2).list[0].name)
  })
}

test('歌单封面拒绝页面相对地址，补全协议和酷狗缩略图尺寸', () => {
  const { songListCoverUrl } = require('@renderer/utils/songListCover')
  for (const invalid of ['?n=1', '', null, undefined, 'file:///x', 'https://', '/image.jpg', 'javascript:void(0)']) {
    assert.equal(songListCoverUrl(invalid), undefined)
  }
  assert.equal(songListCoverUrl(' //img1.kuwo.cn/pic.jpg?n=1 '), 'https://img1.kuwo.cn/pic.jpg?n=1')
  assert.equal(songListCoverUrl('http://imge.kugou.com/soft/collection/{size}/1.jpg'), 'http://imge.kugou.com/soft/collection/240/1.jpg')
})

test('歌单保留用于排序的精确播放量，缺失或无效数据不计为零次播放', () => {
  const { playlistPlayCount } = require('@renderer/utils/musicSdk/utils')
  assert.equal(playlistPlayCount('593433').playCount, 593433)
  assert.equal(playlistPlayCount(0).play_count, '0')
  for (const raw of [null, undefined, '', ' ', '4万', '123abc', -1, NaN, Infinity]) {
    assert.deepEqual(playlistPlayCount(raw), {})
  }
})

test('聚合歌单兼顾标题、热度与来源，单平台保留原顺序', async() => {
  const hit = (id, source, name, playCount) => ({ ...listItem(id, source), name, playCount })
  const kw = [hit(1, 'kw', '许嵩', 20), hit(2, 'kw', '许嵩', 593433), hit(3, 'kw', '许嵩', 550000)]
  const kg = [hit(1, 'kg', '许嵩歌曲精选集', 4015000), hit(2, 'kg', '轻音乐', 100000000)]
  ctrl.songlistSearch.kw = async() => songlistResult('kw', kw)
  ctrl.songlistSearch.kg = async() => songlistResult('kg', kg)
  const search = async source => (await songlistSearch.searchWithOutcome('许嵩', 1, source, { force: true })).list
  const expected = [kw[1], kg[0], kw[2], kw[0], kg[1]]
  assert.deepEqual(await search('all'), expected)
  assert.deepEqual(await search('all'), expected)
  assert.deepEqual(await search('kw'), kw)
  assert.equal(kw[0].id, '1')
})

test('同分歌单按来源交错，缺少热度仍保留，相关性悬殊时不强行穿插', async() => {
  const items = (source, name) => [1, 2, 3].map(id => ({ ...listItem(id, source), name }))
  const kw = items('kw', 'Ｖａｅ 许嵩')
  const kg = items('kg', 'vae许嵩')
  ctrl.songlistSearch.kw = async() => songlistResult('kw', kw)
  ctrl.songlistSearch.kg = async() => songlistResult('kg', kg)
  const search = async() => (await songlistSearch.searchWithOutcome('VAE 许嵩', 1, 'all')).list
  assert.deepEqual(await search(), [kw[0], kg[0], kw[1], kg[1], kw[2], kg[2]])
  ctrl.songlistSearch.kg = async() => songlistResult('kg', [{ ...kg[0], name: '无关', playCount: 1e9 }])
  assert.deepEqual((await search()).slice(0, 3), kw)
})

test('聚合歌单直接恢复第 2 页及跨关键词返回时，不沿用未知或其他搜索的页数', async() => {
  resetSonglistSearch('all')
  for (const source of ['kw', 'kg']) {
    ctrl.songlistSearch[source] = async(text, page, limit) =>
      songlistResult(source, [listItem(page, source)], text === '短' ? 1 : limit * 3, limit)
  }
  const restore = async() => {
    const result = await songlistSearch.searchWithOutcome('长', 2, 'all')
    assert.equal(result.status, 'success')
    assert.deepEqual(result.list.map(item => item.source).sort(), ['kg', 'kw'])
    assert.equal(songlistSearch.listInfos.all.noItemLabel, '')
  }
  await restore()
  await songlistSearch.searchWithOutcome('短', 1, 'all')
  await restore()
})

test('歌单聚合刷新不再被旧分页上限跳过来源，并记录部分失败', async() => {
  resetSonglistSearch('all')
  ctrl.songlistSearch.kw = async() => songlistResult('kw', [listItem(1)])
  ctrl.songlistSearch.kg = async() => songlistResult('kg', [], 0)
  let outcome = await songlistSearch.searchWithOutcome('歌单', 1, 'all')
  assert.equal(outcome.status, 'success')

  let kwCalls = 0
  let kgCalls = 0
  ctrl.songlistSearch.kw = async() => { kwCalls++; return songlistResult('kw', [listItem(2)]) }
  ctrl.songlistSearch.kg = async() => { kgCalls++; return songlistResult('kg', [listItem(3)]) }
  outcome = await songlistSearch.searchWithOutcome('歌单', 2, 'all')
  assert.equal(outcome.status, 'success')
  assert.equal(kgCalls, 0, '普通翻页沿用旧上限')
  assert.equal(kwCalls, 1)
  kwCalls = 0
  kgCalls = 0
  outcome = await songlistSearch.searchWithOutcome('歌单', 2, 'all', { force: true })
  assert.equal(outcome.status, 'success')
  assert.equal(kwCalls, 1)
  assert.equal(kgCalls, 1, '强制刷新重新请求此前已无下一页的来源')

  ctrl.songlistSearch.kg = fail
  outcome = await songlistSearch.searchWithOutcome('歌单', 2, 'all', { force: true })
  assert.equal(outcome.status, 'partial')
  assert.deepEqual(outcome.failedSources, ['kg'])
  assert.ok(outcome.list.length > 0)
})

test('排行榜目录重新获取且详情缓存可被刷新绕过，旧请求不覆盖新页', async() => {
  leaderboard.clearListDetail()
  let boardCalls = 0
  ctrl.boards.kw = async() => { boardCalls++; return boardInfo('kw') }
  let listCalls = 0
  ctrl.boardList.kw = async() => { listCalls++; return boardDetail('kw', 'kw__1', [musicHit('kw', 1)]) }

  await leaderboard.getAndSetListDetail('kw__1', 1)
  assert.equal(leaderboardState.listDetailInfo.list.length, 1)
  assert.equal(listCalls, 1)
  await leaderboard.getAndSetListDetail('kw__1', 1)
  assert.equal(listCalls, 1, '普通同页命中缓存')

  const refreshed = await leaderboard.getListDetail('kw__1', 1, true)
  assert.equal(listCalls, 2, '刷新绕过缓存')
  assert.equal(refreshed.list.length, 1)

  const boards = await leaderboard.getBoardsList('kw')
  assert.equal(boardCalls, 1)
  assert.deepEqual(boards.list.map(item => item.id), ['kw__1', 'kw__2'])

  // 先发出的第 2 页如果晚于第 3 页返回，不能再写回列表或缓存。
  const old = deferred()
  const latest = deferred()
  const queue = [old, latest]
  ctrl.boardList.kw = async() => (await queue.shift().promise)
  const first = leaderboard.getAndSetListDetail('kw__1', 2)
  const second = leaderboard.getAndSetListDetail('kw__1', 3)
  latest.resolve(boardDetail('kw', 'kw__1', [musicHit('kw', 3)]))
  assert.equal(await second, true)
  assert.equal(leaderboardState.listDetailInfo.page, 3)
  old.resolve(boardDetail('kw', 'kw__1', [musicHit('kw', 2)]))
  assert.equal(await first, false)
  assert.equal(leaderboardState.listDetailInfo.page, 3)
  assert.equal(leaderboardState.listDetailInfo.list[0].id, 'kw_3')

  ctrl.boardList.kw = async() => boardDetail('kw', 'kw__1', [])
  assert.equal(await leaderboard.getAndSetListDetail('kw__1', 6), true)
  assert.equal(leaderboardState.listDetailInfo.page, 6)
  assert.equal(leaderboardState.listDetailInfo.noItemLabel, 'no_item')
})

test('在线歌单列表刷新绕过缓存并在失败时保留旧列表，普通失败显示加载失败', async() => {
  songList.clearList()
  songListState.listInfo.key = ''
  let calls = 0
  let version = 1
  ctrl.songlistList.kw = async() => {
    calls++
    return { source: 'kw', list: [listItem(version++)], total: 36, limit: 36 }
  }
  const listArgs = ['kw', '', 'new', 1]
  let status = await songList.getAndSetList(...listArgs)
  assert.equal(status, 'success')
  assert.equal(calls, 1)
  status = await songList.getAndSetList(...listArgs)
  assert.equal(status, 'success')
  assert.equal(calls, 1, '普通同条件命中缓存')

  status = await songList.getAndSetList(...listArgs, true)
  assert.equal(status, 'success')
  assert.equal(calls, 2, '刷新重新请求')
  assert.equal(songListState.listInfo.list[0].id, '2')

  const oldList = songListState.listInfo.list
  const oldPage = songListState.listInfo.page
  ctrl.songlistList.kw = fail
  status = await songList.getAndSetList(...listArgs, true)
  assert.equal(status, 'failed')
  assert.equal(songListState.listInfo.list, oldList)
  assert.equal(songListState.listInfo.page, oldPage)
  assert.equal(songListState.listInfo.noItemLabel, '')

  songList.clearList()
  songListState.listInfo.key = ''
  status = await songList.getAndSetList('kw', '', 'hot', 1)
  assert.equal(status, 'failed')
  assert.equal(songListState.listInfo.list.length, 0)
  assert.equal(songListState.listInfo.noItemLabel, 'list__load_failed')

  // 第 2 页成功但为空也必须清除 loading 并给出正常空结果。
  songList.clearList()
  songListState.listInfo.key = ''
  ctrl.songlistList.kw = async() => ({ source: 'kw', list: [], total: 0, limit: 36 })
  status = await songList.getAndSetList('kw', '', 'new', 2)
  assert.equal(status, 'success')
  assert.equal(songListState.listInfo.page, 2)
  assert.equal(songListState.listInfo.noItemLabel, 'no_item')
})

test('在线歌单详情强制刷新与顺序校验', async() => {
  songList.clearListDetail()
  let calls = 0
  ctrl.songlistDetail.kw = async() => {
    calls++
    return { source: 'kw', list: [musicHit('kw', calls)], total: 1, limit: 30, info: { name: '详情' } }
  }
  let status = await songList.getAndSetListDetail('66', 'kw', 1)
  assert.equal(status, 'success')
  assert.equal(songListState.listDetailInfo.info.name, '详情')
  assert.equal(calls, 1)

  status = await songList.getAndSetListDetail('66', 'kw', 1, true)
  assert.equal(status, 'success')
  assert.equal(calls, 2, '刷新绕过缓存')

  const oldList = songListState.listDetailInfo.list
  const oldInfo = songListState.listDetailInfo.info
  ctrl.songlistDetail.kw = fail
  status = await songList.getAndSetListDetail('66', 'kw', 1, true)
  assert.equal(status, 'failed')
  assert.equal(songListState.listDetailInfo.list, oldList)
  assert.equal(songListState.listDetailInfo.info, oldInfo)

  ctrl.songlistDetail.kw = async() => ({ source: 'kw', list: [], total: 0, limit: 30, info: { name: '空页' } })
  status = await songList.getAndSetListDetail('66', 'kw', 5)
  assert.equal(status, 'success')
  assert.equal(songListState.listDetailInfo.page, 5)
  assert.equal(songListState.listDetailInfo.noItemLabel, 'no_item')

  const old = deferred()
  const latest = deferred()
  const queue = [old, latest]
  ctrl.songlistDetail.kw = async() => (await queue.shift().promise)
  const first = songList.getAndSetListDetail('66', 'kw', 2)
  const second = songList.getAndSetListDetail('66', 'kw', 3)
  latest.resolve({ source: 'kw', list: [musicHit('kw', 33)], total: 100, limit: 30, info: { name: '新页' } })
  assert.equal(await second, 'success')
  assert.equal(songListState.listDetailInfo.page, 3)
  old.resolve({ source: 'kw', list: [musicHit('kw', 22)], total: 100, limit: 30, info: { name: '旧页' } })
  assert.equal(await first, 'stale')
  assert.equal(songListState.listDetailInfo.page, 3)
  assert.equal(songListState.listDetailInfo.list[0].id, 'kw_33')
})

test('收藏与来源更新拒绝缺页、重页和变化中的来源总数', async() => {
  for (const [getAll, setPageLoader] of [
    [() => songList.getListDetailAll('complete-list', 'kw', true, true), fn => { ctrl.songlistDetail.kw = fn }],
    [() => leaderboard.getListDetailAll('kw__complete-list', true, true), fn => { ctrl.boardList.kw = fn }],
  ]) {
    const page = (ids, total = '3', limit = '2') => ({ source: 'kw', list: ids.map(id => musicHit('kw', id)), total, limit })
    setPageLoader(async(_, n) => n === 1 ? page([1, 2]) : page([]))
    await assert.rejects(getAll(), /incomplete source list/)
    setPageLoader(async(_, n) => n === 1 ? page([1, 2]) : page([2]))
    await assert.rejects(getAll(), /overlapping source list pages/)
    setPageLoader(async(_, n) => n === 1 ? page([1, 2]) : page([3], '4'))
    await assert.rejects(getAll(), /incomplete source list/)
    setPageLoader(async(_, n) => n === 1 ? page([1, 2]) : page([3]))
    assert.deepEqual((await getAll()).map(song => song.id), ['kw_1', 'kw_2', 'kw_3'])
    setPageLoader(async() => page([1, 2, 3]))
    assert.deepEqual((await getAll()).map(song => song.id), ['kw_1', 'kw_2', 'kw_3'])
    setPageLoader(async() => page([], '0'))
    assert.deepEqual(await getAll(), [])
  }
})
