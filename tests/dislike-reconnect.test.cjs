const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const tables = require('@main/worker/dbService/tables').default
const { toMD5 } = require('@common/utils/nodejs')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
let db, manager, selected
stub('@main/worker/dbService/db', { getDB: () => db })
stub('@main/modules/winMain', { sendSelectMode(name, type, fn) { fn(selected) }, removeSelectModeListener() {} })
stub('@main/modules/sync/server/user', { getUserSpace: () => ({ dislikeManage: manager }) })
stub('@main/modules/sync/log', { info() {}, warn() {}, error() {} })
stub('@main/modules/sync/server/user/data', { getUserConfig: () => ({ maxSnapshotNum: 2 }) })
const { DislikeManage } = require('@main/modules/sync/server/modules/dislike/manage')
const { mkdtempSync, rmSync, renameSync, readFileSync, mkdirSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
function temporaryManager(t) {
  const userDir = mkdtempSync(path.join(tmpdir(), 'lx-rule-'))
  t.after(() => rmSync(userDir, { recursive: true, force: true }))
  return new DislikeManage({ userDir, userName: 'test' })
}
const service = require('@main/worker/dbService/modules/dislike_list')
const { Event } = require('@main/event/DislikeEvent')
const { sync } = require('@main/modules/sync/server/modules/dislike/sync/sync')
const server = require('@main/modules/sync/server/modules/dislike/sync/handler').default
const local = require('@main/modules/sync/server/modules/dislike/sync/localEvent')
const { registerDislikeActionEvent } = require('@main/modules/sync/dislikeEvent')
const handler = require('@main/modules/sync/client/modules/dislike/handler').default
const rules = () => service.getDislikeListInfo().rules
const key = rules => toMD5(rules.trim())

test.beforeEach(() => {
  db = new Database(':memory:')
  for (const schema of tables.values()) db.exec(schema)
  global.lx = { event_dislike: new Event(), worker: { dbService: service } }
  selected = 'merge_local_remote'
})
test.afterEach(() => { db.close() })

function peer(remote, base) {
  let last = base == null ? null : key(base)
  manager = {
    getDeviceCurrentSnapshotKey: async() => last,
    snapshotDataManage: { getSnapshot: async() => base },
    createSnapshot: async() => key(rules()),
    getCurrentListInfoKey: async() => key(rules()),
    async updateDeviceSnapshotKey(id, current) { last = current },
  }
  const socket = {
    feature: { dislike: { guarded: true } },
    keyInfo: { clientId: 'a' },
    userInfo: { name: 'test' },
    moduleReadys: {},
    onClose: () => () => {},
    broadcast() {},
    close(code) { this.code = code },
    remoteQueueDislike: {
      dislike_sync_get_md5: async() => key(remote),
      dislike_sync_get_list_data: async() => remote,
      async dislike_sync_set_list_data(data, expected) {
        if (this.before) this.before()
        if (expected !== undefined && expected !== key(remote)) return false
        remote = data
      },
      async dislike_sync_finished() { socket.finished = true },
    },
  }
  return { socket, remote: () => remote, edit(value) { remote = value }, last: () => last }
}

test('读取后并发改变规则，客户端写入在数据库内拒绝覆盖', async() => {
  const socket = {}
  const initial = await handler.dislike_sync_get_list_data(socket)
  await service.dislikeInfoOverwrite('during')
  assert.equal(await handler.dislike_sync_set_list_data(socket, 'remote', key(initial)), false)
  await assert.rejects(handler.dislike_sync_set_list_data(socket, 'remote'), /dislike changed/)
  assert.equal(rules(), 'during')
  await handler.dislike_sync_set_list_data(socket, 'ok', key('during'))
  assert.equal(rules(), 'ok')
})

test('共同基线可为空，重试合并保留并发新增和移除', async() => {
  await service.dislikeInfoOverwrite('local')
  const p = peer('drop', '')
  const rpc = p.socket.remoteQueueDislike
  rpc.before = () => { p.edit('during'); delete rpc.before }
  await sync(p.socket)
  assert.deepEqual(new Set(rules().split('\n')), new Set(['local', 'during']))
  assert.equal(p.remote(), rules())
  assert.equal(p.last(), key(rules()))
  assert.equal(p.socket.finished, true)
})

test('同步覆盖前服务端有本地编辑时重算差量', async() => {
  await service.dislikeInfoOverwrite('base\nleft')
  const p = peer('base\nright', 'base')
  const event = global.lx.event_dislike
  const write = event.dislike_data_overwrite.bind(event)
  let inject = true
  event.dislike_data_overwrite = async(...args) => {
    if (inject) {
      inject = false
      await service.dislikeInfoOverwrite('base\nduring')
    }
    return write(...args)
  }
  await sync(p.socket)
  assert.deepEqual(new Set(rules().split('\n')), new Set(['base', 'right', 'during']))
  assert.equal(p.remote(), rules())
})

test('持续冲突限次重试，不更新快照或错误确认完成', async() => {
  await service.dislikeInfoOverwrite('local')
  const p = peer('a', 'base')
  let attempts = 0
  p.socket.remoteQueueDislike.before = () => p.edit('change-' + ++attempts)
  await assert.rejects(sync(p.socket), /dislike changed/)
  assert.equal(attempts, 3)
  assert.equal(p.last(), key('base'))
  assert.equal(p.socket.finished, undefined)
})

test('旧端保留单参数，首次合并与显式覆盖按选择方向执行', async() => {
  for (const [mode, expected] of [['merge_local_remote', 'a\nb'], ['merge_remote_local', 'b\na'], ['overwrite_local_remote', 'a'], ['overwrite_remote_local', 'b']]) {
    selected = mode
    await service.dislikeInfoOverwrite('a')
    const p = peer('b', null)
    p.socket.feature.dislike = { skipSnapshot: false }
    const rpc = p.socket.remoteQueueDislike
    const write = rpc.dislike_sync_set_list_data.bind(rpc)
    rpc.dislike_sync_set_list_data = (...args) => { assert.equal(args.length, 1); return write(...args) }
    await sync(p.socket)
    assert.equal(rules(), expected)
    assert.equal(p.remote(), expected)
  }
})

test('第三端能收到服务端已提交但发起端未确认的规则', async t => {
  const b = peer('', '').socket
  b.keyInfo.clientId = 'b'
  b.moduleReadys.dislike = true
  const a = peer('x', '').socket
  manager = temporaryManager(t)
  await manager.updateDeviceSnapshotKey('b', await manager.createSnapshot())
  a.broadcast = fn => fn(b)
  a.remoteQueueDislike.dislike_sync_finished = async() => { throw new Error('disconnected') }
  await assert.rejects(sync(a), /disconnected/)
  assert.equal(await b.remoteQueueDislike.dislike_sync_get_list_data(), 'x')
  assert.equal(await manager.getDeviceCurrentSnapshotKey('b'), key('x'))
})

async function queuedEdits(t, beforeFirstRead) {
  const p = peer('', '')
  manager = temporaryManager(t)
  await sync(p.socket)
  // 先记录客户端两次落库后的事件，服务端处理第一条时，客户端读回的已经是空表。
  const actions = []
  const off = registerDislikeActionEvent(action => actions.push(action))
  await global.lx.event_dislike.dislike_music_add([{ name: 'X', singer: '' }])
  await global.lx.event_dislike.dislike_music_clear()
  off()
  p.edit(rules())
  assert.equal(p.remote(), '')
  assert.deepEqual(actions.map(item => item.action), ['dislike_music_add', 'dislike_music_clear'])
  if (beforeFirstRead) {
    const peer = p.socket.remoteQueueDislike
    const read = peer.dislike_sync_get_md5
    peer.dislike_sync_get_md5 = async() => {
      peer.dislike_sync_get_md5 = read
      await beforeFirstRead()
      return read()
    }
  }
  // 与客户端 RPC 队列一样，等待前一条返回才发送下一条。
  await server.onDislikeSyncAction(p.socket, actions[0])
  return { ...p, clear: () => server.onDislikeSyncAction(p.socket, actions[1]) }
}

test('不喜欢连续新增再清空，首条回执不能截断后续操作，重连仍为空', async t => {
  const p = await queuedEdits(t)
  await p.clear()
  const afterQueue = rules()
  await sync(p.socket)
  assert.deepEqual([afterQueue, rules(), p.remote()], ['', '', ''])
  assert.equal(p.socket.code, undefined)
  assert.equal(await manager.getDeviceCurrentSnapshotKey('a'), key(''))
})

test('不喜欢连续编辑在清空送达前断线，重连能识别删除且保留其他设备新增', async t => {
  const p = await queuedEdits(t)
  await global.lx.event_dislike.dislike_music_add([{ name: 'Y', singer: '' }])
  await sync(p.socket)
  assert.deepEqual([rules(), p.remote()], ['y', 'y'])
})

test('不喜欢排队的清空不能覆盖其间其他设备的新增', async t => {
  const p = await queuedEdits(t)
  await global.lx.event_dislike.dislike_music_add([{ name: 'Y', singer: '' }])
  await p.clear()
  assert.ok(rules().split('\n').includes('y'))
  await sync(p.socket)
  assert.deepEqual([rules(), p.remote()], ['y', 'y'])
})

test('不喜欢第一条回执前另一端已新增，只把实际交付的 X 计入共同基线', async t => {
  const p = await queuedEdits(t, () => global.lx.event_dislike.dislike_music_add([{ name: 'Y', singer: '' }]))
  await p.clear()
  assert.equal(p.socket.code, 4101)
  await sync(p.socket)
  assert.deepEqual([rules(), p.remote()], ['y', 'y'])
})

function watchServerEvents(t, socket) {
  const done = Promise.withResolvers()
  const confirm = manager.updateDeviceSnapshotKey
  manager.updateDeviceSnapshotKey = async(id, current) => {
    await confirm(id, current)
    if (current === key('')) done.resolve()
  }
  const close = socket.close.bind(socket)
  socket.close = code => { close(code); done.resolve() }
  local.registerEvent({ clients: [socket] })
  t.after(local.unregisterEvent)
  return done.promise
}

test('服务端清空不喜欢时，不能覆盖另一端尚未送达的新增', async t => {
  await service.dislikeInfoOverwrite('x')
  const p = peer('x', 'x')
  manager = temporaryManager(t)
  await sync(p.socket)
  p.edit('x\ny')
  const done = watchServerEvents(t, p.socket)
  p.socket.remoteQueueDislike.onDislikeSyncAction = async action => {
    assert.equal(action.action, 'dislike_music_clear')
    p.edit('')
  }
  await global.lx.event_dislike.dislike_music_clear()
  await done
  assert.equal(p.remote(), 'x\ny')
  assert.equal(p.socket.code, 4101)
  await sync(p.socket)
  assert.deepEqual([rules(), p.remote()], ['y', 'y'])
})

test('服务端连续新增再清空不喜欢，首条读取回执期间的清空按序确认', async t => {
  const p = peer('', '')
  manager = temporaryManager(t)
  await sync(p.socket)
  const done = watchServerEvents(t, p.socket)
  const rpc = p.socket.remoteQueueDislike
  const firstRead = Promise.withResolvers()
  const release = Promise.withResolvers()
  rpc.onDislikeSyncAction = async action => {
    if (action.action === 'dislike_music_add') p.edit('x')
    else {
      await release.promise
      p.edit('')
    }
  }
  rpc.dislike_sync_get_md5 = async() => {
    const current = key(p.remote())
    firstRead.resolve()
    await release.promise
    return current
  }
  await global.lx.event_dislike.dislike_music_add([{ name: 'X', singer: '' }])
  await firstRead.promise
  await global.lx.event_dislike.dislike_music_clear()
  release.resolve()
  await done
  assert.equal(p.socket.code, undefined)
  await sync(p.socket)
  assert.deepEqual([rules(), p.remote()], ['', ''])
})

test('实时并发新增顺序不同时重新对账，再离线删除不会复活', async t => {
  const p = peer('y\nx', '')
  manager = temporaryManager(t)
  await manager.updateDeviceSnapshotKey('a', await manager.createSnapshot())
  await service.dislikeInfoOverwrite('x\ny')
  p.socket.moduleReadys.dislike = true
  await manager.confirmDeviceSnapshot(p.socket)
  assert.equal(p.socket.code, 4101)
  await sync(p.socket)
  assert.equal(await manager.getDeviceCurrentSnapshotKey('a'), key('x\ny'))
  p.edit('y')
  await sync(p.socket)
  assert.equal(rules(), 'y')
})

test('重建同一版本的不喜欢规则后，首次确认和下次重连都保留删除', async t => {
  const p = peer('x\ny')
  manager = temporaryManager(t)
  await service.dislikeInfoOverwrite('x\ny')
  const version = await manager.createSnapshot()
  const file = path.join(manager.snapshotDataManage.snapshotDir, 'snapshot_' + version)
  rmSync(file)
  await sync(p.socket)
  assert.equal(await manager.getDeviceCurrentSnapshotKey('a'), version)
  p.edit('y')
  await sync(p.socket)
  assert.equal(rules(), 'y')
  assert.equal(p.remote(), 'y')
})

test('索引替换失败时保留已确认版本和原文件，恢复后可以重试', async t => {
  manager = temporaryManager(t)
  const file = manager.snapshotDataManage.snapshotInfoFilePath
  await manager.updateDeviceSnapshotKey('a', 'old')
  renameSync(file, file + '.bak')
  mkdirSync(file)
  await assert.rejects(manager.updateDeviceSnapshotKey('a', 'new'))
  assert.equal(await manager.getDeviceCurrentSnapshotKey('a'), 'old')
  assert.equal(JSON.parse(readFileSync(file + '.bak')).clients.a.snapshotKey, 'old')
  rmSync(file, { recursive: true })
  await Promise.all([manager.updateDeviceSnapshotKey('a', 'new'), manager.updateDeviceSnapshotKey('b', 'other')])
  const saved = JSON.parse(readFileSync(file)).clients
  assert.equal(saved.a.snapshotKey, 'new')
  assert.equal(saved.b.snapshotKey, 'other')
})

test('模块失败不能触发整体完成，主动取消只跳过相应模块', async() => {
  let failure, completed, other
  stub('@main/modules/sync/server/modules', {
    featureVersion: {},
    modules: {
      list: { sync: async() => { throw new Error(failure) } },
      dislike: { sync: async() => { other = true } },
    },
  })
  const startup = require('@main/modules/sync/server/server/sync/sync').sync
  const feature = require('@main/modules/sync/server/server/sync/handler').default
  const socket = {
    feature: {},
    moduleReadys: {},
    onClose() {},
    close(code) { this.code = code },
    remote: { getEnabledFeatures: async() => ({ list: {}, dislike: {} }), finished: async() => { completed = true } },
  }
  failure = 'disk full'
  await assert.rejects(startup(socket), /disk full/)
  assert.equal(completed, undefined)
  await assert.rejects(feature.onFeatureChanged(socket, { list: {} }), /disk full/)
  assert.equal(socket.code, 4100)
  failure = 'cancel'
  await startup(socket)
  assert.equal(other, true)
  assert.equal(completed, true)
  assert.equal(socket.feature.list, false)
})
