const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: flush } = require('node:timers/promises')
const { effectScope } = require('vue')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
const sources = ['kw', 'kg', 'tx', 'wy', 'mg']
const sdk = { sources: sources.map(id => ({ id })) }
for (const id of sources) sdk[id] = { musicSearch: {}, songList: { search() {} } }
stub('@renderer/utils/musicSdk', sdk)
stub('@renderer/utils', { ...require('@common/utils/tools'), deduplicationList: list => list })
stub('@renderer/store', { qualityList: { value: Object.fromEntries(sources.map(id => [id, ['128k', '320k']])) } })
stub('@renderer/store/setting', { appSetting: { 'player.playQuality': '320k' } })
stub('@renderer/utils/compositions/useSearchReturn', { createSearchReturn: () => () => undefined })
stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
global.window = { i18n: { t: key => key } }

for (const [kind, adapter, view] of [['music', 'musicSearch', 'MusicList'], ['songlist', 'songList', 'SongListList']]) {
  const { searchWithOutcome, listInfos } = require('@renderer/store/search/' + kind)
  const useList = require('@renderer/views/Search/' + view + '/useList').default
  const info = listInfos.all
  const music = kind === 'music'
  const setup = t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    t.mock.method(console, 'log', () => {})
    const delays = [200, 40, 30, 20, 10]
    const empty = new Set()
    const failed = new Set()
    const events = []
    const calls = []
    sources.forEach((source, index) => {
      sdk[source][adapter].search = async(text, page, limit) => {
        calls.push(source)
        await new Promise(resolve => setTimeout(resolve, delays[index]))
        if (failed.has(source)) throw new Error('offline')
        const item = (name, id) => ({
          source,
          name,
          id: source + id,
          songmid: id,
          singer: '歌手',
          interval: '03:30',
          albumName: '专辑',
          types: [],
          _types: { '128k': {}, '320k': {} },
        })
        const list = [item(['kw', 'tx', 'wy'].includes(source) ? '同一首歌' : source, 1)]
        if (!index) list.push(item(text, 2), { ...item('同一首歌', 3), versionHints: ['Live'] })
        return { source, limit, total: index ? 60 : 120, allPage: index ? 2 : 4, list: empty.has(source) ? [] : list }
      }
    })
    const tick = async ms => {
      t.mock.timers.tick(ms)
      await flush()
    }
    const search = (text, page = 1, force = false) => searchWithOutcome(text, page, 'all', {
      mergeWindowMs: 80, force, onProgress: outcome => events.push(outcome),
    })
    const scope = effectScope()
    t.after(() => scope.stop())
    return { delays, empty, failed, events, calls, tick, search, mount: () => scope.run(useList) }
  }

  test(kind + ' 首批可用，慢源补齐后与缓存一次性聚合完全一致', async t => {
    const { search, tick, events, calls } = setup(t)
    const pending = search('首批', 2)
    assert.deepEqual(calls, sources)
    await tick(79)
    assert.equal(events.length, 0)
    await tick(1)
    assert.equal(events.length, 1)
    assert.equal(info.noItemLabel, '')
    assert.equal(info.list, events[0].list)
    assert.equal(info.list.length, music ? 3 : 4)
    assert.equal(info.total, 60)
    const token = info.queryToken
    await tick(120)
    const final = await pending
    assert.equal(final.status, 'success')
    assert.equal(events.length, 2)
    assert.equal(info.queryToken, token)
    assert.equal(info.list.length, music ? 5 : 7)
    assert.equal(info.total, 120)
    if (music) assert.equal(info.groups.get('kw_1').length, 3)
    const snapshot = () => [info.list, info.groups, info.page, info.total, info.maxPage, info.limit]
    const staged = snapshot()
    await search('首批', 2)
    assert.equal(calls.length, 5)
    assert.equal(events.length, 3)
    assert.deepEqual(snapshot(), staged)
    assert.equal(info.queryToken, token + 1)
  })

  test(kind + ' 第二个有效来源提前发布，慢源限时合并', async t => {
    const { delays, tick, events } = setup(t)
    delays.splice(0, 5, 800, 120, 100, 75, 60)
    const pending = searchWithOutcome('四快一慢', 1, 'all', { onProgress: outcome => events.push(outcome) })
    await tick(60)
    await tick(14)
    assert.equal(events.length, 0)
    await tick(1)
    assert.equal(events[0].list.length, 2)
    await tick(25)
    await tick(20)
    assert.equal(events.length, 1)
    await tick(30)
    assert.equal(events[1].list.length, music ? 3 : 4)
    await tick(650)
    assert.equal((await pending).list, events[2].list)
    assert.equal(events.length, 3)
  })

  for (const [first, wait] of [[20, 30], [90, 10], [110, 0]]) {
    test(kind + ' 只有一个有效来源，首源 ' + first + ' ms 后再等 ' + wait + ' ms', async t => {
      const { delays, tick, events, empty } = setup(t)
      delays.splice(0, 5, 800, 600, 500, 5, first)
      empty.add('wy')
      const pending = searchWithOutcome('仅首源' + first, 1, 'all', { onProgress: outcome => events.push(outcome) })
      await tick(5)
      if (first > 100) await tick(95)
      await tick(first - (first > 100 ? 100 : 5))
      if (wait) {
        await tick(wait - 1)
        assert.equal(events.length, 0)
        await tick(1)
      }
      assert.equal(events.length, 1)
      assert.equal(events[0].list.length, 1)
      await tick(800)
      await pending
    })
  }

  test(kind + ' 相邻慢源共用短窗口，最后一批失败时仍保留已返回结果', async t => {
    const { delays, failed, tick, search, events } = setup(t)
    delays.splice(0, 5, 300, 130, 100, 20, 10)
    failed.add('kw')
    const pending = search('合并尾批')
    await tick(20)
    await tick(60)
    assert.equal(events.length, 1)
    await tick(20)
    await tick(30)
    assert.equal(events.length, 1)
    await tick(20)
    assert.equal(events.length, 2)
    assert.equal(events[1].list.length, music ? 3 : 4)
    await tick(150)
    const outcome = await pending
    assert.equal(outcome.status, 'partial')
    assert.deepEqual(outcome.failedSources, ['kw'])
    assert.deepEqual(outcome.list, events[1].list)
  })

  test(kind + ' 取消已排队的慢源合并，全部完成则不等待尾批定时器', async t => {
    const { delays, tick, events, search } = setup(t)
    delays.splice(0, 5, 130, 100, 30, 20, 10)
    const controller = new AbortController()
    const pending = searchWithOutcome('取消尾批', 1, 'all', {
      signal: controller.signal, mergeWindowMs: 80, onProgress: outcome => events.push(outcome),
    })
    await tick(30)
    await tick(50)
    await tick(20)
    controller.abort()
    assert.equal((await pending).status, 'stale')
    await tick(50)
    assert.equal(events.length, 1)
    const next = search('提前完成')
    await tick(30)
    await tick(50)
    await tick(20)
    assert.equal(events.length, 2)
    await tick(30)
    assert.equal((await next).status, 'success')
    await tick(20)
    assert.equal(events.length, 3)
  })

  if (music) {
    test('歌曲越界页的重复返回不算有效首批', async t => {
      const { search, tick, events } = setup(t)
      const pending = search('仅一个平台有第三页', 3)
      await tick(40)
      await tick(40)
      assert.equal(events.length, 0)
      assert.equal(info.noItemLabel, 'list__loading')
      await tick(120)
      assert.equal((await pending).list.length, 3)
      assert.equal(events.length, 1)
    })
  }

  test(kind + ' 窗口内全部完成只提交一次，空首批等待后续有效结果', async t => {
    const { delays, empty, search, tick, events } = setup(t)
    delays[0] = 50
    const fast = search('快')
    await tick(50)
    assert.equal((await fast).status, 'success')
    await tick(30)
    assert.equal(events.length, 1)
    delays.splice(0, 3, 220, 160, 100)
    empty.add('wy').add('mg')
    const pending = search('空首批')
    await tick(40)
    await tick(40)
    assert.equal(info.noItemLabel, 'list__loading')
    assert.equal(events.length, 1)
    await tick(20)
    assert.equal(events.length, 2)
    await tick(60)
    assert.equal(events.length, 2)
    await tick(50)
    assert.equal(events.length, 3)
    await tick(10)
    assert.equal(events.length, 4)
    assert.equal((await pending).status, 'success')
    for (const source of sources) empty.add(source)
    const none = search('全空')
    await tick(80)
    assert.equal(events.length, 4)
    await tick(140)
    assert.deepEqual(await none, { status: 'success', list: [] })
    assert.equal(info.noItemLabel, 'no_item')
  })

  test(kind + ' 强制刷新首批前保留旧页，部分失败补齐，失败且无有效结果保留原页', async t => {
    const { search, tick, failed, empty } = setup(t)
    const initial = search('刷新')
    await tick(200)
    await initial
    const old = info.list
    const token = info.queryToken
    failed.add('kw')
    const refresh = search('刷新', 1, true)
    await tick(40)
    assert.equal(info.list, old)
    await tick(40)
    assert.notEqual(info.list, old)
    assert.equal(info.queryToken, token + 1)
    await tick(120)
    assert.equal((await refresh).status, 'partial')
    const fresh = info.list
    for (const source of sources) empty.add(source)
    for (const allFailed of [false, true]) {
      if (allFailed) for (const source of sources) failed.add(source)
      const pending = search('刷新', 1, true)
      await tick(200)
      assert.equal((await pending).status, 'failed')
      assert.equal(info.list, fresh)
      assert.equal(info.queryToken, token + 1)
    }
  })

  test(kind + ' 切词与翻页分别取消首批和尾批', async t => {
    const { search, tick, events } = setup(t)
    const first = search('过期')
    await tick(40)
    const second = search('翻页')
    await tick(40)
    assert.deepEqual(await first, { status: 'stale', list: [] })
    assert.equal(events.length, 0)
    await tick(40)
    assert.equal(events.length, 1)
    const third = search('翻页', 2)
    await tick(40)
    assert.deepEqual(await second, { status: 'stale', list: [] })
    await tick(40)
    const token = info.queryToken
    await tick(120)
    assert.equal((await third).status, 'success')
    assert.equal(info.page, 2)
    assert.equal(info.queryToken, token)
    assert.equal(events.length, 3)
  })

  test(kind + ' 视图首批解锁，增量保留滚动和手选，切换平台取消尾批', async t => {
    const { mount, tick, delays } = setup(t)
    delays[0] = 700
    const ui = mount()
    const scrolls = []
    let clears = 0
    const scroll = position => scrolls.push(position)
    ui.listRef.value = {
      getScrollTop: () => 90,
      getRowPosition: () => 3,
      scrollTo: scroll,
      scrollToTop: scroll,
      scrollToRowPosition: scroll,
      removeAllSelect() { clears++ },
      handleMenuClick() { clears++ },
    }
    const pending = ui.search('同一首歌视图', 'all', 1)
    await tick(10)
    assert.equal(ui.loading.value, true)
    await tick(10)
    assert.equal(ui.loading.value, false)
    await tick(20)
    await tick(50)
    assert.equal(scrolls.length, 1)
    const resets = clears
    let index
    if (music) {
      const group = ui.results.value.sourceGroups.get('wy_1')
      assert.equal(group.id, 'tx_1')
      index = ui.results.value.list.findIndex(song => song.id === 'wy_1')
      assert.ok(index >= 0)
      ui.expandedIndex.value = index
      ui.selectSource(group.id, 'wy:128k')
    }
    await tick(610)
    assert.equal(await pending, true)
    assert.equal(scrolls.length, 1)
    assert.equal(clears, resets)
    if (music) {
      const group = ui.results.value.sourceGroups.get('wy_1')
      assert.equal(group.id, 'kw_1')
      assert.equal(group.choice, 'wy:128k')
      assert.equal(group.selected.quality, '128k')
      assert.equal(group.netease.id, 'wy_1')
      assert.equal(ui.expandedIndex.value, index)
      assert.equal(ui.results.value.list[index].id, 'wy_1')
      assert.notEqual(info.list[index].id, 'kw_1')
    }
    const refresh = ui.refresh('同一首歌视图', 'all', 1)
    await tick(40)
    await tick(110)
    if (music) {
      assert.equal(ui.expandedIndex.value, -1)
      assert.equal(ui.results.value.sourceGroups.get('wy_1').choice, '')
      assert.equal(clears, resets + 2)
    }
    await tick(550)
    await refresh
    assert.equal(scrolls.length, 2)
    const old = ui.search('切平台', 'all', 1)
    await tick(40)
    await tick(110)
    const batch = info.list
    const single = ui.search('切平台', 'wy', 1)
    await tick(550)
    assert.equal(await old, false)
    assert.equal(await single, true)
    assert.equal(info.list, batch)
    assert.equal(ui.listInfo.value, listInfos.wy)
  })
}

const { shallowReactive, shallowRef, ref, nextTick } = require('vue')
stub('@common/utils', { isMac: true })
stub('@renderer/plugins/i18n', { useI18n: () => key => key })
stub('@renderer/core/player/heartMode', {})
stub('@renderer/core/dislikeList', { hasDislike: () => false })
stub('@renderer/utils/musicSdk/wy/heartMode', { seedId: () => null })
stub('@renderer/components/material/SongTable/useMusicActions', () => ({}))
const useSelection = require('@renderer/components/material/SongTable/useSelection').default
const useMenu = require('@renderer/components/material/SongTable/useSongMenu').default

const table = t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const keys = new Map()
  const later = []
  const props = shallowReactive({
    list: ['tx_1', 'wy_1', 'kg_1'].map(id => ({ id })),
    rowKey: song => keys.get(song.id) ?? song.id,
    rowState: song => ({ playable: !!song.id }),
    actions: { playLater: songs => later.push(...songs.map(s => s.id)) },
    queryToken: 1,
    searchResult: true,
  })
  const selection = scope.run(() => useSelection(props))
  const menu = scope.run(() => useMenu(props, selection.selected, selection.clear, ref(false)))
  return { props, selection, menu, later, keys }
}

test('首批全选，增量更新后 Shift 续选和右键批量操作不含无效索引', async t => {
  const { props, selection, menu, later } = table(t)
  selection.selectAll({ metaKey: true, preventDefault() {} })
  props.list = [...props.list, { id: 'mg_2' }]
  await nextTick()
  selection.select({ shiftKey: true }, 1)
  assert.deepEqual([...selection.selected.value], [0, 1])
  await menu.open(1, { origin: 'context', x: 1, y: 1 })
  menu.execute(menu.menus.value.find(item => item.action === 'playLater'))
  assert.deepEqual(later, ['tx_1', 'wy_1'])
})

for (const opened of [false, true]) {
  test('合组换代表并换行，保留菜单、锚点和去重选区，菜单已显示 ' + opened, async t => {
    const { props, selection, menu, keys, later } = table(t)
    selection.select({ metaKey: true }, 0)
    selection.select({ metaKey: true }, 1)
    const opening = menu.open(0, { origin: 'context', x: 1, y: 1 })
    if (opened) await opening
    keys.set('tx_1', 'kw_1')
    keys.set('wy_1', 'kw_1')
    props.list = [{ id: 'kg_1' }, { id: 'kw_1' }]
    await opening
    await nextTick()
    assert.deepEqual([...selection.selected.value], [1])
    assert.equal(menu.visible.value, true)
    assert.equal(menu.target.value.index, 1)
    selection.select({ shiftKey: true }, 0)
    assert.deepEqual([...selection.selected.value], [1, 0])
    menu.execute(menu.menus.value.find(item => item.action === 'playLater'))
    assert.deepEqual(later, ['kw_1', 'kg_1'])
    await menu.open(0, { origin: 'context' })
    props.queryToken++
    await nextTick()
    assert.equal(menu.visible.value, false)
    assert.equal(selection.selected.value.size, 0)
  })
}

test('最近播放的浅引用歌曲经虚拟列表代理后，右键仍可操作该行红心', async t => {
  const { props, menu } = table(t)
  const entries = shallowRef([{ musicInfo: { id: 'wy_1' } }])
  props.queryToken = undefined
  props.searchResult = false
  props.list = entries.value.map(row => row.musicInfo)
  // VirtualizedList 的 views 用深层 ref 包装行，SongRow 拿到的是代理。
  const views = ref([{ item: props.list[0], index: 0 }])
  const { item, index } = views.value[0]
  assert.notEqual(item, props.list[index])
  const activate = t.mock.fn()
  await menu.open(index, { origin: 'context', x: 1, y: 1 })
  menu.bindLike(item, { visible: true, disabled: false, label: '喜欢', activate })
  const like = menu.menus.value.find(item => item.action === 'like')
  assert.equal(like?.name, '喜欢')
  menu.execute(like)
  assert.equal(activate.mock.callCount(), 1)
})

test('搜索合组复用同一红心按钮和文案时，旧命令不能操作重新绑定的歌曲', async t => {
  const { props, menu } = table(t)
  const writes = []
  let target = props.list[0]
  const control = { visible: true, disabled: false, label: '喜欢', activate: () => writes.push(target) }
  const like = () => menu.menus.value.find(item => item.action === 'like')
  await menu.open(0, { origin: 'context', x: 1, y: 1 })
  const release = menu.bindLike(target, control)
  const previous = like()
  assert.equal(previous.name, '喜欢')
  target = { id: 'wy_2' }
  props.rowState = () => ({ likeTarget: target, playable: true })
  assert.equal(like(), undefined)
  release()
  menu.bindLike(target, control)
  assert.equal(like().name, '喜欢')
  menu.execute(previous)
  assert.deepEqual(writes, [])
  await menu.open(0, { origin: 'context', x: 1, y: 1 })
  menu.execute(like())
  assert.deepEqual(writes, [target])
})

test('慢源合组换代表时右键红心只操作当前行，旧菜单命令和已卸载按钮失效', async t => {
  const { props, menu, keys } = table(t)
  const writes = []
  const control = label => ({ visible: true, disabled: false, label, activate: () => writes.push(label) })
  const old = control('旧匹配')
  const fresh = control('新匹配')
  const like = () => menu.menus.value.find(item => item.action === 'like')
  await menu.open(0, { origin: 'context', x: 1, y: 1 })
  const release = menu.bindLike(props.list[0], old)
  const previous = like()
  assert.equal(previous.name, '旧匹配')
  keys.set('tx_1', 'kw_1')
  const current = { id: 'wy_2' }
  props.rowState = () => ({ likeTarget: current, playable: true })
  props.list = [{ id: 'kg_1' }, { id: 'kw_1' }]
  assert.equal(menu.target.value.index, 1)
  assert.equal(like(), undefined)
  const sameId = menu.bindLike({ ...current }, old)
  assert.equal(like(), undefined)
  sameId()
  const unmount = menu.bindLike(current, fresh)
  release()
  assert.equal(like().name, '新匹配')
  menu.execute(previous)
  assert.deepEqual(writes, [])
  await menu.open(1, { origin: 'context', x: 1, y: 1 })
  menu.execute(like())
  assert.deepEqual(writes, ['新匹配'])
  await menu.open(1, { origin: 'context', x: 1, y: 1 })
  unmount()
  assert.equal(like(), undefined)
})
