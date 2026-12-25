import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { registerDislikeActionEvent } from '../../../../dislikeEvent'
import { getUserSpace } from '../../../user'

// let socket: LX.Sync.Server.Socket | null
let unregisterLocalListAction: (() => void) | null


const sendListAction = async(wss: LX.Sync.Server.SocketServer, action: LX.Sync.Dislike.ActionList) => {
  // console.log('sendListAction', action.action)
  const userSpace = getUserSpace()
  for (const client of wss.clients) {
    if (!client.moduleReadys?.dislike) continue
    void client.remoteQueueDislike.onDislikeSyncAction(action).then(async() => {
      await userSpace.dislikeManage.confirmDeviceSnapshot(client)
    }).catch(err => {
      // TODO send status
      client.close(SYNC_CLOSE_CODE.failed)
      // client.moduleReadys.dislike = false
      console.log(err.message)
    })
  }
}

export const registerEvent = (wss: LX.Sync.Server.SocketServer) => {
  // socket = _socket
  // socket.onClose(() => {
  //   unregisterLocalListAction?.()
  //   unregisterLocalListAction = null
  // })
  unregisterEvent()
  unregisterLocalListAction = registerDislikeActionEvent((action) => {
    void sendListAction(wss, action).catch(error => {
      console.error('不喜欢列表同步失败', error)
      for (const client of wss.clients) {
        if (client.moduleReadys?.dislike) client.close(SYNC_CLOSE_CODE.failed)
      }
    })
  })
}

export const unregisterEvent = () => {
  unregisterLocalListAction?.()
  unregisterLocalListAction = null
}
