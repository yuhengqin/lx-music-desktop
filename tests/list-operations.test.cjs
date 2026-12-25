const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const { LIST_IDS } = require('@common/constants')
const { Event } = require('@main/event/ListEvent')
const { registerListActionEvent, handleRemoteListAction } = require('@main/modules/sync/listEvent')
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
  test('移动前检查 SQLite 中的目标列表，保留原曲及来源快照 ' + location, async () => {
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
  test('换源写入失败时歌曲、顺序、来源意图及通知全部回滚 ' + table, async () => {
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

test('换源保留顺序并按最新列表校验原曲和重复项，通知兼容已有同步操作', async () => {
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

test('末尾换源移除前方重复项后，本地与增量同步的来源意图相同', async () => {
  const before = structuredClone(lists.getListDataForSync(true))
  const actions = []
  registerListActionEvent(action => actions.push(structuredClone(action)))
  await replace('c', 'a', true)
  const after = structuredClone(lists.getSourceListData(source.id))
  assert.deepEqual(ids(after.musicInfos), ['b', 'a'])
  lists.listDataOverwrite(before)
  for (const action of actions) await handleRemoteListAction(action)
  assert.deepEqual(lists.getSourceListData(source.id), after)
})

test('迟到的排序结果不能恢复后删的歌曲或覆盖后续加歌及改名', async () => {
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
    lists.musicsAdd(id, musics, 'top')
  },
})
const { addLocalFile } = require('@renderer/views/List/MyList/actions')
const useMenu = require('@renderer/views/List/MyList/useMenu').default

for (const count of [201, 10000]) {
  test('顶部导入 ' + count + ' 首保持选择顺序，只提交一次', async () => {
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

test('读取本地文件失败能释放导入状态且不会部分提交', async () => {
  calls.length = status.length = 0
  paths = ['file']
  window.lx.worker.main.createLocalMusicInfos = async() => { throw new Error('read failed') }
  await assert.rejects(addLocalFile(user('target')), /read failed/)
  assert.deepEqual(calls, [])
  assert.deepEqual(status, [['target', true], ['target', false]])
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

test('调整位置弹窗跟随打开时的歌单和选曲，跳转或同步删除后提交无效', () => {
  const { compileScript, parse } = require('vue/compiler-sfc')
  const { ref, reactive } = require('vue')
  const ts = require('typescript')
  const filename = require.resolve('@renderer/views/List/MusicList/index.vue')
  const { descriptor } = parse(require('node:fs').readFileSync(filename, 'utf8'), { filename })
  const { outputText } = ts.transpileModule(compileScript(descriptor, { id: 'list' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const list = ref(songs('a', 'b', 'c'))
  const changes = []
  const imports = {
    vue: require('vue'),
    '@common/utils/vueTools': require('vue'),
    '@renderer/store/list/action': { updateListMusicsPosition: data => changes.push(data) },
    '@renderer/plugins/i18n': { useI18n: () => key => key },
    './useListInfo': { default: () => ({ list }) },
    './useSearch': { default: () => ({}) },
    './useMusicToggle': { default: () => ({}) },
    './useListScroll': { default: () => ({}) },
  }
  const exports = {}
  new Function('exports', 'require', outputText)(exports, id => imports[id] ?? {})
  const props = reactive({ listId: 'A' })
  const vm = exports.default.setup(props, { expose() {} })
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
