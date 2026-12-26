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
  deduplicationList: list => [...new Map(list.map(song => [song.id, song])).values()],
  formatPlayCount: String, formatPlayTime: String, decodeName: String, sizeFormate: String,
})
stub('@renderer/utils/musicSdk/kg/vendors/infSign.min', () => {})
stub('@renderer/utils/musicSdk', sdk)
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
stub('@renderer/utils/compositions/useSearchReturn', { createSearchReturn: () => () => undefined })
stub('@renderer/views/Leaderboard/action', {})
const board = require('@renderer/utils/musicSdk/tx/leaderboard').default
const playlist = require('@renderer/utils/musicSdk/tx/songList').default
const kg = require('@renderer/utils/musicSdk/kg/songList').default
sdk.tx = { leaderboard: board, songList: playlist }
sdk.kg = { songList: kg }
const boards = require('@renderer/store/leaderboard/action')
const lists = require('@renderer/store/songList/action')
const boardState = require('@renderer/store/leaderboard/state')
const useBoard = require('@renderer/views/Leaderboard/MusicList/useList').default

const song = id => ({
  id, mid: 's' + id, title: '歌曲' + id, album: { name: '专辑', mid: 'album' }, singer: [], interval: 180,
  file: { media_mid: 'media', size_128mp3: 1, size_320mp3: 0, size_flac: 0, size_hires: 0 },
})
const directory = period => '<i class="play_cover__btn c_tx_link js_icon_play" data-listkey="a" data-listname="测试榜" data-tid="id/4" data-date="' + period + '" title="榜单"></i>'
const ranking = (metadata, entries = [song(1)]) => ({ code: 0, toplist: { code: 0, data: { ...metadata, songInfoList: entries } } })
const album = (metadata, entries = [song(1)]) => ({ code: 0, subcode: 0, cdlist: [{ dissname: '测试歌单', desc: '', ...metadata, songlist: entries }] })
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
  t.mock.method(request, 'httpFetch', url => url.includes('getcdinfo') ? send({ code: 0, subcode: 1 }) :
    send({ code: 0, req_1: { code: 0, data: { dirinfo: {}, total_song_num: total, songlist: [song(1)] } } }))
  const load = () => lists.getListDetailAll('12', 'tx', true, true)
  await assert.rejects(load(), /incomplete source list/)
  total = '1'
  assert.equal((await load()).length, 1)
})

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
  await boards.getListDetail('tx__4', 1, true)
  await boards.getListDetail('tx__4', 1)
  assert.deepEqual(periods, ['new'])
  const delayed = boards.getListDetail('tx__4', 1, true)
  await boards.getListDetailAll('tx__4', true, true)
  old.resolve({ statusCode: 200, body: directory('older') })
  await delayed
  assert.deepEqual(periods, ['new', 'latest', 'older'])
  assert.equal(board.periods[4].period, 'latest')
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
