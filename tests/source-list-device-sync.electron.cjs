// 构建应用后执行。可传入旧版 dist 目录，按顺序传入 v0.0.10、v0.0.11、v0.0.12 的 dist。
// 每套实例使用独立应用数据，仅通过回环 TCP 转发真实 HTTP 认证与 WebSocket 同步流量。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { isDeepStrictEqual } = require('node:util')
const { createHash } = require('node:crypto')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')

const listInfo = { id: 'source-test', name: '同步回归测试歌单', source: 'kw', sourceListId: '42', locationUpdateTime: null }
const track = id => ({ id, name: id, singer: 'fixture', source: 'kw', interval: '03:00', meta: { songId: id, albumName: '', qualitys: [], _qualitys: {} } })
const tracks = ids => ids.map(track)
const ids = state => state.musicInfos.map(music => music.id)
const sorted = values => [...values].sort()
const same = isDeepStrictEqual
const digest = data => createHash('md5').update(JSON.stringify(data)).digest('hex')

if (process.versions.electron) {
  runInstance().catch(error => { console.error(error); process.exit(1) })
} else {
  run().catch(error => { console.error(error); process.exitCode = 1 })
}

async function runInstance() {
  const { app, ipcMain, globalShortcut, safeStorage } = require('electron')
  const dir = process.env.LX_SYNC_TEST_PROFILE
  const dist = process.env.LX_SYNC_TEST_DIST
  const revision = process.env.LX_SYNC_TEST_REVISION
  assert.ok(dir && path.basename(path.dirname(dir)).startsWith('lx-device-sync-') && dist)
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads', 'temp']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  globalShortcut.register = () => false
  safeStorage.isAsyncEncryptionAvailable = async() => false
  app.on('browser-window-created', (_, window) => { window.show = () => {} })
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')

  // 仅限制测试服务的监听地址，保留应用的实际认证、消息编码和 WebSocket 实现。
  const listen = net.Server.prototype.listen
  net.Server.prototype.listen = function(...args) {
    if (args[1] === '0.0.0.0') args[1] = '127.0.0.1'
    return listen.apply(this, args)
  }
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const agent = new MockAgent()
  agent.disableNetConnect()
  agent.enableNetConnect(/^127\.0\.0\.1:\d+$/)
  setGlobalDispatcher(agent)
  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (channel, handler) => channel === 'winMain_update_check' ? ipcMain : on(channel, handler)
  const handler = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, fn) => handler(channel, async(event, data) => {
    const result = await fn(event, data)
    if (channel === 'common_get_app_setting') Object.assign(result, {
      'common.isAgreePact': true, 'common.langId': 'zh-cn', 'common.tryAutoUpdate': false,
      'download.enable': false, 'search.isShowHistorySearch': false, 'search.isShowHotSearch': false,
    })
    return result
  })

  let wc
  let ready
  let selectModeCount = 0
  const initial = new Promise(resolve => { ready = resolve })
  app.on('web-contents-created', (_, contents) => {
    contents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => done({ cancel: new URL(url).hostname !== '127.0.0.1' }))
    contents.on('did-finish-load', () => {
      if (!contents.getURL().includes('/index.html')) return
      wc = contents
      contents.setBackgroundThrottling(false)
      const send = contents.send.bind(contents)
      contents.send = (channel, data) => {
        if (channel === 'winMain_sync_action' && data.action === 'select_mode') {
          selectModeCount++
          // 通过原 IPC 选择合并模式，测试无需人工操作模态框。
          void invoke('select_mode', { type: data.data.type, mode: 'merge_local_remote' })
          return
        }
        send(channel, data)
      }
      ready()
    })
  })
  const invoke = (action, data) => wc.executeJavaScript(`require('electron').ipcRenderer.invoke('winMain_sync_action', ${JSON.stringify({ action, data })})`, true)
  require(path.join(dist, 'main.js'))
  await initial
  global.lx.appSetting['list.addMusicLocationType'] = 'bottom'
  const database = global.lx.worker.dbService
  const events = global.lx.event_list
  // 将旧客户端在移动后的改名延迟到下一次同步读取之后再通知对端。
  // v0.0.10 逐表读取，v0.0.11 一次读取完整快照。
  let positionReads = 0
  const renameAfterPositionRead = name => {
    positionReads = 0
    const read = revision === 'release' ? 'getAllUserList' : 'getListDataForSync'
    global.lx.worker.dbService = new Proxy(database, {
      get(target, key) {
        if (key !== read) return target[key]
        return async(...args) => {
          const result = await target[key](...args)
          if (++positionReads === 1) {
            const list = (read === 'getAllUserList' ? result : result.userList).find(item => item.id === 'local')
            const { id, source, sourceListId, locationUpdateTime } = list
            await events.list_update([{ id, name, source, sourceListId, locationUpdateTime }], true)
          } else global.lx.worker.dbService = database
          return result
        }
      },
    })
  }
  let beforeRuleWrite
  const dislike = global.lx.event_dislike
  const replaceRules = dislike.dislike_data_overwrite.bind(dislike)
  dislike.dislike_data_overwrite = async(data, remote, expected) => {
    if (remote && beforeRuleWrite) {
      const name = beforeRuleWrite
      beforeRuleWrite = undefined
      await dislike.dislike_music_add([{ name, singer: '' }])
    }
    return replaceRules(data, remote, expected)
  }
  let beforeSyncWrite
  let concurrentWrites = 0
  const overwrite = events.list_data_overwrite.bind(events)
  events.list_data_overwrite = async(data, isRemote, expectedMD5) => {
    if (isRemote && expectedMD5 && beforeSyncWrite) {
      assert.equal(expectedMD5, digest(await database.getListDataForSync(true)), '并发编辑前应匹配本机完整快照')
      const song = beforeSyncWrite
      beforeSyncWrite = undefined
      concurrentWrites++
      await events.list_music_add(listInfo.id, [track(song)], 'bottom')
    }
    return overwrite(data, isRemote, expectedMD5)
  }
  const sourceUpdate = async(ids, mode = 'merge') => {
    if (revision === 'release') return events.list_music_overwrite(listInfo.id, tracks(ids))
    return events.list_source_update({ listId: listInfo.id, source: listInfo.source, sourceListId: listInfo.sourceListId, musicInfos: tracks(ids), mode })
  }
  const backupItem = id => ({ id, name: id, source: null, sourceListId: null, locationUpdateTime: null })
  const commands = {
    async createWithoutSending(id, name) { await events.list_create(-1, [{ ...backupItem(id), name }], true) },
    async importMissingLists(ids) {
      const lists = ids.map(id => ({ ...backupItem(id), list: tracks(['restored-' + id]) }))
      await events.list_backup_import({ lists })
    },
    async restoredLists(ids) {
      const lists = await database.getAllUserList()
      const result = []
      for (const { id, name } of lists) {
        if (ids.includes(id)) result.push([id, name, (await database.getListMusics(id)).map(song => song.id)])
      }
      return result
    },
    async renameAfterPositionRead(name) { renameAfterPositionRead(name) },
    async positionReads() { return positionReads },
    async addRule(name) { await dislike.dislike_music_add([{ name, singer: '' }]) },
    async clearRules() { await dislike.dislike_music_clear() },
    async editBeforeRuleWrite(name) { beforeRuleWrite = name },
    async rules() { return (await database.getDislikeListInfo()).rules.split('\n').sort() },
    async seed(songIds) {
      await events.list_create(0, [listInfo])
      await sourceUpdate(songIds)
    },
    async startServer(port) {
      await invoke('enable_server', { enable: true, port: String(port) })
      assert.equal((await invoke('get_server_status')).status, true)
      return invoke('generate_code')
    },
    async connect(port, code) { await invoke('enable_client', { enable: true, host: `http://127.0.0.1:${port}`, authCode: code }) },
    async disconnect() { await invoke('enable_client', { enable: false }) },
    async stopServer() { await invoke('enable_server', { enable: false }) },
    async status() {
      const client = await invoke('get_client_status')
      const server = await invoke('get_server_status')
      return { client, server: { status: server.status, count: server.devices.length, clientIds: server.devices.map(device => device.clientId) }, selectModeCount, concurrentWrites }
    },
    async add(songIds) { await events.list_music_add(listInfo.id, tracks(songIds), 'bottom') },
    async createLocalList() {
      await events.list_create(-1, [{ id: 'local', name: '测试本地歌单', source: undefined, sourceListId: undefined, locationUpdateTime: null }])
    },
    async addNonCanonical(id) {
      const { name, singer, source, interval, meta } = track(String(id))
      await events.list_music_add('local', [{ name, singer, interval, source, id, meta }], 'bottom')
    },
    async addNumeric() { await events.list_music_add('local', [{ ...track('numeric'), id: 7 }], 'bottom') },
    async evictSongs() { for (let i = 0; i < 16; i++) await database.getListMusics('extra' + i) },
    async seedNumericList() {
      await events.list_create(-1, [{ ...backupItem(42), name: '数字歌单' }])
      await events.list_music_add(42, tracks(['a', 'b', 'c']), 'bottom')
    },
    async editNumericList(remove, add) {
      if (remove) await events.list_music_remove('42.0', [remove])
      await events.list_music_add('42.0', tracks([add]), 'bottom')
    },
    async seedRemovedSource() {
      const sourceSyncState = {
        source: 'kw', sourceListId: '42', updatedAt: 123, remoteIds: ['a', 'b', 'd'], appliedIds: ['a'],
        localAddedIds: [], localRemovedIds: ['b', 'd'], preserveLocalOrder: false,
      }
      await events.list_data_overwrite({
        defaultList: [], loveList: [], userList: [{ ...listInfo, id: 42, list: tracks(['a']), sourceSyncState }],
      })
    },
    async seedNumericSource() {
      await events.list_create(-1, [{ ...listInfo, id: 42 }])
      await events.list_music_overwrite(42, [track('a')])
    },
    async replaceNumericSource() { await events.list_music_overwrite(42, tracks(['a', 'c'])) },
    async addNumericSource() { await events.list_music_add((await database.getAllUserList())[0].id, [track('b')], 'bottom') },
    async numericSource() {
      const id = (await database.getAllUserList())[0]?.id
      if (id === undefined) return null
      return { id, ids: (await database.getListMusics(id)).map(song => song.id), state: revision !== 'release' && !!(await database.getSourceListSyncState(id)) }
    },
    async removeLocalSong(id) { await events.list_music_remove('local', [id]) },
    async trimSongs() { await database.trimPlaylistCaches(null, null, null) },
    async moveOtherList() { await events.list_update_position(1, [listInfo.id]) },
    async renameLocalList(name) {
      const info = (await database.getAllUserList()).find(item => item.id === 'local')
      await events.list_update([{ ...info, name, source: undefined, sourceListId: undefined }])
    },
    async moveList(position) { await events.list_update_position(position, ['local']) },
    async editLocalList(add) {
      if (add) await events.list_music_add('local', tracks(['X']), 'bottom')
      else await events.list_music_remove('local', ['X'])
    },
    async localSongs() { return (await database.getListMusics('local')).map(music => music.id) },
    async remove(songIds) { await events.list_music_remove(listInfo.id, songIds) },
    async update(songIds, mode) { await sourceUpdate(songIds, mode) },
    async detach() {
      return events.list_source_uncollect({ listId: listInfo.id, name: listInfo.name, source: listInfo.source, sourceListId: listInfo.sourceListId, mode: 'keep' })
    },
    async clear() { await events.list_music_clear([listInfo.id]) },
    async reorder(songIds, position) { await events.list_music_update_position(listInfo.id, position, songIds) },
    async editDuringNextSyncWrite(song) { beforeSyncWrite = song },
    async batch(actions) { for (const [command, ...args] of actions) await commands[command](...args) },
    async state() {
      const lists = await database.getAllUserList()
      const musicInfos = await database.getListMusics(listInfo.id)
      const sourceSyncState = revision === 'release' ? undefined : await database.getSourceListSyncState(listInfo.id)
      return { lists, musicInfos, sourceSyncState }
    },
    async fullData() { return database.getListDataForSync(true) },
    async legacyData() {
      if (revision !== 'release') return database.getListDataForSync(false)
      // v0.0.10 的 getLocalListData 逐表取数，按协议字段顺序组装目录，歌曲保持旧端原样。
      const defaultList = await database.getListMusics('default')
      const loveList = await database.getListMusics('love')
      const userList = []
      for (const { id, name, source, sourceListId, locationUpdateTime } of await database.getAllUserList()) {
        userList.push({ id, name, source, sourceListId, locationUpdateTime, list: await database.getListMusics(id) })
      }
      return { defaultList, loveList, userList }
    },
    async exit() { setImmediate(() => app.exit(0)) },
  }
  process.on('message', async({ id, command, args }) => {
    try {
      const result = await commands[command](...args)
      process.send({ id, result })
    } catch (error) {
      process.send({ id, error: String(error.stack ?? error) })
    }
  })
  process.send({ ready: true })
}

async function freePort() {
  const listener = net.createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  return port
}

async function relay(targetPort) {
  const connections = new Set()
  let paused = false
  let offline = false
  let byteCount = 0
  const server = net.createServer(client => {
    if (offline) return client.destroy()
    const upstream = net.connect(targetPort, '127.0.0.1')
    const sockets = [client, upstream]
    connections.add(sockets)
    const close = () => {
      connections.delete(sockets)
      for (const socket of sockets) socket.destroy()
    }
    for (const socket of sockets) {
      socket.on('error', close)
      socket.on('close', close)
      socket.on('data', data => { byteCount += data.length })
    }
    client.pipe(upstream)
    upstream.pipe(client)
    if (paused) for (const socket of sockets) socket.pause()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    pause() { paused = true; for (const sockets of connections) for (const socket of sockets) socket.pause() },
    pauseReplies() { for (const [, upstream] of connections) upstream.pause() },
    resume() { paused = false; for (const sockets of connections) for (const socket of sockets) socket.resume() },
    disconnect() { for (const sockets of connections) for (const socket of sockets) socket.destroy() },
    cut() { offline = true; this.disconnect() },
    restore() { offline = false },
    get bytes() { return byteCount },
    async close() { this.disconnect(); await new Promise(resolve => server.close(resolve)) },
  }
}

async function instance(root, name, dist, revision) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const logfile = path.join(root, `${name}-${revision}.log`)
  const log = fs.openSync(logfile, 'a')
  const child = spawn(require('electron'), ['--user-data-dir=' + dir, '--mute-audio', __filename], {
    env: { ...process.env, LX_SYNC_TEST_PROFILE: dir, LX_SYNC_TEST_DIST: dist, LX_SYNC_TEST_REVISION: revision },
    stdio: ['ignore', log, log, 'ipc'],
  })
  fs.closeSync(log)
  let serial = 0
  const waiting = new Map()
  let ready
  const starting = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name}: startup timeout`)), 30000)
    ready = () => { clearTimeout(timer); resolve() }
    child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`${name}: terminated at startup (${code ?? signal})`)) })
  })
  child.on('message', message => {
    if (message.ready) return ready()
    const pending = waiting.get(message.id)
    if (!pending) return
    waiting.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) pending.reject(new Error(`${name}: ${message.error}`))
    else pending.resolve(message.result)
  })
  child.on('exit', (code, signal) => {
    for (const pending of waiting.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`${name}: exited (${code ?? signal})`))
    }
    waiting.clear()
  })
  const call = (command, ...args) => new Promise((resolve, reject) => {
    if (!child.connected) return reject(new Error(`${name}: disconnected`))
    const id = ++serial
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${name}: ${command} timeout`)) }, 30000)
    waiting.set(id, { timer, resolve, reject })
    child.send({ id, command, args })
  })
  const exit = async() => {
    if (child.exitCode !== null || child.signalCode) return
    const ended = new Promise(resolve => child.once('exit', resolve))
    try { await call('exit') } catch {}
    const timer = setTimeout(() => child.kill(), 3000)
    await ended
    clearTimeout(timer)
  }
  try { await starting } catch (error) { child.kill(); throw error }
  return { name, dir, revision, logfile, call, exit }
}

async function waitFor(label, check, timeout = 12000) {
  const deadline = Date.now() + timeout
  let actual
  while (Date.now() < deadline) {
    actual = await check()
    if (actual === true) return
    await delay(80)
  }
  throw new Error(`${label}: ${JSON.stringify(actual)}`)
}

async function connected(server, client) {
  await waitFor('同步连接就绪', async() => {
    const [a, b] = await Promise.all([server.call('status'), client.call('status')])
    return a.server.count === 1 && b.client.status ? true : [a, b]
  }, 20000)
}

async function disconnected(server, client) {
  await client.call('disconnect')
  await waitFor('客户端断开', async() => {
    const [a, b] = await Promise.all([server.call('status'), client.call('status')])
    return a.server.count === 0 && !b.client.status ? true : [a, b]
  })
}

async function converged(label, server, client, expected, full = true) {
  await waitFor(label, async() => {
    const [a, b] = await Promise.all([server.call('state'), client.call('state')])
    const actual = [ids(a), ids(b)]
    if (actual.every(list => same(sorted(list), sorted(expected))) && (!full || (same(actual[0], actual[1]) && same(a.sourceSyncState, b.sourceSyncState)))) return true
    return { actual, serverState: a.sourceSyncState, clientState: b.sourceSyncState }
  })
  if (server.revision === 'new') await waitFor(`${label} 的共同快照`, async() => {
    const local = await server.call('fullData')
    if (full && !same(local, await client.call('fullData'))) return '来源状态或歌曲顺序尚未一致'
    const key = digest(local)
    try {
      const info = JSON.parse(fs.readFileSync(path.join(server.dir, 'LxDatas/sync/server/list/snapshotInfo.json'), 'utf8'))
      const { server: status } = await server.call('status')
      const confirmed = info.clients[status.clientIds[0]]?.snapshotKey
      return status.count === 1 && confirmed === key ? true : { key, confirmed }
    } catch { return '等待读取已保存的快照' }
  })
  console.log(`PASS ${label}`)
}

async function checkPositionSync(label, link, server, client, originalIds, full) {
  await client.call('createLocalList')
  await waitFor(label + ' 建立本地歌单', async() => (await server.call('state')).lists.some(list => list.id === 'local'))
  await client.call('moveOtherList')
  await waitFor(label + ' 仅移动另一歌单', async() => (await server.call('state')).lists[1]?.id === listInfo.id)
  await converged(label + ' 未移动的无来源歌单也能确认快照', server, client, originalIds, full)
  const locations = state => state.lists.map(({ id, locationUpdateTime }) => [id, locationUpdateTime])
  const checkPosition = async(position, sender) => {
    await sender.call('moveList', position)
    await waitFor(label + ' 移动歌单的时间和位置', async() => {
      const [a, b] = await Promise.all([server.call('state'), client.call('state')])
      const moved = a.lists[position]
      // v0.0.10 服务端没有元数据回读和条件合并。在线核对双方位置、名称及各自的时间，重连后再核对精确时间。
      if (server.revision === 'release') {
        const names = state => state.lists.map(({ id, name }) => [id, name])
        const timed = state => state.lists.every(item => Number.isSafeInteger(item.locationUpdateTime) && item.locationUpdateTime > 0)
        return moved?.id === 'local' && timed(a) && timed(b) && same(names(a), names(b)) ? true : [a.lists, b.lists]
      }
      return moved?.id === 'local' && moved.locationUpdateTime && same(locations(a), locations(b)) ? true : [a.lists, b.lists]
    })
    await converged(label + ' 歌单位置同步 ' + sender.name, server, client, originalIds, full)
  }
  for (const sender of [client, server]) {
    const name = '改名后的本地歌单-' + sender.name
    await sender.call('renameLocalList', name)
    await waitFor(label + ' 无来源歌单改名', async() => (await (sender === server ? client : server).call('state')).lists.some(item => item.name === name))
  }
  await checkPosition(0, client)
  await checkPosition(1, server)
  if (server.revision === 'new' && (client.revision === 'release' || client.revision === 'previous')) {
    const name = '旧客户端回读后改名-' + label
    await client.call('renameAfterPositionRead', name)
    await server.call('moveList', 0)
    await waitFor(label + ' 对端在改名后再次读取', async() => (await client.call('positionReads')) >= 2)
    const list = (await client.call('state')).lists[0]
    assert.equal(list.id, 'local')
    assert.equal(list.name, name, '旧客户端刚改的名字不能被移动校时覆盖')
    await client.call('renameLocalList', list.name)
    await waitFor(label + ' 改名送达', async() => (await server.call('state')).lists[0].name === name)
    await converged(label + ' 移动后不覆盖旧客户端改名', server, client, originalIds, full)
    await checkPosition(1, server)
  }
  // 只暂停服务端到客户端的方向，让旧端先提交移动，再在回执到达前改名。
  const concurrentName = '回执前改名-' + label
  if (server.revision !== 'new') {
    link.pauseReplies()
    try {
      await client.call('moveList', 0)
      await waitFor(label + ' 服务端已移动', async() => (await server.call('state')).lists[0]?.id === 'local')
      await server.call('renameLocalList', concurrentName)
    } finally {
      link.resume()
    }
    await waitFor(label + ' 等待移动回执期间的改名与时间一致', async() => {
      const [a, b] = await Promise.all([server.call('state'), client.call('state')])
      const local = a.lists[0]
      return local?.id === 'local' && local.name === concurrentName && b.lists[0]?.name === concurrentName &&
        local.locationUpdateTime === b.lists[0].locationUpdateTime ? true : [a.lists, b.lists]
    })
  }
  await client.call('editLocalList', true)
  await waitFor(label + ' 在线加歌', async() => same(await server.call('localSongs'), ['X']))
  await converged(label + ' 在线新增 X 后推进共同快照', server, client, originalIds, full)
  if (server.revision !== 'new') {
    for (const peer of [server, client]) assert.equal((await peer.call('state')).lists[0].name, concurrentName)
    console.log(`PASS ${label} 移动回执不覆盖旧服务端改名`)
  }
  // 导入前双方各有一个尚未同步到另一端的普通歌单，分别覆盖缺单和重名 ID。
  const imports = []
  for (const sender of [server, client].filter(instance => instance.revision === 'new')) {
    const receiver = sender === server ? client : server
    const existing = 'existing-' + sender.name
    const added = 'added-' + sender.name
    const ids = [existing, added]
    const name = '保留的名字-' + receiver.name
    await sender.call('createWithoutSending', existing, existing)
    await receiver.call('createWithoutSending', added, name)
    await sender.call('importMissingLists', ids)
    const restored = [[existing, existing, ['restored-' + existing]], [added, name, ['restored-' + added]]]
    imports.push({ ids, restored })
    await waitFor(label + ' 批量导入后两端歌单和歌曲都可达', async() => {
      const [a, b] = await Promise.all([receiver.call('restoredLists', ids), sender.call('restoredLists', ids)])
      // v0.0.11 服务端无回执接口，在正常重连后同步名称。
      return same(a, restored) && (server.revision === 'previous'
        ? b.length === restored.length && b.every((item, i) => same(item[2], restored[i][2]))
        : same(b, restored)) ? true : [a, b]
    })
    await converged(label + ' 批量导入补建缺失歌单并保留已有名称 ' + sender.name, server, client, originalIds, full)
  }
  await disconnected(server, client)
  await client.call('editLocalList', false)
  if (full) await client.call('moveList', 0)
  const offlineMove = full && (await client.call('state')).lists[0]
  await client.call('connect', link.port)
  await connected(server, client)
  await waitFor(label + ' 重连不恢复 X', async() => {
    const local = await Promise.all([server.call('localSongs'), client.call('localSongs')])
    return local.every(songs => songs.length === 0) ? true : local
  })
  await converged(label + ' 离线删除 X 重连', server, client, originalIds, full)
  const [a, b] = await Promise.all([server.call('state'), client.call('state')])
  for (const { ids, restored } of imports) {
    for (const peer of [server, client]) assert.deepEqual(await peer.call('restoredLists', ids), restored, '重连后保留已导入的普通歌单和原名称')
  }
  assert.deepEqual(locations(a), locations(b), '重连后双方歌单位置和时间完全相同')
  if (offlineMove) {
    assert.equal(offlineMove.id, 'local')
    assert.deepEqual((await server.call('state')).lists[0], offlineMove, '重连保留较新的离线移动时间和位置')
  }
}

async function overlapping(link, server, client, left, right) {
  link.pause()
  try { await Promise.all([server.call('batch', left), client.call('batch', right)]) }
  finally { link.resume() }
}

async function run() {
  const current = path.join(__dirname, '../dist')
  const [legacy, previous, v12] = process.argv.slice(2).map(dir => path.resolve(dir))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-device-sync-'))
  console.log(`测试目录 ${root}`)
  const processes = []
  const relays = []
  let success = false
  try {
    const port = await freePort()
    const link = await relay(port)
    relays.push(link)
    let server = await instance(root, 'modern-server', current, 'new')
    processes.push(server)
    let client = await instance(root, 'modern-client', current, 'new')
    processes.push(client)
    await server.call('seed', ['a', 'b', 'c', 'd'])
    const code = await server.call('startServer', port)
    await client.call('connect', link.port, code)
    await connected(server, client)
    await converged('新版初始真实同步', server, client, ['a', 'b', 'c', 'd'])
    await checkPositionSync('新版', link, server, client, ['a', 'b', 'c', 'd'], true)

    // 第一项已在服务端落库，但其读回请求还没送达时，客户端继续清空。
    link.pauseReplies()
    try {
      await client.call('addRule', 'queued-rule')
      await waitFor('服务端已收到第一条规则', async() => same(await server.call('rules'), ['queued-rule']))
      await client.call('clearRules')
    } finally {
      link.resume()
    }
    await waitFor('不喜欢规则连续新增后清空', async() => same(await server.call('rules'), ['']))
    await disconnected(server, client)
    await client.call('connect', link.port)
    await connected(server, client)
    for (const device of [server, client]) assert.deepEqual(await device.call('rules'), [''])
    console.log('PASS 首条规则回执前清空，重连后仍为空')

    await disconnected(server, client)
    await server.call('addRule', 'server-rule')
    await client.call('addRule', 'client-rule')
    await client.call('editBeforeRuleWrite', 'during-rule-write')
    await client.call('connect', link.port)
    await connected(server, client)
    const expectedRules = ['client-rule', 'during-rule-write', 'server-rule']
    for (const device of [server, client]) assert.deepEqual(await device.call('rules'), expectedRules)
    await client.call('addRule', 'live-rule')
    await waitFor('重连后实时规则', async() => same(await server.call('rules'), sorted([...expectedRules, 'live-rule'])))
    console.log('PASS 规则空基线、重连期间并发新增和后续实时同步')

    await overlapping(link, server, client,
      [['add', ['server-add']], ['remove', ['b']]],
      [['add', ['client-add']], ['remove', ['c']]])
    await converged('新版实时并发增删', server, client, ['a', 'd', 'server-add', 'client-add'])

    await overlapping(link, server, client,
      [['update', ['a', 'b', 'c', 'cloud']]],
      [['add', ['local-during-update']], ['remove', ['d']]])
    await converged('来源更新与另一端编辑交错', server, client, ['a', 'cloud', 'server-add', 'client-add', 'local-during-update'])

    await disconnected(server, client)
    await Promise.all([
      server.call('batch', [['add', ['server-offline']], ['remove', ['a']]]),
      client.call('batch', [['add', ['client-offline']], ['remove', ['server-add']]]),
    ])
    await client.exit()
    client = await instance(root, 'modern-client', current, 'new')
    processes.push(client)
    await client.call('connect', link.port)
    await connected(server, client)
    await converged('离线双方编辑、客户端重启并重连', server, client, ['cloud', 'client-add', 'local-during-update', 'server-offline', 'client-offline'])
    await server.call('update', ['a', 'b', 'c', 'd', 'cloud-new'])
    await converged('重连后来源更新仍保留本地意图', server, client, ['cloud-new', 'client-add', 'local-during-update', 'server-offline', 'client-offline'])

    const existing = ['cloud-new', 'client-add', 'local-during-update', 'server-offline', 'client-offline']
    await overlapping(link, server, client, [['add', ['same-song']]], [['add', ['same-song']]])
    await converged('两端并发添加同一歌曲只保留一份', server, client, [...existing, 'same-song'])
    await overlapping(link, server, client, [['remove', ['same-song']]], [['add', ['same-song']]])
    await converged('已有歌曲的重复添加不会取消对端删除', server, client, existing)
    await server.call('add', ['same-song'])
    await converged('重新加入被删除的歌曲', server, client, [...existing, 'same-song'])
    await overlapping(link, server, client, [['remove', ['same-song']]], [['remove', ['same-song']], ['add', ['same-song']]])
    await converged('实际删除后重新加入的同一歌曲同步收敛', server, client, [...existing, 'same-song'])

    await overlapping(link, server, client, [['update', ['fresh', 'other'], 'overwrite']], [['add', ['during-overwrite']]])
    await converged('显式覆盖重置旧意图并保留另一端并发新增', server, client, ['fresh', 'other', 'during-overwrite'])
    await overlapping(link, server, client, [['clear']], [['add', ['during-clear']]])
    await converged('清空歌单只清除已知歌曲并保留另一端并发新增', server, client, ['during-clear'])
    await server.call('update', ['a', 'b'], 'overwrite')
    await converged('断网测试准备', server, client, ['a', 'b'])
    const prompts = (await server.call('status')).selectModeCount
    link.cut()
    await waitFor('真实 TCP 连接中断', async() => (await server.call('status')).server.count === 0)
    await Promise.all([server.call('add', ['server-cut']), client.call('add', ['client-cut'])])
    await client.call('editDuringNextSyncWrite', 'during-sync-write')
    link.restore()
    await connected(server, client)
    await converged('真实断网自动重连、同步写入竞态及重试', server, client, ['a', 'b', 'server-cut', 'client-cut', 'during-sync-write'])
    assert.equal((await client.call('status')).concurrentWrites, 1)
    assert.equal((await server.call('status')).selectModeCount, prompts)
    await overlapping(link, server, client, [['reorder', ['b'], 0]], [['add', ['during-reorder']]])
    await converged('手动排序与另一端新增交错', server, client, ['a', 'b', 'server-cut', 'client-cut', 'during-sync-write', 'during-reorder'])
    const reordered = await server.call('state')
    assert.equal(ids(reordered)[0], 'b')
    assert.equal(reordered.sourceSyncState.preserveLocalOrder, true)
    await disconnected(server, client)
    await server.call('stopServer')
    await server.exit()
    await client.call('add', ['during-server-restart'])
    server = await instance(root, 'modern-server', current, 'new')
    processes.push(server)
    await server.call('add', ['server-restart-add'])
    await server.call('startServer', port)
    await client.call('connect', link.port)
    await connected(server, client)
    await converged('服务端重启后凭旧授权和共同快照同步', server, client, ['a', 'b', 'server-cut', 'client-cut', 'during-sync-write', 'during-reorder', 'during-server-restart', 'server-restart-add'])
    assert.equal((await server.call('status')).selectModeCount, 0)
    assert.ok(link.bytes > 0)
    const beforeKeep = ids(await client.call('state'))
    assert.equal(await client.call('detach'), true)
    await converged('取消收藏并保留本地歌单，双方均解除来源关联', server, client, beforeKeep)
    for (const peer of [server, client]) {
      const state = await peer.call('state')
      assert.equal(state.sourceSyncState, undefined)
      assert.ok(state.lists.some(list => list.id === listInfo.id && !list.source && !list.sourceListId))
      assert.deepEqual(ids(state), beforeKeep)
    }
    await disconnected(server, client)
    await server.call('stopServer')
    await client.exit()
    await server.exit()
    await link.close()
    if (legacy) {
      await numericLegacyServer(root, current, legacy, processes, relays)
      await numericDirectory(root, current, legacy, 'release', processes, relays)
      await numericDirectory(root, current, legacy, 'release', processes, relays, true)
      await numericLegacyClient(root, current, legacy, processes, relays)
      await legacyLocalDeletion(root, current, legacy, processes, relays)
      await mixed(root, current, legacy, 'release', processes, relays)
    }
    for (const [dir, revision] of [[previous, 'previous'], [v12, 'v12']]) {
      if (!dir) continue
      await numericDirectory(root, current, dir, revision, processes, relays)
      await numericDirectory(root, current, dir, revision, processes, relays, true)
      for (const modernHost of [true, false]) await legacySnapshot(root, current, dir, revision, processes, relays, modernHost)
      await mixed(root, current, dir, revision, processes, relays)
    }
    success = true
  } finally {
    for (const link of relays.reverse()) await link.close().catch(() => {})
    for (const proc of processes.reverse()) await proc.exit().catch(() => {})
    if (success) fs.rmSync(root, { recursive: true, force: true })
    else console.error(`保留隔离测试日志 ${root}`)
  }
}

async function numericLegacyClient(root, current, legacy, processes, relays) {
  const port = await freePort()
  const link = await relay(port)
  relays.push(link)
  const server = await instance(root, 'numeric-host', current, 'new')
  processes.push(server)
  const client = await instance(root, 'numeric-peer', legacy, 'release')
  processes.push(client)
  await client.call('seedNumericSource')
  const code = await server.call('startServer', port)
  await client.call('connect', link.port, code)
  await connected(server, client)
  const confirmed = async ids => waitFor('旧端数字来源歌单 ' + ids.join(','), async() => {
    const { server: status } = await server.call('status')
    const a = await server.call('numericSource')
    const b = await client.call('numericSource')
    const file = path.join(server.dir, 'LxDatas/sync/server/list/snapshotInfo.json')
    if (!a || !b || !status.count || !fs.existsSync(file)) return [a, b]
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).clients[status.clientIds[0]]
    return (same(sorted(a.ids), ids) && same(sorted(b.ids), ids) && (ids.length === 1 || a.state) &&
      saved?.snapshotKey === digest(await server.call('fullData'))) || [a, b, !!saved?.snapshotKey]
  })
  await confirmed(['a'])
  await overlapping(link, server, client, [['addNumericSource']], [['replaceNumericSource']])
  await confirmed(['a', 'b', 'c'])
  await disconnected(server, client)
  await server.call('stopServer')
  await client.exit()
  await server.exit()
  await link.close()
  console.log('PASS v0.0.10 数字来源歌单基线和并发增改')
}

async function legacyLocalDeletion(root, current, legacy, processes, relays) {
  const port = await freePort()
  const link = await relay(port)
  relays.push(link)
  const server = await instance(root, 'layout-host', current, 'new')
  processes.push(server)
  const client = await instance(root, 'layout-peer', legacy, 'release')
  processes.push(client)
  await server.call('createWithoutSending', 'other', 'other')
  const code = await server.call('startServer', port)
  await client.call('connect', link.port, code)
  await connected(server, client)
  const confirmed = expected => waitFor('v0.0.10 普通歌单 ' + expected.join(','), async() => {
    const { server: status } = await server.call('status')
    if (!status.count || !same(await server.call('localSongs'), expected) || !same(await client.call('localSongs'), expected)) return false
    const file = path.join(server.dir, 'LxDatas/sync/server/list/snapshotInfo.json')
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).clients[status.clientIds[0]]
    return saved?.snapshotKey === digest(await server.call('fullData'))
  })
  await client.call('createLocalList')
  await client.call('editLocalList', true)
  await confirmed(['X'])
  await client.call('addNonCanonical', 'b')
  await confirmed(['X', 'b'])
  await disconnected(server, client)
  await client.call('removeLocalSong', 'b')
  await client.call('connect', link.port)
  await connected(server, client)
  await confirmed(['X'])
  await disconnected(server, client)
  await server.call('stopServer')
  await client.exit()
  await server.exit()
  await link.close()
  console.log('PASS v0.0.10 普通歌单省略来源字段、非规范歌曲键序和离线删除')
}

// 首次握手前在旧端创建缺省来源的歌单。必须等到设备基线落盘，短暂在线不足以证明同步成功。
async function legacySnapshot(root, current, older, revision, processes, relays, modernHost) {
  const port = await freePort()
  const link = await relay(port)
  relays.push(link)
  const label = revision + (modernHost ? '-old-client' : '-old-server')
  const old = await instance(root, label + '-old', older, revision)
  processes.push(old)
  const modern = await instance(root, label + '-new', current, 'new')
  processes.push(modern)
  const server = modernHost ? modern : old
  let client = modernHost ? old : modern
  await old.call('createLocalList')
  const evict = !modernHost && revision === 'v12'
  if (evict) for (let i = 0; i < 16; i++) await old.call('createWithoutSending', 'extra' + i, 'other' + i)
  await old.call('addNonCanonical', 'a')
  const code = await server.call('startServer', port)
  await client.call('connect', link.port, code)
  const confirmed = async expected => {
    const stored = expected.map(id => typeof id === 'number' ? id.toFixed(1) : id)
    await waitFor(label + ' 核对摘要与基线 ' + expected.join(','), async() => {
      const { server: status } = await server.call('status')
      if (!status.count || !same(await client.call('localSongs'), stored) || !same(await server.call('localSongs'), modernHost ? stored : expected)) return false
      const file = path.join(server.dir, 'LxDatas/sync/server/list/snapshotInfo.json')
      if (!fs.existsSync(file)) return false
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')).clients[status.clientIds[0]]
      return saved?.snapshotKey === digest(await server.call('fullData'))
    })
  }
  await confirmed(['a'])
  await modern.call('trimSongs')
  await old.call('addNonCanonical', 'b')
  await confirmed(['a', 'b'])
  if (evict) {
    await client.call('editLocalList', true)
    await confirmed(['a', 'b', 'X'])
    await client.call('editLocalList', false)
    await confirmed(['a', 'b'])
    const hot = digest(await old.call('fullData'))
    await old.call('evictSongs')
    assert.notEqual(digest(await old.call('fullData')), hot, '旧端冷读必须确实发生布局变化')
  }
  await (evict ? old : client).call('editLocalList', true)
  await confirmed(['a', 'b', 'X'])
  await disconnected(server, client)
  await client.call('editLocalList', false)
  await client.call('connect', link.port)
  await connected(server, client)
  await confirmed(['a', 'b'])
  assert.deepEqual(await server.call('localSongs'), ['a', 'b'])
  await old.call('addNonCanonical', 7)
  await confirmed(['a', 'b', 7])
  await modern.call('trimSongs')
  await old.call('addNonCanonical', '7')
  await confirmed(['a', 'b', 7, '7'])
  await modern.call('removeLocalSong', '7.0')
  await confirmed(['a', 'b', '7'])
  if (!modernHost) {
    await old.call('addNumeric')
    await confirmed(['a', 'b', '7', 7])
    await disconnected(server, client)
    await client.exit()
    await old.call('removeLocalSong', 7)
    client = await instance(root, label + '-new', current, 'new')
    processes.push(client)
    await client.call('connect', link.port)
    await connected(server, client)
    await confirmed(['a', 'b', '7'])
    if (evict) {
      await old.call('addNumeric')
      await confirmed(['a', 'b', '7', 7])
      await old.call('evictSongs')
      assert.deepEqual(await old.call('localSongs'), ['a', 'b', '7', '7.0'])
      await client.call('removeLocalSong', '7.0')
      await confirmed(['a', 'b', '7'])
      await disconnected(server, client)
      await old.call('evictSongs')
      await client.call('connect', link.port)
      await confirmed(['a', 'b', '7'])
      console.log('PASS v0.0.12 旧服务端在线冷读后删除数字成员，重连仍保留同名字符串')
      // 这次由新版客户端离线删除，旧服务端淘汰热缓存后只认识 SQLite 的文本键。
      await old.call('addNumeric')
      await confirmed(['a', 'b', '7', 7])
      await disconnected(server, client)
      await client.call('removeLocalSong', '7.0')
      await client.exit()
      await old.call('evictSongs')
      assert.deepEqual(await old.call('localSongs'), ['a', 'b', '7', '7.0'])
      await old.call('addNonCanonical', 'concurrent')
      client = await instance(root, label + '-new', current, 'new')
      processes.push(client)
      await client.call('connect', link.port)
      await connected(server, client)
      await confirmed(['a', 'b', '7', 'concurrent'])
      console.log('PASS v0.0.12 服务端冷读数字键，新客户端重启后保留离线删除、同名文本键和并发新增')
    }
  }
  await disconnected(server, client)
  await server.call('stopServer')
  await client.exit()
  await server.exit()
  await link.close()
  console.log('PASS', label, '缺省来源、歌曲键序、数字 ID、清缓存、双向追加与离线删除重连')
}

async function mixed(root, current, older, revision, processes, relays) {
  for (const modernServer of [true, false]) {
    const port = await freePort()
    const link = await relay(port)
    relays.push(link)
    const label = `${revision}-${modernServer ? 'client' : 'server'}`
    const server = await instance(root, `${label}-host`, modernServer ? current : older, modernServer ? 'new' : revision)
    processes.push(server)
    let client = await instance(root, `${label}-peer`, modernServer ? older : current, modernServer ? revision : 'new')
    processes.push(client)
    const modern = modernServer ? server : client
    const old = modernServer ? client : server
    // 先由新版建立来源快照，再由旧版接收相同的歌曲。
    await modern.call('seed', ['a', 'b', 'c'])
    const code = await server.call('startServer', port)
    await client.call('connect', link.port, code)
    await connected(server, client)
    await converged(`${label} 初始同步`, server, client, ['a', 'b', 'c'], false)
    const [modernData, oldData] = await Promise.all([modern.call('legacyData'), old.call('legacyData')])
    assert.ok(modernData.userList.every(list => !Object.hasOwn(list, 'sourceSyncState')))
    assert.equal(JSON.stringify(modernData), JSON.stringify(oldData), label + ' 初始同步的旧版协议字节')
    if (revision !== 'release') assert.equal(digest(await modern.call('fullData')), digest(await old.call('fullData')), label + ' 来源状态摘要')
    await checkPositionSync(label, link, server, client, ['a', 'b', 'c'], false)
    await overlapping(link, modern, old,
      [['update', ['a', 'c', 'cloud']]],
      [['add', ['legacy-add']], ['remove', ['c']]])
    await converged(`${label} 新版来源合并与旧版增删交错`, server, client, ['a', 'cloud', 'legacy-add'], false)
    await disconnected(server, client)
    await Promise.all([
      modern.call('add', ['modern-offline']),
      old.call('batch', [['add', ['legacy-offline']], ['remove', ['a']]]),
    ])
    await client.call('connect', link.port)
    await connected(server, client)
    await converged(`${label} 离线编辑后重连`, server, client, ['cloud', 'legacy-add', 'modern-offline', 'legacy-offline'], false)
    await modern.call('update', ['a', 'b', 'c', 'cloud-next'])
    await converged(`${label} 重连后再次合并来源`, server, client, ['b', 'cloud-next', 'legacy-add', 'modern-offline', 'legacy-offline'], false)
    if (revision !== 'release') {
      await overlapping(link, modern, old, [['add', ['during-legacy-merge']]], [['update', ['b', 'cloud-legacy']]])
      await waitFor(`${label} 旧版来源合并与新版新增交错`, async() => {
        const [a, b] = await Promise.all([server.call('state'), client.call('state')])
        return ids(a).includes('during-legacy-merge') && same(sorted(ids(a)), sorted(ids(b))) ? true : { server: ids(a), client: ids(b) }
      })
      assert.ok((await modern.call('state')).sourceSyncState.localAddedIds.includes('during-legacy-merge'))
      await converged(`${label} 旧版来源合并与新版新增交错`, server, client, ids(await server.call('state')), false)
    }
    if (revision === 'release' && modernServer) {
      await overlapping(link, modern, old, [['add', ['during-legacy-overwrite']]], [['update', ['legacy-replacement']]])
      await converged('旧版完整覆盖与新版并发新增', server, client, ['legacy-replacement', 'during-legacy-overwrite'], false)
      await disconnected(server, client)
      await client.exit()
      const authFile = path.join(client.dir, 'LxDatas/sync/client/syncAuthKey.json')
      let legacyAuthValid = false
      try { legacyAuthValid = Object.keys(JSON.parse(fs.readFileSync(authFile, 'utf8'))).length > 0 } catch {}
      client = await instance(root, `${label}-peer`, current, 'new')
      processes.push(client)
      assert.deepEqual(sorted(ids(await client.call('state'))), sorted(['legacy-replacement', 'during-legacy-overwrite']))
      if (legacyAuthValid) await client.call('connect', link.port)
      else {
        await assert.rejects(client.call('connect', link.port), /Missing auth code/)
        await client.call('connect', link.port, code)
        console.log('PASS 旧版无效授权缓存升级后重新配对')
      }
      await connected(server, client)
      await converged('旧版 v2 数据目录升级后重新联机', server, client, ['legacy-replacement', 'during-legacy-overwrite'])
      await client.call('update', ['legacy-replacement', 'new-after-upgrade'])
      await converged('旧版数据升级后来源合并', server, client, ['legacy-replacement', 'new-after-upgrade', 'during-legacy-overwrite'])
    }
    assert.ok(link.bytes > 0)
    await disconnected(server, client)
    await server.call('stopServer')
    await client.exit()
    await server.exit()
    await link.close()
  }
}

async function numericLegacyServer(root, current, legacy, processes, relays) {
  const port = await freePort()
  const link = await relay(port)
  relays.push(link)
  const server = await instance(root, 'v10-number-server', legacy, 'release')
  const client = await instance(root, 'v10-number-client', current, 'new')
  processes.push(server, client)
  await server.call('createLocalList')
  await server.call('addNonCanonical', '7')
  await server.call('addNumeric')
  const code = await server.call('startServer', port)
  await client.call('connect', link.port, code)
  await connected(server, client)
  assert.deepEqual(await client.call('localSongs'), ['7', '7.0'])
  await disconnected(server, client)
  await server.call('removeLocalSong', 7)
  await client.call('connect', link.port)
  await connected(server, client)
  for (const peer of [server, client]) assert.deepEqual(await peer.call('localSongs'), ['7'])
  await disconnected(server, client)
  await server.call('stopServer')
  await client.exit()
  await server.exit()
  await link.close()
  console.log('PASS v0.0.10 旧服务端离线删除数字歌曲，保留同名字符串')
}

async function numericDirectory(root, current, older, revision, processes, relays, source = false) {
  const port = await freePort()
  const link = await relay(port)
  relays.push(link)
  const label = revision + (source ? '-number-source' : '-number-directory')
  let server, client
  const start = async() => {
    server = await instance(root, label + '-server', older, revision)
    processes.push(server)
    client = await instance(root, label + '-client', current, 'new')
    processes.push(client)
  }
  const stop = async() => {
    await disconnected(server, client)
    await server.call('stopServer')
    await client.exit()
    await server.exit()
  }
  const check = async(expected, key) => {
    await connected(server, client)
    await waitFor(label + ' 真实共同快照', async() => {
      const { server: status } = await server.call('status')
      const file = path.join(server.dir, 'LxDatas/sync/server/list/snapshotInfo.json')
      if (!fs.existsSync(file)) return false
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')).clients[status.clientIds[0]]
      const data = await server.call(revision === 'release' ? 'legacyData' : 'fullData')
      const members = data.userList[0].list.map(song => song.id)
      return saved?.snapshotKey === digest(data) && same(sorted(members), sorted(expected)) ? true : members
    })
    if (source && revision !== 'release') {
      const state = async peer => (await peer.call('fullData')).userList[0].sourceSyncState
      assert.deepEqual(await state(client), await state(server))
      if (key === '42.0') assert.deepEqual((await state(client)).localRemovedIds, [])
    }
    for (const peer of [server, client]) {
      const { id, ids } = await peer.call('numericSource')
      assert.equal(id, peer === server ? key : '42.0')
      assert.deepEqual(sorted(ids), sorted(expected), label)
    }
  }
  await start()
  const readd = source && revision !== 'release'
  await server.call(readd ? 'seedRemovedSource' : source ? 'seedNumericSource' : 'seedNumericList')
  if (readd) assert.deepEqual((await server.call('fullData')).userList[0].sourceSyncState.localRemovedIds, ['b', 'd'])
  const code = await server.call('startServer', port)
  await client.call('connect', link.port, code)
  await check(source ? ['a'] : ['a', 'b', 'c'], 42)
  await stop()
  await start()
  await client.call('editNumericList', source ? null : 'b', 'x')
  await server.call('editNumericList', source ? null : 'c', 'y')
  if (readd) {
    await client.call('editNumericList', null, 'b')
    await server.call('editNumericList', null, 'd')
  }
  const expected = readd ? ['a', 'b', 'd', 'x', 'y'] : ['a', 'x', 'y']
  await server.call('startServer', port)
  await client.call('connect', link.port)
  await check(expected, '42.0')
  await disconnected(server, client)
  await client.call('connect', link.port)
  await check(expected, '42.0')
  await stop()
  await link.close()
  console.log('PASS', label, source ? '数字来源歌单双方重启后保留并发编辑，重连快照一致' : '数字目录双方重启后保留离线增删，重连快照一致')
}
