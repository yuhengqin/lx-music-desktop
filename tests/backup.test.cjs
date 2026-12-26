const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const Database = require('better-sqlite3')
const { saveLxConfigFile, readLxConfigFile } = require('@common/utils/nodejs')
const { exportPlayListToCSV, exportPlayListToText } = require('@renderer/worker/main/list')
const { toOldMusicInfo } = require('@common/utils/tools')

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-backup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const track = id => ({ name: id, id, source: 'kw', singer: 'singer', interval: null, meta: { songId: id, albumName: '', qualitys: [], _qualitys: {} } })
const list = (id, name = id) => ({ id, name, list: [track(id)], locationUpdateTime: null })

test('备份等待替换结束，压缩和历史双重序列化文件均可读取', async t => {
  const dir = directory(t)
  const file = path.join(dir, 'data.lxmc')
  const data = { type: 'playList_v2', data: [list('a')] }
  const rename = fs.promises.rename.bind(fs.promises)
  let replaced = false
  t.mock.method(fs.promises, 'rename', async(...args) => {
    await new Promise(resolve => setImmediate(resolve))
    await rename(...args)
    replaced = true
  })
  await saveLxConfigFile(file.slice(0, -5), data)
  assert.equal(replaced, true)
  assert.deepEqual(await readLxConfigFile(file), data)
  fs.writeFileSync(file + '.json', JSON.stringify(JSON.stringify(data)))
  assert.deepEqual(await readLxConfigFile(file + '.json'), data)
})

test('写入和替换失败能被调用端捕获，保留已有备份并清理临时文件', async t => {
  const dir = directory(t)
  const file = path.join(dir, 'data.lxmc')
  fs.writeFileSync(file, 'previous')
  for (const operation of ['writeFile', 'rename']) {
    const spy = t.mock.method(fs.promises, operation, async() => { throw new Error('disk error') })
    await assert.rejects(saveLxConfigFile(file, {}), /disk error/)
    spy.mock.restore()
    assert.equal(fs.readFileSync(file, 'utf8'), 'previous')
    assert.deepEqual(fs.readdirSync(dir), ['data.lxmc'])
  }
})

test('分文件 TXT、CSV 导出在清洗同名或已有文件时保留所有版本', async t => {
  const dir = directory(t)
  for (const [ext, write] of [['txt', exportPlayListToText], ['csv', exportPlayListToCSV]]) {
    const target = path.join(dir, 'lx_list_AB.' + ext)
    fs.writeFileSync(target, 'previous')
    await write(dir, [list('first', 'A/B'), list('second', 'AB')], false, 'head\n')
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous')
    const rows = fs.readdirSync(dir).filter(file => file.endsWith('.' + ext)).map(file => fs.readFileSync(path.join(dir, file), 'utf8'))
    assert.equal(rows.length, 3)
    for (const value of ['first', 'second']) assert.ok(rows.some(row => row.includes(value)))
  }
})

test('CSV 的逗号、单独引号与换行都应正确转义，空列表不产生空行', async t => {
  const file = path.join(directory(t), 'rows.csv')
  const row = list('a')
  Object.assign(row.list[0], { name: 'a"b', singer: 'x\ny', meta: { albumName: 'c,d' } })
  await exportPlayListToCSV(file, [{ ...row, list: [] }, row], true, 'head\n')
  assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFFhead\n"a""b","x\ny","c,d"')
})

const { parseBackup } = require('@common/utils/backup')
const settings = { 'player.volume': 0.5, 'common.isAgreePact': true }
test('全量导入在任何写入前拒绝损坏歌曲、重复列表、错误设置及缺失数据', () => {
  const file = { type: 'allData_v2', playList: [list('a'), list('b')], setting: settings }
  for (const damage of [
    data => { data.playList[1].list[0].name = '' },
    data => { delete data.playList[1].list[0].meta._qualitys },
    data => { data.playList[1].id = 'a' },
    data => { data.playList[1].id = 'temp' },
    data => { data.playList[1].list = null },
    data => { data.playList[0].sourceSyncState = {} },
    data => { data.setting = { 'player.volume': 'loud' } },
    data => { delete data.setting },
    data => { data.setting = {} },
  ]) {
    const input = structuredClone(file)
    damage(input)
    assert.throws(() => parseBackup(input, 'all'), /Invalid backup/)
  }
  assert.equal(parseBackup(file, 'lists'), null)
  assert.equal(parseBackup(file, 'all').settings['common.isAgreePact'], false)
  assert.equal(parseBackup({ type: 'setting_v2', data: require('@common/defaultSetting').default }, 'settings').settings['player.volume'], 1)
})

test('旧版默认列表、全量、单歌单和数字 ID 正确迁移，合法空歌单保留', () => {
  const legacy = { id: 42, name: 'old', list: [toOldMusicInfo(track('a'))] }
  const oldSettings = { version: '1.8.0', player: { volume: 0.5 } }
  const original = parseBackup({ type: 'allData', defaultList: legacy, setting: oldSettings }, 'all')
  assert.equal(original.lists[0].id, 'default')
  assert.equal(original.settings['player.volume'], 0.5)
  for (const [type, kind, data] of [['defautlList', 'lists', legacy], ['playList', 'lists', [legacy]], ['playListPart', 'part', legacy]]) {
    const [item] = parseBackup({ type, data }, kind).lists
    assert.equal(item.list[0].id, 'kw_a')
    assert.equal(item.id, type === 'defautlList' ? 'default' : '42')
  }
  const modern = { type: 'playListPart_v2', data: { ...list('empty'), list: [] } }
  assert.deepEqual(parseBackup(modern, 'part').lists[0].list, [])
  assert.equal(parseBackup({ type: 'setting', data: oldSettings }, 'settings').settings['player.volume'], 0.5)
})

function library(t) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  for (const schema of require('@main/worker/dbService/tables').default.values()) db.exec(schema)
  require.cache[require.resolve('@main/worker/dbService/db')] = { exports: { getDB: () => db }, loaded: true }
  delete require.cache[require.resolve('@main/worker/dbService/modules/list')]
  delete require.cache[require.resolve('@main/worker/dbService/modules/list/dbHelper')]
  delete require.cache[require.resolve('@main/worker/dbService/modules/list/statements')]
  const service = require('@main/worker/dbService/modules/list')
  const event = new (require('@main/event/ListEvent').Event)()
  global.lx = { worker: { dbService: service } }
  service.listDataOverwrite({ defaultList: [track('initial')], loveList: [], userList: [list('existing'), list('unrelated')] })
  return { db, service, event }
}

test('多个歌单中途插入失败时回滚数据库、来源信息和缓存，不广播部分导入', async t => {
  const { db, service, event } = library(t)
  const before = structuredClone(service.getListDataForSync(true))
  const calls = []
  event.on('list_data_overwrite', data => calls.push(data))
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON my_list_music_info WHEN NEW.id = 'broken' BEGIN SELECT RAISE(ABORT, 'disk full'); END;")
  const input = { type: 'playList_v2', data: [list('default'), { ...list('existing'), list: [track('new')] }, list('broken')] }
  const { lists } = parseBackup(input, 'lists')
  await assert.rejects(event.list_backup_import({ lists }), /disk full/)
  assert.deepEqual(service.getListDataForSync(true), before)
  assert.deepEqual(calls, [])
  assert.equal(db.prepare("SELECT id FROM my_list_music_info WHERE listId = 'default'").get().id, 'initial')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM my_list').get().n, 2)
  db.exec('DROP TRIGGER broken')
  await event.list_backup_import({ lists })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].userList.map(l => l.id), ['existing', 'unrelated', 'broken'])
  assert.equal(calls[0].userList[0].list[0].id, 'new')
  assert.equal(calls[0].userList[1].list[0].id, 'unrelated')
})

test('单歌单确认目标变化时拒绝覆盖，另存时位置和旧来源信息正确', async t => {
  const { service, event } = library(t)
  const lists = [{ ...list('existing'), name: 'imported', source: 'kw', sourceListId: 'remote', list: [track('new')] }]
  const changes = []
  event.on('list_update', () => changes.push('update'))
  event.on('list_create', () => changes.push('add'))
  event.on('list_music_overwrite', () => changes.push('overwrite'))
  await assert.rejects(event.list_backup_import({ lists, part: { position: 0, expectedName: 'other' } }), /list changed/)
  assert.deepEqual(changes, [])
  await event.list_backup_import({ lists, part: { position: 0, expectedName: 'existing' } })
  assert.equal(service.getAllUserList()[0].name, 'existing')
  assert.equal(service.getSourceListSyncState('existing').hasRemoteSnapshot, false)
  assert.deepEqual(service.getSourceListSyncState('existing').appliedIds, ['new'])
  await event.list_backup_import({ lists: [list('copy')], part: { position: 1, expectedName: null } })
  assert.deepEqual(service.getAllUserList().map(l => l.id), ['existing', 'copy', 'unrelated'])
  assert.deepEqual(changes, ['update', 'overwrite', 'add', 'overwrite'])
})

test('设置界面等候保存，损坏的整份备份不写入，设置写盘异常单独告知', async t => {
  const ts = require('typescript')
  const { readFileSync } = require('node:fs')
  const messages = []
  const writes = []
  const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  const dialog = Object.assign(async message => { messages.push(message) }, { confirm: async() => true })
  stub('@renderer/plugins/Dialog', { dialog })
  stub('@renderer/plugins/i18n', { useI18n: () => key => key })
  stub('@renderer/store/list/state', { defaultList: { id: 'default' }, loveList: { id: 'love' }, userLists: [] })
  stub('@renderer/store/setting', { appSetting: settings })
  stub('@renderer/utils/ipc', {
    showSelectDialog: async() => ({ filePaths: ['test'] }),
    openSaveDir: async() => ({ filePath: 'test' }),
    updateSetting: async() => { writes.push('settings'); throw new Error('disk') },
  })
  stub('@common/rendererIpc', { rendererInvoke: async(name, params) => {
    if (params) writes.push('lists')
    return { defaultList: [], loveList: [], userList: [] }
  } })
  const pending = Promise.withResolvers()
  let data = { type: 'allData_v2', playList: [list('a')] }
  global.window = { lx: { worker: { main: {
    saveLxConfigFile: async() => pending.promise,
    readLxConfigFile: async() => data,
  } } } }
  t.mock.method(console, 'warn', () => {})
  const script = readFileSync(path.join(__dirname, '../src/renderer/views/Setting/components/SettingBackup.vue'), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0]
  const output = ts.transpileModule(script + '\nexport { handleImportAllData, handleExportAllData }', {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const ui = {}
  new Function('exports', 'require', output)(ui, require)
  await ui.handleImportAllData()
  assert.deepEqual(writes, [])
  assert.deepEqual(messages, ['backup_import_failed'])
  let finished = false
  const saving = ui.handleExportAllData().then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  pending.reject(new Error('disk'))
  await saving
  assert.equal(messages.at(-1), 'backup_export_failed')
  data = { ...data, setting: settings }
  await ui.handleImportAllData()
  assert.deepEqual(writes, ['lists', 'settings'])
  assert.equal(messages.at(-1), 'backup_settings_failed')
})

test('保留历史百度来源、未知时长和无标题的本地文件', () => {
  const items = [{ ...track('kw_1'), interval: 0 }, { ...track('bd_2'), source: 'bd' }]
  const old = parseBackup({ type: 'defautlList', data: { list: items.map(toOldMusicInfo) } }, 'lists')
  assert.equal(old.lists[0].list[0].interval, null)
  assert.equal(old.lists[0].list[1].source, 'bd')
  items.push({ id: 'path', name: ' ', source: 'local', meta: { songId: 'path', filePath: 'D:\\test\\曲目.flac' } })
  const modern = parseBackup({ type: 'playListPart_v2', data: { ...list('a'), list: items } }, 'part')
  assert.equal(modern.lists[0].list[0].interval, null)
  assert.equal(modern.lists[0].list[1].source, 'bd')
  assert.equal(modern.lists[0].list[2].name, '曲目')
})
