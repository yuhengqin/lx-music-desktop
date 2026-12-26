// 这个文件导出的方法将暴露给客户端调用，第一个参数固定为当前 socket 对象
import { DISLIKE_SYNC_CHANGED } from '@common/constants_sync'
import { getUserSpace } from '@main/modules/sync/server/user'
import { handleRemoteDislikeAction, setLocalDislikeData } from '@main/modules/sync/dislikeEvent'
import { queueDislikeAction, sendDislikeAction } from './localEvent'

const handler: LX.Sync.ServerSyncHandlerDislikeActions<LX.Sync.Server.Socket> = {
  async onDislikeSyncAction(socket, action) {
    await queueDislikeAction(socket, async() => {
      const currentUserName = socket.userInfo.name
      const currentId = socket.keyInfo.clientId
      const { dislikeManage } = getUserSpace(currentUserName)
      if (action.action === 'dislike_music_clear' || action.action === 'dislike_data_overwrite') {
        // 清空和整表替换只能覆盖发送端上次确认的版本，其他设备的编辑交给重连合并。
        const expected = await dislikeManage.getDeviceCurrentSnapshotKey(currentId)
        if (!expected) throw new Error(DISLIKE_SYNC_CHANGED)
        await setLocalDislikeData(action.action === 'dislike_music_clear' ? '' : action.data, expected)
      } else await handleRemoteDislikeAction(action)
      socket.broadcast(client => {
        if (client.keyInfo.clientId === currentId || !client.moduleReadys?.dislike || client.userInfo.name !== currentUserName) return
        void sendDislikeAction(client, action)
      })
      await dislikeManage.confirmDeviceSnapshot(socket, { action, receiver: 'server' })
    })
  },
}

export default handler
