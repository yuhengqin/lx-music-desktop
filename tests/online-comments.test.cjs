const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: flush } = require('node:timers/promises')
const { requestMsg } = require('@renderer/utils/message')
const { effectScope, shallowReactive, nextTick } = require('vue')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
const sdk = { fake: { comment: {} } }
const request = { httpFetch() { throw new Error('unexpected request') } }
stub('@renderer/utils/request', request)
stub('@renderer/utils/musicSdk', sdk)
stub('@renderer/utils', { ...require('@common/utils/tools'), dateFormat2: String })
stub('@renderer/utils/musicSdk/wy/utils/crypto', { weapi: data => data })
const lookup = { mg: async info => info.songmid, tx: async id => ({ songId: id }) }
stub('@renderer/utils/musicSdk/mg/songId', info => lookup.mg(info))
stub('@renderer/utils/musicSdk/tx/musicInfo', id => lookup.tx(id))
const requests = t => {
  const calls = []
  t.mock.method(request, 'httpFetch', (url, options) => {
    const task = Promise.withResolvers()
    calls.push({ url: new URL(url), options, respond: body => task.resolve({ statusCode: 200, body }) })
    return { promise: task.promise, cancelHttp() {} }
  })
  return calls
}

test('网易云迟到的翻页成功及同页失败不改变下一页游标', async t => {
  const adapter = require('@renderer/utils/musicSdk/wy/comment').default
  const calls = requests(t)
  const get = page => adapter.getComment({ songmid: 11 }, page)
  const respond = (index, cursor) => calls[index].respond({ code: 200, data: { comments: [], totalCount: 100, cursor } })
  const first = get(1)
  respond(0, 'first')
  await first
  const late = get(2)
  const latest = get(3)
  assert.equal(calls[2].options.form.offset, 20)
  respond(2, 'third')
  await latest
  respond(1, 'second')
  await assert.rejects(late, { message: requestMsg.cancelRequest })
  const retry = get(3)
  assert.equal(calls[3].options.form.cursor, 'first')
  calls[3].respond({ code: 500 })
  await assert.rejects(retry)
  const next = get(4)
  assert.equal(calls[4].options.form.cursor, 'third')
  assert.equal(calls[4].options.form.offset, 0)
  respond(4, 'fourth')
  await next
})

test('咪咕先后切歌，迟到的第一页不能串用另一首歌的下一页 ID', async t => {
  const adapter = require('@renderer/utils/musicSdk/mg/comment').default
  const calls = requests(t)
  const get = (songId, page) => adapter.getComment({ songId }, page)
  const respond = (index, id) => calls[index].respond({ code: '000000', data: { commentNums: 42, comments: [
    { commentId: id, user: {}, opNumItem: {}, replyComments: [] },
  ] } })
  const first = get(1, 1)
  const current = get(2, 1)
  respond(1, 'current')
  await current
  respond(0, 'stale')
  await assert.rejects(first, { message: requestMsg.cancelRequest })
  const second = get(2, 2)
  assert.equal(calls[2].url.searchParams.get('commentId'), 'current')
  respond(2, 'next')
  await second
  await assert.rejects(get(1, 2), /获取评论失败/)
  assert.equal(calls.length, 3)
})

test('五个平台的最新评论和热门评论分别把取消信号传到底层', async t => {
  const calls = requests(t)
  for (const source of ['wy', 'kg', 'tx', 'mg', 'kw']) {
    const adapter = require('@renderer/utils/musicSdk/' + source + '/comment').default
    for (const method of ['getComment', 'getHotComment']) {
      const { signal } = new AbortController()
      const pending = adapter[method]({ songmid: 1, songId: 1, hash: 'fixture' }, 1, 20, { signal })
      await flush()
      const call = calls.at(-1)
      assert.equal(call.options.signal, signal, source + method)
      call.respond({ code: 500 })
      await assert.rejects(pending)
    }
  }
})

test('等待歌曲 ID 时取消不再发评论请求，QQ 热门与最新共用查询且失败后可重试', async t => {
  const calls = requests(t)
  for (const source of ['mg', 'tx']) {
    const adapter = require('@renderer/utils/musicSdk/' + source + '/comment').default
    const controller = new AbortController()
    const id = Promise.withResolvers()
    const find = t.mock.method(lookup, source, () => id.promise)
    const args = [{ songmid: 'late' }, 1, 20, { signal: controller.signal }]
    const pending = [adapter.getComment(...args), adapter.getHotComment(...args)]
    controller.abort()
    id.resolve(source === 'mg' ? 11 : { songId: 11 })
    for (const task of pending) await assert.rejects(task, error => error.name === 'AbortError' || error.message === requestMsg.cancelRequest)
    assert.equal(calls.length, 0)
    if (source === 'tx') {
      assert.equal(find.mock.callCount(), 1)
      find.mock.mockImplementationOnce(async() => { throw new Error('lookup failed') })
      await assert.rejects(adapter.getSongId({ songmid: 'retry' }), /lookup failed/)
      assert.equal(await adapter.getSongId({ songmid: 'retry' }), 11)
    }
  }
})

const useComments = require('@renderer/components/layout/PlayDetail/components/MusicComment/useComments').default
const song = id => ({ id, name: id, source: 'fake', meta: { songId: id } })
const mount = t => {
  const calls = []
  const scrolls = []
  const load = tab => (music, page, limit, options) => {
    const task = Promise.withResolvers()
    calls.push({ tab, page, id: music.songmid, ...options,
      success: text => task.resolve({ comments: [text], total: 80 }),
      fail: () => task.reject(new Error('offline')),
    })
    return task.promise
  }
  sdk.fake.comment = { getHotComment: load('hot'), getComment: load('new') }
  const props = shallowReactive({ musicInfo: song('A'), show: true })
  const scope = effectScope()
  t.after(() => scope.stop())
  const ui = scope.run(() => useComments(props))
  ui.dom_commentHot.value = { scrollTo: () => scrolls.push('hot') }
  ui.dom_commentNew.value = { scrollTo: () => scrolls.push('new') }
  return { calls, scrolls, props, scope, ui }
}

test('热门和最新独立翻页，过时成功不滚动，过时失败不重试或覆盖新页', async t => {
  const { calls, scrolls, ui } = mount(t)
  calls[0].success('热门1')
  calls[1].success('最新1')
  await flush()
  scrolls.length = 0
  const oldHot = ui.handleToggleHotCommentPage(2)
  const oldNew = ui.handleToggleCommentPage(2)
  const currentHot = ui.handleToggleHotCommentPage(3)
  assert.equal(calls[2].signal.aborted, true)
  assert.equal(calls[3].signal.aborted, false)
  const currentNew = ui.handleToggleCommentPage(4)
  calls[4].success('热门3')
  calls[5].success('最新4')
  await Promise.all([currentHot, currentNew])
  calls[2].success('热门2')
  calls[3].fail()
  await Promise.all([oldHot, oldNew])
  assert.equal(calls.length, 6)
  assert.equal(ui.hotComment.page, 3)
  assert.equal(ui.newComment.page, 4)
  assert.deepEqual(ui.hotComment.list, ['热门3'])
  assert.deepEqual(ui.newComment.list, ['最新4'])
  assert.equal(ui.newComment.isLoadError, false)
  assert.deepEqual(scrolls, ['hot', 'new'])
})

test('切歌、刷新、关闭和卸载使旧请求及游标失效，本地歌曲不加载评论', async t => {
  const { calls, scrolls, props, scope, ui } = mount(t)
  calls[0].success('热门 A')
  await flush()
  const hot = ui.handleToggleHotCommentPage(2)
  props.musicInfo = { progress: 50, metadata: { musicInfo: song('B') } }
  await nextTick()
  assert.equal(ui.currentMusicInfo.value.name, 'B')
  assert.deepEqual(ui.hotComment.list, [])
  assert.equal(ui.hotComment.isLoading, true)
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(calls[2].signal.aborted, true)
  assert.deepEqual(calls.slice(3).map(c => [c.id, c.tab, c.page]), [['B', 'hot', 1], ['B', 'new', 1]])
  assert.notEqual(calls[1].pagination, calls[4].pagination)
  calls[1].success('最新 A')
  calls[2].fail()
  await hot
  assert.equal(ui.newComment.isLoading, true)
  assert.equal(ui.hotComment.isLoadError, false)
  assert.deepEqual(ui.newComment.list, [])
  ui.handleShowComment()
  assert.notEqual(calls[4].pagination, calls[6].pagination)
  props.show = false
  await nextTick()
  for (const call of calls.slice(3)) {
    assert.equal(call.signal.aborted, true)
    call.fail()
  }
  props.musicInfo = { source: 'local', name: '本地' }
  props.show = true
  await flush()
  assert.equal(ui.available.value, false)
  assert.equal(calls.length, 7)
  props.musicInfo = song('C')
  await nextTick()
  scope.stop()
  for (const call of calls.slice(7)) {
    assert.equal(call.signal.aborted, true)
    call.success('卸载后返回')
  }
  await flush()
  assert.deepEqual(scrolls, ['hot'])
  assert.equal(calls.length, 9)
})

test('当前页失败保留重试页码，手动重试可恢复', async t => {
  t.mock.method(console, 'warn', () => {})
  const { ui, calls } = mount(t)
  calls[0].success('热门')
  calls[1].success('最新')
  await flush()
  const pending = ui.handleToggleCommentPage(3)
  for (let i = 2; i < 5; i++) {
    calls[i].fail()
    await flush()
  }
  await pending
  assert.equal(ui.newComment.isLoadError, true)
  assert.equal(ui.newComment.isLoading, false)
  assert.equal(ui.newComment.nextPage, 3)
  assert.equal(ui.newComment.page, 1)
  const retry = ui.handleToggleCommentPage(ui.newComment.nextPage)
  calls[5].success('恢复')
  await retry
  assert.equal(ui.newComment.page, 3)
  assert.deepEqual(ui.newComment.list, ['恢复'])
  assert.equal(ui.newComment.isLoadError, false)
})
