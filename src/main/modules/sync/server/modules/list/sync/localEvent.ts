import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { getListSyncActionsForPeer, sendListSyncAction, getSourceListOrders, registerListActionEvent, withSourceListOrders } from '../../../../listEvent'
import { getUserSpace } from '../../../user'
import type { ListManage } from '../manage'

// let socket: LX.Sync.Server.Socket | null
let unregisterLocalListAction: (() => void) | null

export const sendListActions = (client: LX.Sync.Server.Socket, actions: LX.Sync.List.ActionList[], listManage: ListManage, key: string) => {
  void Promise.all(actions.map(async item => sendListSyncAction(client, item))).then(async metadataChanges => {
    // 导入或校时时采纳了对端名称、位置或时间，发送前的快照已过期。
    const current = metadataChanges.some(Boolean) ? await listManage.createSnapshot() : key
    await listManage.confirmDeviceSnapshot(client, current)
  }).catch(err => {
    client.close(SYNC_CLOSE_CODE.failed)
    console.log(err.message)
  })
}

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
    sendListActions(client, actions, userSpace.listManage, key)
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
