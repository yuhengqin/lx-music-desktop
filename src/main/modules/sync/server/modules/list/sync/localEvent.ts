import { legacyPeerFormat } from '@main/modules/sync/legacyListFormat'
import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { getAffectedSourceListIds, getListSyncActionsForPeer, sendListSyncAction, registerListActionEvent, withSourceListOrders } from '../../../../listEvent'
import { getUserSpace } from '../../../user'
import type { ListManage } from '../manage'

let unregisterLocalListAction: (() => void) | null
const pendingWrites = new WeakMap<LX.Sync.Server.Socket, Promise<void>>()

export const supportsSourceOrders = (client: LX.Sync.Server.Socket) => !!(client.feature.list && client.feature.list.sourceListSync)

export const prepareListSnapshot = async(listManage: ListManage, batch: LX.Sync.List.ActionList[]) => {
  const ids = [...new Set(batch.flatMap(getAffectedSourceListIds))]
  for (let attempt = 0; attempt <= 2; attempt++) {
    const snapshot = await listManage.ensureSnapshot()
    const orders = ids.length ? await listManage.getOrdersForSnapshot(snapshot, ids) : []
    if (orders) return { key: snapshot.key, orders }
  }
  throw new Error('歌单快照与来源顺序版本连续不一致')
}

export const sendListActions = (
  client: LX.Sync.Server.Socket, listManage: ListManage, snapshot: ReturnType<typeof prepareListSnapshot>,
  actions: (orders: LX.List.SourceListOrder[]) => LX.Sync.List.ActionList[],
) => {
  // 补查顺序可能重试，先按提交次序占用各设备的发送队列。
  const previous = pendingWrites.get(client)
  const write = Promise.all([previous, snapshot]).then(async([, { key, orders }]) => {
    let metadataChanged = false
    for (const item of actions(orders)) {
      if (!client.moduleReadys.list) return
      const format = legacyPeerFormat(client)
      const message = format?.outgoing(item) ?? item
      if (await sendListSyncAction(client, message)) metadataChanged = true
      format?.apply(message, false)
    }
    if (!client.moduleReadys.list) return
    // 导入或校时时采纳了对端名称、位置或时间，发送前的快照已过期。
    const current = metadataChanged ? await listManage.createSnapshot() : key
    await listManage.confirmDeviceSnapshot(client, current)
  }).catch(err => {
    if (!client.moduleReadys.list) return
    client.moduleReadys.list = false
    client.close(SYNC_CLOSE_CODE.failed)
    console.log(err.message)
  }).finally(() => {
    if (pendingWrites.get(client) === write) pendingWrites.delete(client)
  })
  pendingWrites.set(client, write)
}

const broadcastListActions = (wss: LX.Sync.Server.SocketServer, batch: LX.Sync.List.ActionList[]) => {
  const clients = [...wss.clients].filter(client => client.moduleReadys?.list)
  if (!clients.length) return
  const { listManage } = getUserSpace()
  const snapshot = prepareListSnapshot(listManage, clients.some(supportsSourceOrders) ? batch : [])
  for (const client of clients) {
    const capable = supportsSourceOrders(client)
    sendListActions(client, listManage, snapshot, orders => batch.flatMap(action => {
      const compatible = getListSyncActionsForPeer(action, capable)
      if (!capable || !orders.length) return compatible
      const affected = new Set(getAffectedSourceListIds(action))
      return withSourceListOrders(compatible, orders.filter(order => affected.has(order.listId)))
    }))
  }
}

export const registerEvent = (wss: LX.Sync.Server.SocketServer) => {
  unregisterEvent()
  // 同一次数据库提交的通知同步发出，以 list_changed 收尾。逐单回放，共用发送快照。
  const pending: LX.Sync.List.ActionList[] = []
  const flush = () => {
    if (!pending.length) return
    broadcastListActions(wss, pending.splice(0))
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
