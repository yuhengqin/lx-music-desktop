// import { SYNC_CLOSE_CODE } from '../../../../constants'
import { removeSelectModeListener, sendCloseSelectMode, sendSelectMode } from '@main/modules/winMain'
import { getUserSpace, getUserConfig } from '../../../user'
import { buildUserListInfoFull, getLocalListData, setLocalListData } from '@main/modules/sync/listEvent'
import { LIST_SYNC_CHANGED, SYNC_CLOSE_CODE } from '@common/constants_sync'
import { isSourceListSyncState, mergeMusicLists, mergeSourceListReplicas } from '@common/utils/listSync'
import { toMD5 } from '../../../utils'
import { rememberLegacyPeer } from '@main/modules/sync/legacyListFormat'
import { storedListData } from '@common/utils/playlistId'
// import { LIST_IDS } from '@common/constants'

// type ListInfoType = LX.List.UserListInfoFull | LX.List.MyDefaultListInfoFull | LX.List.MyLoveListInfoFull

// let wss: LX.Sync.Server.SocketServer | null
let syncingSocket: LX.Sync.Server.Socket | null = null
const wait = async(time = 1000) => await new Promise((resolve, reject) => setTimeout(resolve, time))

const patchListData = (listData: Partial<LX.Sync.List.ListData>): LX.Sync.List.ListData => {
  return Object.assign({
    defaultList: [],
    loveList: [],
    userList: [],
  }, listData)
}

const getRemoteListData = async(socket: LX.Sync.Server.Socket): Promise<LX.Sync.List.ListData> => {
  console.log('getRemoteListData')
  const data = patchListData(await socket.remoteQueueList.list_sync_get_list_data())
  rememberLegacyPeer(socket, data)
  return data
}

// const getLocalListData = async(socket: LX.Sync.Server.Socket): Promise<LX.Sync.List.ListData> => {
//   return getUserSpace(socket.userInfo.name).listManage.getListData()
// }
const getSyncMode = async(socket: LX.Sync.Server.Socket): Promise<LX.Sync.List.SyncMode> => new Promise((resolve, reject) => {
  const handleDisconnect = (err: Error) => {
    sendCloseSelectMode()
    removeSelectModeListener()
    reject(err)
  }
  let removeEventClose = socket.onClose(handleDisconnect)
  sendSelectMode(socket.keyInfo.deviceName, 'list', (mode) => {
    if (mode == null) {
      reject(new Error('cancel'))
      return
    }
    resolve(mode)
    removeSelectModeListener()
    removeEventClose()
  })
})
// const getSyncMode = async(socket: LX.Sync.Server.Socket): Promise<LX.Sync.List.SyncMode> => {
//   return socket.remoteQueueList.list_sync_get_sync_mode()
// }

const finishedSync = async(socket: LX.Sync.Server.Socket) => {
  await socket.remoteQueueList.list_sync_finished()
}


const supportsSourceSync = (socket: LX.Sync.Server.Socket) => !!(socket.feature.list && socket.feature.list.sourceListSync)
const isListChanged = (error: unknown) => String(error).includes(LIST_SYNC_CHANGED)
const listMD5 = (data: LX.Sync.List.ListData) => toMD5(JSON.stringify(data))

const setLocalList = async(socket: LX.Sync.Server.Socket, listData: LX.Sync.List.ListData, expectedMD5: string) => {
  await setLocalListData(listData, expectedMD5)
  const userSpace = getUserSpace(socket.userInfo.name)
  return userSpace.listManage.createSnapshot()
}

const overwriteRemoteListData = async(socket: LX.Sync.Server.Socket, listData: LX.Sync.List.ListData, key: string, excludeIds: string[] = []) => {
  const action = { action: 'list_data_overwrite', data: listData } as const
  const tasks: Array<Promise<void>> = []
  const userSpace = getUserSpace(socket.userInfo.name)
  socket.broadcast((client) => {
    if (excludeIds.includes(client.keyInfo.clientId) || client.userInfo.name != socket.userInfo.name || !client.moduleReadys?.list) return
    tasks.push((async() => {
      if (supportsSourceSync(client)) {
        const expected = await userSpace.listManage.getDeviceCurrentSnapshotKey(client.keyInfo.clientId)
        if (!expected) throw new Error(LIST_SYNC_CHANGED)
        await client.remoteQueueList.list_sync_set_list_data(listData, expected)
      } else {
        await client.remoteQueueList.onListSyncAction(action)
        rememberLegacyPeer(client, listData)
      }
      if (!await userSpace.listManage.confirmDeviceSnapshot(client, key) && supportsSourceSync(client)) throw new Error(LIST_SYNC_CHANGED)
    })().catch(err => {
      // TODO send status
      client.close(isListChanged(err) ? SYNC_CLOSE_CODE.listChanged : SYNC_CLOSE_CODE.failed)
      // client.moduleReadys.list = false
      console.log(err.message)
    }))
  })
  if (!tasks.length) return
  await Promise.all(tasks)
}
const setRemotelList = async(socket: LX.Sync.Server.Socket, listData: LX.Sync.List.ListData, key: string, expectedMD5: string): Promise<void> => {
  if (supportsSourceSync(socket)) await socket.remoteQueueList.list_sync_set_list_data(listData, expectedMD5)
  else {
    await socket.remoteQueueList.list_sync_set_list_data(listData)
    rememberLegacyPeer(socket, listData)
  }
  const userSpace = getUserSpace(socket.userInfo.name)
  if (!await userSpace.listManage.confirmDeviceSnapshot(socket, key) && supportsSourceSync(socket)) throw new Error(LIST_SYNC_CHANGED)
}

type UserDataObj = Map<string, LX.List.UserListInfoFull>
const createUserListDataObj = (listData: LX.Sync.List.ListData): UserDataObj => {
  const userListDataObj: UserDataObj = new Map()
  for (const list of listData.userList) userListDataObj.set(list.id, list)
  return userListDataObj
}

const mergeUserListContent = (first: LX.List.UserListInfoFull, second: LX.List.UserListInfoFull, source: LX.OnlineSource | undefined, sourceListId: string | undefined, snapshot: LX.List.UserListInfoFull | undefined, location: LX.AddMusicLocationType, legacySecond = false) => {
  const ids = snapshot?.list.map(music => music.id)
  if (!source || !sourceListId) return { list: mergeMusicLists(first.list, second.list, ids, location), sourceSyncState: undefined }
  const getState = (list?: LX.List.UserListInfoFull) => isSourceListSyncState(list?.sourceSyncState, source, sourceListId) ? list.sourceSyncState : undefined
  const baseState = getState(snapshot)
  const secondState = getState(second)
  // 已确认的共同基线可能晚于旧设备最后一次保存的来源观测。
  const legacyState = legacySecond && baseState && secondState && secondState.updatedAt < baseState.updatedAt ? baseState : secondState
  const result = mergeSourceListReplicas(
    { musicInfos: first.list, sourceSyncState: getState(first) },
    { musicInfos: second.list, sourceSyncState: legacyState },
    ids ? { ids, state: baseState } : undefined, location,
  )
  return { list: result.musicInfos, sourceSyncState: result.sourceSyncState ?? null }
}

// 明确覆盖时，缺失的历史快照不能沿用目标设备的旧来源状态。
const withExplicitSourceState = (list: LX.List.UserListInfoFull) => ({
  ...list,
  ...(list.source && list.sourceListId ? {
    sourceSyncState: isSourceListSyncState(list.sourceSyncState, list.source, list.sourceListId) ? list.sourceSyncState : null,
  } : {}),
})

const mergeList = (socket: LX.Sync.Server.Socket, sourceListData: LX.Sync.List.ListData, targetListData: LX.Sync.List.ListData): LX.Sync.List.ListData => {
  const addMusicLocationType = getUserConfig(socket.userInfo.name)['list.addMusicLocationType']
  const newListData: LX.Sync.List.ListData = {
    defaultList: [],
    loveList: [],
    userList: [],
  }
  newListData.defaultList = mergeMusicLists(sourceListData.defaultList, targetListData.defaultList, undefined, addMusicLocationType)
  newListData.loveList = mergeMusicLists(sourceListData.loveList, targetListData.loveList, undefined, addMusicLocationType)

  const userListDataObj = createUserListDataObj(sourceListData)
  newListData.userList = [...sourceListData.userList]

  targetListData.userList.forEach((list, index) => {
    const targetUpdateTime = list?.locationUpdateTime ?? 0
    const sourceList = userListDataObj.get(list.id)
    if (sourceList) {
      Object.assign(sourceList, mergeUserListContent(sourceList, list, sourceList.source, sourceList.sourceListId, undefined, addMusicLocationType))

      const sourceUpdateTime = sourceList?.locationUpdateTime ?? 0
      if (sourceUpdateTime >= targetUpdateTime) return
      // 调整位置
      const [newList] = newListData.userList.splice(newListData.userList.findIndex(l => l.id == list.id), 1)
      newList.locationUpdateTime = targetUpdateTime
      newListData.userList.splice(index, 0, newList)
    } else {
      if (targetUpdateTime) {
        newListData.userList.splice(index, 0, list)
      } else {
        newListData.userList.push(list)
      }
    }
  })

  return newListData
}
const overwriteList = (sourceListData: LX.Sync.List.ListData, targetListData: LX.Sync.List.ListData): LX.Sync.List.ListData => {
  const newListData: LX.Sync.List.ListData = {
    defaultList: [],
    loveList: [],
    userList: [],
  }
  newListData.defaultList = sourceListData.defaultList
  newListData.loveList = sourceListData.loveList

  const userListDataObj = createUserListDataObj(sourceListData)
  newListData.userList = sourceListData.userList.map(withExplicitSourceState)

  targetListData.userList.forEach((list, index) => {
    if (userListDataObj.has(list.id)) return
    if (list?.locationUpdateTime) {
      newListData.userList.splice(index, 0, list)
    } else {
      newListData.userList.push(list)
    }
  })

  return newListData
}

const handleMergeListData = async(socket: LX.Sync.Server.Socket, mode: LX.Sync.List.SyncMode): Promise<[LX.Sync.List.ListData, boolean, boolean, string, string]> => {
  if (mode == 'cancel') throw new Error('cancel')
  const [remote, localListData] = await Promise.all([getRemoteListData(socket), getLocalListData(true)])
  const expectedLocal = listMD5(localListData)
  const expectedRemote = listMD5(remote)
  const remoteListData = storedListData(remote)
  console.log('handleMergeListData', 'remoteListData, localListData')
  let listData: LX.Sync.List.ListData
  let requiredUpdateLocalListData = true
  let requiredUpdateRemoteListData = true
  switch (mode) {
    case 'merge_local_remote':
      listData = mergeList(socket, localListData, remoteListData)
      break
    case 'merge_remote_local':
      listData = mergeList(socket, remoteListData, localListData)
      break
    case 'overwrite_local_remote':
      listData = overwriteList(localListData, remoteListData)
      break
    case 'overwrite_remote_local':
      listData = overwriteList(remoteListData, localListData)
      break
    case 'overwrite_local_remote_full':
      listData = { ...localListData, userList: localListData.userList.map(withExplicitSourceState) }
      requiredUpdateLocalListData = false
      break
    case 'overwrite_remote_local_full':
      listData = { ...remoteListData, userList: remoteListData.userList.map(withExplicitSourceState) }
      requiredUpdateRemoteListData = false
      break
    // case 'none': return null
    // case 'cancel':
    default: throw new Error('cancel')
  }
  return [listData, requiredUpdateLocalListData, requiredUpdateRemoteListData, expectedLocal, expectedRemote]
}

const handleSyncList = async(socket: LX.Sync.Server.Socket, selectMode: () => Promise<LX.Sync.List.SyncMode>) => {
  const [remoteListData, localListData] = await Promise.all([getRemoteListData(socket), getLocalListData(true)])
  console.log('handleSyncList', 'remoteListData, localListData')
  console.log('localListData', localListData.defaultList.length || localListData.loveList.length || localListData.userList.length)
  console.log('remoteListData', remoteListData.defaultList.length || remoteListData.loveList.length || remoteListData.userList.length)
  const userSpace = getUserSpace(socket.userInfo.name)
  const clientId = socket.keyInfo.clientId
  if (localListData.defaultList.length || localListData.loveList.length || localListData.userList.length) {
    if (remoteListData.defaultList.length || remoteListData.loveList.length || remoteListData.userList.length) {
      const [mergedList, requiredUpdateLocalListData, requiredUpdateRemoteListData, expectedLocal, expectedRemote] = await handleMergeListData(socket, await selectMode())
      console.log('handleMergeListData', 'mergedList', requiredUpdateLocalListData, requiredUpdateRemoteListData)
      let key
      if (requiredUpdateLocalListData) {
        key = await setLocalList(socket, mergedList, expectedLocal)
        await overwriteRemoteListData(socket, mergedList, key, [clientId])
        if (!requiredUpdateRemoteListData && !await userSpace.listManage.confirmDeviceSnapshot(socket, key) && supportsSourceSync(socket)) throw new Error(LIST_SYNC_CHANGED)
      }
      if (requiredUpdateRemoteListData) {
        if (!key) key = await userSpace.listManage.getCurrentListInfoKey()
        await setRemotelList(socket, mergedList, key, expectedRemote)
      }
    } else {
      await setRemotelList(socket, localListData, await userSpace.listManage.getCurrentListInfoKey(), listMD5(remoteListData))
    }
  } else {
    let key: string
    if (remoteListData.defaultList.length || remoteListData.loveList.length || remoteListData.userList.length) {
      key = await setLocalList(socket, remoteListData, listMD5(localListData))
      await overwriteRemoteListData(socket, remoteListData, key, [clientId])
    }
    key ??= await userSpace.listManage.getCurrentListInfoKey()
    if (!await userSpace.listManage.confirmDeviceSnapshot(socket, key) && supportsSourceSync(socket)) throw new Error(LIST_SYNC_CHANGED)
  }
}

const checkListLatest = async(socket: LX.Sync.Server.Socket) => {
  const userSpace = getUserSpace(socket.userInfo.name)
  const currentListInfoKey = await userSpace.listManage.getCurrentListInfoKey()
  return userSpace.listManage.confirmDeviceSnapshot(socket, currentListInfoKey, false)
}
const selectData = <T>(snapshot: T | null, local: T, remote: T): T => {
  return snapshot == local
    ? remote
    // ? (snapshot == remote ? snapshot as T : remote)
    : local
}
const handleMergeListDataFromSnapshot = async(socket: LX.Sync.Server.Socket, original: LX.Sync.List.ListData) => {
  if (await checkListLatest(socket)) return

  const addMusicLocationType = getUserConfig(socket.userInfo.name)['list.addMusicLocationType']
  const [remote, localListData] = await Promise.all([getRemoteListData(socket), getLocalListData(true)])
  const remoteListData = storedListData(remote)
  const snapshot = storedListData(original)
  const newListData: LX.Sync.List.ListData = {
    defaultList: [],
    loveList: [],
    userList: [],
  }
  newListData.defaultList = mergeMusicLists(localListData.defaultList, remoteListData.defaultList, snapshot.defaultList?.map(music => music.id), addMusicLocationType)
  newListData.loveList = mergeMusicLists(localListData.loveList, remoteListData.loveList, snapshot.loveList?.map(music => music.id), addMusicLocationType)
  const localUserListData = createUserListDataObj(localListData)
  const remoteUserListData = createUserListDataObj(remoteListData)
  const snapshotUserListData = createUserListDataObj(snapshot)
  const removedListIds = new Set<string | number>()
  const localUserListIds = new Set<string | number>()
  const remoteUserListIds = new Set<string | number>()

  for (const l of localListData.userList) localUserListIds.add(l.id)
  for (const l of remoteListData.userList) remoteUserListIds.add(l.id)

  for (const l of snapshot.userList) {
    if (!localUserListIds.has(l.id) || !remoteUserListIds.has(l.id)) removedListIds.add(l.id)
  }

  let newUserList: LX.List.UserListInfoFull[] = []
  for (const list of localListData.userList) {
    if (removedListIds.has(list.id)) continue
    const remoteList = remoteUserListData.get(list.id)
    let newList: LX.List.UserListInfoFull
    if (remoteList) {
      const previousList = snapshotUserListData.get(list.id)
      const snapshotList = previousList ?? { name: null, source: null, sourceListId: null, list: [] }
      const sourceUnchanged = previousList && previousList.source === list.source && previousList.sourceListId === list.sourceListId
      const { source, sourceListId } = sourceUnchanged ? remoteList : list
      newList = buildUserListInfoFull({
        id: list.id,
        name: selectData(snapshotList.name, list.name, remoteList.name),
        source,
        sourceListId,
        locationUpdateTime: list.locationUpdateTime,
        ...mergeUserListContent(list, remoteList, source, sourceListId, previousList, addMusicLocationType, !supportsSourceSync(socket)),
      })
    } else {
      newList = { ...list }
    }
    newUserList.push(newList)
  }

  remoteListData.userList.forEach((list, index) => {
    if (removedListIds.has(list.id)) return
    const remoteUpdateTime = list?.locationUpdateTime ?? 0
    if (localUserListData.has(list.id)) {
      const localUpdateTime = localUserListData.get(list.id)?.locationUpdateTime ?? 0
      if (localUpdateTime >= remoteUpdateTime) return
      // 调整位置
      const [newList] = newUserList.splice(newUserList.findIndex(l => l.id == list.id), 1)
      newList.locationUpdateTime = remoteUpdateTime
      newUserList.splice(index, 0, newList)
    } else {
      if (remoteUpdateTime) {
        newUserList.splice(index, 0, { ...list })
      } else {
        newUserList.push({ ...list })
      }
    }
  })

  newListData.userList = newUserList
  const key = await setLocalList(socket, newListData, listMD5(localListData))
  const err = await setRemotelList(socket, newListData, key, listMD5(remote)).catch(err => err)
  await overwriteRemoteListData(socket, newListData, key, [socket.keyInfo.clientId])
  if (err) throw err
}

const syncList = async(socket: LX.Sync.Server.Socket, selectMode: () => Promise<LX.Sync.List.SyncMode>) => {
  // socket.data.snapshotFilePath = getSnapshotFilePath(socket.keyInfo)
  // console.log(socket.keyInfo)
  if (!socket.feature.list) throw new Error('list feature options not available')
  if (!socket.feature.list.skipSnapshot) {
    const { listManage } = getUserSpace(socket.userInfo.name)
    const snapshot = await listManage.getDeviceSnapshot(socket.keyInfo.clientId)
    if (snapshot) return handleMergeListDataFromSnapshot(socket, snapshot)
  }
  await handleSyncList(socket, selectMode)
}

// export default async(_wss: LX.Sync.Server.SocketServer, socket: LX.Sync.Server.Socket) => {
//   if (!wss) {
//     wss = _wss
//     _wss.addListener('close', () => {
//       wss = null
//     })
//   }

//   let disconnected = false
//   socket.onClose(() => {
//     disconnected = true
//     if (syncingId == socket.keyInfo.clientId) syncingId = null
//   })

//   while (true) {
//     if (disconnected) throw new Error('disconnected')
//     if (!syncingId) break
//     await wait()
//   }

//   syncingId = socket.keyInfo.clientId
//   await syncList(socket).then(async() => {
//     return finishedSync(socket)
//   }).finally(() => {
//     syncingId = null
//   })
// }

// const removeSnapshot = async(keyInfo: LX.Sync.KeyInfo) => {
//   const filePath = getSnapshotFilePath(keyInfo)
//   await fsPromises.unlink(filePath)
// }

export const sync = async(socket: LX.Sync.Server.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
  })

  while (true) {
    if (disconnected) throw new Error('disconnected')
    if (!syncingSocket) break
    await wait()
  }

  syncingSocket = socket
  let mode: Promise<LX.Sync.List.SyncMode> | undefined
  const selectMode = async() => mode ??= getSyncMode(socket)
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await syncList(socket, selectMode)
        await finishedSync(socket)
        socket.moduleReadys.list = true
        return
      } catch (error) {
        if (!isListChanged(error) || disconnected) throw error
        if (attempt === 2) {
          socket.close(SYNC_CLOSE_CODE.listChanged)
          throw error
        }
      }
    }
  } finally {
    if (syncingSocket === socket) syncingSocket = null
  }
}
