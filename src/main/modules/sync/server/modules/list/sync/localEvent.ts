import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { getListSyncActionsForPeer, sendListSyncAction, getSourceListOrders, registerListActionEvent, withSourceListOrders } from '../../../../listEvent'
import { getUserSpace } from '../../../user'
import type { ListManage } from '../manage'

let unregisterLocalListAction: (() => void) | null
const pendingWrites = new WeakMap<LX.Sync.Server.Socket, Promise<void>>()

export const sendListActions = (client: LX.Sync.Server.Socket, actions: LX.Sync.List.ActionList[], listManage: ListManage, key: string) => {
  // 等上一批完成，避免导入期间的新编辑抢在对应歌单补建之前送达。
  const previous = pendingWrites.get(client) ?? Promise.resolve()
  const write = previous.then(async() => {
    if (!client.moduleReadys.list) return
    let metadataChanged = false
    for (const item of actions) {
      if (await sendListSyncAction(client, item)) metadataChanged = true
    }
    // 导入或校时时采纳了对端名称、位置或时间，发送前的快照已过期。
    const current = metadataChanged ? await listManage.createSnapshot() : key
    await listManage.confirmDeviceSnapshot(client, current)
  }).catch(err => {
    client.moduleReadys.list = false
    client.close(SYNC_CLOSE_CODE.failed)
    console.log(err.message)
  }).finally(() => {
    if (pendingWrites.get(client) === write) pendingWrites.delete(client)
  })
  pendingWrites.set(client, write)
}

const broadcastListActions = async(wss: LX.Sync.Server.SocketServer, batch: LX.Sync.List.ActionList[]) => {
  const userSpace = getUserSpace()
  let snapshot: Awaited<ReturnType<typeof userSpace.listManage.createSnapshotWithData>> | undefined
  for (const client of wss.clients) {
    if (!client.moduleReadys?.list) continue
    // eslint-disable-next-line require-atomic-updates
    snapshot ??= await userSpace.listManage.createSnapshotWithData()
    const { key, data } = snapshot
    const capable = !!(client.feature.list && client.feature.list.sourceListSync)
    const actions = batch.flatMap(action => {
      const compatible = getListSyncActionsForPeer(action, capable)
      return capable ? withSourceListOrders(compatible, getSourceListOrders(action, data)) : compatible
    })
    sendListActions(client, actions, userSpace.listManage, key)
  }
}

export const registerEvent = (wss: LX.Sync.Server.SocketServer) => {
  unregisterEvent()
  // 同一次数据库提交的通知同步发出，以 list_changed 收尾。逐单回放，共用发送快照。
  const pending: LX.Sync.List.ActionList[] = []
  const flush = () => {
    if (!pending.length) return
    void broadcastListActions(wss, pending.splice(0)).catch(error => {
      console.error('歌单同步快照保存失败', error)
      for (const client of wss.clients) {
        if (client.moduleReadys?.list) {
          client.moduleReadys.list = false
          client.close(SYNC_CLOSE_CODE.failed)
        }
      }
    })
  }
  const unregister = registerListActionEvent(action => {
    // 单独发出的增量也要送达，不能等下一次变更。
    if (!pending.length) queueMicrotask(flush)
    pending.push(action)
  })
  global.lx.event_list.on('list_changed', flush)
  unregisterLocalListAction = () => {
    unregister()
    global.lx.event_list.off('list_changed', flush)
  }
}

export const unregisterEvent = () => {
  unregisterLocalListAction?.()
  unregisterLocalListAction = null
}
