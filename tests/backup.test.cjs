const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { compileFunction } = require('node:vm')
const Database = require('better-sqlite3')
const { saveLxConfigFile, readLxConfigFile } = require('@common/utils/nodejs')
const { exportPlayListToCSV, exportPlayListToText } = require('@renderer/worker/main/list')
const { toOldMusicInfo } = require('@common/utils/tools')
const { registerListActionEvent, getListSyncActionsForPeer, sendListSyncAction, handleRemoteListAction } = require('@main/modules/sync/listEvent')
const { registerRendererEvents } = require('@main/modules/commonRenderers/list/winRendererEvent')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')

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
  fs.writeFileSync(file, 'previous')
  const rename = fs.promises.rename.bind(fs.promises)
  let replaced = false
  t.mock.method(fs.promises, 'rename', async(...args) => {
    await new Promise(resolve => setImmediate(resolve))
    await rename(...args)
    replaced = true
  })
  await saveLxConfigFile(file, data)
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
  global.lx = { worker: { dbService: service }, event_list: event }
  t.after(() => { delete global.lx })
  service.listDataOverwrite({ defaultList: [track('initial')], loveList: [], userList: [list('existing'), list('unrelated')] })
  const actions = []
  registerListActionEvent(action => { actions.push(structuredClone(action)) })
  return { db, service, event, actions, app: global.lx }
}

async function onDevice(device, run) {
  const previous = global.lx
  global.lx = device.app
  try {
    return await run()
  } finally { global.lx = previous }
}

async function replay(actions, sourceListSync = true, socket = {
  listBackupSync: true,
  remoteQueueList: { async onListSyncAction(action) { await handleRemoteListAction(JSON.parse(JSON.stringify(action))) } },
}) {
  for (const action of actions) {
    for (const item of getListSyncActionsForPeer(action, sourceListSync)) await sendListSyncAction(socket, item)
  }
}

function notifications() {
  const events = []
  registerRendererEvents((name, data) => events.push([name, data.listId ?? data.listInfos?.[0].id]))
  return events
}

for (const sourceListSync of [true, false]) {
  const mode = sourceListSync ? '开启来源同步时' : '关闭来源同步时'
  for (const id of ['existing', 'new']) {
    const missing = id === 'existing'
    test(mode + '批量导入普通歌单，' + (missing ? '对端缺单时按本机当前信息补建' : '对端已有时保留改名和位置'), async t => {
      const local = library(t)
      local.service.updateUserLists([{ id: 'existing', name: '本机改名', locationUpdateTime: 123 }])
      const localEvents = notifications()
      const { lists } = parseBackup({ type: 'playList_v2', data: [{ ...list(id, '备份旧名'), list: [track('restored')] }] }, 'lists')
      await local.event.list_backup_import({ lists })
      const created = [PLAYER_EVENT_NAME.list_add, id]
      const overwritten = [PLAYER_EVENT_NAME.list_music_overwrite, id]
      assert.deepEqual(localEvents, missing ? [overwritten] : [created, overwritten])

      const peer = library(t)
      const renamed = { ...list('new', '对端改名'), locationUpdateTime: 456 }
      const other = { ...list('peer-only'), source: 'kw', sourceListId: '321' }
      peer.service.listDataOverwrite({
        defaultList: [track('peer-default')],
        loveList: [track('favorite')],
        userList: missing ? [list('unrelated'), other] : [renamed, list('unrelated'), other],
      })
      const peerEvents = notifications()
      await replay(local.actions, sourceListSync)
      assert.deepEqual(peer.db.prepare(`
        SELECT m.id, m.listId FROM my_list_music_info m LEFT JOIN my_list l ON l.id = m.listId
        WHERE m.listId = ? AND l.id IS NULL
      `).all(id), [])
      const { userList, defaultList, loveList } = peer.service.getListDataForSync(true)
      assert.deepEqual(userList.map(item => item.id), [id, 'unrelated', 'peer-only'])
      assert.equal(userList[0].name, missing ? '本机改名' : '对端改名')
      assert.equal(userList[0].locationUpdateTime, missing ? 123 : 456)
      assert.deepEqual(userList[0].list, [track('restored')])
      assert.deepEqual(userList[1].list, [track('unrelated')])
      assert.deepEqual(userList[2], other)
      assert.deepEqual(defaultList, [track('peer-default')])
      assert.deepEqual(loveList, [track('favorite')])
      assert.deepEqual(peerEvents, missing ? [created, overwritten] : [overwritten])
      assert.deepEqual(peer.actions, [])

      // 重发前对端又改名。回放只能覆盖歌曲，不能重复创建、改名或移动。
      peer.service.updateUserLists([{ id, name: '稍后改名', locationUpdateTime: 789 }])
      peerEvents.length = 0
      await replay(local.actions, sourceListSync)
      assert.deepEqual(peerEvents, [overwritten])
      delete require.cache[require.resolve('@main/worker/dbService/modules/list')]
      const reopened = require('@main/worker/dbService/modules/list')
      const [target] = reopened.getListDataForSync(true).userList
      assert.equal(target.name, '稍后改名')
      assert.equal(target.locationUpdateTime, 789)
      assert.deepEqual(target.list, [track('restored')])
    })
  }
}

test('对端补建歌单与歌曲一起提交，写入失败不留空单、不发通知，可重放', async t => {
  const local = library(t)
  await local.event.list_backup_import({ lists: [list('new')] })
  const peer = library(t)
  const events = notifications()
  const before = structuredClone(peer.service.getListDataForSync(true))
  peer.db.exec("CREATE TRIGGER broken BEFORE INSERT ON my_list_music_info BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  await assert.rejects(replay(local.actions), /disk full/)
  assert.deepEqual(peer.service.getListDataForSync(true), before)
  assert.deepEqual(events, [])
  assert.equal(peer.db.prepare("SELECT COUNT(*) FROM my_list WHERE id='new'").pluck().get(), 0)
  peer.db.exec('DROP TRIGGER broken')
  await replay(local.actions)
  assert.deepEqual(peer.service.getListDataForSync(true), local.service.getListDataForSync(true))
})

test('备份顺序与现有顺序不同时，对端补建多个缺失歌单后顺序一致', async t => {
  const local = library(t)
  local.service.listDataOverwrite({ defaultList: [], loveList: [], userList: [list('a'), list('b'), list('c')] })
  await local.event.list_backup_import({ lists: [list('b'), list('a')] })
  const peer = library(t)
  peer.service.listDataOverwrite({ defaultList: [], loveList: [], userList: [list('c')] })
  await replay(local.actions)
  assert.deepEqual(peer.service.getAllUserList().map(item => item.id), ['a', 'b', 'c'])
  assert.deepEqual(peer.service.getListDataForSync(true), local.service.getListDataForSync(true))
})

test('缺少建单信息的旧覆盖不能写出孤立歌曲，内置列表不受影响', async t => {
  const peer = library(t)
  const events = notifications()
  const overwrite = listId => handleRemoteListAction({ action: 'list_music_overwrite', data: { listId, musicInfos: [track('restored')] } })
  await assert.rejects(overwrite('absent'), /list no longer exists/)
  assert.deepEqual(peer.service.getListMusics('absent'), [])
  assert.deepEqual(events, [])
  await overwrite('love')
  assert.deepEqual(peer.service.getListMusics('love'), [track('restored')])
})

test('批量恢复拒绝与目标不符、位置无效或未说明是否新建的建单信息', async t => {
  const local = library(t)
  await local.event.list_backup_import({ lists: [list('new')] })
  const peer = library(t)
  const before = structuredClone(peer.service.getListDataForSync(true))
  const events = notifications()
  for (const damage of [
    target => { target.info.id = 'other' },
    target => { target.position = -1 },
    target => { delete target.created },
  ]) {
    const action = structuredClone(local.actions[0])
    damage(action.data.backupList)
    await assert.rejects(replay([action]), /Invalid backup playlist/)
    assert.deepEqual(peer.service.getListDataForSync(true), before)
    assert.deepEqual(events, [])
  }
})

// 两个旧版都只执行创建和覆盖，不识别覆盖消息上新增的建单信息。只有客户端公开读歌单接口。
function legacySocket(t, peer, client, sourceListSync) {
  const { createMsg2call } = require('message2call')
  const receiver = createMsg2call({
    sendMessage: data => sender.message(JSON.parse(JSON.stringify(data))),
    funcsObj: {
      ...(client ? { list_sync_get_list_data: () => peer.service.getListDataForSync(sourceListSync) } : {}),
      async onListSyncAction({ action, data }) {
        if (action === 'list_create') return onDevice(peer, () => peer.event.list_create(data.position, data.listInfos, true))
        if (action === 'list_music_overwrite') return onDevice(peer, () => peer.event.list_music_overwrite(data.listId, data.musicInfos, true))
        throw new Error('旧版不应收到 ' + action)
      },
    },
  })
  const sender = createMsg2call({ sendMessage: data => receiver.message(JSON.parse(JSON.stringify(data))) })
  t.after(() => { sender.destroy(); receiver.destroy() })
  return {
    ...(client ? { feature: { list: { sourceListSync } } } : { sourceListSync, listBackupSync: false }),
    remoteQueueList: sender.createQueueRemote('list'),
  }
}

for (const client of [true, false]) {
  for (const sourceListSync of [false, true]) {
    test('批量导入兼容' + (sourceListSync ? '有来源同步的' : '') + (client ? '旧客户端' : '旧服务端') + '，同批缺单与已有 ID 都可恢复', async t => {
      const local = library(t)
      await local.event.list_backup_import({
        lists: [
          { ...list('new'), list: [track('restored')] },
          { ...list('existing'), list: [track('other')] },
          { ...list('empty'), list: [] },
        ],
      })
      const peer = library(t)
      peer.service.listDataOverwrite({
        defaultList: [],
        loveList: [track('favorite')],
        userList: [{ ...list('new', '对端改名'), locationUpdateTime: 456 }, list('unrelated')],
      })
      const socket = legacySocket(t, peer, client, sourceListSync)
      const events = notifications()
      const actions = local.actions.flatMap(action => getListSyncActionsForPeer(action, sourceListSync))
      await onDevice(local, () => Promise.all(actions.map(action => sendListSyncAction(socket, action))))
      const { userList, loveList } = peer.service.getListDataForSync(true)
      assert.deepEqual(userList.map(item => [item.id, item.name, item.locationUpdateTime, item.list.map(song => song.id)]), [
        ['existing', 'existing', null, ['other']],
        ['new', '对端改名', 456, ['restored']],
        ['unrelated', 'unrelated', null, ['unrelated']],
        ['empty', 'empty', null, []],
      ])
      assert.deepEqual(loveList, [track('favorite')])
      if (client) assert.equal(local.service.getAllUserList().find(item => item.id === 'new').name, '对端改名')
      assert.deepEqual(events, [
        [PLAYER_EVENT_NAME.list_add, 'existing'], [PLAYER_EVENT_NAME.list_music_overwrite, 'existing'],
        [PLAYER_EVENT_NAME.list_music_overwrite, 'new'],
        [PLAYER_EVENT_NAME.list_add, 'empty'], [PLAYER_EVENT_NAME.list_music_overwrite, 'empty'],
      ])
    })
  }
}

test('旧服务端向新客户端转发补建和恢复，已有同 ID 的客户端不重复插入', async t => {
  const local = library(t)
  await local.event.list_backup_import({ lists: [list('existing')] })
  const forwarded = []
  const oldServer = {
    listBackupSync: false,
    remoteQueueList: { async onListSyncAction(action) { forwarded.push(JSON.parse(JSON.stringify(action))) } },
  }
  await replay(local.actions, false, oldServer)
  const peer = library(t)
  peer.service.updateUserLists([{ id: 'existing', name: '保留改名', locationUpdateTime: null }])
  peer.service.musicsClear(['existing'])
  const events = notifications()
  for (const action of forwarded) await handleRemoteListAction(action, true)
  assert.equal(peer.service.getAllUserList()[0].name, '保留改名')
  assert.deepEqual(peer.service.getListMusics('existing'), [track('existing')])
  assert.deepEqual(events, [[PLAYER_EVENT_NAME.list_music_overwrite, 'existing']])
})

test('旧服务端无法补建时停止回放，不把其他数据库错误当作目标已存在', async t => {
  const local = library(t)
  await local.event.list_backup_import({ lists: [list('existing')] })
  const peer = library(t)
  peer.service.removeUserLists(['existing'])
  peer.db.exec("CREATE TRIGGER broken BEFORE INSERT ON my_list BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  await assert.rejects(replay(local.actions, false, legacySocket(t, peer, false, false)), /disk full/)
  assert.deepEqual(peer.service.getListMusics('existing'), [])
})

const userSpace = {}
function createListManage(t) {
  const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  stub('@main/modules/winMain', {})
  stub('@main/modules/sync/log', { info() {}, warn() {}, error() {} })
  const { getUserConfig } = require('@main/modules/sync/server/user/data')
  const { ListManage } = require('@main/modules/sync/server/modules/list/manage')
  userSpace.listManage = new ListManage({ userDir: directory(t), userName: 'test' })
  stub('@main/modules/sync/server/user', { getUserSpace: () => userSpace, getUserConfig })
  return userSpace.listManage
}

async function checkBatchImport(t, alreadySynced) {
  const listManage = createListManage(t)
  const server = require('@main/modules/sync/server/modules/list/sync/localEvent')
  const { toMD5 } = require('@common/utils/nodejs')
  const local = library(t)
  const peer = library(t)
  global.lx = local.app
  global.lx.appSetting = { 'sync.server.maxSsnapshotNum': 2 }
  const lists = Array.from({ length: 40 }, (_, i) => ({
    ...list('list-' + i),
    list: Array.from({ length: 125 }, (_, j) => {
      const { id, name, singer, ...rest } = track(i + '-' + j)
      return { id, name, singer, ...rest } // 与 SQLite 回读的字段顺序一致。
    }),
  }))
  const backup = [{ ...list('default'), list: [] }, { ...list('love'), list: [] }, ...lists]
  if (alreadySynced) peer.service.listDataOverwrite({
    defaultList: [], loveList: [], userList: [list('existing'), list('unrelated'), ...structuredClone(lists)],
  })
  const received = []
  const done = Promise.withResolvers()
  const socket = {
    feature: { list: { sourceListSync: true, listBackupSync: true } },
    keyInfo: { clientId: 'peer' }, moduleReadys: { list: true },
    close(code) { done.reject(new Error('意外断开 ' + code)) },
    remoteQueueList: {
      async onListSyncAction(action) {
        received.push(action.data.listId)
        const resolved = await onDevice(peer, () => handleRemoteListAction(structuredClone(action), true))
        return resolved.data.backupList
      },
      async list_sync_get_md5() { return toMD5(JSON.stringify(peer.service.getListDataForSync(true))) },
    },
  }
  const snapshots = t.mock.method(listManage, 'createSnapshotWithData')
  const reads = t.mock.method(local.service, 'getListDataForSync')
  const peerReads = t.mock.method(peer.service, 'getListDataForSync')
  const confirm = listManage.confirmDeviceSnapshot
  const confirmations = t.mock.method(listManage, 'confirmDeviceSnapshot', async(...args) => {
    const ok = await confirm(...args)
    if (ok) done.resolve()
    return ok
  })
  server.registerEvent({ clients: [socket] })
  try {
    await local.event.list_backup_import({ lists: backup })
    await done.promise
  } finally { server.unregisterEvent() }
  assert.deepEqual(received, backup.map(item => item.id))
  // 确认共同基线前还要复读一次本机，防止发送期间发生并发编辑。
  assert.deepEqual({
    snapshots: snapshots.mock.callCount(), serverReads: reads.mock.callCount(),
    confirmations: confirmations.mock.callCount(), peerReads: peerReads.mock.callCount(),
  }, { snapshots: 2, serverReads: 2, confirmations: 1, peerReads: 1 })
  assert.deepEqual(peer.service.getListDataForSync(true), local.service.getListDataForSync(true))
}

test('对端缺单时一次导入 40 个歌单和两个内置列表只建立一份发送快照、确认一次', t => checkBatchImport(t, false))
test('对端已有相同内容时一次导入 40 个歌单和两个内置列表只建立一份发送快照、确认一次', t => checkBatchImport(t, true))

test('批量导入中途对端写入失败时断开连接，不再发送后续歌单或确认部分结果', async t => {
  const listManage = createListManage(t)
  const server = require('@main/modules/sync/server/modules/list/sync/localEvent')
  const local = library(t)
  global.lx.appSetting = { 'sync.server.maxSsnapshotNum': 2 }
  const closed = Promise.withResolvers()
  const received = []
  const socket = {
    feature: { list: { sourceListSync: true, listBackupSync: true } },
    moduleReadys: { list: true }, close: closed.resolve,
    remoteQueueList: { async onListSyncAction({ data }) {
      received.push(data.listId)
      if (data.listId === 'b') throw new Error('disk full')
    } },
  }
  const confirm = t.mock.method(listManage, 'confirmDeviceSnapshot', async() => true)
  t.mock.method(console, 'log', () => {})
  server.registerEvent({ clients: [socket] })
  try {
    await local.event.list_backup_import({ lists: [list('a'), list('b'), list('c')] })
    assert.equal(await closed.promise, 4100)
    assert.deepEqual(received, ['a', 'b'])
    assert.equal(confirm.mock.callCount(), 0)
  } finally { server.unregisterEvent() }
})

test('新端协商批量恢复能力，补建后能确认共同快照，重连保留对端改名、收藏和删除', async t => {
  const { toMD5 } = require('@common/utils/nodejs')
  const digest = data => toMD5(JSON.stringify(data))
  const listManage = createListManage(t)
  const { featureVersion } = require('@main/modules/sync/server/modules')
  const { getEnabledFeatures } = require('@main/modules/sync/client/sync/handler').default
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const { sync } = require('@main/modules/sync/server/modules/list/sync/sync')
  const clientSocket = { moduleReadys: { list: true } }
  await getEnabledFeatures(clientSocket, 'desktop-app', { list: 1, sourceListSync: 1 })
  assert.equal(clientSocket.listBackupSync, false)
  const feature = await getEnabledFeatures(clientSocket, 'desktop-app', featureVersion)
  assert.equal(clientSocket.listBackupSync, true)
  assert.equal(feature.list.listBackupSync, true)

  const local = library(t)
  global.lx.appSetting = { 'sync.server.maxSsnapshotNum': 2, 'list.addMusicLocationType': 'bottom' }
  // 两端均从 SQLite 读回已有歌单，保证给定的共同快照中空来源的表示一致。
  local.service.updateUserLists([{ id: 'existing', name: '本机改名', locationUpdateTime: 123 }])
  await listManage.updateDeviceSnapshotKey('peer', await listManage.createSnapshot())
  await local.event.list_backup_import({ lists: [{ ...list('existing'), list: [track('restored'), track('deleted')] }] })
  const peer = library(t)
  global.lx = local.app
  peer.service.removeUserLists(['existing'])
  const socket = {
    feature,
    moduleReadys: { list: true },
    keyInfo: { clientId: 'peer' },
    userInfo: { name: 'test' },
    onClose() {},
    broadcast() {},
    close() { assert.fail('重连失败') },
    remoteQueueList: {
      async onListSyncAction(action) {
        return onDevice(peer, () => client.onListSyncAction(clientSocket, JSON.parse(JSON.stringify(action))))
      },
      async list_sync_backup_reply(sent, reply) {
        return onDevice(peer, () => client.list_sync_backup_reply(clientSocket, sent, reply))
      },
      async list_sync_get_md5() { return digest(peer.service.getListDataForSync(true)) },
      async list_sync_get_list_data() { return structuredClone(peer.service.getListDataForSync(true)) },
      async list_sync_set_list_data(data, expected) { peer.service.listDataOverwrite(structuredClone(data), expected) },
      async list_sync_finished() {},
    },
  }
  await replay(local.actions, true, socket)
  assert.deepEqual(peer.service.getListDataForSync(true), local.service.getListDataForSync(true))
  const key = await listManage.createSnapshot()
  assert.equal(await listManage.confirmDeviceSnapshot(socket, key), true)
  assert.equal(await listManage.getDeviceCurrentSnapshotKey('peer'), key)
  peer.service.updateUserLists([{ id: 'existing', name: '重连前改名', locationUpdateTime: null }])
  peer.service.musicsAdd('love', [track('favorite')], 'bottom')
  peer.service.musicsRemove('existing', ['deleted'])
  socket.moduleReadys.list = false
  await sync(socket)
  assert.equal(socket.moduleReadys.list, true)
  const merged = local.service.getListDataForSync(true)
  assert.deepEqual(merged, peer.service.getListDataForSync(true))
  assert.equal(merged.userList[0].name, '重连前改名')
  assert.deepEqual(merged.userList[0].list, [track('restored')])
  assert.deepEqual(merged.loveList, [track('favorite')])

  async function expectConfirmation(run) {
    const confirmed = Promise.withResolvers()
    const confirm = listManage.confirmDeviceSnapshot
    const confirmation = t.mock.method(listManage, 'confirmDeviceSnapshot', async(...args) => {
      const result = await confirm(...args)
      confirmed.resolve(result)
      return result
    })
    try {
      await run()
      assert.equal(await confirmed.promise, true, '需要用采纳对端名称和位置后的实际快照确认')
    } finally { confirmation.mock.restore() }
  }

  // 反方向，本机从备份新建时，对端已有同 ID 的歌单。共同快照尚无此 ID。
  peer.service.createUserLists(0, [{ id: 'new', name: '对端新名', locationUpdateTime: 456 }])
  peer.app.appSetting = local.app.appSetting
  const server = require('@main/modules/sync/server/modules/list/sync/localEvent')
  const send = socket.remoteQueueList.onListSyncAction
  const received = []
  const spy = t.mock.method(socket.remoteQueueList, 'onListSyncAction', async action => {
    received.push([action.action, action.data.listId, local.service.getAllUserList()[0].name, action.sourceOrders?.[0].ids])
    return send(action)
  })
  server.registerEvent({ clients: [socket] })
  try {
    await expectConfirmation(() => local.event.list_backup_import({ lists: [
      { ...list('new', '备份旧名'), locationUpdateTime: 900 },
      { ...list('source'), source: 'kw', sourceListId: '123' },
      list('next'),
    ] }))
  } finally {
    server.unregisterEvent()
    spy.mock.restore()
  }
  assert.deepEqual(received, [
    ['list_music_overwrite', 'new', '重连前改名', undefined],
    ['list_create', undefined, '对端新名', undefined],
    ['list_music_overwrite', 'source', '对端新名', ['source']],
    ['list_music_overwrite', 'next', '对端新名', undefined],
  ])
  assert.equal(peer.service.getAllUserList()[0].name, '对端新名')
  peer.service.musicsRemove('new', ['new'])
  socket.moduleReadys.list = false
  await sync(socket)
  assert.equal(peer.service.getAllUserList()[0].name, '对端新名')
  assert.equal(peer.service.getAllUserList()[0].locationUpdateTime, 456)
  assert.deepEqual(peer.service.getListMusics('new'), [])
  assert.deepEqual(peer.service.getListDataForSync(true), local.service.getListDataForSync(true))

  // 同一条回执迟到时，不能覆盖本机已经提交的新改名。
  local.service.updateUserLists([{ id: 'new', name: '本机稍后改名', locationUpdateTime: 456 }])
  await replay(local.actions.filter(action => action.data.listId === 'new'), true, socket)
  assert.equal(local.service.getAllUserList()[0].name, '本机稍后改名')

  // 从客户端发起时，服务端也要等客户端采纳现有歌单信息之后再核对共同快照。
  peer.service.listDataOverwrite(structuredClone(local.service.getListDataForSync(true)))
  local.service.createUserLists(0, [{ id: 'server', name: '服务端新名', locationUpdateTime: 123 }])
  const handler = require('@main/modules/sync/server/modules/list/sync/handler').default
  listManage.getListData = async() => local.service.getListDataForSync(true)
  clientSocket.remoteQueueList = {
    async onListSyncAction(action) {
      return onDevice(local, () => handler.onListSyncAction(socket, JSON.parse(JSON.stringify(action))))
    },
  }
  await expectConfirmation(() => onDevice(peer, async() => {
    await peer.event.list_backup_import({ lists: [list('server', '旧名')] })
    await replay(peer.actions, true, clientSocket)
  }))
  assert.equal(peer.service.getAllUserList()[0].name, '服务端新名')
  assert.deepEqual(peer.service.getListDataForSync(true), local.service.getListDataForSync(true))
})

for (const type of ['defautlList', 'allData']) {
  test(type + ' 只同步默认列表，保留另一端新增的收藏', async t => {
    const local = library(t)
    const data = { list: [toOldMusicInfo(track('restored'))] }
    const backup = type === 'defautlList'
      ? parseBackup({ type, data }, 'lists')
      : parseBackup({ type, defaultList: data, setting: { version: '1.8.0', player: { volume: 0.5 } } }, 'all')
    await local.event.list_backup_import({ lists: backup.lists })
    assert.deepEqual(local.service.getListMusics('default').map(song => song.id), ['kw_restored'])

    const peer = library(t)
    await peer.event.list_music_add('love', [track('favorite')], 'bottom')
    await replay(local.actions)
    assert.deepEqual(peer.service.getListMusics('default').map(song => song.id), ['kw_restored'])
    assert.deepEqual(peer.service.getListMusics('love').map(song => song.id), ['favorite'])
    assert.deepEqual(local.actions.map(({ action, data }) => [action, data.listId]), [['list_music_overwrite', 'default']])
  })
}

test('导入部分歌单只覆盖指定歌曲，保留对端改名及其他歌单，按顺序创建来源歌单并恢复快照', async t => {
  const local = library(t)
  const { lists } = parseBackup({
    type: 'playList_v2',
    data: [
      { ...list('existing'), list: [] },
      { ...list('source'), source: 'kw', sourceListId: '123' },
      list('new'),
    ],
  }, 'lists')
  await local.event.list_backup_import({ lists })
  const peer = library(t)
  peer.service.listDataOverwrite({
    defaultList: [track('peer-default')],
    loveList: [track('peer-favorite')],
    userList: [list('existing', '对端改名'), list('unrelated'), list('peer-only')],
  })
  await replay(local.actions)
  assert.deepEqual(peer.service.getListMusics('existing'), [])
  assert.equal(peer.service.getAllUserList()[0].name, '对端改名')
  assert.deepEqual(peer.service.getAllUserList().map(item => item.id), ['existing', 'unrelated', 'source', 'new', 'peer-only'])
  assert.deepEqual(peer.service.getListMusics('default'), [track('peer-default')])
  assert.deepEqual(peer.service.getListMusics('love'), [track('peer-favorite')])
  assert.deepEqual(peer.service.getListMusics('peer-only'), [track('peer-only')])
  assert.deepEqual(peer.service.getListMusics('new'), [track('new')])
  assert.ok(local.service.getSourceListSyncState('source').resetId)
  assert.deepEqual(peer.service.getSourceListData('source'), local.service.getSourceListData('source'))
})

test('多个歌单中途插入失败时回滚数据库、来源信息和缓存，不广播部分导入', async t => {
  const { db, service, event, actions } = library(t)
  const before = structuredClone(service.getListDataForSync(true))
  let changes = 0
  event.on('list_changed', () => { changes++ })
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON my_list_music_info WHEN NEW.id = 'broken' BEGIN SELECT RAISE(ABORT, 'disk full'); END;")
  const input = { type: 'playList_v2', data: [list('default'), { ...list('existing'), list: [track('new')] }, list('broken')] }
  const { lists } = parseBackup(input, 'lists')
  await assert.rejects(event.list_backup_import({ lists }), /disk full/)
  assert.deepEqual(service.getListDataForSync(true), before)
  assert.deepEqual(actions, [])
  assert.equal(changes, 0)
  assert.equal(db.prepare("SELECT id FROM my_list_music_info WHERE listId = 'default'").get().id, 'initial')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM my_list').get().n, 2)
  db.exec('DROP TRIGGER broken')
  await event.list_backup_import({ lists })
  assert.equal(changes, 1)
  const { userList } = service.getListDataForSync(true)
  assert.deepEqual(userList.map(l => l.id), ['existing', 'unrelated', 'broken'])
  assert.equal(userList[0].list[0].id, 'new')
  assert.equal(userList[1].list[0].id, 'unrelated')
  assert.deepEqual(actions.map(({ action, data }) => [action, data.listId ?? data.listInfos?.[0].id]), [
    ['list_music_overwrite', 'default'], ['list_music_overwrite', 'existing'], ['list_music_overwrite', 'broken'],
  ])
  assert.equal(actions[2].data.backupList.info.id, 'broken')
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

for (const [id, action] of [['new', '新建'], ['existing', '覆盖']]) {
  for (const mode of ['批量导入', '单歌单导入', '旧版全量回放']) {
    test(mode + '时' + action + '普通歌单，JSON 同步后可立即改名', async t => {
      const local = library(t)
      const part = mode === '单歌单导入' ? { position: 0, expectedName: id === 'new' ? null : id } : undefined
      const data = { ...list(id), list: [track('restored')] }
      const { lists } = part
        ? parseBackup({ type: 'playListPart_v2', data }, 'part')
        : parseBackup({ type: 'playList_v2', data: [data] }, 'lists')
      await local.event.list_backup_import({ lists, part })

      const peer = library(t)
      if (mode === '旧版全量回放') await replay([{ action: 'list_data_overwrite', data: local.service.getListDataForSync(true) }])
      else await replay(local.actions)
      const target = peer.service.getAllUserList().find(item => item.id === id)
      assert.equal(target.name, id)
      assert.deepEqual(peer.service.getListMusics(id), [track('restored')])
      await peer.event.list_update([{ ...target, name: '改名后' }])
      assert.equal(peer.service.getAllUserList().find(item => item.id === id).name, '改名后')
      assert.deepEqual(peer.db.prepare('SELECT name, source, sourceListId FROM my_list WHERE id = ?').get(id), {
        name: '改名后',
        source: null,
        sourceListId: null,
      })
    })
  }
}

function backupUI({ main, appSetting = { ...settings }, filePath = 'test', confirm = async() => true, updateSetting, service }) {
  const ts = require('typescript')
  const { parse, compileScript } = require('vue/compiler-sfc')
  const messages = []
  const writes = []
  const dialog = Object.assign(async message => { messages.push(message) }, { confirm })
  const modules = {
    '@renderer/plugins/Dialog': { dialog },
    '@renderer/plugins/i18n': { useI18n: () => (key, values) => values ? { key, values } : key },
    '@renderer/store/list/state': { defaultList: { id: 'default' }, loveList: { id: 'love' }, userLists: [] },
    '@renderer/store/setting': { appSetting, updateSetting: patch => Object.assign(appSetting, patch) },
    '@renderer/utils/ipc': {
      showSelectDialog: async() => ({ filePaths: [filePath] }),
      openSaveDir: async() => ({ filePath }),
      updateSetting: async patch => { writes.push('settings'); await updateSetting?.(patch) },
    },
    '@common/rendererIpc': {
      rendererInvoke: async(name, params) => {
        if (params) writes.push('lists')
        return service ? structuredClone(service.getListDataForSync(true)) : { defaultList: [track('song')], loveList: [], userList: [] }
      },
    },
  }
  function load(id, overrides = {}) {
    const filename = require.resolve(id)
    let source = fs.readFileSync(filename, 'utf8')
    if (filename.endsWith('.vue')) {
      const { descriptor } = parse(source, { filename })
      source = compileScript(descriptor, { id: 'backup' }).content
    }
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    const run = compileFunction(outputText, ['exports', 'require', 'window'], { filename })
    run(exports, key => overrides[key] ?? modules[key] ?? require(key), { lx: { worker: { main } } })
    return exports
  }
  modules['./compositions/useImportTip'] = load('@renderer/utils/compositions/useImportTip')
  modules['@renderer/utils/backup'] = load('@renderer/utils/backup')
  const ui = load('@renderer/views/Setting/components/SettingBackup.vue').default.setup({}, { expose() {} })
  const share = load('@renderer/views/List/MyList/useShare', {
    '@renderer/utils': require('@common/utils/common'),
    '@renderer/store/list/action': {
      getSourceListData: async id => service ? structuredClone(service.getSourceListData(id)) : { musicInfos: [track('song')] },
    },
  }).default()
  ui.handleExportList = () => share.handleExportList(list('default'))
  return { load, ui, messages, writes }
}

for (const [source, key, valid] of [['tx', 'strMediaMid', 'media'], ['kg', 'hash', 'hash'], ['mg', 'copyrightId', 123]]) {
  test(source + ' 历史库存缺少 ' + key + ' 时拒绝覆盖已有备份，修正后各入口均可回读全部歌曲', async t => {
    const { service } = library(t)
    const filePath = path.join(directory(t), 'previous.lxmc')
    const { ui, messages } = backupUI({ filePath, main: { saveLxConfigFile }, service })
    t.mock.method(console, 'warn', () => {})
    for (const [action, kind] of [['handleExportList', 'part'], ['handleExportPlayList', 'lists'], ['handleExportAllData', 'all']]) {
      const song = { ...track('old-id'), source }
      const songs = [track('before'), song, track('after')]
      service.listDataOverwrite({ defaultList: songs, loveList: [], userList: [] })
      fs.writeFileSync(filePath, 'previous')
      await ui[action]()
      assert.equal(fs.readFileSync(filePath, 'utf8'), 'previous', action)
      assert.equal(messages.pop(), 'backup_export_invalid')
      assert.deepEqual(service.getListMusics('default').map(item => item.id), ['before', 'old-id', 'after'])

      song.meta[key] = valid
      service.listDataOverwrite({ defaultList: songs, loveList: [], userList: [] })
      await ui[action]()
      assert.deepEqual(messages, [])
      const [restored] = parseBackup(await readLxConfigFile(filePath), kind).lists
      assert.deepEqual(restored.list.map(item => item.id), ['before', 'old-id', 'after'])
      assert.equal(restored.list[1].meta[key], String(valid))
    }
  })
}

test('音质数组中的空位写成 JSON 会变成 null，导出前应拒绝', async t => {
  const { service } = library(t)
  const song = track('broken')
  song.meta.qualitys.length = 1
  service.listDataOverwrite({ defaultList: [song], loveList: [], userList: [] })
  const filePath = path.join(directory(t), 'broken.lxmc')
  const { ui, messages } = backupUI({ filePath, main: { saveLxConfigFile }, service })
  t.mock.method(console, 'warn', () => {})
  await ui.handleExportPlayList()
  assert.equal(fs.existsSync(filePath), false)
  assert.deepEqual(messages, ['backup_export_invalid'])
})

for (const [action, extension] of [
  ['handleExportSetting', 'lxmc'],
  ['handleExportAllData', 'lxmc'],
  ['handleExportPlayList', 'lxmc'],
  ['handleExportList', 'lxmc'],
  ['handleExportPlayListToText', 'txt'],
  ['handleExportPlayListToCsv', 'csv'],
]) {
  test(action + ' 补后缀遇同名文件时取消保留原件，确认后才替换', async t => {
    const filePath = path.join(directory(t), 'backup')
    const target = filePath + '.' + extension
    fs.writeFileSync(target, 'previous')
    let replace = false
    const prompts = []
    const { ui, messages } = backupUI({
      filePath,
      main: { saveLxConfigFile, exportPlayListToText, exportPlayListToCSV },
      confirm: async options => {
        if (options.message === 'setting__backup_other_export_list_text_confirm') return true
        prompts.push(options)
        return replace
      },
    })
    const save = () => ui[action]()
    await save()
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous')
    assert.equal(prompts.length, 1)
    assert.deepEqual(prompts[0].message, { key: 'backup_export_overwrite_confirm', values: { file: path.basename(target) } })
    assert.equal(prompts[0].cancelButtonText, 'btn_cancel')
    assert.equal(prompts[0].confirmButtonText, 'backup_export_overwrite')
    replace = true
    await save()
    assert.equal(prompts.length, 2)
    assert.deepEqual(messages, [])
    if (extension === 'lxmc') assert.ok((await readLxConfigFile(target)).type.endsWith('_v2'))
    else assert.match(fs.readFileSync(target, 'utf8'), /song/)
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)])
  })
}

test('补后缀冲突通过 Comlink 返回，确认覆盖后磁盘失败仍保留原件并提示', async t => {
  const { MessageChannel } = require('node:worker_threads')
  const { expose, wrap } = require('comlink')
  const { port1, port2 } = new MessageChannel()
  t.after(() => { port1.close(); port2.close() })
  expose({ saveLxConfigFile }, port1)
  const filePath = path.join(directory(t), 'backup')
  const target = filePath + '.lxmc'
  fs.writeFileSync(target, 'previous')
  const confirm = t.mock.fn(async() => true)
  const { ui, messages } = backupUI({ filePath, main: wrap(port2), confirm })
  t.mock.method(console, 'warn', () => {})
  const replace = t.mock.method(fs.promises, 'rename', async() => { throw new Error('disk error') })
  await ui.handleExportSetting()
  assert.equal(confirm.mock.callCount(), 1)
  assert.equal(replace.mock.callCount(), 1)
  assert.deepEqual(messages, ['backup_export_failed'])
  assert.equal(fs.readFileSync(target, 'utf8'), 'previous')
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['backup.lxmc'])
})

for (const [extension, write] of [
  ['lxmc', (file, id) => saveLxConfigFile(file, { id })],
  ['txt', (file, id) => exportPlayListToText(file, [list(id)], true)],
  ['csv', (file, id) => exportPlayListToCSV(file, [list(id)], true, 'header\n')],
]) {
  test(extension + ' 并发补后缀只创建一个文件，显式选择完整文件名可覆盖且后缀不区分大小写', async t => {
    const dir = directory(t)
    const selected = path.join(dir, 'export')
    const target = selected + '.' + extension
    const ids = ['first', 'second']
    const results = await Promise.all(ids.map(id => write(selected, id)))
    assert.deepEqual(results.filter(Boolean), [{ existingFile: target }])
    const read = async file => extension === 'lxmc' ? (await readLxConfigFile(file)).id : fs.readFileSync(file, 'utf8')
    assert.ok((await read(target)).includes(ids[results.indexOf(undefined)]))
    assert.deepEqual(fs.readdirSync(dir), [path.basename(target)])
    const exact = selected + '.' + extension.toUpperCase()
    fs.writeFileSync(exact, 'previous')
    await write(exact, 'chosen')
    assert.ok((await read(exact)).includes('chosen'))
    assert.equal(fs.existsSync(exact + '.' + extension), false)
  })
}

test('设置界面等候保存，损坏的整份备份不写入，设置写盘异常单独告知', async t => {
  const pending = Promise.withResolvers()
  let data = { type: 'allData_v2', playList: [list('a')] }
  const { ui, messages, writes } = backupUI({
    main: { saveLxConfigFile: async() => pending.promise, readLxConfigFile: async() => data },
    updateSetting: async() => { throw new Error('disk') },
  })
  t.mock.method(console, 'warn', () => {})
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

for (const [kind, action] of [['settings', 'handleExportSetting'], ['all', 'handleExportAllData']]) {
  test('定时停止 30 分钟后导出并回读 ' + kind, async t => {
    const filePath = path.join(directory(t), 'timer.lxmc')
    const appSetting = { 'player.waitPlayEndStopTime': '' }
    const { load, ui, messages } = backupUI({ main: { saveLxConfigFile }, filePath, appSetting })
    const timers = []
    const modal = load('@renderer/views/Setting/components/PlayTimeoutModal.vue', {
      '@renderer/core/player/timeoutStop': {
        useTimeout: () => ({ timeLabel: { value: '' } }),
        startTimeoutStop: seconds => timers.push(seconds),
      },
    }).default.setup({}, { emit() {} })
    modal.time.value = '30'
    modal.handleConfirm()
    assert.deepEqual(timers, [1800])
    await ui[action]()
    assert.deepEqual(messages, [])
    const file = await readLxConfigFile(filePath)
    assert.equal(parseBackup(file, kind).settings['player.waitPlayEndStopTime'], '30')
    assert.equal(appSetting['player.waitPlayEndStopTime'], '30')
  })
}

test('两代设置备份的历史数字定时分钟数规范为字符串，保留空默认值和范围边界', () => {
  const key = 'player.waitPlayEndStopTime'
  for (const time of [30, 1, 1440, '30', '']) {
    const legacy = { version: '1.8.0', player: { waitPlayEndStopTime: time } }
    assert.equal(parseBackup({ type: 'setting', data: legacy }, 'settings').settings[key], String(time))
    assert.equal(parseBackup({ type: 'setting_v2', data: { [key]: time } }, 'settings').settings[key], String(time))
  }
  for (const time of [0, -1, 0.5, 1441, '0', '30s', '1441', null]) {
    assert.throws(() => parseBackup({ type: 'setting_v2', data: { [key]: time } }, 'settings'), /Invalid backup/)
  }
})

for (const [key, invalid, valid] of [
  ['common.fontSize', [0, -1, 13, 14.5, 20, '16', null], [14, 15, 16, 17, 18, 19]],
  ['common.langId', ['fr-fr', 'constructor', ' '], [null, 'zh-cn', 'zh-tw', 'en-us', 'ko-kr']],
  ['download.maxDownloadNum', [0, -1, 1.5, 7], [1, 6]],
  ['player.volume', [1.01, -0.01], [0, 1]],
  ['player.playbackRate', [0, 2.1], [0.5, 2]],
  ['player.togglePlayMethod', ['unknown'], ['listLoop', 'singleLoop', 'random', 'list', 'none']],
  ['list.addMusicLocationType', ['middle'], ['top', 'bottom']],
  ['sync.mode', ['both'], ['server', 'client']],
  ['sync.server.maxSsnapshotNum', [0, -1, 1.5], [1, 5]],
]) {
  test('全量导入在交付歌单和设置前拒绝无效的 ' + key, async t => {
    let value
    const file = () => ({ type: 'allData_v2', playList: [list('a')], setting: { ...settings, [key]: value } })
    const { ui, messages, writes } = backupUI({ main: { readLxConfigFile: async() => file() } })
    t.mock.method(console, 'warn', () => {})
    for (value of invalid) {
      await ui.handleImportAllData()
      assert.deepEqual(writes, [], String(value))
      assert.equal(messages.pop(), 'backup_import_failed')
      assert.throws(() => parseBackup({ type: 'setting_v2', data: file().setting }, 'settings'), /Invalid backup/)
    }
    for (value of valid) assert.equal(parseBackup(file(), 'all').settings[key], value)
  })
}

test('旧设置可以省略界面字号，保留有效的界面字号及独立的歌词字号', () => {
  const data = { version: '1.8.0', player: { volume: 0.5 }, playDetail: { style: { fontSize: 140 } } }
  const read = patch => parseBackup({ type: 'setting', data: { ...data, ...patch } }, 'settings').settings
  assert.equal(read({})['common.fontSize'], undefined)
  assert.equal(read({})['playDetail.style.fontSize'], 140)
  assert.equal(read({ 'common.fontSize': 19 })['common.fontSize'], 19)
  assert.throws(() => read({ 'common.fontSize': 0 }), /Invalid backup/)
})

test('历史设置中的零字号不能导出为无法恢复的设置或全量备份', async t => {
  const filePath = path.join(directory(t), 'bad.lxmc')
  const { ui, messages } = backupUI({ filePath, main: { saveLxConfigFile }, appSetting: { ...settings, 'common.fontSize': 0 } })
  t.mock.method(console, 'warn', () => {})
  for (const action of ['handleExportSetting', 'handleExportAllData']) {
    await ui[action]()
    assert.equal(fs.existsSync(filePath), false)
    assert.equal(messages.pop(), 'backup_export_invalid')
  }
})

test('旧设置迁移后仍检查语言、并发和音量', () => {
  for (const patch of [{ langId: 'fake' }, { download: { maxDownloadNum: 0 } }, { player: { volume: 2 } }]) {
    const data = { version: '1.8.0', isAgreePact: true, ...patch }
    assert.throws(() => parseBackup({ type: 'setting', data }, 'settings'), /Invalid backup/)
  }
})

test('旧酷狗相同 songmid 缺 hash 时整份拒绝，不将两首歌去重成一首并写入', async t => {
  const songs = ['A', 'B'].map(name => ({ ...toOldMusicInfo(track(name)), source: 'kg', songmid: 123 }))
  const data = { type: 'allData', defaultList: { list: songs }, setting: { version: '1.8.0', player: { volume: 1 } } }
  const { ui, messages, writes } = backupUI({ main: { readLxConfigFile: async() => data } })
  t.mock.method(console, 'warn', () => {})
  await ui.handleImportAllData()
  assert.deepEqual(writes, [])
  assert.deepEqual(messages, ['backup_import_failed'])
  for (const song of songs) song.hash = song.name
  assert.deepEqual(parseBackup(data, 'all').lists[0].list.map(song => song.id), ['123_A', '123_B'])
})

test('v2 酷狗同一歌单内相同 ID 不同 hash 写前整份拒绝，正常重复仍保留首条', async t => {
  const first = { ...track('old-id'), source: 'kg', meta: { ...track('1').meta, hash: 'A' } }
  const repeated = { ...first, name: '重复' }
  const other = { ...first, name: '另一版本', meta: { ...first.meta, hash: 'B' } }
  const data = { ...list('b'), list: [first, repeated, other] }
  const file = { type: 'allData_v2', playList: [list('a'), data], setting: settings }
  const { ui, writes, messages } = backupUI({ main: { readLxConfigFile: async() => file } })
  t.mock.method(console, 'warn', () => {})
  await ui.handleImportAllData()
  assert.deepEqual(writes, [])
  assert.deepEqual(messages, ['backup_import_failed'])
  assert.throws(() => parseBackup({ type: 'playListPart_v2', data }, 'part'), /Invalid backup/)
  other.id = '1_B'
  assert.deepEqual(parseBackup(file, 'all').lists[1].list, [first, other])
})

for (const [source, key, good] of [['kg', 'hash', 'hash'], ['mg', 'copyrightId', 'song'], ['tx', 'strMediaMid', 'mid']]) {
  test('两代歌单检查 ' + source + ' 的必要字段 ' + key, () => {
    const song = { ...track('song'), source }
    for (const legacy of [true, false]) {
      const parse = value => {
        song.meta[key] = value
        const data = { ...list('a'), list: [legacy ? toOldMusicInfo(song) : song] }
        return parseBackup({ type: legacy ? 'playListPart' : 'playListPart_v2', data }, 'part')
      }
      for (const value of [undefined, null, ' ', {}]) assert.throws(() => parse(value), /Invalid backup/)
      assert.equal(parse(good).lists[0].list[0].meta[key], good)
      if (source === 'mg') assert.equal(parse(123).lists[0].list[0].meta[key], '123')
    }
  })
}

for (const type of ['playList', 'playList_v2']) {
  test(type + ' 导入历史虾米歌曲，保留来源、数字 ID 与音质', async t => {
    const { service, event } = library(t)
    const quality = { type: 'wav', size: '20M' }
    const old = { name: '旧歌', source: 'xm', songmid: 42, types: [quality], _types: { wav: { size: quality.size } } }
    const modern = {
      ...track('xm_42'),
      name: old.name,
      source: 'xm',
      meta: { songId: 42, albumName: '', qualitys: old.types, _qualitys: old._types },
    }
    const data = [{ ...list('existing'), list: [type === 'playList' ? old : modern] }]
    const { lists } = parseBackup({ type, data }, 'lists')
    await event.list_backup_import({ lists })
    const [song] = service.getListMusics('existing')
    assert.equal(song.name, old.name)
    assert.equal(song.source, 'xm')
    assert.equal(song.id, 'xm_42')
    assert.equal(song.meta.songId, 42)
    assert.deepEqual(song.meta.qualitys, [quality])
  })
}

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

test('v0.0.10 服务端只在导入新建撞 ID 后重选一次，客户端拒绝覆盖选择期间的编辑', async t => {
  const local = library(t)
  const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  stub('@main/modules/winMain', {})
  stub('@main/modules/sync/log', { info() {} })
  const client = require('@main/modules/sync/client/modules/list/handler').default
  const { LIST_SYNC_CHANGED } = require('@common/constants_sync')
  const modes = []
  let closed = false
  let guarded = false
  const socket = {
    isReady: true,
    sourceListSync: false,
    moduleReadys: { list: true },
    remoteQueueList: {
      async onListSyncAction(action) {
        if (action.action === 'list_create' && action.data.listInfos[0].id !== 'fresh') throw new Error('UNIQUE constraint failed: my_list.id')
      },
    },
    remote: {
      async onFeatureChanged(features) {
        modes.push(features.list.skipSnapshot)
        const data = await client.list_sync_get_list_data(socket)
        local.service.musicsAdd('love', [track('concurrent')], 'bottom')
        try {
          await client.list_sync_set_list_data(socket, data)
        } catch (err) {
          guarded = err.message.includes(LIST_SYNC_CHANGED)
        }
      },
    },
    close() { closed = true },
  }
  const send = async ids => {
    await local.event.list_backup_import({ lists: ids.map(id => list(id)) })
    await Promise.all(local.actions.splice(0).map(action => sendListSyncAction(socket, action)))
    await new Promise(resolve => setImmediate(resolve))
  }
  await send(['existing', 'fresh'])
  assert.deepEqual(modes, [])
  await send(['duplicate', 'another'])
  assert.deepEqual(modes, [true])
  assert.equal(guarded, true)
  assert.deepEqual(local.service.getListMusics('love'), [track('concurrent')])
  assert.equal(closed, true)
  assert.equal(socket.moduleReadys.list, false)
})
