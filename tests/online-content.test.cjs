const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: flush } = require('node:timers/promises')
const { effectScope, shallowReactive, nextTick } = require('vue')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
const request = { httpFetch() { throw new Error('unexpected request') } }
const sdk = { sources: [{ id: 'tx' }, { id: 'kg' }] }
global.window = { i18n: { t: key => key } }
stub('@renderer/utils/request', request)
stub('@renderer/utils', {
  ...require('@common/utils/tools'),
  toMD5: value => value,
  deduplicationList: list => [...new Map(list.map(song => [song.id, song])).values()],
  formatPlayCount: String,
  formatPlayTime: String,
  decodeName: String,
  sizeFormate: String,
})
stub('@renderer/utils/musicSdk/kg/vendors/infSign.min', (_, __, { callback }) => callback({ signature: 'test' }))
stub('@renderer/utils/musicSdk', sdk)
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
stub('@renderer/utils/compositions/useSearchReturn', { createSearchReturn: () => () => undefined })
const userLists = shallowReactive([])
const writes = []
const messages = []
const dialog = async message => { messages.push(message) }
dialog.choose = async() => 'alternate'
stub('@renderer/plugins/Dialog', { dialog })
stub('@renderer/core/player/listPlayback', {})
stub('@renderer/store/list/state', { userLists })
stub('@renderer/store/list/action', {
  async createUserList(info) { userLists.push(info) },
  async isLegacySourceList() { return false },
  async updateSourceListMusics({ musicInfos }) {
    writes.push(musicInfos.map(song => song.id))
    return Date.now()
  },
  setFetchingListStatus() {},
  setUpdateTime() {},
})
stub('@renderer/utils/data', { async setListUpdateTime() {} })
test.beforeEach(() => { userLists.length = writes.length = messages.length = 0 })
const board = require('@renderer/utils/musicSdk/tx/leaderboard').default
const playlist = require('@renderer/utils/musicSdk/tx/songList').default
const kg = require('@renderer/utils/musicSdk/kg/songList').default
sdk.tx = { leaderboard: board, songList: playlist }
sdk.kg = { leaderboard: require('@renderer/utils/musicSdk/kg/leaderboard').default, songList: kg }
const boards = require('@renderer/store/leaderboard/action')
const lists = require('@renderer/store/songList/action')
const boardState = require('@renderer/store/leaderboard/state')
const useBoard = require('@renderer/views/Leaderboard/MusicList/useList').default
const collect = require('@renderer/views/SongList/Detail/action').addSongListDetail
const collectBoard = require('@renderer/views/Leaderboard/action').addSongListDetail
const { promptSyncSourceList } = require('@renderer/store/list/syncSourceList')
const { requestMsg } = require('@renderer/utils/message')

const song = id => ({
  id,
  mid: 's' + id,
  title: '歌曲' + id,
  album: { name: '专辑', mid: 'album' },
  singer: [],
  interval: 180,
  file: { media_mid: 'media', size_128mp3: 1, size_320mp3: 0, size_flac: 0, size_hires: 0 },
})
const directory = (period, id = 4) => '<i class="play_cover__btn c_tx_link js_icon_play" data-listkey="a" data-listname="测试榜" data-tid="id/' + id + '" data-date="' + period + '" title="榜单"></i>'
const ranking = (metadata, entries = [song(1)]) => ({ code: 0, toplist: { code: 0, data: { ...metadata, songInfoList: entries } } })
const album = (metadata, entries = [song(1)]) => ({ code: 0, subcode: 0, cdlist: [{ dissname: '测试歌单', desc: '', ...metadata, songlist: entries }] })
const backupAlbum = (total, entries = [song(1)]) => ({ code: 0, req_1: { code: 0, data: { dirinfo: {}, total_song_num: total, songlist: entries } } })
const send = body => ({ promise: Promise.resolve({ statusCode: 200, body }) })

test('QQ 歌单及榜单仍可浏览，声明数量超过实际歌曲数时拒绝收藏和更新快照', async t => {
  board.periods = { 4: { period: '1' } }
  let payload
  t.mock.method(request, 'httpFetch', url => url === board.periodUrl ? send(directory('1')) : send(payload))
  for (const [load, invalid, valid] of [
    [() => lists.getListDetailAll('11', 'tx', true, true),
      [album({ songnum: 2 }), album({ total_song_num: '2' }), album({ songnum: 2, total_song_num: 1 })],
      [album({ songnum: '1' }), album({})]],
    [() => boards.getListDetailAll('tx__4', true, true),
      [ranking({ data: { totalNum: 2 } }), ranking({ totalNum: '2' }), ranking({ data: { song: [{}, {}] } })],
      [ranking({ data: { totalNum: '1', song: [] } }), ranking({})]],
  ]) {
    for (payload of invalid) await assert.rejects(load(), /incomplete source list/)
    for (payload of valid) assert.deepEqual((await load()).map(item => item.id), ['tx_s1'])
  }
  payload = album({ songnum: 3 })
  assert.equal((await lists.getListDetail('11', 'tx', 1, true)).list.length, 1)
  payload = ranking({ data: { totalNum: 3 } })
  assert.equal((await boards.getListDetail('tx__4', 1, true)).list.length, 1)
  payload = album({ songnum: 0 }, [])
  assert.deepEqual(await lists.getListDetailAll('11', 'tx', true, true), [])
  payload = ranking({ data: { totalNum: 0 } }, [])
  assert.deepEqual(await boards.getListDetailAll('tx__4', true, true), [])
})

test('QQ 备用歌单接口核对总数，不影响正常歌单', async t => {
  let total = 2
  t.mock.method(request, 'httpFetch', url => url.includes('getcdinfo') ? send({ code: 0, subcode: 1 }) : send(backupAlbum(total)))
  const load = () => lists.getListDetailAll('12', 'tx', true, true)
  await assert.rejects(load(), /incomplete source list/)
  total = '1'
  assert.equal((await load()).length, 1)
})

for (const [name, load, response] of [
  ['歌单', () => collect('13', 'tx', '测试'), (_, songs) => album({ songnum: 2 }, songs)],
  ['备用歌单', () => collect('14', 'tx', '测试'), (url, songs) => url.includes('getcdinfo') ? { code: 0, subcode: 1 } : backupAlbum(2, songs)],
  ['榜单', () => collectBoard('tx__4', '测试', 'tx'), (_, songs) => ranking({ data: { totalNum: 2 } }, songs)],
]) {
  test('QQ ' + name + '明细数量相符但 mid 缺失或重复时，拒绝收藏和覆盖原歌', async t => {
    let songs = [song(1), song(2)]
    t.mock.method(console, 'warn', () => {})
    t.mock.method(request, 'httpFetch', url => send(url === board.periodUrl ? directory('1') : response(url, songs)))
    const saved = await load()
    assert.deepEqual(writes, [['tx_s1', 'tx_s2']])
    for (const mid of [undefined, null, '', '  ', 's1']) {
      songs = [song(1), { ...song(2), mid }]
      await promptSyncSourceList(saved)
    }
    assert.deepEqual(writes, [['tx_s1', 'tx_s2']])
    assert.deepEqual(messages, Array(5).fill('refresh__failed'))
    userLists.length = 0
    await load()
    assert.equal(userLists.length, 0)
    assert.equal(messages.at(-1), 'list__collect_failed')
  })
}

test('QQ 刷新和完整来源更新都重新获取当期期次，迟到结果不回退期次', async t => {
  board.periods = { 4: { period: 'old' } }
  const periods = []
  const old = Promise.withResolvers()
  const pages = [send(directory('new')), { promise: old.promise }, send(directory('latest'))]
  t.mock.method(request, 'httpFetch', (url, options) => {
    if (url === board.periodUrl) return pages.shift()
    periods.push(options.body.toplist.param.period)
    return send(ranking({ data: { totalNum: 1 } }))
  })
  await Promise.all([
    boards.getListDetail('tx__4', 1, true),
    boards.getListDetail('tx__4', 2),
  ])
  await boards.getListDetail('tx__4', 1)
  assert.deepEqual(periods, ['new'])
  const delayed = boards.getListDetail('tx__4', 1, true)
  await boards.getListDetailAll('tx__4', true, true)
  old.resolve({ statusCode: 200, body: directory('older') })
  await delayed
  assert.deepEqual(periods, ['new', 'latest', 'older'])
  assert.equal(board.periods[4].period, 'latest')
})

for (const [page, delayedPart] of [[1, '目录'], [1, '明细'], [2, '目录'], [2, '明细']]) {
  test(`QQ 同榜 page=${page} 刷新${delayedPart}迟于收藏返回，页面与整榜缓存使用已取得的新一期`, async t => {
    const id = 'tx__4'
    const scope = effectScope()
    t.after(() => scope.stop())
    const delayed = Promise.withResolvers()
    let period = 0
    const details = []
    t.mock.method(request, 'httpFetch', (url, options) => {
      if (url === board.periodUrl) {
        period++
        if (delayedPart === '目录' && period === 2) return { promise: delayed.promise }
        return send(directory(period))
      }
      const value = Number(options.body.toplist.param.period)
      details.push(value)
      if (delayedPart === '明细' && value === 2) return { promise: delayed.promise }
      return send(ranking({ totalNum: 1 }, [song(value)]))
    })
    await boards.getListDetail(id, page, true)
    const view = scope.run(() => useBoard(shallowReactive({ source: 'tx', boardId: id, page })))
    await flush()
    assert.equal(view.listDetailInfo.list[0].id, 'tx_s1')
    const refresh = view.refresh('tx', id, page)
    await flush()
    assert.equal(view.refreshing.value, true)
    await collectBoard(id, '测试', 'tx')
    assert.deepEqual(writes, [['tx_s3']])
    delayed.resolve({ statusCode: 200, body: delayedPart === '目录' ? directory(2) : ranking({ totalNum: 1 }, [song(2)]) })
    await refresh
    const cached = await boards.getListDetail(id, page)
    const all = await boards.getListDetailAll(id)
    assert.deepEqual([view.listDetailInfo.list[0].id, cached.list[0].id, all[0].id], ['tx_s3', 'tx_s3', 'tx_s3'])
    assert.equal(view.listDetailInfo.page, 1)
    assert.deepEqual(details.sort(), [1, 2, 3])
    assert.equal(board.periods[4].period, '3')
    assert.equal(view.refreshing.value, false)
    assert.equal(view.feedback.value, null)
  })
}

test('QQ 迟到的来源更新和不完整快照都不覆盖较新的普通榜单缓存', async t => {
  const id = 'tx__4'
  const delayed = Promise.withResolvers()
  let period = 0
  t.mock.method(request, 'httpFetch', (url, options) => {
    if (url === board.periodUrl) return send(directory(++period))
    const value = Number(options.body.toplist.param.period)
    if (value === 1) return { promise: delayed.promise }
    return send(ranking({ totalNum: value === 3 ? 2 : 1 }, [song(value)]))
  })
  const earlier = boards.getListDetailAll(id, true, true)
  await flush()
  const later = await boards.getListDetail(id, 1, true)
  delayed.resolve({ statusCode: 200, body: ranking({ totalNum: 1 }, [song(1)]) })
  await earlier
  assert.equal((await boards.getListDetail(id, 1)).list[0].id, later.list[0].id)
  await assert.rejects(boards.getListDetailAll(id, true, true), /incomplete source list/)
  assert.equal((await boards.getListDetail(id, 1)).list[0].id, 'tx_s2')
})

test('QQ 刷新取数后、页面写回前收到完整空榜，只替换同一榜单', async t => {
  let empty = false
  t.mock.method(request, 'httpFetch', (url, options) => {
    if (url === board.periodUrl) return send(directory(empty ? 2 : 1) + directory(1, 27))
    const id = options.body.toplist.param.topid
    return send(empty ? ranking({ totalNum: 0 }, []) : ranking({ totalNum: 1 }, [song(id)]))
  })
  const old = await boards.getListDetail('tx__4', 1, true)
  const other = await boards.getListDetail('tx__27', 1, true)
  boards.setListDetail(other, 'tx__27', 1)
  empty = true
  await boards.getListDetailAll('tx__4', true, true)
  assert.equal(boardState.listDetailInfo.list[0].id, 'tx_s27')
  assert.equal((await boards.getListDetail('tx__27', 1)).list[0].id, 'tx_s27')
  for (const page of [1, 2]) {
    boards.setListDetail({ ...old }, 'tx__4', page)
    assert.deepEqual(boardState.listDetailInfo.list, [])
    assert.equal(boardState.listDetailInfo.noItemLabel, 'no_item')
    assert.equal(boardState.listDetailInfo.total, 0)
    assert.equal(boardState.listDetailInfo.page, 1)
  }
})

test('酷狗榜单保留独立分页缓存，刷新末页不影响首页和整榜拼接', async t => {
  const id = 'kg__8888'
  const pages = []
  t.mock.method(request, 'httpFetch', url => {
    const page = Number(new URL(url).searchParams.get('page'))
    pages.push(page)
    const info = Array.from({ length: page === 1 ? 100 : 1 }, (_, i) => ({
      audio_id: (page - 1) * 100 + i + 1, hash: 'h' + pages.length, authors: [], songname: '歌曲',
    }))
    return send({ errcode: 0, data: { total: 101, info } })
  })
  await boards.getListDetail(id, 1)
  await boards.getListDetail(id, 2)
  assert.equal(await boards.getAndSetListDetail(id, 2, true), true)
  assert.equal(boardState.listDetailInfo.page, 2)
  assert.equal(boardState.listDetailInfo.list[0].id, '101_h3')
  const all = await boards.getListDetailAll(id)
  assert.equal(all.length, 101)
  assert.deepEqual([all[0].id, all.at(-1).id], ['1_h1', '101_h3'])
  assert.deepEqual(pages, [1, 2, 2])
})

test('刷新中切到尚无榜单 ID 的平台，目录失败后不写回旧榜或提示', async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const props = shallowReactive({ source: 'tx', boardId: 'tx__26', page: 1 })
  const pending = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const entry = { id: 'tx__26', name: '旧榜' }
  const directory = { source: 'tx', list: [entry] }
  t.mock.method(board, 'getBoards', async() => directory)
  let loading = false
  t.mock.method(board, 'getList', async(id, page, { signal }) => {
    if (loading) {
      gate.resolve(signal)
      return pending.promise
    }
    return { list: board.filterData([song(1)]), source: 'tx', total: 1, limit: 1 }
  })
  boards.clearListDetail()
  const view = scope.run(() => useBoard(props))
  await flush()
  assert.equal(boardState.listDetailInfo.id, 'tx__26')
  loading = true
  const refresh = view.refresh('tx', 'tx__26', 1)
  const signal = await gate.promise
  props.source = 'kg'
  props.boardId = undefined
  await nextTick()
  boards.clearListDetail()
  boardState.listDetailInfo.noItemLabel = 'list__load_failed'
  pending.resolve({ source: 'tx', list: [], total: 0, limit: 30 })
  await refresh
  assert.equal(boardState.listDetailInfo.id, '')
  assert.equal(boardState.listDetailInfo.noItemLabel, 'list__load_failed')
  assert.equal(signal.aborted, true)
  assert.equal(view.feedback.value, null)
  assert.equal(view.refreshing.value, false)
})

test('酷狗分享以固定页宽取 91 和 181 首，按页拼接且不缺失末曲', async t => {
  const pages = []
  let count
  t.mock.method(kg, 'createHttp', async link => {
    const params = new URL(link).searchParams
    const page = Number(params.get('page'))
    const size = Number(params.get('pagesize'))
    pages.push([page, size])
    return { list: { info: Array.from({ length: count }, (_, i) => ({ hash: i + 1 })).slice((page - 1) * size, page * size) } }
  })
  t.mock.method(kg, 'getMusicInfos', async items => kg.deDuplication(items).map(item => item.hash))
  for (count of [91, 181]) {
    pages.length = 0
    const result = await kg.getUserListDetailByLink({ info: [{ count }] }, 'https://test.invalid/?pagesize=30&page=1')
    assert.deepEqual(pages, Array.from({ length: Math.ceil(count / 90) }, (_, i) => [i + 1, 90]))
    assert.deepEqual(result.list, Array.from({ length: count }, (_, i) => i + 1))
  }
})

test('酷狗分享元数据和 PC 歌曲互不覆盖，强刷和完整来源更新取新内容', async t => {
  const calls = []
  let version = 1
  t.mock.method(request, 'httpFetch', url => {
    const meta = url.includes('m.kugou.com/share/')
    calls.push(meta ? 'info' : 'songs')
    return send(meta ? 'var phpParam = {"specialname":"歌单' + version + '","songcount":1};'
      : 'var dataFromSmarty = [{"hash":"hash' + version + '"}]')
  })
  t.mock.method(kg, 'createHttp', async() => ({ id: 1 }))
  t.mock.method(kg, 'getUserListDetailById', async() => { throw new Error('use PC') })
  t.mock.method(kg, 'getMusicInfos', async items => items.map(({ hash }) => ({ hash, songmid: 1, name: hash, source: 'kg', _types: {}, types: [] })))
  const id = 'https://test.invalid/?chain=abc'
  const get = force => lists.getListDetail(id, 'kg', 1, force)
  const initial = await get(false)
  assert.equal(initial.info.name, '歌单1')
  assert.equal((await get(false)).list[0].name, 'hash1')
  version++
  const refreshed = await get(true)
  assert.equal(refreshed.info.name, '歌单2')
  assert.equal(refreshed.list[0].name, 'hash2')
  version++
  assert.equal((await lists.getListDetailAll(id, 'kg', true, true))[0].name, 'hash3')
  assert.deepEqual(calls, ['info', 'songs', 'info', 'songs', 'info', 'songs'])
})

test('酷狗分享主查询失败后，备用空数组不得覆盖已知非空的来源歌单', async t => {
  const id = 'https://test.invalid/?chain=empty'
  let count = 2
  let songcount
  t.mock.method(console, 'warn', () => {})
  t.mock.method(kg, 'createHttp', async() => ({ id: 1, info: { count } }))
  t.mock.method(kg, 'getUserListDetailById', async() => { throw new Error('use PC') })
  t.mock.method(request, 'httpFetch', url => send(url.includes('m.kugou.com/share/')
    ? 'var phpParam = ' + JSON.stringify({ specialname: '测试', songcount }) + ';'
    : 'var dataFromSmarty = []'))

  userLists.push({ id: 'saved', source: 'kg', sourceListId: id })
  await promptSyncSourceList(userLists[0])
  assert.deepEqual(writes, [])
  await collect(id + '2', 'kg', '测试')
  assert.equal(userLists.length, 1)
  assert.deepEqual(messages, ['refresh__failed', 'list__collect_failed'])

  songcount = 0
  await assert.rejects(lists.getListDetailAll(id, 'kg', true, true), /incomplete source list/)
  songcount = undefined
  count = '0'
  await promptSyncSourceList(userLists[0])
  count = undefined
  songcount = 0
  await promptSyncSourceList(userLists[0])
  assert.deepEqual(writes, [[], []])
})

const listRoutes = [
  ['酷狗 PC', 'kg', 'https://test.invalid/?chain=pc'],
  ['酷狗全局 ID', 'kg', 'https://test.invalid/?chain=gcid'],
  ['酷狗全局 ID 直链', 'kg', 'https://test.invalid/?chain=gcid&global_collection_id=123'],
  ['酷狗全局 ID 重定向', 'kg', 'https://test.invalid/redirect'],
  ['QQ', 'tx', '15'],
]

// 从平台 HTTP 边界模拟三种主备路由，保留真实的状态码转换、总时限和取消信号。
const mockListRoutes = (t, primary, { backup, transferInfo, metadata } = {}) => {
  const calls = []
  t.mock.method(request, 'httpFetch', (url, { signal, body }) => {
    const { hostname, pathname, searchParams } = new URL(url)
    if (pathname === '/redirect') {
      return { promise: Promise.resolve({ statusCode: 302, headers: { location: 'https://test.invalid/?chain=gcid&global_collection_id=123' } }) }
    }
    if (pathname === '/schain/transfer') {
      const data = searchParams.get('chain') === 'gcid' ? { global_collection_id: '123' } : { id: 123 }
      return send({ errcode: 0, data: { ...data, info: transferInfo } })
    }
    if (hostname === 'm.kugou.com') {
      if (!metadata) return send('var phpParam = {"songcount":1};')
      calls.push(['metadata', signal])
      return { promise: metadata }
    }
    if (hostname === 'pubsongscdn.tx.kugou.com') return send({ data: { info: [{ hash: 'h' }] } })
    if (hostname === 'gateway.kugou.com') {
      const data = body.data.map(({ hash }, index) => [{ audio_info: { audio_id: index + 1, hash }, album_info: {}, songname: '测试' }])
      return send({ errcode: 0, data })
    }
    if (hostname === 'm3ws.kugou.com' || hostname === 'pubsongscdn.kugou.com' || pathname.includes('getcdinfo')) {
      calls.push(['primary', signal])
      return { promise: Promise.resolve(primary()) }
    }
    calls.push(['backup', signal])
    if (backup) return { promise: Promise.resolve(backup) }
    if (hostname === 'mobiles.kugou.com') return send({ errcode: 0, data: { songcount: 1 } })
    if (hostname === 'www.kugou.com') return send('var dataFromSmarty = [{"hash":"h"}]')
    if (hostname === 'u.y.qq.com') return send(backupAlbum(1))
    throw new Error('unexpected route')
  })
  return calls
}

const kgGlobalPage = (...songs) => ({
  statusCode: 200,
  body: { errcode: 0, data: { info: [{ count: songs.length }], list: { info: songs } } },
})

for (const statusCode of [500, 502]) {
  test('酷狗全局 ID 主接口返回 ' + statusCode + ' 时，备用零首只能在转接总数一致时覆盖原歌单', async t => {
    const id = 'https://test.invalid/?chain=gcid'
    const transferInfo = { count: 2 }
    const backup = { statusCode: 200, body: { errcode: 0, data: { songcount: 0 } } }
    let primary = kgGlobalPage({ hash: 'a' }, { hash: 'b' })
    const calls = mockListRoutes(t, () => primary, { transferInfo, backup })
    t.mock.method(console, 'warn', () => {})
    const saved = await collect(id, 'kg', '测试')
    assert.deepEqual(writes, [['1_a', '2_b']])

    primary = { statusCode }
    await promptSyncSourceList(saved)
    assert.deepEqual(writes, [['1_a', '2_b']])
    assert.deepEqual(messages, ['refresh__failed'])
    transferInfo.count = '0'
    await promptSyncSourceList(saved)
    assert.deepEqual(writes, [['1_a', '2_b'], []])
    assert.deepEqual(calls.map(([route]) => route), ['primary', 'primary', 'backup', 'primary', 'backup'])
  })
}

for (const [name, chain, primary] of [
  ['全局 ID 分享', 'gcid', kgGlobalPage({ hash: 'h' })],
  ['普通分享', 'pc', { statusCode: 200, body: { errcode: 0, data: { info: [{ hash: 'h' }] } } }],
]) {
  test('酷狗' + name + '主查询与转接总数冲突时保留浏览，拒绝完整更新', async t => {
    const id = 'https://test.invalid/?chain=' + chain
    const transferInfo = { count: 2 }
    const calls = mockListRoutes(t, () => primary, { transferInfo })
    assert.deepEqual((await lists.getListDetail(id, 'kg', 1, true)).list.map(song => song.id), ['1_h'])
    await assert.rejects(lists.getListDetailAll(id, 'kg', true, true), /incomplete source list/)
    transferInfo.count = '1'
    assert.deepEqual((await lists.getListDetailAll(id, 'kg', true, true)).map(song => song.id), ['1_h'])
    assert.deepEqual(calls.map(([route]) => route), ['primary', 'primary', 'primary'])
  })
}

test('酷狗 PC 备用缺少所有总数时，空数组只可浏览，非空整页仍可更新', async t => {
  const id = 'https://test.invalid/?chain=pc'
  const metadata = send('var phpParam = {"specialname":"测试"};').promise
  const backup = { statusCode: 200, body: 'var dataFromSmarty = []' }
  mockListRoutes(t, () => ({ statusCode: 500 }), { metadata, backup })
  assert.deepEqual((await lists.getListDetail(id, 'kg', 1, true)).list, [])
  await assert.rejects(lists.getListDetailAll(id, 'kg', true, true), /incomplete source list/)
  backup.body = 'var dataFromSmarty = [{"hash":"h"}]'
  assert.deepEqual((await lists.getListDetailAll(id, 'kg', true, true)).map(song => song.id), ['1_h'])
})

for (const statusCode of [429, 502, null]) {
  const outcome = statusCode == null ? '取消' : '返回 ' + statusCode + ' 和 Retry-After'
  test('酷狗歌曲先返回 500，分享元数据随后' + outcome + '，不重复请求或访问 PC 备用', async t => {
    const delayed = Promise.withResolvers()
    const calls = mockListRoutes(t, () => ({ statusCode: 500 }), { metadata: delayed.promise })
    const controller = new AbortController()
    const pending = lists.getListDetail('https://test.invalid/?chain=pc', 'kg', 1, true, undefined, controller.signal)
    await flush()
    if (statusCode == null) {
      controller.abort()
      delayed.resolve({ statusCode: 200, body: 'var phpParam = {"songcount":1};' })
      await assert.rejects(pending, { message: requestMsg.cancelRequest })
    } else {
      delayed.resolve({ statusCode, headers: { 'Retry-After': '10' } })
      await assert.rejects(pending, { statusCode, headers: { 'retry-after': '10' } })
    }
    await flush()
    assert.deepEqual(calls.map(([route]) => route), ['metadata', 'primary'])
  })
}

test('酷狗歌曲先失败时等分享元数据成功再访问 PC 备用，沿用剩余时限', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const delayed = Promise.withResolvers()
  const calls = mockListRoutes(t, () => ({ statusCode: 500 }), { metadata: delayed.promise, backup: new Promise(() => {}) })
  const pending = lists.getListDetailAll('https://test.invalid/?chain=pc', 'kg', true, true)
  const rejected = assert.rejects(pending, { message: requestMsg.timeout })
  await flush()
  const beforeMetadata = calls.map(([route]) => route)
  t.mock.timers.tick(9900)
  delayed.resolve({ statusCode: 200, body: 'var phpParam = {"songcount":1};' })
  await flush()
  t.mock.timers.tick(100)
  await rejected
  assert.deepEqual(beforeMetadata, ['metadata', 'primary'])
  assert.deepEqual(calls.map(([route]) => route), ['metadata', 'primary', 'backup'])
  assert.equal(calls[2][1], calls[0][1])
  assert.equal(calls[2][1].aborted, true)
})

for (const [name, source, id] of listRoutes) {
  for (const statusCode of [500, 502]) {
    test(name + ' 歌单主接口持续返回 ' + statusCode + ' 时可在同次请求内取得备用歌曲', async t => {
      const calls = mockListRoutes(t, () => ({ statusCode }))
      const list = await lists.getListDetailAll(id, source, true, true)
      assert.deepEqual(list.map(song => song.id), [source === 'tx' ? 'tx_s1' : '1_h'])
      assert.deepEqual(calls.map(([route]) => route), ['primary', 'backup'])
      assert.equal(calls[0][1], calls[1][1])
    })
  }

  test(name + ' 歌单主接口限流、要求稍后再试或已取消时不访问备用', async t => {
    const delayed = Promise.withResolvers()
    const responses = [
      { statusCode: 429 },
      { statusCode: 502, headers: { 'Retry-After': '10' } },
      { statusCode: 500, headers: { 'retry-after': '5' } },
      delayed.promise,
    ]
    const calls = mockListRoutes(t, () => responses.shift())
    for (const statusCode of [429, 502, 500]) {
      await assert.rejects(lists.getListDetail(id, source, 1, true), { statusCode })
    }
    const controller = new AbortController()
    const pending = lists.getListDetail(id, source, 1, true, undefined, controller.signal)
    await flush()
    controller.abort()
    delayed.resolve({ statusCode: 502 })
    await assert.rejects(pending, { message: requestMsg.cancelRequest })
    await flush()
    assert.deepEqual(calls.map(([route]) => route), Array(4).fill('primary'))
  })
}

test('酷狗切换备用继承主请求剩余的总时限', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const delayed = Promise.withResolvers()
  const calls = mockListRoutes(t, () => delayed.promise, { backup: new Promise(() => {}) })
  const pending = lists.getListDetailAll('https://test.invalid/?chain=gcid', 'kg', true, true)
  const rejected = assert.rejects(pending, { message: requestMsg.timeout })
  await flush()
  t.mock.timers.tick(9900)
  delayed.resolve({ statusCode: 502 })
  await flush()
  t.mock.timers.tick(100)
  await rejected
  assert.deepEqual(calls.map(([route]) => route), ['primary', 'backup'])
  assert.equal(calls[1][1].aborted, true)
})
