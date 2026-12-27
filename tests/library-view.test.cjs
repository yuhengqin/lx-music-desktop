const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { setImmediate: flush } = require('node:timers/promises')
const vue = require('vue')
const vueTools = require('@common/utils/vueTools')
const ts = require('typescript')
const { parse, compileScript } = require('vue/compiler-sfc')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')

const stub = (name, exports) => { require.cache[require.resolve(name)] = { loaded: true, exports } }
const scopeFor = t => {
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  return scope
}
const component = (filename, imports, window = {}) => {
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const { outputText } = ts.transpileModule(compileScript(descriptor, { id: 'library-view' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  const load = require('node:vm').compileFunction(outputText, ['exports', 'require', 'window'], { filename })
  load(exports, id => imports[id] ?? {}, window)
  return exports.default
}

const song = index => ({
  id: 'wy_' + index,
  name: '歌曲 ' + index,
  singer: '歌手',
  source: 'wy',
  interval: '02:12',
  meta: { songId: index, albumName: '专辑', qualitys: [], _qualitys: {} },
})
const summary = index => {
  const { meta, ...row } = song(index)
  return { ...row, songId: index, albumName: meta.albumName, albumId: 'album' }
}
let invoke
stub('@common/rendererIpc', {
  rendererInvoke(name, request) {
    assert.equal(name, PLAYER_EVENT_NAME.list_query)
    return invoke(request)
  },
})
const { createPlaylistPages, readPlaylistSummaries, displaySong } = require('@renderer/views/List/MusicList/playlistPages')
const dataset = (t, total = 50000) => {
  const calls = []
  const stale = t.mock.fn()
  const error = t.mock.fn()
  const db = {
    revision: '1',
    async read(query) {
      const { type, offset, limit, listId } = query
      if (query.revision && query.revision !== db.revision) throw new Error('PLAYLIST_STALE')
      const revision = db.revision
      if (type === 'summary') return { type, revision, total }
      if (type === 'index') return { type, revision, index: Number(query.id.slice(3)) }
      if (type === 'ids') return { type, revision, ids: Array.from({ length: total }, (_, i) => 'wy_' + i), blockedIds: [] }
      if (type === 'tracks') {
        assert.ok(query.ids.length <= 500)
        return { type, revision, tracks: query.ids.map(id => id === 'missing' ? null : song(Number(id.slice(3)))) }
      }
      assert.ok(type === 'page' || type === 'search')
      assert.ok(limit <= 500)
      const count = Math.min(total - offset, limit)
      const start = type === 'search' ? total - offset - 1 : offset
      const rows = Array.from({ length: count }, (_, i) => summary(type === 'search' ? start - i : start + i))
      return { type, revision, offset, total, rows, next: { offset: offset + count, listId, revision, order: offset + count, rowid: offset + count } }
    },
  }
  invoke = request => {
    calls.push(request)
    return db.read(request)
  }
  const open = () => {
    const pages = createPlaylistPages('library', stale, error)
    t.after(pages.dispose)
    return pages
  }
  return { db, calls, stale, error, open }
}

test('首次只取一页，顺序预取复用游标，深跳不排队加载中间页，热缓存有上限', async t => {
  const { open, calls } = dataset(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pages = open()
  await pages.load()
  assert.equal(pages.total, 50000)
  assert.equal(pages.get(0).meta.albumName, '专辑')
  assert.equal(pages.get(0).meta.qualitys, undefined)
  assert.equal(pages.get(100), undefined)
  assert.deepEqual(calls.map(({ type, offset, limit }) => [type, offset, limit]), [['page', 0, 100]])
  t.mock.timers.tick(60)
  await flush()
  assert.deepEqual(calls.slice(1).map(q => [q.offset, q.cursor.offset, q.revision]), [[100, 100, '1'], [200, 200, '1']])
  pages.range(49980, 50000)
  await flush()
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).cursor, undefined)
  assert.equal(pages.get(49999).id, 'wy_49999')
  for (let i = 1; i <= 10; i++) {
    pages.range(i * 1000, i * 1000 + 18)
    await flush()
  }
  assert.equal(pages.get(0), undefined)
  assert.equal(pages.get(2000), undefined)
  assert.equal(pages.get(10000).id, 'wy_10000')
  pages.range(4000, 4020)
  await flush()
  t.mock.timers.tick(60)
  await flush()
  assert.deepEqual(calls.slice(-3).map(q => q.offset), [3900, 3800, 4100])
})

test('错误页可重试，过期与空歌单分离，关闭或跳过的结果不再回填', async t => {
  const { open, db, stale } = dataset(t)
  const pages = open()
  const read = db.read
  const gate = Promise.withResolvers()
  t.mock.method(console, 'warn', () => {})
  db.read = async request => {
    if (!request.offset) throw new Error('read failed')
    return read(request)
  }
  await pages.load()
  assert.deepEqual([pages.failed, pages.ready, pages.loading], [true, false, false])
  db.read = read
  await pages.load()
  assert.deepEqual([pages.failed, pages.ready], [false, true])
  db.read = async request => {
    if (request.offset === 500) await gate.promise
    return read(request)
  }
  pages.range(500, 510)
  pages.range(900, 915)
  await flush()
  gate.resolve()
  await flush()
  assert.equal(pages.get(500), undefined)
  assert.equal(pages.get(900).id, 'wy_900')
  db.revision = '2'
  pages.range(1100, 1120)
  await flush()
  assert.equal(stale.mock.callCount(), 1)
  assert.equal(pages.get(1100), undefined)
  const empty = dataset(t, 0).open()
  await empty.load()
  assert.deepEqual([empty.total, empty.ready, empty.loading, empty.failed], [0, true, false, false])
})

test('独立搜索窗口按关键词分页，旧响应、停用的窗口和过期版本不可见', async t => {
  const { open, db, calls } = dataset(t)
  const pages = open()
  await pages.load()
  const old = pages.search('旧')
  const reading = old.load()
  old.dispose()
  const current = pages.search('新')
  t.after(current.dispose)
  await Promise.all([reading, current.load()])
  current.range(800, 810)
  await flush()
  assert.equal(old.get(0), undefined)
  assert.equal(current.get(800).id, 'wy_49199')
  assert.equal(pages.get(800), undefined)
  assert.deepEqual(calls.at(-1), { type: 'search', text: '新', listId: 'library', revision: '1', limit: 100, offset: 800 })
  assert.equal(await pages.index(current.get(800).id), 49199)
  db.revision = '2'
  await assert.rejects(pages.index('wy_49199'), /PLAYLIST_STALE/)
})

const mountPlaylistSearch = async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = dataset(t, 10)
  const props = vue.shallowReactive({ listId: 'library', listVersion: 1, visible: true, pages: fixture.open() })
  const search = component(require.resolve('@renderer/views/List/MusicList/components/SearchList.vue'), {
    '@common/utils': require('@common/utils/common'),
    '@common/utils/vueTools': vue,
  }, { key_event: { on() {}, off() {} } })
  search.render = () => vue.h('div', { ref: 'dom_container' }, [
    vue.h('input', { ref: 'dom_input' }), vue.h('div', { ref: 'dom_list' }),
  ])
  const renderer = vue.createRenderer({
    createElement: () => ({
      offsetParent: { clientHeight: 500 }, $el: { offsetTop: 34 }, focus() {}, scrollToIndex() {},
    }),
    insert() {}, remove() {}, parentNode() {}, nextSibling() {},
  })
  const app = renderer.createApp({ render: () => vue.h(search, { ...props, ref: 'search' }) })
  const vm = app.mount({}).$refs.search
  t.after(() => app.unmount())
  await vue.nextTick()
  const paste = text => {
    vm.handlePaste()
    vm.text = text
  }
  const searches = () => fixture.calls.filter(q => q.type === 'search')
  return { ...fixture, props, vm, paste, searches }
}

test('首页未就绪只保留最后一次粘贴，就绪后立即搜索，已就绪时粘贴取代防抖', async t => {
  const { props, vm, paste, searches } = await mountPlaylistSearch(t)
  paste('旧词')
  t.mock.timers.tick(30)
  paste('新词')
  await vue.nextTick()
  assert.deepEqual(searches(), [])
  await props.pages.load()
  await flush()
  assert.deepEqual(searches().map(q => q.text), ['新词'])
  const first = vm.results
  assert.equal(first.get(0).id, 'wy_9')
  vm.text = '待取消'
  assert.equal(first.active, false)
  t.mock.timers.tick(10)
  paste('立即')
  assert.deepEqual(searches().map(q => q.text), ['新词', '立即'])
  t.mock.timers.tick(25)
  assert.equal(searches().length, 2)
  vm.handleKeyEsc()
  assert.equal(vm.results, null)
  await flush()
  assert.equal(vm.results, null)
})

test('未就绪粘贴后清空或改为普通输入，页面就绪不抢跑也不重搜', async t => {
  const { props, vm, paste, searches, open } = await mountPlaylistSearch(t)
  paste('取消')
  vm.handleKeyEsc()
  await props.pages.load()
  t.mock.timers.tick(25)
  assert.deepEqual(searches(), [])
  props.pages.dispose()
  props.pages = open()
  props.listVersion++
  await vue.nextTick()
  paste('粘贴')
  vm.text = '随后键入'
  t.mock.timers.tick(10)
  await props.pages.load()
  t.mock.timers.tick(14)
  assert.deepEqual(searches(), [])
  t.mock.timers.tick(1)
  assert.deepEqual(searches().map(q => q.text), ['随后键入'])
})

test('粘贴后切页换版丢弃迟到响应，新页查询失败可重试', async t => {
  const { props, db, vm, paste, searches, stale, error } = await mountPlaylistSearch(t)
  const gate = Promise.withResolvers()
  const read = db.read
  db.read = async query => {
    if (query.text === '新') throw new Error('search failed')
    const response = await read(query)
    if (query.text === '旧') await gate.promise
    return response
  }
  await props.pages.load()
  paste('旧')
  const old = vm.results
  props.pages.dispose()
  props.listId = 'next'
  props.listVersion++
  props.pages = createPlaylistPages('next', stale, error)
  t.after(props.pages.dispose)
  db.revision = '2'
  await vue.nextTick()
  assert.equal(old.active, false)
  paste('新')
  t.mock.method(console, 'warn', () => {})
  await props.pages.load()
  await flush()
  assert.equal(vm.results.failed, true)
  db.read = read
  vm.queueSearch()
  t.mock.timers.tick(25)
  await flush()
  const current = vm.results
  assert.equal(current.get(0).id, 'wy_9')
  gate.resolve()
  await flush()
  assert.equal(old.get(0), undefined)
  assert.equal(vm.results, current)
  assert.deepEqual(searches().map(q => [q.listId, q.revision, q.text]), [
    ['library', '1', '旧'], ['next', '2', '新'], ['next', '2', '新'],
  ])
})

test('整单摘要复用游标，每次至多 500 条，切换或关闭立即截断，换版拒绝混读', async t => {
  const { calls, db } = dataset(t, 1200)
  const { list, revision } = await readPlaylistSummaries('library', () => true)
  assert.deepEqual([list.length, list[800].id, revision], [1200, 'wy_800', '1'])
  assert.ok(list.every(song => song.meta.albumName === '专辑' && !song.meta.qualitys))
  assert.deepEqual(calls.map(q => [q.type, q.offset, q.cursor?.offset]), [['page', 0, undefined], ['page', 500, 500], ['page', 1000, 1000]])
  const cancelled = readPlaylistSummaries('library', () => false)
  await cancelled
  assert.equal(calls.length, 4)
  const read = db.read
  db.read = async request => {
    const response = await read(request)
    db.revision = '2'
    return response
  }
  await assert.rejects(readPlaylistSummaries('library', () => true), /PLAYLIST_STALE/)
})

test('红心展示保留网易云及跨平台匹配所需的身份和专辑字段', () => {
  const fields = { albumId: 4, copyrightId: 'mg', albumAudioId: 'kg', toggleMusicInfo: song(4) }
  const preview = displaySong({ ...summary(1), source: 'mg', ...fields })
  assert.deepEqual(preview.meta, { songId: 1, albumName: '专辑', ...fields })
})

stub('@common/utils', { isMac: false })
stub('@renderer/plugins/i18n', { useI18n: () => (key, values) => values ? values.name + ':' + values.count : key })
stub('@renderer/core/player/heartMode', {})
stub('@renderer/core/dislikeList', { hasDislike: () => false })
stub('@renderer/utils/musicSdk/wy/heartMode', { seedId: song => song.meta.songId })
stub('@renderer/utils/musicSdk', {})
stub('@renderer/store/setting', { appSetting: { 'download.enable': true, 'list.isSaveScrollLocation': true } })
stub('@renderer/components/material/SongTable/useMusicActions', () => ({}))
const useSelection = require('@renderer/components/material/SongTable/useSelection').default
const useMenu = require('@renderer/components/material/SongTable/useSongMenu').default

const table = async(t, total) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = dataset(t, total)
  const { open } = fixture
  const scope = scopeFor(t)
  const pages = open()
  await pages.load()
  const remove = t.mock.fn()
  const sort = t.mock.fn()
  const playLater = t.mock.fn()
  const props = vue.shallowReactive({
    pages,
    list: [],
    rowKey: song => song.id,
    rowState: item => ({ playable: true, downloadable: item.meta.songId % 2 === 0 }),
    management: { listId: 'library', remove, sort },
    actions: { playLater },
  })
  const selection = scope.run(() => useSelection(props))
  const menu = scope.run(() => useMenu(props, selection.selected, selection.clear, vue.ref(false)))
  const command = async(index, action) => {
    await menu.open(index, { origin: 'context', x: 0, y: 0 })
    const item = menu.menus.value.find(item => item.action === action)
    assert.ok(item, action)
    return item
  }
  return { ...fixture, props, pages, selection, menu, command, remove, sort, playLater }
}

test('五万首全选仅记录区间和排除，右键不拉取整表，删除只解析 ID', async t => {
  const { pages, calls, menu, command, selection, remove } = await table(t, 50000)
  selection.selectAll({ ctrlKey: true, preventDefault() {} })
  selection.select({ ctrlKey: true }, 8)
  pages.range(49980, 50000)
  await flush()
  assert.equal(selection.selected.value.included.size, 0)
  assert.equal(selection.selected.value.excluded.get(8), 'wy_8')
  assert.equal(selection.selected.value.size, 49999)
  const item = await command(49999, 'remove')
  assert.equal(item.name, 'list__remove:49999')
  assert.deepEqual(calls.map(q => q.type), ['page', 'page'])
  menu.execute(item)
  await flush()
  assert.equal(remove.mock.callCount(), 1)
  const [ids] = remove.mock.calls[0].arguments
  assert.deepEqual([ids.length, ids[8], ids.at(-1)], [49999, 'wy_9', 'wy_49999'])
  assert.deepEqual(calls.slice(2).map(q => [q.type, q.revision]), [['ids', '1']])
})

test('反向 Shift 连选跨过多个未加载页，调序、稍后播放保留点击顺序和完整字段', async t => {
  const { pages, calls, menu, command, selection, sort, playLater } = await table(t, 2000)
  pages.range(1200, 1212)
  await flush()
  selection.select({ ctrlKey: true }, 1201)
  pages.range(0, 20)
  await flush()
  selection.select({ shiftKey: true }, 1)
  menu.execute(await command(1, 'sort'))
  await flush()
  const [, ids] = sort.mock.calls[0].arguments
  assert.equal(ids.length, 1201)
  assert.deepEqual([ids[0], ids.at(-1)], ['wy_1201', 'wy_1'])
  assert.equal(calls.some(q => q.type === 'tracks'), false)
  menu.execute(await command(1, 'playLater'))
  await flush()
  assert.deepEqual(calls.filter(q => q.type === 'tracks').map(q => q.ids.length), [500, 500, 201])
  const [tracks] = playLater.mock.calls[0].arguments
  assert.deepEqual([tracks[0], tracks.at(-1)], [song(1201), song(1)])
  assert.equal(selection.selected.value.size, 0)
})

test('显式多选按 ID 移动和过滤下载，过期菜单、缺曲和换版不能提交', async t => {
  const { db, calls, menu, props, pages, open, command, selection, stale, remove } = await table(t, 1000)
  selection.select({ ctrlKey: true }, 3)
  pages.range(401, 420)
  await flush()
  selection.select({ ctrlKey: true }, 404)
  menu.execute(await command(404, 'moveTo'))
  await flush()
  assert.deepEqual(menu.addSongs.value, [song(3), song(404)])
  assert.ok(menu.addingMany.value && menu.moving.value)
  assert.equal(calls.some(q => q.type === 'ids'), false)
  menu.execute(await command(404, 'download'))
  await flush()
  assert.deepEqual(menu.downloadSongs.value, [song(404)])
  await assert.rejects(pages.tracks(['wy_404', 'missing']), /PLAYLIST_STALE/)
  const outdated = await command(404, 'remove')
  db.revision = '2'
  menu.execute(await command(404, 'addTo'))
  await flush()
  assert.equal(stale.mock.callCount(), 1)
  pages.dispose()
  props.pages = open()
  await props.pages.load()
  menu.execute(outdated)
  await flush()
  assert.equal(remove.mock.callCount(), 0)
  assert.equal(selection.selected.value.size, 0)
  assert.equal(menu.addingMany.value, false)
  assert.equal(menu.downloadingMany.value, false)
})

test('真实虚拟列表只读取视口，缺页不显示旧行，普通数组和展开区继续按原高度工作', async t => {
  const browser = { setTimeout }
  const previous = global.ResizeObserver
  global.ResizeObserver = class { observe() {} disconnect() {} }
  t.after(() => { global.ResizeObserver = previous })
  let mount
  let cleanup
  const virtual = component(require.resolve('@renderer/components/base/VirtualizedList.vue'), {
    vue: { ...vue, onMounted(fn) { mount = fn }, onBeforeUnmount(fn) { cleanup = fn } },
  }, browser)
  const source = vue.shallowReactive(new Map([[0, song(0)], [1, song(1)]]))
  const range = t.mock.fn()
  const get = t.mock.fn(index => source.get(index))
  const props = vue.shallowReactive({ pages: { total: 50000, get, range }, list: [], keyName: 'id', itemHeight: 37 })
  const scope = scopeFor(t)
  const vm = scope.run(() => virtual.setup(props, { emit() {} }))
  vm.dom_scrollContainer.value = {
    clientHeight: 370,
    scrollTop: 0,
    addEventListener() {},
    removeEventListener() {},
    scrollTo({ top }) { this.scrollTop = top },
  }
  mount()
  assert.equal(vm.contentStyle.value.height, '1850000px')
  assert.deepEqual(vm.views.value.map(row => row.key), ['wy_0', 'wy_1'])
  assert.ok(get.mock.callCount() < 15)
  vm.scrollToIndex(49000)
  assert.deepEqual(vm.views.value, [])
  assert.deepEqual(range.mock.calls.at(-1).arguments, [49000, 49011])
  source.set(49001, song(49001))
  assert.equal(vm.views.value[0].index, 49001)
  assert.equal(vm.views.value[0].top, 49001 * 37)
  props.pages = null
  props.list = [song(0), song(1), song(2)]
  vm.dom_scrollContainer.value.scrollTop = 0
  await vue.nextTick()
  props.expansion = { index: 1, height: 74 }
  await vue.nextTick()
  assert.deepEqual(vm.views.value.map(row => row.top), [0, 37, 148])
  assert.equal(vm.contentStyle.value.height, '185px')
  cleanup()
})

test('列表位置保留旧像素记录，换序后按 ID 和行内偏移恢复，歌曲缺失时回退到原位置', async t => {
  const storage = new Map()
  const previous = global.window
  global.window = { localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } }
  t.after(() => { global.window = previous })
  const restored = []
  stub('@common/utils/vueTools', { ...vueTools, onMounted() {}, onBeforeUnmount() {} })
  stub('@common/utils/vueRouter', { useRoute() {}, useRouter() {} })
  stub('@renderer/utils/data', {
    setListPosition(id, n) { assert.equal(id, 'library'); storage.set('pixels', n) },
    async getListPosition() { return storage.get('pixels') },
  })
  const useScroll = require('@renderer/views/List/MusicList/useListScroll').default
  const page = { listId: 'library', active: true, total: 2000, get: i => song(i) }
  const list = { value: page }
  const listRef = { value: { getRowPosition: () => 301.25, scrollToRowPosition: n => restored.push(n) } }
  const setup = () => useScroll({ props: { listId: 'library' }, list, listRef })
  setup().saveListPosition()
  assert.equal(storage.get('pixels'), 301.25 * 37)
  let current = 305
  list.value = { ...page, get: () => undefined, index: async id => { assert.equal(id, 'wy_301'); return current } }
  await setup().restoreScroll(null)
  current = -1
  await setup().restoreScroll(null)
  storage.set('pixels', 74)
  await setup().restoreScroll(null)
  const gate = Promise.withResolvers()
  storage.set('pixels', 301.25 * 37)
  list.value.index = () => gate.promise
  const pending = setup().restoreScroll(null)
  await flush()
  list.value = page
  gate.resolve(999)
  await pending
  assert.deepEqual(restored, [305.25, 301.25, 2])
})

test('从特殊列表定位到普通歌单，等新表格挂载后交付下标且不影响后续跳转', async() => {
  const route = component(require.resolve('@renderer/views/List/index.vue'), {
    '@common/utils/vueTools': vue,
    '@renderer/store/list/action': { setActiveDisplayListId: () => () => {} },
    '@renderer/store/player/recentPlays': { RECENT_VIEW: 'recent' },
    '@renderer/store/heartMode/likes': { LIKES_VIEW: 'likes' },
    './scrollIndex': require('@renderer/views/List/scrollIndex'),
  })
  const received = []
  const view = { $nextTick: vue.nextTick, musicList: null }
  const jump = id => route.beforeRouteUpdate.call(view, { query: { id, scrollIndex: '722' } }, { query: { id: 'recent' } })
  jump('first')
  jump('second')
  view.musicList = { handleRestoreScroll: (...args) => received.push([view.listId, ...args]) }
  await vue.nextTick()
  assert.deepEqual(received, [['second', 722, false]])
})

test('换源只在当前版本查询重复项，等待确认期间换版不会提交旧目标', async t => {
  const { open, calls } = dataset(t)
  const pages = open()
  await pages.load()
  const writes = []
  const dialog = { confirm: async() => true }
  stub('@common/utils/vueTools', { ...vueTools, onBeforeUnmount() {} })
  stub('@renderer/store/list/action', { replaceListMusic: async args => writes.push(args) })
  stub('@renderer/store/player/state', { playMusicInfo: {} })
  stub('@renderer/core/player', {})
  stub('@renderer/plugins/Dialog', { dialog })
  const useToggle = require('@renderer/views/List/MusicList/useMusicToggle').default
  const list = vue.shallowRef(pages)
  const toggle = scopeFor(t).run(() => useToggle({ listId: 'library' }, list))
  toggle.handleShowMusicToggleModal(song(1))
  await toggle.toggleSource(song(4000))
  assert.deepEqual(calls.at(-1), { type: 'index', listId: 'library', id: 'wy_4000', revision: '1' })
  assert.deepEqual(writes, [{ listId: 'library', oldId: 'wy_1', musicInfo: song(4000), replaceDuplicate: true, expectedRevision: '1' }])
  const gate = Promise.withResolvers()
  dialog.confirm = () => gate.promise
  toggle.handleShowMusicToggleModal(song(2))
  const submit = toggle.toggleSource(song(4))
  await flush()
  pages.dispose()
  list.value = open()
  gate.resolve(true)
  await submit
  assert.equal(writes.length, 1)
  assert.equal(toggle.isShowMusicToggleModal.value, false)
})

test('排序和查重弹窗接入摘要后不读整表，写入带读取时版本', async t => {
  const { calls } = dataset(t, 1100)
  const worker = {
    sortListMusicInfo: rows => rows.reverse(),
    filterDuplicateMusic: rows => [0, 1000].map(index => ({ index, id: rows[index].id, musicInfo: rows[index] })),
  }
  const writes = []
  const show = name => {
    const modal = component(require.resolve('@renderer/views/List/MyList/components/' + name + '.vue'), {
      '@common/utils/vueTools': vueTools,
      '@root/lang': { useI18n: () => key => key },
      '@common/constants': { LIST_IDS: {} },
      '@renderer/store/list/action': {
        getListMusics: assert.fail,
        updateListMusicsPosition: async data => writes.push(data),
        removeListMusics: async data => writes.push(data),
      },
    }, { lx: { worker: { main: worker } }, i18n: { locale: 'zh-cn' } })
    const props = vue.reactive({ visible: true, listInfo: { id: 'library', name: '歌单' }, readSummaries: readPlaylistSummaries })
    return scopeFor(t).run(() => modal.setup(props, { emit(_, value) { props.visible = value } }))
  }
  const sort = show('ListSortModal')
  sort.sortField.value = 'name'
  sort.sortType.value = 'up'
  await sort.handleSort()
  assert.equal(writes[0].ids[0], 'wy_1099')
  assert.equal(writes[0].expectedRevision, '1')
  const duplicates = show('DuplicateMusicModal')
  await flush()
  assert.equal(duplicates.duplicateList.value[1].id, 'wy_1000')
  await duplicates.handleRemove(1, duplicates.duplicateList.value[1])
  assert.deepEqual(writes[1], { listId: 'library', ids: ['wy_1000'], expectedRevision: '1' })
  assert.ok(calls.every(q => q.type === 'page' && q.limit === 500))
})

const mountListInfo = (t, total = 50000, hidden = false) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, db } = dataset(t, total)
  const original = global.window
  const originalDocument = global.document
  const events = new (require('node:events').EventEmitter)()
  global.window = { app_event: events }
  global.document = Object.assign(new EventTarget(), { hidden })
  const scope = vue.effectScope()
  t.after(() => {
    scope.stop()
    global.window = original
    global.document = originalDocument
  })
  stub('@common/utils/vueTools', { ...vueTools, onBeforeUnmount: vue.onScopeDispose })
  stub('@renderer/store/player/state', { playMusicInfo: {} })
  const useListInfo = require('@renderer/views/List/MusicList/useListInfo').default
  const props = vue.reactive({ listId: 'a' })
  const cancelled = []
  const ipc = require('@common/rendererIpc')
  const send = ipc.rendererInvoke
  t.mock.method(ipc, 'rendererInvoke', async(name, params) => {
    if (name === PLAYER_EVENT_NAME.list_cancel_prepare) {
      cancelled.push(params)
      return
    }
    return send(name, params)
  })
  const read = db.read
  const prepare = t.mock.fn(async request => ({ type: request.type, revision: request.revision, indexed: total }))
  db.read = request => request.type === 'prepareSearch' ? prepare(request) : read(request)
  const { list, reload } = scope.run(() => useListInfo({ props, onLoadedList() {}, onBeforeChange() {}, onError: assert.fail }))
  const show = async id => {
    props.listId = id
    await flush()
    assert.equal(list.value.ready, true)
  }
  const hide = hidden => {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await flush()
  }
  const speculative = () => calls.filter(q => q.speculativeToken)
  return { calls, db, events, list, show, hide, tick, prepare, speculative, cancelled, reload, unmount: () => scope.stop() }
}

test('返回刚离开的歌单只复用首屏，后台更新或超出两张后重新查询', async t => {
  const { calls, db, events, list, show, unmount } = mountListInfo(t)
  await show('a')
  const first = list.value
  await show('b')
  await show('a')
  const reads = () => calls.filter(q => q.listId === 'a' && !q.offset).length
  assert.equal(reads(), 1)
  assert.equal(first.active, false)
  assert.notEqual(list.value, first)
  assert.equal(list.value.get(0).id, 'wy_0')
  await show('b')
  db.revision = '2'
  events.emit('myListUpdate', ['a'])
  await show('a')
  assert.equal(reads(), 2)
  assert.equal(list.value.revision, '2')
  for (const id of ['b', 'c', 'd', 'a']) await show(id)
  assert.equal(reads(), 3)
  unmount()
  assert.equal(events.listenerCount('myListUpdate'), 0)
})

test('S2 达到两万首时冷加载和 recent 命中都从首屏成功开始计时，支持 500、1500 和 off', async t => {
  const { show, calls, tick, speculative, list, cancelled } = mountListInfo(t, 20000)
  await show('a')
  await tick(499)
  assert.deepEqual(speculative(), [])
  await tick(1)
  assert.equal(speculative().length, 1)
  window.__lxPlaylistPrewarmMs = 1500
  await show('b')
  await show('a')
  await tick(1499)
  assert.equal(speculative().length, 1)
  await tick(1)
  assert.deepEqual(speculative().map(q => [q.type, q.listId, q.revision]), [
    ['prepareSearch', 'a', '1'], ['prepareSearch', 'a', '1'],
  ])
  assert.notEqual(speculative()[0].speculativeToken, speculative()[1].speculativeToken)
  assert.equal(calls.filter(q => q.listId === 'a' && q.offset === 0).length, 1)
  window.__lxPlaylistPrewarmMs = 'off'
  await show('b')
  await tick(3000)
  await list.value.prepareSearch()
  assert.equal(speculative().length, 2)
  assert.deepEqual(calls.at(-1), { listId: 'b', revision: '1', type: 'prepareSearch' })
  assert.deepEqual(cancelled, [])
})

test('S2 低于阈值不预热，切后台再回来也不启动', async t => {
  const { show, hide, tick, speculative } = mountListInfo(t, 19999)
  await show('a')
  await tick(2000)
  hide(true)
  hide(false)
  await tick(2000)
  assert.deepEqual(speculative(), [])
})

test('S2 首屏未完成时不计停留时间，已开框时跳过推测请求，关闭并重新显示后可预热', async t => {
  const { db, list, tick, hide, reload, speculative } = mountListInfo(t)
  const { keepSearchIndex, getActiveSearchId } = require('@renderer/store/list/listManage/cache')
  await flush()
  const gate = Promise.withResolvers()
  const read = db.read
  db.read = async request => {
    if (request.type === 'page' && !request.offset) await gate.promise
    return read(request)
  }
  reload()
  await tick(2000)
  assert.equal(list.value.ready, false)
  gate.resolve()
  await flush()
  await tick(499)
  assert.deepEqual(speculative(), [])
  const close = keepSearchIndex('a')
  t.after(close)
  await list.value.prepareSearch()
  await tick(1)
  assert.deepEqual(speculative(), [])
  close()
  hide(true)
  hide(false)
  await tick(500)
  assert.equal(speculative().length, 1)
  assert.equal(getActiveSearchId(), null)
})

test('S2 隐藏、换版、快速切换 20 张和卸载均清除尚未到期的计时器', async t => {
  const { show, db, events, tick, speculative, hide, unmount } = mountListInfo(t, 50000, true)
  await show('a')
  await tick(1000)
  hide(false)
  await tick(499)
  hide(true)
  await tick(1000)
  hide(false)
  await tick(499)
  db.revision = '2'
  events.emit('myListUpdate', ['a'])
  await show('a')
  await tick(499)
  for (let i = 0; i < 20; i++) {
    await show('list-' + i)
    await tick(499)
  }
  unmount()
  await tick(1000)
  assert.deepEqual(speculative(), [])
  assert.equal(require('node:events').getEventListeners(document, 'visibilitychange').length, 0)
})

test('S2 在途预热逐次撤销，恢复可见重计时，迟到的旧应答不影响新令牌', async t => {
  const { show, hide, db, events, tick, prepare, speculative, cancelled, unmount } = mountListInfo(t)
  const gates = []
  prepare.mock.mockImplementation(request => {
    const gate = Promise.withResolvers()
    gates.push(() => gate.resolve({ type: request.type, revision: request.revision, indexed: 50000 }))
    return gate.promise
  })
  await show('a')
  await tick(500)
  hide(true)
  assert.equal(cancelled.length, 1)
  await tick(150000)
  assert.equal(speculative().length, 1)
  hide(false)
  await tick(499)
  assert.equal(speculative().length, 1)
  await tick(1)
  gates[0]()
  await flush()
  db.revision = '2'
  events.emit('myListUpdate', ['a'])
  assert.equal(cancelled.length, 2)
  await show('a')
  await tick(500)
  await show('b')
  assert.equal(cancelled.length, 3)
  await tick(500)
  unmount()
  assert.deepEqual(cancelled.map(q => [q.listId, q.revision]), [['a', '1'], ['a', '1'], ['a', '2'], ['b', '2']])
  assert.equal(new Set(cancelled.map(q => q.speculativeToken)).size, 4)
  assert.deepEqual(cancelled.map(q => ({ ...q, type: 'prepareSearch' })), speculative())
  for (const resolve of gates) resolve()
  await flush()
})

test('S2 首屏读取失败不调度，重载后预热失败保持静默，显式开框和搜索可重试', async t => {
  const { db, show, tick, prepare, speculative, list, reload } = mountListInfo(t)
  const warning = t.mock.method(console, 'warn', () => {})
  await show('a')
  const read = db.read
  db.read = async() => { throw new Error('page failed') }
  reload()
  await flush()
  assert.equal(list.value.failed, true)
  await tick(2000)
  assert.deepEqual(speculative(), [])
  assert.equal(warning.mock.callCount(), 1)
  db.read = read
  prepare.mock.mockImplementationOnce(async() => { throw new Error('index failed') })
  reload()
  await show('a')
  await tick(500)
  assert.equal(speculative().length, 1)
  assert.equal(warning.mock.callCount(), 1)
  assert.equal(list.value.failed, false)
  await list.value.prepareSearch()
  assert.equal(prepare.mock.callCount(), 2)
  const result = list.value.search('歌曲')
  t.after(result.dispose)
  await result.load()
  assert.equal(result.get(0).id, 'wy_49999')
})
