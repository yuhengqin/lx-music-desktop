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
stub('@renderer/utils', { ...require('@common/utils/tools'), dateFormat2: String, decodeName: String })
stub('@renderer/utils/musicSdk/wy/utils/crypto', { weapi: data => data })
const mgSongId = require('@renderer/utils/musicSdk/mg/songId')
const lookup = { tx: async id => ({ songId: id }) }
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

const mg = require('@renderer/utils/musicSdk/mg/comment').default
sdk.mg = { comment: mg }
const mgComments = (id, total = 42) => {
  const comments = [{ commentId: id, user: {}, opNumItem: {}, replyComments: [] }]
  return { code: '000000', data: { commentNums: total, comments, cfgHotCount: 1, hotComments: comments } }
}

test('旧咪咕歌曲的 songmid 为版权 ID，转换后用真实歌曲 ID 读取最新与热门评论', async t => {
  const { toNewMusicInfo, toOldMusicInfo } = require('@common/utils/tools')
  const old = { source: 'mg', songmid: 'copyright', copyrightId: 'copyright', types: [], _types: {} }
  const music = toOldMusicInfo(toNewMusicInfo(old))
  const reads = []
  let offline = true
  const send = body => ({ promise: Promise.resolve({ statusCode: 200, body }) })
  t.mock.method(request, 'httpFetch', (url, options) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname.endsWith('/resourceinfo.do')) {
      assert.equal(options.form.resourceId, old.copyrightId)
      if (offline) return send({ code: 'failed' })
      const resource = [{ copyrightId: old.copyrightId, songId: 'resolved', artists: [{ name: '歌手' }] }]
      return send({ code: '000000', data: { resource } })
    }
    const type = searchParams.get('queryType')
    reads.push([type, searchParams.get('resourceId')])
    return send(mgComments(type === '1' ? '最新' : '热门'))
  })
  await assert.rejects(mg.getComment(music), /咪咕请求失败/)
  assert.deepEqual(reads, [])
  offline = false
  const latest = await mg.getComment(music)
  const hot = await mg.getHotComment(music)
  assert.deepEqual(reads, [['1', 'resolved'], ['2', 'resolved']])
  assert.equal(latest.comments[0].id, '最新')
  assert.equal(hot.comments[0].id, '热门')
})

test('咪咕先后切歌，迟到的第一页不能串用另一首歌的下一页 ID', async t => {
  const calls = requests(t)
  const get = (songId, page) => mg.getComment({ songId }, page)
  const respond = (index, id) => calls[index].respond(mgComments(id))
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

test('咪咕只按相同分页大小就近补页，空页、重复游标和末页不能当成下一页起点', async t => {
  const pagination = {}
  const get = (page, limit = 20) => mg.getComment({ songId: 'A' }, page, limit, { pagination })
  const first = mgComments('A1', 20000)
  const empty = mgComments('empty')
  empty.data.comments = []
  const last = mgComments('last', 40)
  const responses = [first, empty, mgComments('A1'), last, mgComments('A2'), mgComments('A3')]
  const cursors = []
  t.mock.method(request, 'httpFetch', url => {
    cursors.push(new URL(url).searchParams.get('commentId'))
    return { promise: Promise.resolve({ statusCode: 200, body: responses.shift() }) }
  })
  await get(1)
  await assert.rejects(get(3, 10), /获取评论失败/)
  await assert.rejects(get(12), /获取评论失败/)
  await assert.rejects(get(1000), /获取评论失败/)
  assert.deepEqual(cursors, [''])
  for (let i = 0; i < 3; i++) await assert.rejects(get(3), /获取评论失败/)
  const recovered = await get(3)
  assert.deepEqual(cursors, ['', 'A1', 'A1', 'A1', 'A1', 'A2'])
  assert.equal(recovered.comments[0].id, 'A3')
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
    const find = source === 'mg' ? t.mock.method(mgSongId, 'default', () => id.promise) : t.mock.method(lookup, source, () => id.promise)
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
const mountComments = (t, musicInfo) => {
  const scrolls = []
  const props = shallowReactive({ musicInfo, show: true })
  const scope = effectScope()
  t.after(() => scope.stop())
  const ui = scope.run(() => useComments(props))
  ui.dom_commentHot.value = { scrollTo: () => scrolls.push('hot') }
  ui.dom_commentNew.value = { scrollTo: () => scrolls.push('new') }
  return { scrolls, props, scope, ui }
}
const mount = t => {
  const calls = []
  const load = tab => (music, page, limit, options) => {
    const task = Promise.withResolvers()
    calls.push({
      tab,
      page,
      id: music.songmid,
      ...options,
      success: text => task.resolve({ comments: [text], total: 80 }),
      fail: () => task.reject(new Error('offline')),
    })
    return task.promise
  }
  sdk.fake.comment = { getHotComment: load('hot'), getComment: load('new') }
  return { calls, ...mountComments(t, song('A')) }
}

const mountMg = async t => {
  const calls = requests(t)
  const view = mountComments(t, { ...song('A'), source: 'mg' })
  await flush()
  calls[0].respond(mgComments('hot'))
  calls[1].respond(mgComments('A1'))
  await flush()
  view.scrolls.length = 0
  return { calls, ...view }
}

// 同时渲染评论栏和通用分页模板，检查实际提供的跳转，不用假总数代替服务端总数。
const renderComments = async ui => {
  const vue = require('vue')
  const ts = require('typescript')
  const { readFileSync } = require('node:fs')
  const { parse } = require('vue/compiler-sfc')
  const read = file => parse(readFileSync(require.resolve('@renderer/components/' + file + '.vue'), 'utf8')).descriptor
  const pagination = read('material/Pagination')
  const { outputText } = ts.transpileModule(pagination.script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  require('node:vm').compileFunction(outputText, ['exports', 'require'])(exports, require)
  const template = read('layout/PlayDetail/components/MusicComment/index').template
  const app = vue.createSSRApp({
    render: vue.compile(require('pug').render(template.content, { doctype: 'html' })),
    setup: () => ({ ...ui, show: true, tabActiveId: 'new' }),
  })
  app.component('material-pagination', { ...exports.default, render: vue.compile(pagination.template.content) })
  app.component('comment-floor', () => null)
  app.config.globalProperties.$style = {}
  app.config.globalProperties.$t = (key, params) => key === 'pagination__page' ? 'page-' + params.num : key
  return require('vue/server-renderer').renderToString(app)
}

const mountMgPages = async(t, total = 200) => {
  const cursors = []
  const offline = new Set()
  t.mock.method(request, 'httpFetch', url => {
    const params = new URL(url).searchParams
    const cursor = params.get('commentId')
    if (params.get('queryType') === '1') cursors.push(cursor)
    const body = mgComments(String(Number(cursor) + 1), total)
    body.data.cfgHotCount = total
    if (offline.has(cursor)) body.code = 'failed'
    return { promise: Promise.resolve({ statusCode: 200, body }) }
  })
  const view = mountComments(t, { ...song('A'), source: 'mg' })
  await flush()
  view.scrolls.length = 0
  return { ...view, cursors, offline }
}

test('咪咕最新第 3 页可以直达第 10 页，只提交并滚动到末页', async t => {
  const { ui, scrolls, cursors } = await mountMgPages(t)
  await ui.handleToggleCommentPage(3)
  assert.equal(ui.newComment.page, 3)
  assert.equal((await renderComments(ui)).match(/aria-label="page-10"/g).length, 2)
  scrolls.length = 0
  await ui.handleToggleCommentPage(10)
  assert.equal(ui.newComment.page, 10)
  assert.equal(ui.newComment.list[0].id, '10')
  assert.equal(ui.newComment.isLoadError, false)
  assert.deepEqual(cursors, ['', '1', '2', '3', '4', '5', '6', '7', '8', '9'])
  assert.deepEqual(scrolls, ['new'])
})

test('咪咕末页途中失败后重试从已取得的游标继续，保留原页直到成功', async t => {
  t.mock.method(console, 'warn', () => {})
  const { ui, scrolls, cursors, offline } = await mountMgPages(t)
  await ui.handleToggleCommentPage(3)
  scrolls.length = 0
  offline.add('6')
  await ui.handleToggleCommentPage(10)
  assert.equal(ui.newComment.isLoadError, true)
  assert.equal(ui.newComment.nextPage, 10)
  assert.equal(ui.newComment.page, 3)
  assert.deepEqual(scrolls, [])
  offline.clear()
  await ui.handleToggleCommentPage(ui.newComment.nextPage)
  assert.equal(ui.newComment.page, 10)
  assert.equal(ui.newComment.isLoadError, false)
  assert.deepEqual(cursors.slice(3), ['3', '4', '5', '6', '6', '6', '6', '7', '8', '9'])
  assert.deepEqual(scrolls, ['new'])
})

test('咪咕最新隐藏超远末页，仍可翻页，热门和切换平台后的末页不受限', async t => {
  const { ui, props, cursors } = await mountMgPages(t, 20000)
  const html = await renderComments(ui)
  assert.deepEqual([...html.matchAll(/aria-label="page-(\d+)"/g)].map(match => Number(match[1])), [2, 3, 4, 5, 1000, 2, 3, 4, 5])
  assert.equal(ui.newComment.total, 20000)
  await ui.handleToggleCommentPage(5)
  assert.equal(ui.newComment.page, 5)
  assert.deepEqual(cursors, ['', '1', '2', '3', '4'])
  const load = async() => ({ total: 20000, comments: [] })
  sdk.fake.comment = { getHotComment: load, getComment: load }
  props.musicInfo = song('B')
  await flush()
  assert.equal((await renderComments(ui)).match(/aria-label="page-1000"/g).length, 2)
})

test('咪咕最新连续读取至多 10 页，进入可达范围后恢复末页按钮', async t => {
  const { ui, cursors } = await mountMgPages(t, 240)
  assert.equal((await renderComments(ui)).match(/aria-label="page-12"/g).length, 1)
  await ui.handleToggleCommentPage(2)
  assert.equal((await renderComments(ui)).match(/aria-label="page-12"/g).length, 2)
  await ui.handleToggleCommentPage(12)
  assert.equal(ui.newComment.page, 12)
  assert.deepEqual(cursors.slice(2), ['2', '3', '4', '5', '6', '7', '8', '9', '10', '11'])
})

test('咪咕最新第 2 页在途跳第 3 页，从上一游标补齐，只显示并滚动到目标页', async t => {
  const { ui, scrolls, calls } = await mountMg(t)
  const pending = ui.handleToggleCommentPage(2)
  await flush()
  const jump = ui.handleToggleCommentPage(3)
  await flush()
  assert.equal(calls[2].options.signal.aborted, true)
  const cursor = call => call.url.searchParams.get('commentId')
  assert.deepEqual(calls.slice(2).map(cursor), ['A1', 'A1'])
  calls[3].respond(mgComments('A2'))
  await flush()
  assert.equal(cursor(calls[4]), 'A2')
  assert.equal(calls[4].options.signal, calls[3].options.signal)
  assert.equal(ui.newComment.page, 1)
  assert.equal(ui.newComment.isLoading, true)
  assert.deepEqual(scrolls, [])
  calls[4].respond(mgComments('A3'))
  await jump
  calls[2].respond(mgComments('late'))
  await pending
  assert.equal(ui.newComment.page, 3)
  assert.equal(ui.newComment.list[0].id, 'A3')
  assert.equal(ui.newComment.isLoadError, false)
  assert.deepEqual(scrolls, ['new'])
  const retry = ui.handleToggleCommentPage(3)
  await flush()
  assert.equal(cursor(calls[5]), 'A2')
  calls[5].respond(mgComments('A3'))
  await retry
})

test('咪咕补游标期间切歌，迟到的中间页不能继续请求或改写新歌游标', async t => {
  const { ui, props, calls } = await mountMg(t)
  const jump = ui.handleToggleCommentPage(3)
  await flush()
  assert.equal(calls.length, 3)
  props.musicInfo = { ...song('B'), source: 'mg' }
  await flush()
  assert.equal(calls[2].options.signal.aborted, true)
  calls[3].respond(mgComments('hot'))
  calls[4].respond(mgComments('B1'))
  await flush()
  calls[2].respond(mgComments('A2'))
  await jump
  assert.equal(calls.length, 5)
  assert.equal(ui.newComment.list[0].id, 'B1')
  const second = ui.handleToggleCommentPage(2)
  await flush()
  assert.equal(calls[5].url.searchParams.get('resourceId'), 'B')
  assert.equal(calls[5].url.searchParams.get('commentId'), 'B1')
  calls[5].respond(mgComments('B2'))
  await second
})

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
  assert.match(await renderComments(ui), /<button [^>]*type="button"[^>]*>comment__new_load_error<\/button>/)
  const retry = ui.handleToggleCommentPage(ui.newComment.nextPage)
  calls[5].success('恢复')
  await retry
  assert.equal(ui.newComment.page, 3)
  assert.deepEqual(ui.newComment.list, ['恢复'])
  assert.equal(ui.newComment.isLoadError, false)
})
