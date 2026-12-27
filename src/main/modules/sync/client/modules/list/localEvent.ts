import { legacyFormat } from '@main/modules/sync/legacyListFormat'
import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { getListSyncActionsForPeer, sendListSyncAction, registerListActionEvent } from '@main/modules/sync/listEvent'

let unregisterLocalListAction: (() => void) | null

export const registerEvent = (socket: LX.Sync.Client.Socket) => {
  // socket = _socket
  // socket.onClose(() => {
  //   unregisterLocalListAction?.()
  //   unregisterLocalListAction = null
  // })
  unregisterEvent()
  unregisterLocalListAction = registerListActionEvent((action) => {
    if (!socket.moduleReadys?.list) return
    const format = legacyFormat(socket)
    if (format) {
      action = format.outgoing(action)
      format.apply(action, !!socket.listBackupSync)
    }
    const actions = getListSyncActionsForPeer(action, !!socket.sourceListSync)
    void Promise.all(actions.map(async item => sendListSyncAction(socket, item))).catch(err => {
      // TODO send status
      socket.moduleReadys.list = false
      socket.close(SYNC_CLOSE_CODE.failed)
      console.log(err.message)
    })
  })
}

export const unregisterEvent = () => {
  unregisterLocalListAction?.()
  unregisterLocalListAction = null
}
