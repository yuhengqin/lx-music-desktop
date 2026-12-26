const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: flush } = require('node:timers/promises')
const { ref, reactive, effectScope, nextTick } = require('vue')
const Database = require('better-sqlite3')
const { LIST_IDS } = require('@common/constants')
const { Event } = require('@main/event/ListEvent')
const { registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
const listWorker = require('@renderer/worker/main/list')

test('仅随机排序允许不选择字段，升降序不得静默返回未排序的列表', async() => {
  const list = songs('c', 'b', 'a')
  for (const type of ['up', 'down']) {
    await assert.rejects(listWorker.sortListMusicInfo([...list], type, '', 'zh-cn'), /field/i)
  }
  assert.deepEqual(ids(await listWorker.sortListMusicInfo([...list], 'random', '', 'zh-cn')).sort(), ['a', 'b', 'c'])
})
const tables = require('@main/worker/dbService/tables').default
const listModule = require.resolve('@main/worker/dbService/modules/list')
const mock = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
let db, lists, events
mock('@main/worker/dbService/db', { getDB: () => db })
const song = id => ({ id, name: id, singer: 'artist', source: 'kw', interval: '03:00', meta: { songId: id } })
const songs = (...ids) => ids.map(song)
const ids = list => list.map(item => item.id)
const user = id => ({ id, name: id, source: null, sourceListId: null, locationUpdateTime: null })
const source = { ...user('source'), source: 'kw', sourceListId: '123' }
const read = id => ids(lists.getListMusics(id))
const reload = () => {
  delete require.cache[listModule]
  lists = require(listModule)
  events = new Event()
  global.lx = { worker: { dbService: lists }, event_list: events, appSetting: { 'list.addMusicLocationType': 'bottom' } }
}

test.beforeEach(() => {
  db = new Database(':memory:')
  for (const schema of tables.values()) db.exec(schema)
  reload()
  lists.createUserLists(0, [source, user('target')])
  lists.updateSourceList({ listId: source.id, source: source.source, sourceListId: source.sourceListId, musicInfos: songs('a', 'b', 'c'), mode: 'merge' }, 'bottom')
})
test.afterEach(() => {
  db.close()
  delete global.lx
})

for (const location of ['top', 'bottom']) {
  test('移动前检查 SQLite 中的目标列表，保留原曲及来源快照 ' + location, async() => {
    lists.getListMusics('target')
    db.prepare('DELETE FROM my_list WHERE id=?').run('target')
    const before = lists.getSourceListSyncState(source.id)
    const notifications = []
    registerListActionEvent(action => notifications.push(action))
    await assert.rejects(events.list_music_move(source.id, 'target', songs('a'), location), /list.*target/)
    assert.deepEqual(read(source.id), ['a', 'b', 'c'])
    assert.deepEqual(read('target'), [])
    assert.deepEqual(notifications, [])
    reload()
    assert.deepEqual(read(source.id), ['a', 'b', 'c'])
    assert.deepEqual(read('target'), [])
    assert.deepEqual(lists.getSourceListSyncState(source.id), before)
    for (const [index, toId] of [LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP].entries()) {
      const id = 'abc'[index]
      await events.list_music_move(source.id, toId, songs(id), location)
      assert.deepEqual(read(toId), [id])
    }
    assert.deepEqual(read(source.id), [])
  })
}

const replace = (oldId, newId, replaceDuplicate = false) => events.list_music_replace({
  listId: source.id, oldId, musicInfo: song(newId), replaceDuplicate,
})

for (const table of ['my_list_music_info', 'my_list_music_info_order', 'my_list_source_sync']) {
  test('换源写入失败时歌曲、顺序、来源意图及通知全部回滚 ' + table, async() => {
    const before = structuredClone(lists.getSourceListData(source.id))
    const notifications = []
    registerListActionEvent(action => notifications.push(action))
    db.exec(`CREATE TRIGGER reject_replace BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
    await assert.rejects(replace('b', 'new'), /injected failure/)
    assert.deepEqual(notifications, [])
    assert.deepEqual(lists.getSourceListData(source.id), before)
    reload()
    assert.deepEqual(lists.getSourceListData(source.id), before)
  })
}

test('换源保留顺序并按最新列表校验原曲和重复项，通知兼容已有同步操作', async() => {
  const before = structuredClone(lists.getListDataForSync(true))
  const actions = []
  registerListActionEvent(action => actions.push(structuredClone(action)))
  await assert.rejects(replace('missing', 'new'), /changed/)
  await assert.rejects(replace('b', 'a'), /changed/)
  assert.deepEqual(actions, [])
  await replace('b', 'new')
  assert.deepEqual(read(source.id), ['a', 'new', 'c'])
  const state = lists.getSourceListSyncState(source.id)
  assert.deepEqual(state.localAddedIds, ['new'])
  assert.deepEqual(state.localRemovedIds, ['b'])
  assert.deepEqual(actions.map(action => action.action), ['list_music_remove', 'list_music_add', 'list_music_update_position'])
  reload()
  const after = structuredClone(lists.getSourceListData(source.id))
  lists.listDataOverwrite(before)
  for (const action of actions) await handleRemoteListAction(action)
  assert.deepEqual(lists.getSourceListData(source.id), after)
  await replace('c', 'a', true)
  reload()
  assert.deepEqual(read(source.id), ['new', 'a'])
  assert.deepEqual(lists.getSourceListSyncState(source.id).localAddedIds, ['a', 'new'])
})

test('末尾换源复用前方重复项，本地与增量同步的来源意图相同', async() => {
  const before = structuredClone(lists.getListDataForSync(true))
  const actions = []
  registerListActionEvent(action => actions.push(structuredClone(action)))
  await replace('c', 'a', true)
  const after = structuredClone(lists.getSourceListData(source.id))
  assert.deepEqual(ids(after.musicInfos), ['b', 'a'])
  assert.deepEqual(actions[0].data.ids, ['c'])
  assert.deepEqual(actions[0].sourceEdits[0].removedIds, ['c'])
  assert.deepEqual(after.sourceSyncState.localAddedIds, ['a'])
  assert.deepEqual(after.sourceSyncState.localRemovedIds, ['c'])
  lists.listDataOverwrite(before)
  for (const action of actions) await handleRemoteListAction(action)
  assert.deepEqual(lists.getSourceListData(source.id), after)
})

test('换源复用已有曲目时，渲染端先更新信息再定位，仅定位回执确认缓存', async t => {
  const { PLAYER_EVENT_NAME: names } = require('@common/ipcNames')
  const { registerRendererEvents } = require('@main/modules/commonRenderers/list/winRendererEvent')
  const renderer = require('@renderer/store/list/listManage/rendererListManage')
  const { setMusicList } = require('@renderer/store/list/listManage/action')
  const ipc = require('@common/rendererIpc')
  const listeners = new Map()
  const messages = []
  let requestId
  Object.assign(ipc, {
    rendererOn: (name, fn) => listeners.set(name, fn),
    rendererOff: name => listeners.delete(name),
    async rendererInvoke(name, params) {
      assert.equal(name, names.list_music_replace)
      requestId = params.requestId
      await events.list_music_replace(params, requestId)
    },
  })
  lists.musicsAdd('target', songs('a', 'b', 'c'), 'bottom')
  const cached = setMusicList('target', songs('a', 'b', 'c'))
  t.after(renderer.registerListAction({}))
  const unregister = registerRendererEvents((name, params) => {
    listeners.get(name)({ params: structuredClone(params) })
    messages.push([name, params.requestId, ids(cached)])
  })
  const musicInfo = { ...song('c'), name: '新版本', meta: { songId: 'c', albumName: '新专辑' } }
  try {
    await renderer.replaceListMusic({ listId: 'target', oldId: 'a', musicInfo, replaceDuplicate: true })
  } finally { unregister() }
  assert.ok(requestId)
  assert.deepEqual(messages, [
    [names.list_music_remove, undefined, ['b', 'c']],
    [names.list_music_update, undefined, ['b', 'c']],
    [names.list_music_update_position, requestId, ['c', 'b']],
  ])
  assert.deepEqual(cached, [musicInfo, song('b')])
  reload()
  assert.deepEqual(lists.getListMusics('target'), cached)
})

test('迟到的排序结果不能恢复后删的歌曲或覆盖后续加歌及改名', async() => {
  const cache = require('@renderer/store/list/listManage/action')
  const pending = Promise.withResolvers()
  window.lx.worker.main.createSortedList = () => pending.promise
  const list = cache.setMusicList('test', songs('a', 'b', 'c'))
  const sorting = cache.listMusicUpdatePosition('test', 0, ['c'])
  cache.listMusicRemove('test', ['b'])
  cache.listMusicAdd('test', songs('d'), 'top')
  cache.listMusicUpdateInfo([{ id: 'test', musicInfo: { ...song('c'), name: 'new' } }])
  pending.resolve(songs('c', 'a', 'b'))
  await sorting
  assert.deepEqual(ids(list), ['d', 'c', 'a'])
  assert.equal(list[1].name, 'new')
})

global.window = { lx: { worker: { main: {} } }, i18n: { t: key => key } }
mock('@common/rendererIpc', {})
mock('@renderer/utils/data', {})
mock('@renderer/core/player/heartMode', { startHeart: () => assert.fail('不应启用心动模式') })
mock('@renderer/plugins/i18n', { useI18n: () => key => key })
mock('@renderer/utils/musicSdk', {})
const { userLists } = require('@renderer/store/list/state')
const calls = []
let paths
const status = []
mock('@renderer/utils/ipc', { showSelectDialog: async() => ({ canceled: false, filePaths: paths }) })
mock('@renderer/store/list/action', {
  setFetchingListStatus: (id, value) => status.push([id, value]),
  addListMusics: async(id, musics) => {
    calls.push(id)
    return events.list_music_add(id, musics, global.lx.appSetting['list.addMusicLocationType'])
  },
})
const { addLocalFile } = require('@renderer/views/List/MyList/actions')
const useMenu = require('@renderer/views/List/MyList/useMenu').default

for (const count of [201, 10000]) {
  test('顶部导入 ' + count + ' 首保持选择顺序，只提交一次', async() => {
    global.lx.appSetting['list.addMusicLocationType'] = 'top'
    calls.length = status.length = 0
    paths = Array.from({ length: count }, (_, i) => String(i))
    window.lx.worker.main.createLocalMusicInfos = async files => files.map(song)
    lists.musicsAdd('target', songs('last'), 'bottom')
    await addLocalFile(user('target'))
    assert.deepEqual(calls, ['target'])
    assert.deepEqual(status, [['target', true], ['target', false]])
    reload()
    assert.deepEqual(read('target'), [...paths, 'last'])
  })
}

for (const location of ['top', 'bottom']) {
  test('解析第 201 首时目标被删除，拒绝导入且不留下歌曲、排序、缓存或通知 ' + location, async t => {
    calls.length = status.length = 0
    global.lx.appSetting['list.addMusicLocationType'] = location
    paths = Array.from({ length: 201 }, (_, i) => i + '.mp3')
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    window.lx.worker.main.createLocalMusicInfos = listWorker.createLocalMusicInfos
    t.after(listWorker.clearLocalMusicInfoCache)
    t.mock.method(require('@common/utils/nodejs'), 'getFileStats', async() => ({ size: 1, mtimeMs: 1 }))
    t.mock.method(require('@renderer/utils/music'), 'createLocalMusicInfo', async file => {
      if (file === paths.at(-1)) {
        started.resolve()
        await pending.promise
      }
      return { ...song(file), source: 'local', meta: { songId: file, filePath: file, ext: 'mp3', picUrl: '', albumName: '' } }
    })
    const importing = addLocalFile(user('target'))
    await started.promise
    await events.list_remove(['target'])
    const cacheSize = lists.getMusicListCacheSize()
    const notifications = []
    events.on('list_music_add', () => notifications.push('add'))
    events.on('list_changed', () => notifications.push('changed'))
    registerListActionEvent(action => notifications.push(action.action))
    pending.resolve()
    const [result] = await Promise.allSettled([importing])
    const count = table => db.prepare(`SELECT count(*) FROM ${table} WHERE listId=?`).pluck().get('target')
    assert.deepEqual({
      result: result.status,
      music: count('my_list_music_info'),
      order: count('my_list_music_info_order'),
      sync: count('my_list_source_sync'),
      notifications,
    }, { result: 'rejected', music: 0, order: 0, sync: 0, notifications: [] })
    assert.match(result.reason.message, /list.*target/)
    assert.equal(lists.getMusicListCacheSize(), cacheSize)
    assert.deepEqual(calls, ['target'])
    assert.deepEqual(status, [['target', true], ['target', false]])
    reload()
    assert.deepEqual(read('target'), [])
  })

  test('提交时按 SQLite 核对目标，即使缓存仍有歌单、去重后无新歌也拒绝写入 ' + location, async() => {
    lists.musicsAdd('target', songs('cached'), 'bottom')
    db.prepare('DELETE FROM my_list WHERE id=?').run('target')
    await assert.rejects(events.list_music_add('target', songs('cached'), location), /list.*target/)
  })

  test('没有用户歌单记录的内置列表仍可按序导入 ' + location, async() => {
    global.lx.appSetting['list.addMusicLocationType'] = location
    paths = ['one', 'two']
    window.lx.worker.main.createLocalMusicInfos = async files => files.map(song)
    const builtins = [LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP]
    for (const id of builtins) {
      lists.musicsAdd(id, songs('before'), 'bottom')
      await addLocalFile(user(id))
    }
    reload()
    for (const id of builtins) assert.deepEqual(read(id), location === 'top' ? ['one', 'two', 'before'] : ['before', 'one', 'two'])
  })
}

test('读取本地文件失败能释放导入状态且不会部分提交', async() => {
  calls.length = status.length = 0
  paths = ['file']
  window.lx.worker.main.createLocalMusicInfos = async() => { throw new Error('read failed') }
  await assert.rejects(addLocalFile(user('target')), /read failed/)
  assert.deepEqual(calls, [])
  assert.deepEqual(status, [['target', true], ['target', false]])
})

test('单个文件的状态读取抛错不会中断其余文件或阻止重试', async t => {
  t.after(listWorker.clearLocalMusicInfoCache)
  t.mock.method(console, 'error', () => {})
  let fail = true
  t.mock.method(require('@common/utils/nodejs'), 'getFileStats', async file => {
    if (fail && file === 'b') throw new Error('stat failed')
    return { size: 1, mtimeMs: 1 }
  })
  t.mock.method(require('@renderer/utils/music'), 'createLocalMusicInfo', async file => song(file))
  const files = ['a', 'b', 'c']
  assert.deepEqual(ids(await listWorker.createLocalMusicInfos(files, { concurrency: 1 })), ['a', 'c'])
  fail = false
  assert.deepEqual(ids(await listWorker.createLocalMusicInfos(files)), files)
})

test('右键导入期间目标被删除，菜单返回写入失败且不改动下一歌单', async() => {
  const menu = useMenu({ emit() {} })
  userLists.splice(0, userLists.length, user('target'), source)
  paths = ['file']
  window.lx.worker.main.createLocalMusicInfos = async files => {
    await events.list_remove(['target'])
    userLists.shift()
    return files.map(song)
  }
  menu.showMenu({}, 0)
  await assert.rejects(async() => menu.menuClick({ action: 'local_file' }), /list.*target/)
  assert.deepEqual(read(source.id), ['a', 'b', 'c'])
})

test('右键 B 后删除 A，菜单仍然定位 B，B 被删除时不操作 C', () => {
  const seen = []
  const menu = useMenu({ emit() {}, handleRemove: list => seen.push(list.id), handleRename: index => seen.push(index) })
  userLists.splice(0, userLists.length, ...['a', 'b', 'c'].map(user))
  menu.showMenu({}, 1)
  userLists.shift()
  menu.menuClick({ action: 'remove' }, 1)
  menu.showMenu({}, 0)
  menu.menuClick({ action: 'rename' }, 0)
  menu.showMenu({}, 0)
  userLists.shift()
  menu.menuClick({ action: 'remove' }, 0)
  assert.deepEqual(seen, ['b', 0])
})

const loadComponent = (filename, imports, client = window) => {
  const { compileScript, parse } = require('vue/compiler-sfc')
  const ts = require('typescript')
  const { descriptor } = parse(require('node:fs').readFileSync(filename, 'utf8'), { filename })
  const { outputText } = ts.transpileModule(compileScript(descriptor, { id: 'list' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  const run = require('node:vm').compileFunction(outputText, ['exports', 'require', 'window'], { filename })
  run(exports, id => imports[id] ?? {}, client)
  return exports.default
}

const setupImportMenu = t => {
  const notices = []
  const hooks = Object.fromEntries(['useShare', 'useListUpdate', 'useSort', 'useEditList', 'useListScroll', 'useDuplicate']
    .map(name => ['./' + name, { default: () => ({}) }]))
  let drag
  const page = loadComponent(require.resolve('@renderer/views/List/MyList/index.vue'), {
    ...hooks,
    './useMenu': { default: useMenu },
    './useDarg': { default: options => { drag = options; return {} } },
    '@common/utils/vueTools': { ref, watch: require('vue').watch },
    '@common/utils/vueRouter': { useRouter: () => ({}) },
    '@renderer/store/list/state': require('@renderer/store/list/state'),
    '@renderer/plugins/i18n': { useI18n: () => (key, values) => values ? { key, ...values } : key },
    '@renderer/plugins/Dialog': { dialog: async message => { notices.push(message) } },
  })
  const scope = effectScope()
  t.after(() => scope.stop())
  t.mock.method(console, 'warn', () => {})
  userLists.splice(0, userLists.length, user('target'))
  const vm = scope.run(() => page.setup({ listId: 'target' }, { emit() {} }))
  const importSongs = async() => {
    vm.handleListsItemRigthClick({}, 0)
    vm.handleMenuClick({ action: 'local_file' })
    await flush()
  }
  return { vm, drag, notices, importSongs }
}

test('侧栏导入失败向用户反馈，拖拽关闭菜单或取消选择不触发导入', async t => {
  const { vm, drag, notices, importSongs } = setupImportMenu(t)
  paths = ['song']
  window.lx.worker.main.createLocalMusicInfos = async() => { throw new Error('read failed') }
  vm.handleListsItemRigthClick({}, 0)
  assert.equal(drag.handleMenuClick(), undefined)
  assert.deepEqual(notices, [])
  await importSongs()
  assert.deepEqual(notices, ['lists__add_local_file_failed'])
  t.mock.method(require('@renderer/utils/ipc'), 'showSelectDialog', async() => ({ canceled: true, filePaths: paths }))
  status.length = notices.length = 0
  await importSongs()
  assert.deepEqual(status, [])
  assert.deepEqual(notices, [])
})

for (const allFailed of [true, false]) {
  test('侧栏导入 201 首' + (allFailed ? '全部' : '部分') + '读取失败，按实际读取结果提示并允许重试', async t => {
    const { notices, importSongs } = setupImportMenu(t)
    global.lx.appSetting['list.addMusicLocationType'] = 'top'
    calls.length = status.length = 0
    paths = Array.from({ length: 201 }, (_, i) => i + '.mp3')
    const failed = new Set(allFailed ? paths : [paths[0], paths[100], paths[200]])
    window.lx.worker.main.createLocalMusicInfos = listWorker.createLocalMusicInfos
    t.after(listWorker.clearLocalMusicInfoCache)
    t.mock.method(console, 'error', () => {})
    t.mock.method(require('@common/utils/nodejs'), 'getFileStats', async file =>
      file === '0.mp3' && failed.has(file) ? null : { size: 1, mtimeMs: 1 })
    t.mock.method(require('@renderer/utils/music'), 'createLocalMusicInfo', async file => {
      if (failed.has(file)) {
        if (file === '200.mp3') throw new Error('parse failed')
        return null
      }
      if (file === '1.mp3') await Promise.resolve()
      return { ...song(file), source: 'local', meta: { songId: file, filePath: file, ext: 'mp3', picUrl: '', albumName: '' } }
    })
    lists.musicsAdd('target', songs('existing', '2.mp3'), 'bottom')
    await importSongs()
    assert.deepEqual(calls, allFailed ? [] : ['target'])
    assert.deepEqual(status, [['target', true], ['target', false]])
    const added = paths.filter(file => !failed.has(file) && file !== '2.mp3')
    assert.deepEqual(read('target'), [...added, 'existing', '2.mp3'])
    assert.deepEqual(notices, [
      allFailed
        ? { key: 'lists__add_local_file_unreadable', read: 0, failed: 201 }
        : { key: 'lists__add_local_file_partial', read: 198, failed: 3 },
    ])

    paths = [...failed]
    failed.clear()
    notices.length = calls.length = status.length = 0
    await importSongs()
    assert.deepEqual(notices, [])
    assert.deepEqual(calls, ['target'])
    assert.deepEqual(status, [['target', true], ['target', false]])
    reload()
    assert.deepEqual(read('target'), [...paths.filter(file => file !== '2.mp3'), ...added, 'existing', '2.mp3'])
  })
}

test('侧栏导入部分可读但写入失败时仅报导入失败，释放状态后可以重试', async t => {
  const { notices, importSongs } = setupImportMenu(t)
  paths = ['ok', 'unreadable']
  calls.length = status.length = 0
  window.lx.worker.main.createLocalMusicInfos = async() => songs('ok')
  db.exec("CREATE TRIGGER reject_import BEFORE INSERT ON my_list_music_info BEGIN SELECT RAISE(ABORT, 'write failed'); END")
  await importSongs()
  assert.deepEqual(read('target'), [])
  assert.deepEqual(notices, ['lists__add_local_file_failed'])
  assert.deepEqual(status, [['target', true], ['target', false]])
  db.exec('DROP TRIGGER reject_import')
  await importSongs()
  assert.deepEqual(read('target'), ['ok'])
  assert.deepEqual(notices[1], { key: 'lists__add_local_file_partial', read: 1, failed: 1 })
})

test('四种语言的本地导入提示均显示读取失败数，部分失败还显示读取成功数', () => {
  for (const { locale } of require('../src/lang/languages.json')) {
    const messages = require('../src/lang/' + locale + '.json')
    assert.match(messages.lists__add_local_file_unreadable, /\{failed\}/, locale)
    assert.match(messages.lists__add_local_file_partial, /\{failed\}/, locale)
    assert.match(messages.lists__add_local_file_partial, /\{read\}/, locale)
  }
})

test('调整位置弹窗跟随打开时的歌单和选曲，跳转或同步删除后提交无效', () => {
  const list = ref(songs('a', 'b', 'c'))
  const changes = []
  const component = loadComponent(require.resolve('@renderer/views/List/MusicList/index.vue'), {
    vue: require('vue'),
    '@common/utils/vueTools': require('vue'),
    '@renderer/store/list/action': { updateListMusicsPosition: data => changes.push(data) },
    '@renderer/plugins/i18n': { useI18n: () => key => key },
    './useListInfo': { default: () => ({ list }) },
    './useSearch': { default: () => ({ isShowSearchBar: ref(false) }) },
    './useMusicToggle': { default: () => ({}) },
    './useListScroll': { default: () => ({}) },
  })
  const props = reactive({ listId: 'A' })
  const vm = component.setup(props, { expose() {} })
  vm.listRef.value = { clear() {} }
  vm.management.value.sort([list.value[0]])
  props.listId = 'B'
  assert.equal(vm.showSort.value, false)
  vm.sortMusic(2)
  vm.management.value.sort([list.value[0], list.value[1]])
  list.value = songs('b', 'c')
  assert.equal(vm.showSort.value, false)
  vm.sortMusic(2)
  assert.deepEqual(changes, [])
  vm.management.value.sort([list.value[0]])
  vm.sortMusic(2)
  assert.deepEqual(changes, [{ listId: 'B', position: 1, ids: ['b'] }])
})

const setupListModal = (t, name, worker, actions) => {
  lists.createUserLists(0, [user('B'), user('C')])
  const props = reactive({ visible: false, listInfo: { id: '', name: '' } })
  const played = []
  const component = loadComponent(require.resolve('@renderer/views/List/MyList/components/' + name + '.vue'), {
    '@common/utils/vueTools': require('@common/utils/vueTools'),
    '@common/constants': { LIST_IDS },
    '@root/lang': { useI18n: () => key => key },
    '@renderer/core/player': {
      playList: (listId, index) => played.push([listId, read(listId)[index]]),
      playListById: (listId, id) => played.push([listId, id]),
    },
    '@renderer/store/list/action': {
      getListMusics: async id => lists.getListMusics(id),
      updateListMusicsPosition: ({ listId, position, ids }) => events.list_music_update_position(listId, position, ids),
      removeListMusics: ({ listId, ids }) => events.list_music_remove(listId, ids),
      ...actions,
    },
  }, { lx: { worker: { main: { ...listWorker, ...worker } } }, i18n: { locale: 'en-US' } })
  const scope = effectScope()
  t.after(() => scope.stop())
  const vm = scope.run(() => component.setup(props, {
    emit(event, visible) {
      assert.equal(event, 'update:visible')
      props.visible = visible
    },
  }))
  const open = async id => {
    Object.assign(props.listInfo, user(id))
    props.visible = true
    await flush()
  }
  return { vm, props, open, played }
}

for (const reopen of ['C', 'B']) {
  test('排序 B 关闭后重开 ' + reopen + '，旧结果不能调序或关闭新弹窗', async t => {
    const pending = Promise.withResolvers()
    const { vm, props, open } = setupListModal(t, 'ListSortModal', {
      async sortListMusicInfo(...args) {
        const result = await listWorker.sortListMusicInfo(...args)
        await pending.promise
        return result
      },
    })
    for (const id of ['B', 'C']) lists.musicsAdd(id, songs('z', 'a'), 'bottom')
    await open('B')
    vm.sortField.value = 'name'
    vm.sortType.value = 'up'
    const sorting = vm.handleSort()
    await flush()
    vm.closeModal()
    await nextTick()
    await open(reopen)
    pending.resolve()
    await sorting
    assert.deepEqual([read('B'), read('C'), props.visible], [['z', 'a'], ['z', 'a'], true])
    vm.sortField.value = 'name'
    vm.sortType.value = 'up'
    await vm.handleSort()
    assert.deepEqual(read(reopen), ['a', 'z'])
    assert.equal(props.visible, false)
  })
}

const duplicates = (a, b) => songs(a, b).map(item => ({ ...item, name: 'same' }))
test('查重 B 晚于 C 返回，删除 C 首行不能误删两歌单共有的非重复歌曲', async t => {
  const pending = Promise.withResolvers()
  const { vm, props, open } = setupListModal(t, 'DuplicateMusicModal', {
    async filterDuplicateMusic(list) {
      const result = await listWorker.filterDuplicateMusic(list)
      if (list.some(item => item.id === 'b')) await pending.promise
      return result
    },
  })
  lists.musicsAdd('B', duplicates('shared', 'b'), 'bottom')
  lists.musicsAdd('C', [song('shared'), ...duplicates('c1', 'c2')], 'bottom')
  await open('B')
  props.visible = false
  await nextTick()
  await open('C')
  assert.deepEqual(ids(vm.duplicateList.value), ['c1', 'c2'])
  pending.resolve()
  await flush()
  const shown = ids(vm.duplicateList.value)
  await vm.handleRemove(0, vm.duplicateList.value[0])
  assert.deepEqual({ shown, remaining: read('C') }, { shown: ['c1', 'c2'], remaining: ['shared', 'c2'] })
  assert.deepEqual(read('B'), ['shared', 'b'])
  assert.deepEqual(vm.duplicateList.value, [])
})

test('查重 B 的删除回执和旧行点击不能刷新、播放或删除 C 的歌曲', async t => {
  const pending = Promise.withResolvers()
  const reads = []
  const { vm, props, open, played } = setupListModal(t, 'DuplicateMusicModal', {}, {
    async getListMusics(id) {
      reads.push(id)
      return lists.getListMusics(id)
    },
    async removeListMusics({ listId, ids }) {
      await events.list_music_remove(listId, ids)
      await pending.promise
    },
  })
  lists.musicsAdd('B', duplicates('b1', 'b2'), 'bottom')
  lists.musicsAdd('C', duplicates('c1', 'c2'), 'bottom')
  await open('B')
  const oldRow = vm.duplicateList.value[0]
  const removing = vm.handleRemove(0, oldRow)
  props.visible = false
  await nextTick()
  await open('C')
  pending.resolve()
  await removing
  vm.handlePlay(0, oldRow)
  vm.handlePlay(0, vm.duplicateList.value[0])
  await vm.handleRemove(0, oldRow)
  assert.deepEqual(played, [['C', 'c1']])
  assert.deepEqual({ reads, remaining: read('C') }, { reads: ['B', 'C'], remaining: ['c1', 'c2'] })
  assert.deepEqual(read('B'), ['b2'])
})
