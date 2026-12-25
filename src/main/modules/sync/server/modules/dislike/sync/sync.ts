import { removeSelectModeListener, sendCloseSelectMode, sendSelectMode } from '@main/modules/winMain'
import { getUserSpace } from '../../../user'
import { getLocalDislikeData, setLocalDislikeData } from '@main/modules/sync/dislikeEvent'
import { DISLIKE_SYNC_CHANGED, SYNC_CLOSE_CODE } from '@common/constants_sync'
import { toMD5 } from '@common/utils/nodejs'
import { filterRules } from '../utils'

type Socket = LX.Sync.Server.Socket
const version = (rules: string) => toMD5(rules.trim())
const guarded = (socket: Socket) => socket.feature.dislike && socket.feature.dislike.guarded
const changed = (err: unknown) => String(err).includes(DISLIKE_SYNC_CHANGED)
let syncing: Socket | null = null

const getSyncMode = async(socket: Socket) => new Promise<LX.Sync.Dislike.SyncMode>((resolve, reject) => {
  const remove = socket.onClose(err => {
    reject(err)
    sendCloseSelectMode()
    removeSelectModeListener()
  })
  sendSelectMode(socket.keyInfo.deviceName, 'dislike', mode => {
    remove()
    if (mode == null) reject(new Error('cancel'))
    else resolve(mode)
  })
})

// 只应用两端在各自基线上做出的增删。若仅有一端写入成功，下次重试从该端的新版本计算差量。
const merge = (target: string, local: string, remote: string, previousLocal: string, previousRemote: string) => {
  const result = filterRules(target)
  for (const [before, after] of [[previousLocal, local], [previousRemote, remote]]) {
    const old = filterRules(before)
    const next = filterRules(after)
    for (const rule of old) if (!next.has(rule)) result.delete(rule)
    for (const rule of next) if (!old.has(rule)) result.add(rule)
  }
  return [...result].join('\n')
}

const broadcast = async(socket: Socket, data: string) => {
  const { dislikeManage } = getUserSpace(socket.userInfo.name)
  const send = async(client: Socket) => {
    if (guarded(client)) {
      const expected = await dislikeManage.getDeviceCurrentSnapshotKey(client.keyInfo.clientId)
      if (!expected) throw new Error(DISLIKE_SYNC_CHANGED)
      if (await client.remoteQueueDislike.dislike_sync_set_list_data(data, expected) === false) throw new Error(DISLIKE_SYNC_CHANGED)
    } else await client.remoteQueueDislike.onDislikeSyncAction({ action: 'dislike_data_overwrite', data })
    await dislikeManage.confirmDeviceSnapshot(client)
  }
  const tasks: Array<Promise<void>> = []
  socket.broadcast(client => {
    if (socket.keyInfo.clientId === client.keyInfo.clientId || !client.moduleReadys?.dislike || client.userInfo.name !== socket.userInfo.name) return
    tasks.push(send(client).catch(error => {
      client.close(changed(error) ? SYNC_CLOSE_CODE.listChanged : SYNC_CLOSE_CODE.failed)
    }))
  })
  await Promise.all(tasks)
}

const reconcile = async(socket: Socket, checkConnection: () => void) => {
  if (!socket.feature.dislike) throw new Error('dislike feature options not available')
  const { dislikeManage } = getUserSpace(socket.userInfo.name)
  const clientId = socket.keyInfo.clientId
  const baseKey = !socket.feature.dislike.skipSnapshot && await dislikeManage.getDeviceCurrentSnapshotKey(clientId)
  const base = baseKey ? await dislikeManage.snapshotDataManage.getSnapshot(baseKey) : null
  if (baseKey && (base == null || version(base) !== baseKey)) throw new Error('Invalid dislike snapshot')
  const peer = socket.remoteQueueDislike
  let target = base ?? ''
  let previousLocal = target
  let previousRemote = target
  let overwrite = false

  for (let attempt = 0; attempt < 3; attempt++) {
    checkConnection()
    const [remote, local] = await Promise.all([peer.dislike_sync_get_list_data(), getLocalDislikeData()])
    if (typeof remote !== 'string') throw new Error('Missing remote dislike rules')
    checkConnection()
    if (!attempt && base === null && local && remote && local !== remote) {
      const mode = await getSyncMode(socket)
      switch (mode) {
        case 'merge_local_remote': target = merge('', local, remote, '', ''); break
        case 'merge_remote_local': target = merge('', remote, local, '', ''); break
        case 'overwrite_local_remote': target = local; overwrite = true; break
        case 'overwrite_remote_local': target = remote; overwrite = true; break
        case 'cancel': throw new Error('cancel')
        default: throw new Error('Invalid dislike sync mode')
      }
    } else target = merge(target, local, remote, previousLocal, previousRemote)
    previousLocal = local
    previousRemote = remote
    checkConnection()
    const key = version(target)
    try {
      if (remote !== target) {
        if (guarded(socket)) {
          if (await peer.dislike_sync_set_list_data(target, version(remote)) === false) throw new Error(DISLIKE_SYNC_CHANGED)
        } else {
          if (await peer.dislike_sync_get_md5() !== version(remote)) throw new Error(DISLIKE_SYNC_CHANGED)
          await peer.dislike_sync_set_list_data(target)
        }
        previousRemote = target
      }
      checkConnection()
      if (local !== target) {
        await setLocalDislikeData(target, version(local))
        previousLocal = target
        // 即使发起重连的设备在最后确认前掉线，也要把已落库的变更送到其他在线端。
        await broadcast(socket, target)
      }
      if (await dislikeManage.createSnapshot() !== key || await peer.dislike_sync_get_md5() !== key) throw new Error(DISLIKE_SYNC_CHANGED)
      checkConnection()
      if (guarded(socket)) {
        if (await peer.dislike_sync_finished(key) === false) throw new Error(DISLIKE_SYNC_CHANGED)
      } else await peer.dislike_sync_finished()
    } catch (error) {
      if (!changed(error) || overwrite) throw error
      if (attempt === 2) {
        socket.close(SYNC_CLOSE_CODE.listChanged)
        throw error
      }
      continue
    }
    checkConnection()
    socket.moduleReadys.dislike = true
    if (await dislikeManage.createSnapshot() !== key) {
      socket.close(SYNC_CLOSE_CODE.listChanged)
      throw new Error(DISLIKE_SYNC_CHANGED)
    }
    await dislikeManage.updateDeviceSnapshotKey(clientId, key)
    return
  }
}

export const sync = async(socket: Socket) => {
  let disconnected = false
  const checkConnection = () => {
    if (disconnected) throw new Error('disconnected')
  }
  const remove = socket.onClose(() => { disconnected = true })
  try {
    while (true) {
      if (!syncing) break
      checkConnection()
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    checkConnection()
    syncing = socket
    await reconcile(socket, checkConnection)
  } finally {
    remove()
    if (syncing === socket) syncing = null
  }
}
