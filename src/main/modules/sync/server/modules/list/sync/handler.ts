// 这个文件导出的方法将暴露给客户端调用，第一个参数固定为当前 socket 对象
// import { throttle } from '@common/utils/common'
// import { sendSyncActionList } from '@main/modules/winMain'
// import { SYNC_CLOSE_CODE } from '@/constants'
// import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { getUserSpace } from '@main/modules/sync/server/user'
import { getListSyncActionsForPeer, handleRemoteListAction, updateLegacyListPosition, withLegacySourceMerge, withSourceListOrders } from '@main/modules/sync/listEvent'
import { prepareListSnapshot, sendListActions, supportsSourceOrders } from './localEvent'
import { storedId, storedSongs } from '@common/utils/playlistId'
import { legacyPeerFormat } from '@main/modules/sync/legacyListFormat'
import { restoreSourceListState } from '@common/utils/listSync'
import { randomUUID } from 'node:crypto'
// import { encryptMsg } from '@/utils/tools'

// let wss: LX.SocketServer | null
// let removeListener: (() => void) | null

// type listAction = 'list:action'

// const registerListActionEvent = () => {
//   const list_data_overwrite = async(listData: MakeOptional<LX.List.ListDataFull, 'tempList'>, isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_data_overwrite', data: listData })
//   }
//   const list_create = async(position: number, listInfos: LX.List.UserListInfo[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_create', data: { position, listInfos } })
//   }
//   const list_remove = async(ids: string[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_remove', data: ids })
//   }
//   const list_update = async(lists: LX.List.UserListInfo[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_update', data: lists })
//   }
//   const list_update_position = async(position: number, ids: string[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_update_position', data: { position, ids } })
//   }
//   const list_music_overwrite = async(listId: string, musicInfos: LX.Music.MusicInfo[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_overwrite', data: { listId, musicInfos } })
//   }
//   const list_music_add = async(id: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_add', data: { id, musicInfos, addMusicLocationType } })
//   }
//   const list_music_move = async(fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_move', data: { fromId, toId, musicInfos, addMusicLocationType } })
//   }
//   const list_music_remove = async(listId: string, ids: string[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_remove', data: { listId, ids } })
//   }
//   const list_music_update = async(musicInfos: LX.List.ListActionMusicUpdate, isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_update', data: musicInfos })
//   }
//   const list_music_clear = async(ids: string[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_clear', data: ids })
//   }
//   const list_music_update_position = async(listId: string, position: number, ids: string[], isRemote: boolean = false) => {
//     if (isRemote) return
//     await sendListAction({ action: 'list_music_update_position', data: { listId, position, ids } })
//   }
//   global.event_list.on('list_data_overwrite', list_data_overwrite)
//   global.event_list.on('list_create', list_create)
//   global.event_list.on('list_remove', list_remove)
//   global.event_list.on('list_update', list_update)
//   global.event_list.on('list_update_position', list_update_position)
//   global.event_list.on('list_music_overwrite', list_music_overwrite)
//   global.event_list.on('list_music_add', list_music_add)
//   global.event_list.on('list_music_move', list_music_move)
//   global.event_list.on('list_music_remove', list_music_remove)
//   global.event_list.on('list_music_update', list_music_update)
//   global.event_list.on('list_music_clear', list_music_clear)
//   global.event_list.on('list_music_update_position', list_music_update_position)
//   return () => {
//     global.event_list.off('list_data_overwrite', list_data_overwrite)
//     global.event_list.off('list_create', list_create)
//     global.event_list.off('list_remove', list_remove)
//     global.event_list.off('list_update', list_update)
//     global.event_list.off('list_update_position', list_update_position)
//     global.event_list.off('list_music_overwrite', list_music_overwrite)
//     global.event_list.off('list_music_add', list_music_add)
//     global.event_list.off('list_music_move', list_music_move)
//     global.event_list.off('list_music_remove', list_music_remove)
//     global.event_list.off('list_music_update', list_music_update)
//     global.event_list.off('list_music_clear', list_music_clear)
//     global.event_list.off('list_music_update_position', list_music_update_position)
//   }
// }

// const addMusic = (orderId, callback) => {
//   // ...
// }

// const broadcast = async(socket: LX.Socket, key: string, data: any, excludeIds: string[] = []) => {
//   if (!wss) return
//   const dataStr = JSON.stringify({ action: 'list:sync:action', data })
//   const userSpace = getUserSpace(socket.userInfo.name)
//   for (const client of wss.clients) {
//     if (excludeIds.includes(client.keyInfo.clientId) || !client.isReady || client.userInfo.name != socket.userInfo.name) continue
//     client.send(encryptMsg(client.keyInfo, dataStr), (err) => {
//       if (err) {
//         client.close(SYNC_CLOSE_CODE.failed)
//         return
//       }
//       userSpace.dataManage.updateDeviceSnapshotKey(client.keyInfo, key)
//     })
//   }
// }

// export const sendListAction = async(action: LX.Sync.List.ActionList) => {
//   console.log('sendListAction', action.action)
//   // io.sockets
//   await broadcast('list:sync:action', action)
// }

// export const registerListHandler = (_wss: LX.SocketServer, socket: LX.Socket) => {
//   if (!wss) {
//     wss = _wss
//     // removeListener = registerListActionEvent()
//   }

//   const userSpace = getUserSpace(socket.userInfo.name)
//   socket.onRemoteEvent('list:sync:action', (action) => {
//     if (!socket.isReady) return
//     // console.log(msg)
//     void handleListAction(socket.userInfo.name, action).then(key => {
//       if (!key) return
//       console.log(key)
//       userSpace.dataManage.updateDeviceSnapshotKey(socket.keyInfo, key)
//       void broadcast(socket, key, action, [socket.keyInfo.clientId])
//     })
//     // socket.broadcast.emit('list:action', { action: 'list_remove', data: { id: 'default', index: 0 } })
//   })

//   // socket.on('list:add', addMusic)
// }
// export const unregisterListHandler = () => {
//   wss = null

//   // if (removeListener) {
//   //   removeListener()
//   //   removeListener = null
//   // }
// }

const handler: LX.Sync.ServerSyncHandlerListActions<LX.Sync.Server.Socket> = {
  async onListSyncAction(socket, action) {
    if (!socket.moduleReadys.list) return
    const userSpace = getUserSpace(socket.userInfo.name)
    const capable = supportsSourceOrders(socket)
    const original = action
    let legacySourceUpdate: LX.List.ListActionMusicOverwrite | undefined
    if (!capable && action.action === 'list_music_overwrite' && !action.data.sourceMerge && !action.data.backupList) {
      const overwrite = { ...action.data, listId: storedId(action.data.listId), musicInfos: storedSongs(action.data.musicInfos) }
      const list = (await global.lx.worker.dbService.getAllUserList()).find(list => list.id === overwrite.listId)
      if (list?.source && list.sourceListId) {
        const baseline = await userSpace.listManage.getDeviceSnapshot(socket.keyInfo.clientId)
        const base = baseline?.userList.find(list => storedId(list.id) === overwrite.listId)
        legacySourceUpdate = overwrite
        const state = overwrite.sourceSyncState ?? restoreSourceListState(list.source, list.sourceListId, overwrite.musicInfos.map(music => music.id), undefined, randomUUID())
        action = { ...action, data: withLegacySourceMerge({ ...overwrite, sourceSyncState: state }, base) }
      }
    }
    let legacyPositions: LX.List.UserListInfo[] | undefined
    if (action.action === 'list_update_position' && action.data.locationUpdateTime === undefined) {
      // 旧客户端只发位置和 ID。读取它已提交的时间，避免本端重新计时导致共同快照无法确认。
      const { data } = action
      legacyPositions = (await socket.remoteQueueList.list_sync_get_list_data()).userList
      const time = legacyPositions.find(list => list.id === data.ids[0])?.locationUpdateTime
      if (time != null) action = { ...action, data: { ...data, locationUpdateTime: time } }
    }
    const resolved = await handleRemoteListAction(action)
    if (!resolved) return
    if (!capable) legacyPeerFormat(socket)?.apply(original, false)
    // 客户端刚从备份新建同 ID 歌单，先让它有条件地采纳服务端现有信息，再核对共同快照。
    if (socket.feature.list && socket.feature.list.listBackupSync && action.action === 'list_music_overwrite' && action.data.backupList?.created &&
      resolved.action === 'list_music_overwrite' && resolved.data.backupList && !resolved.data.backupList.created) {
      await socket.remoteQueueList.list_sync_backup_reply(action.data.backupList, resolved.data.backupList)
    }
    if (legacyPositions && resolved.action === 'list_update_position') await updateLegacyListPosition(socket, resolved.data, legacyPositions)
    const currentUserName = socket.userInfo.name
    const currentId = socket.keyInfo.clientId
    const isSourceUpdate = (resolved.action === 'list_music_overwrite' && !!resolved.data.sourceMerge) || !!resolved.sourceEdits?.length
    let echo = isSourceUpdate && capable
      ? resolved.sourceEdits?.length
        ? getListSyncActionsForPeer(resolved, false).filter(item => item.sourceEdits?.length)
        : [resolved]
      : []
    if (legacySourceUpdate && resolved.action === 'list_music_overwrite' && resolved.data.sourceMerge) {
      // 老设备已应用自己发来的完整列表，只补发合并结果与它的实际差异。
      echo = getListSyncActionsForPeer({ ...resolved, data: { ...resolved.data, sourceMerge: { ...resolved.data.sourceMerge, ids: legacySourceUpdate.musicInfos.map(music => music.id), mode: 'merge' } } }, false)
    }
    const clients: LX.Sync.Server.Socket[] = []
    socket.broadcast(client => {
      if (client.keyInfo.clientId !== currentId && client.moduleReadys?.list && client.userInfo.name === currentUserName) clients.push(client)
    })
    // 支持来源同步的发送方也可能只需回显顺序，空增量由 withSourceListOrders 补齐。
    const snapshot = prepareListSnapshot(userSpace.listManage, capable || clients.some(supportsSourceOrders) ? [resolved] : [])
    sendListActions(socket, userSpace.listManage, snapshot, orders => capable ? withSourceListOrders(echo, orders) : echo)
    for (const client of clients) {
      const capable = supportsSourceOrders(client)
      const actions = getListSyncActionsForPeer(resolved, capable)
      sendListActions(client, userSpace.listManage, snapshot, orders => capable ? withSourceListOrders(actions, orders) : actions)
    }
    await snapshot
    if (resolved.action === 'list_update_position') return resolved.data.locationUpdateTime
  },
}

export default handler
