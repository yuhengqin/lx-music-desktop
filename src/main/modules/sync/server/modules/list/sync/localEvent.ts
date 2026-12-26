import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { getListSyncActionsForPeer, sendListSyncAction, getSourceListOrders, registerListActionEvent, withSourceListOrders } from '../../../../listEvent'
import { getUserSpace } from '../../../user'

// let socket: LX.Sync.Server.Socket | null
let unregisterLocalListAction: (() => void) | null


const sendListAction = async(wss: LX.Sync.Server.SocketServer, action: LX.Sync.List.ActionList) => {
  // console.log('sendListAction', action.action)
  const userSpace = getUserSpace()
  let snapshot: Awaited<ReturnType<typeof userSpace.listManage.createSnapshotWithData>> | undefined
  for (const client of wss.clients) {
    if (!client.moduleReadys?.list) continue
    // eslint-disable-next-line require-atomic-updates
    snapshot ??= await userSpace.listManage.createSnapshotWithData()
    const { key, data } = snapshot
    const capable = !!(client.feature.list && client.feature.list.sourceListSync)
    const compatible = getListSyncActionsForPeer(action, capable)
    const actions = capable ? withSourceListOrders(compatible, getSourceListOrders(action, data)) : compatible
    void Promise.all(actions.map(async item => sendListSyncAction(client, item))).then(async() => {
      await userSpace.listManage.confirmDeviceSnapshot(client, key)
    }).catch(err => {
      // TODO send status
      client.close(SYNC_CLOSE_CODE.failed)
      // client.moduleReadys.list = false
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
  unregisterLocalListAction = registerListActionEvent((action) => {
    void sendListAction(wss, action).catch(error => {
      console.error('歌单同步快照保存失败', error)
      for (const client of wss.clients) {
        if (client.moduleReadys?.list) {
          client.moduleReadys.list = false
          client.close(SYNC_CLOSE_CODE.failed)
        }
      }
    })
  })
}

export const unregisterEvent = () => {
  unregisterLocalListAction?.()
  unregisterLocalListAction = null
}
