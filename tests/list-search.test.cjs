const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const { debounce, similar, sortInsert } = require('@common/utils/common')
const { searchListMusic, searchListMusicCached } = require('@renderer/worker/main/list')

const song = (id, name, singer = '', albumName = '') => ({ id: String(id), name, singer, meta: { albumName } })
const project = list => list.map(({ id, name, singer, meta }) => ({ id, name, singer, albumName: meta.albumName }))
const ids = list => list.map(item => item.id)

// 原搜索逻辑仅用于短关键词的顺序对照。
function reference(list, text) {
  const lower = text.toLowerCase()
  const names = new Set()
  const singers = new Set()
  const albums = new Set()
  for (const item of list) {
    if (item.name.toLowerCase().includes(lower)) names.add(item)
    else if (item.singer.toLowerCase().includes(lower)) singers.add(item)
    else if (item.meta.albumName.toLowerCase().includes(lower)) albums.add(item)
  }
  const pattern = new RegExp(text.split('').map(s => s.replace(/[.*+?^${}()|[\]\\]/, '\\$&')).join('.*') + '.*', 'i')
  const sorted = []
  for (const item of list) {
    if (names.has(item) || singers.has(item) || albums.has(item)) continue
    const combined = item.name + item.singer + item.meta.albumName
    if (pattern.test(combined)) sortInsert(sorted, { num: similar(text, combined), data: item })
  }
  return [...names, ...singers, ...albums, ...sorted.reverse().map(item => item.data)]
}

const ties = Array.from({ length: 10000 }, (_, i) => song(i, 'a-' + String(i).padStart(4, '0'), 'b', 'c'))
const mixed = Array.from({ length: 10000 }, (_, i) => {
  const fields = ['歌曲' + i, '歌手', '专辑']
  if (i % 5 < 3) fields[i % 5] += 'AbC'
  else if (i % 5 === 3) fields[0] += 'a-b-c'
  return song(i, ...fields)
})

test('按歌名、歌手、专辑、模糊分数排序，重名和同分保留原顺序', () => {
  const list = [
    song('album', '歌曲', '', 'ABC'), song('cross', 'a', 'b', 'c'),
    song('singer', '歌曲', 'abc', 'abc'), song('live', 'Abc', 'abc', '现场'),
    song('fuzzy', 'A.b.c'), song('studio', 'Abc', '', '录音室'), song('symbol', 'a.+[b]'),
  ]
  assert.deepEqual(ids(searchListMusic(list, 'abc')), ['live', 'studio', 'singer', 'album', 'cross', 'fuzzy'])
  for (const [songs, text] of [[list, 'abc'], [list, '.+['], [list, '无结果'], [mixed, 'abc'], [ties, 'abc']]) {
    const expected = reference(songs, text)
    assert.deepEqual(ids(searchListMusic(songs, text)), ids(expected))
    const query = { listId: 'parity', version: 1, text }
    const indices = new Map(songs.map((item, index) => [item.id, index]))
    const results = expected.map(({ id }) => ({ id, index: indices.get(id) }))
    assert.deepEqual(searchListMusicCached({ ...query, items: project(songs) }), { hit: true, results })
    assert.deepEqual(searchListMusicCached(query), { hit: true, results })
  }
})

test('原地编辑、移动和同步换版后必须重发字段', () => {
  const list = [song(1, 'old'), song(2, 'new')]
  const query = { listId: 'edit', version: 0, text: 'new' }
  function refresh(expected) {
    query.version++
    assert.deepEqual(searchListMusicCached(query), { hit: false, results: [] })
    assert.deepEqual(searchListMusicCached({ ...query, items: project(list) }).results, expected)
    assert.deepEqual(searchListMusicCached(query).results, expected)
  }
  refresh([{ id: '2', index: 1 }])
  list[0].name = 'new'
  refresh([{ id: '1', index: 0 }, { id: '2', index: 1 }])
  list.reverse()
  refresh([{ id: '2', index: 0 }, { id: '1', index: 1 }])
  list.splice(0, 2, song(3, 'new'))
  refresh([{ id: '3', index: 0 }])
})

test('十份歌单按最近访问顺序淘汰，重发可恢复', () => {
  const query = (i, send = false) => searchListMusicCached({
    listId: 'lru-' + i, version: 1, text: 'song', items: send ? project([song(i, 'song')]) : undefined,
  })
  for (let i = 0; i < 10; i++) query(i, true)
  assert.ok(query(0).hit)
  query(10, true)
  assert.ok(query(0).hit)
  assert.equal(query(1).hit, false)
  assert.deepEqual(query(1, true), { hit: true, results: [{ id: '1', index: 0 }] })
  assert.ok(query(1).hit)
})

test('长串不匹配无回溯', () => {
  const list = Array.from({ length: 10000 }, (_, i) => song(i, 'a'.repeat(30)))
  const start = performance.now()
  const result = searchListMusic(list, 'a'.repeat(24) + 'z')
  const elapsed = performance.now() - start
  console.log(`10k 长串不匹配 ${elapsed.toFixed(2)} ms`)
  assert.deepEqual(result, [])
  assert.ok(elapsed < 50)
})

for (const [label, list] of [['同分', ties], ['混合', mixed]]) {
  test('10k ' + label + ' 查询耗时', () => {
    const query = { listId: label, version: 1, text: 'abc' }
    searchListMusicCached({ ...query, items: project(list) })
    for (const [mode, run] of [
      ['含建索引', () => searchListMusic(list, query.text)],
      ['缓存命中', () => searchListMusicCached(query).results],
    ]) {
      for (let i = 0; i < 5; i++) run()
      const times = Array.from({ length: 40 }, () => {
        const start = performance.now()
        const results = run()
        const elapsed = performance.now() - start
        assert.equal(results.length, list === ties ? 10000 : 8000)
        return elapsed
      }).sort((a, b) => a - b)
      console.log(`10k ${label} ${mode} P50=${times[19].toFixed(2)} ms P95=${times[37].toFixed(2)} ms`)
      assert.ok(times[37] <= 20)
    }
  })
}

// 保留输入框模板和 Vue 的 v-model.trim，使用内存节点控制输入事件、时钟和 Worker 响应。
async function mountSearch(t, debounceSearch = debounce) {
  const { compile, createRenderer, h, nextTick, reactive } = require('vue')
  const source = fs.readFileSync(require.resolve('@renderer/views/List/MusicList/components/SearchList.vue'), 'utf8')
  const { outputText } = ts.transpileModule(source.split('<script>')[1].split('</script>')[0], {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const calls = []
  const worker = {
    searchListMusicCached(query) {
      return new Promise(resolve => calls.push({ query, resolve }))
    },
  }
  const previousDocument = global.document
  const window = { lx: { worker: { main: worker } }, key_event: { on() {}, off() {} } }
  global.document = { activeElement: null }
  t.after(() => { global.document = previousDocument })
  const exports = {}
  let clipboard = ''
  const imports = {
    '@common/utils': { debounce: debounceSearch },
    '@common/utils/vueTools': require('vue'),
    '@common/utils/electron': { clipboardReadText: () => clipboard },
    '@renderer/components/base/VirtualizedList.vue': {},
  }
  new Function('exports', 'require', 'window', outputText)(exports, id => imports[id], window)
  const component = exports.default
  const inputTemplate = source.match(/<input\b[^>]*>/)[0]
  component.render = compile(`<div ref="dom_container">${inputTemplate}<div ref="dom_list"></div></div>`)
  const scrolls = []
  const renderer = createRenderer({
    createElement: () => Object.assign(new EventTarget(), {
      offsetParent: { clientHeight: 500 }, $el: { offsetTop: 34 }, getScrollTop: () => 0,
      scrollToIndex(...args) { scrolls.push(args) },
      focus() { document.activeElement = this },
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end },
    }),
    patchProp(node, key, prev, value) { node[key] = value },
    insert() {}, remove() {}, parentNode() {}, nextSibling() {},
  })
  const actions = []
  const props = reactive({ visible: false, listId: 'a', listVersion: 1, list: [song(1, 'abc')], onAction: e => actions.push(e.action) })
  const root = renderer.createApp({ render: () => h(component, { ...props, ref: 'search' }) })
  root.config.globalProperties.$t = key => key
  const vm = root.mount({}).$refs.search
  props.visible = true
  await nextTick()
  await nextTick()
  const input = vm.dom_input
  const fire = (type, fields) => {
    const event = Object.assign(new Event(type, { cancelable: true }), fields)
    const key = 'on' + type[0].toUpperCase() + type.slice(1)
    input[key + 'Capture']?.(event)
    input.dispatchEvent(event)
    for (const fn of [input[key]].flat()) fn?.(event)
    return event
  }
  const enter = (value, inputType = 'insertText') => {
    input.value = value
    fire('input', { inputType })
  }
  const contextPaste = (text, start, end) => {
    clipboard = text
    input.setSelectionRange(start, end)
    fire('contextmenu')
  }
  return { vm, props, root, calls, scrolls, input, fire, enter, contextPaste, actions }
}

test('连打和中文组词确认均从最后一次有效输入起等待 25 ms，Esc 先清空再关闭', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { root, vm, calls, input, fire, enter, actions } = await mountSearch(t)
  t.after(() => root.unmount())
  enter('a')
  t.mock.timers.tick(20)
  enter('ab')
  t.mock.timers.tick(24)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(calls.map(c => c.query.text), ['ab'])

  fire('compositionstart')
  enter('zhong', 'insertCompositionText')
  t.mock.timers.tick(30)
  assert.equal(vm.text, 'ab')
  input.value = '中文'
  fire('compositionend')
  assert.equal(vm.text, '中文')
  enter('中文')
  t.mock.timers.tick(24)
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1)
  assert.deepEqual(calls.map(c => c.query.text), ['ab', '中文'])
  fire('keyup', { key: 'Escape' })
  assert.equal(vm.text, '')
  assert.deepEqual(actions, [])
  fire('keyup', { key: 'Escape' })
  assert.deepEqual(actions, ['hide'])
})

test('Ctrl+V 和 Command+V 保留原生粘贴，跨微任务仍只立即查询一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { root, vm, fire, enter, calls } = await mountSearch(t)
  t.after(() => root.unmount())
  for (const [key, modifier] of [['Control', 'ctrlKey'], ['Meta', 'metaKey']]) {
    const before = calls.length
    fire('keydown', { key, [modifier]: true })
    assert.equal(vm.isModDown, true)
    assert.equal(fire('keydown', { key: 'v', [modifier]: true }).defaultPrevented, false, key)
    fire('paste')
    if (key === 'Meta') await Promise.resolve()
    enter(key, key === 'Meta' ? 'insertFromPaste' : '')
    assert.equal(calls.length, before + 1)
    assert.equal(calls.at(-1).query.text, key)
    fire('keyup', { key, ctrlKey: false, metaKey: false })
    assert.equal(vm.isModDown, false)
    t.mock.timers.tick(25)
    assert.equal(calls.length, before + 1)
  }
})

test('原生粘贴按选区替换后的值立即查询，跨过旧定时点不重搜，迟到结果失效', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { root, calls, vm, fire, enter } = await mountSearch(t)
  t.after(() => root.unmount())
  enter('旧')
  t.mock.timers.tick(25)
  enter('前旧后')
  t.mock.timers.tick(10)
  fire('paste')
  assert.equal(calls.length, 1)
  enter(' 前新后 ', 'insertFromPaste')
  assert.deepEqual(calls.map(c => c.query.text), ['旧', '前新后'])
  t.mock.timers.tick(25)
  assert.equal(calls.length, 2)
  calls[1].resolve({ hit: true, results: [{ index: 0 }] })
  await Promise.resolve()
  calls[0].resolve({ hit: true, results: [] })
  await Promise.resolve()
  assert.deepEqual(ids(vm.resultList), ['1'])
  fire('paste')
  enter('   ', 'insertFromPaste')
  assert.deepEqual(vm.resultList, [])
  t.mock.timers.tick(25)
  assert.equal(calls.length, 2)
})

test('右键粘贴规范化剪贴板和拼装后的首尾空白，保留选区两侧、光标和焦点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { root, vm, calls, input, enter, contextPaste } = await mountSearch(t)
  t.after(() => root.unmount())
  enter('  前旧后  ')
  contextPaste('  新\t\r\n  歌\n曲\r名  ', 3, 4)
  assert.equal(vm.text, '前新 歌 曲 名后')
  assert.equal(input.value, vm.text)
  assert.equal(document.activeElement, input)
  assert.deepEqual([input.selectionStart, input.selectionEnd], [8, 8])
  assert.deepEqual(calls.map(c => c.query.text), [vm.text])
  contextPaste(' 末 ', null, null)
  assert.equal(input.value, '前新 歌 曲 名后末')
  assert.equal(calls.length, 2)
  contextPaste('  ', 0, input.value.length)
  assert.equal(vm.text, '')
  assert.equal(input.value, '')
  t.mock.timers.tick(25)
  assert.equal(calls.length, 2)
})

test('等价替换、空剪贴板和失焦均不让下一次普通输入跳过防抖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { root, vm, calls, input, enter, fire, contextPaste } = await mountSearch(t)
  t.after(() => root.unmount())
  enter('词')
  t.mock.timers.tick(25)
  for (const paste of [
    () => { fire('paste'); enter(' ' + vm.text + ' ', 'insertFromPaste') },
    () => { fire('paste'); fire('blur') },
    async() => { fire('paste'); await Promise.resolve() },
    () => {
      input.value = '  ' + vm.text + '  '
      contextPaste(vm.text, 2, input.value.length - 2)
      assert.equal(input.value, vm.text)
    },
    () => contextPaste('', input.value.length, input.value.length),
  ]) {
    const before = calls.length
    const value = vm.text
    const pending = paste()
    if (pending) await pending
    assert.equal(vm.text, value)
    // 即使没有 inputType 提供来源信息，上一轮的粘贴标记也必须已经清除。
    enter(value + '字', '')
    t.mock.timers.tick(24)
    assert.equal(calls.length, before)
    t.mock.timers.tick(1)
    assert.equal(calls.length, before + 1)
    assert.equal(calls.at(-1).query.text, value + '字')
  }
})

test('切换歌单、换版、清空、关闭、重输和卸载均丢弃旧请求', async(t) => {
  const { nextTick } = require('vue')
  let flush
  const { vm, props, root, calls, scrolls } = await mountSearch(t, fn => id => { flush = () => fn(id) })
  vm.text = 'a'
  const first = flush()
  const hit = id => ({ hit: true, results: [{ id: String(id), index: 0 }] })
  props.listId = 'b'
  props.list = [song(2, 'abc')]
  await nextTick()
  const second = flush()
  assert.deepEqual(calls[1].query, { listId: 'b', version: 1, text: 'a', items: project(props.list) })
  calls[1].resolve(hit(2))
  await second
  calls[0].resolve(hit(1))
  await first
  assert.deepEqual(ids(vm.resultList), ['2'])

  vm.text = 'ab'
  const retry = flush()
  assert.deepEqual(calls[2].query, { listId: 'b', version: 1, text: 'ab' })
  calls[2].resolve({ hit: false, results: [] })
  await nextTick()
  assert.deepEqual(calls[3].query.items, project(props.list))
  props.listVersion++
  await nextTick()
  calls[3].resolve(hit(2))
  await retry
  assert.deepEqual(vm.resultList, [])
  const refreshed = flush()
  assert.equal(calls[4].query.version, 2)
  calls[4].resolve(hit(2))
  await refreshed

  vm.resultList = mixed
  vm.handleKeyUp()
  assert.equal(vm.selectIndex, mixed.length - 1)
  assert.deepEqual(scrolls.at(-1), [mixed.length - 1, 46 - vm.listHeight])
  vm.handleKeyDown()
  assert.equal(vm.selectIndex, 0)

  for (const cancel of [
    () => vm.handleKeyEsc(),
    () => { vm.text = 'new' },
    () => { props.visible = false },
    () => root.unmount(),
  ]) {
    props.visible = true
    await nextTick()
    vm.text = 'abc'
    const pending = flush()
    const call = calls.at(-1)
    cancel()
    await nextTick()
    call.resolve(hit(2))
    await pending
    assert.deepEqual(vm.resultList, [])
  }
})

test('S3 分页搜索在切页、写入换版和关框后丢弃迟到的同词结果', async t => {
  const { nextTick } = require('vue')
  const { createPlaylistPages } = require('@renderer/views/List/MusicList/playlistPages')
  const { invalidatePlaylistReads } = require('@renderer/store/list/playlistQuery')
  let revision = '1'
  const replies = []
  t.mock.method(require('@common/rendererIpc'), 'rendererInvoke', async(_, request) => {
    const { type, listId, offset } = request
    const row = { id: listId + revision, name: 'abc', singer: '', albumName: '' }
    const result = { type, revision, offset, rows: [row], total: 1 }
    if (type === 'search') {
      assert.equal(request.revision, revision)
      const gate = Promise.withResolvers()
      replies.push(gate.resolve)
      await gate.promise
    }
    return result
  })
  let run
  const { props, root, vm } = await mountSearch(t, fn => id => { run = () => fn(id) })
  t.after(() => root.unmount())
  const open = async id => {
    props.pages?.dispose()
    const pages = createPlaylistPages(id, assert.fail, assert.fail)
    t.after(pages.dispose)
    await pages.load()
    props.listId = id
    props.pages = pages
    props.listVersion++
    await nextTick()
  }
  await open('a')
  vm.text = 'abc'
  const first = run()
  const oldPage = vm.results
  await open('b')
  const second = run()
  const oldVersion = vm.results
  invalidatePlaylistReads(['b'])
  revision = '2'
  await open('b')
  const fresh = run()
  replies[2]()
  await fresh
  replies[1]()
  replies[0]()
  await Promise.all([first, second])
  assert.equal(vm.results.get(0).id, 'b2')
  assert.equal(oldPage.get(0), undefined)
  assert.equal(oldVersion.get(0), undefined)

  vm.queueSearch()
  const pending = run()
  const closed = vm.results
  props.visible = false
  await nextTick()
  replies[3]()
  await pending
  assert.equal(closed.active, false)
  assert.equal(closed.get(0), undefined)
  assert.equal(vm.results, null)
})

test('定位和延迟播放分别核对当前歌曲 ID，移除后取消播放', t => {
  const { reactive, effectScope } = require('vue')
  const scope = effectScope()
  t.after(() => scope.stop())
  const props = reactive({ listId: 'A' })
  const attempts = { current: 0 }
  const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  let unmount
  stub('@common/utils/vueTools', { ...require('vue'), onBeforeUnmount(fn) { unmount = fn } })
  stub('@renderer/store/list/action', {})
  stub('@renderer/store/player/state', { attempts })
  stub('@renderer/core/player/action', {})
  const { beginListPlayback } = require('@renderer/core/player/listPlayback')
  let scrollStatus = true
  const useSearch = require('@renderer/views/List/MusicList/useSearch').default
  const list = { value: [song(1, 'a'), song(2, 'a')] }
  const played = []
  const scrolled = []
  const previous = global.window
  global.window = { key_event: { on() {}, off() {} } }
  t.after(() => { global.window = previous })
  const { handleMusicSearchAction } = scope.run(() => useSearch({
    props,
    list,
    listRef: { value: { scrollToIndex(index, offset, animate, done) { scrolled.push(index); done(scrollStatus) } } },
    handlePlayMusic: id => played.push(list.value.findIndex(song => song.id === id)),
    setSelectedIndex() {},
  }))
  let finish
  t.mock.method(global, 'setTimeout', fn => { finish = fn })
  const action = { action: 'listClick', data: { id: '2', index: 0, isPlay: true } }
  handleMusicSearchAction(action)
  list.value.reverse()
  finish()
  handleMusicSearchAction(action)
  list.value.shift()
  finish()
  handleMusicSearchAction(action)
  assert.deepEqual(scrolled, [1, 0])
  assert.deepEqual(played, [0])
  list.value = [song(1, 'a'), song(2, 'a')]
  for (const interrupt of [
    () => { attempts.current++ },
    () => { beginListPlayback() },
    () => { props.listId = 'B' },
  ]) {
    handleMusicSearchAction(action)
    interrupt()
    finish()
    assert.deepEqual(played, [0])
  }
  handleMusicSearchAction(action)
  const stale = finish
  handleMusicSearchAction({ action: 'listClick', data: { id: '1', isPlay: true } })
  stale()
  finish()
  assert.deepEqual(played, [0, 0])
  scrollStatus = 'canceled'
  finish = null
  handleMusicSearchAction(action)
  assert.equal(finish, null)
  scrollStatus = true
  handleMusicSearchAction(action)
  unmount()
  finish()
  assert.deepEqual(played, [0, 0])
})
