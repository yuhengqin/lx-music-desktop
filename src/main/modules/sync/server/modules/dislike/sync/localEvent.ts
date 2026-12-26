import { DISLIKE_SYNC_CHANGED, SYNC_CLOSE_CODE } from '@common/constants_sync'
import { registerDislikeActionEvent } from '../../../../dislikeEvent'
import { getUserSpace } from '../../../user'

type Socket = LX.Sync.Server.Socket
let unregisterLocalListAction: (() => void) | null

// RPC 仅在单方向串行调用。收发两侧的下一步都必须等上一次确认的基线落盘。
const pending = new WeakMap<Socket, Promise<void>>()
export const queueDislikeAction = async(client: Socket, run: () => Promise<void>) => {
  const task = (pending.get(client) ?? Promise.resolve()).then(async() => {
    if (client.moduleReadys?.dislike) await run()
  }).catch(error => {
    client.moduleReadys.dislike = false
    const changed = String(error).includes(DISLIKE_SYNC_CHANGED)
    client.close(changed ? SYNC_CLOSE_CODE.listChanged : SYNC_CLOSE_CODE.failed)
    if (!changed) throw error
  })
  pending.set(client, task.catch(() => {}))
  return task
}

export const sendDislikeAction = async(client: Socket, action: LX.Sync.Dislike.ActionList) => {
  await queueDislikeAction(client, async() => {
    const { dislikeManage } = getUserSpace(client.userInfo.name)
    const peer = client.remoteQueueDislike
    if (action.action === 'dislike_music_add') await peer.onDislikeSyncAction(action)
    else {
      const expected = await dislikeManage.getDeviceCurrentSnapshotKey(client.keyInfo.clientId)
      if (!expected) throw new Error(DISLIKE_SYNC_CHANGED)
      if (client.feature.dislike && client.feature.dislike.guarded) {
        const data = action.action === 'dislike_music_clear' ? '' : action.data
        if (await peer.dislike_sync_set_list_data(data, expected) === false) throw new Error(DISLIKE_SYNC_CHANGED)
      } else {
        if (await peer.dislike_sync_get_md5() !== expected) throw new Error(DISLIKE_SYNC_CHANGED)
        await peer.onDislikeSyncAction(action)
      }
    }
    await dislikeManage.confirmDeviceSnapshot(client, { action, receiver: 'client' })
  }).catch(error => { console.error('不喜欢列表同步失败', error) })
}

export const registerEvent = (wss: LX.Sync.Server.SocketServer) => {
  unregisterEvent()
  unregisterLocalListAction = registerDislikeActionEvent(action => {
    for (const client of wss.clients) {
      if (client.moduleReadys?.dislike) void sendDislikeAction(client, action)
    }
  })
}

export const unregisterEvent = () => {
  unregisterLocalListAction?.()
  unregisterLocalListAction = null
}
