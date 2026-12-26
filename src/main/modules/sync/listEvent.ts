import { LIST_IDS } from '@common/constants'
import { buildUserListInfoFull, isSourceListSyncState } from '@common/utils/listSync'

export { buildUserListInfoFull } from '@common/utils/listSync'

// 来源快照和歌曲由数据库进程一次读取，兼容旧版内容哈希的字段顺序。
export const getLocalListData = async(includeSourceSyncState = false): Promise<LX.Sync.List.ListData> => {
  return global.lx.worker.dbService.getListDataForSync(includeSourceSyncState)
}

export const withoutSourceSyncState = (data: LX.Sync.List.ListData): LX.Sync.List.ListData => ({
  ...data,
  userList: data.userList.map(list => buildUserListInfoFull({ ...list, sourceSyncState: undefined })),
})

/** 支持来源状态但尚未携带合并基线的旧客户端会发送整表更新。 */
export const withLegacySourceMerge = (data: LX.List.ListActionMusicOverwrite, base?: LX.List.UserListInfoFull): LX.List.ListActionMusicOverwrite => {
  if (data.sourceMerge) return data
  if (!data.sourceSyncState) return data
  const { source, sourceListId } = data.sourceSyncState
  if (!isSourceListSyncState(data.sourceSyncState, source, sourceListId)) return data
  const matching = base?.source === source && base.sourceListId === sourceListId ? base : undefined
  return {
    ...data,
    sourceMerge: {
      ids: matching?.list.map(music => music.id) ?? [],
      state: isSourceListSyncState(matching?.sourceSyncState, source, sourceListId) ? matching.sourceSyncState : undefined,
      mode: 'merge',
    },
  }
}

// 顺序以服务端提交后的实际列表为准，附加在原同步操作上，兼容忽略此字段的旧客户端。
export const getSourceListOrders = (action: LX.Sync.List.ActionList, data: LX.Sync.List.ListData): LX.List.SourceListOrder[] => {
  let ids: string[]
  switch (action.action) {
    case 'list_music_add':
      ids = [action.data.id]
      break
    case 'list_music_move':
      ids = [action.data.fromId, action.data.toId]
      break
    case 'list_music_remove':
    case 'list_music_update_position':
    case 'list_music_overwrite':
      ids = [action.data.listId]
      break
    case 'list_music_clear':
      ids = action.data
      break
    default: return []
  }
  const affected = new Set(ids)
  const orders: LX.List.SourceListOrder[] = []
  for (const list of data.userList) {
    if (!affected.has(list.id) || !list.source || !list.sourceListId) continue
    orders.push({
      listId: list.id,
      source: list.source,
      sourceListId: list.sourceListId,
      ids: list.list.map(music => music.id),
      preserveLocalOrder: !!list.sourceSyncState?.preserveLocalOrder,
    })
  }
  return orders
}

export const withSourceListOrders = (actions: LX.Sync.List.ActionList[], orders: LX.List.SourceListOrder[]): LX.Sync.List.ActionList[] => {
  if (!orders.length) return actions
  if (!actions.length) return [{ action: 'list_music_update_position', data: { listId: orders[0].listId, position: 0, ids: [] }, sourceOrders: orders }]
  return [...actions.slice(0, -1), { ...actions.at(-1)!, sourceOrders: orders }]
}

/** 旧设备只能理解歌曲增删，普通来源更新不能将整份本地列表覆盖到对端。 */
export const getListSyncActionsForPeer = (action: LX.Sync.List.ActionList, sourceListSync: boolean): LX.Sync.List.ActionList[] => {
  if (sourceListSync) return [action]
  const edits = action.sourceEdits
  if (edits?.length) {
    const editFor = (id: string) => edits.find(edit => edit.listId === id)
    switch (action.action) {
      case 'list_music_add': {
        const edit = editFor(action.data.id)
        if (!edit) return [action]
        const ids = new Set(edit.addedIds)
        const musicInfos = action.data.musicInfos.filter(music => ids.has(music.id))
        return musicInfos.length ? [{ ...action, data: { ...action.data, musicInfos } }] : []
      }
      case 'list_music_remove': {
        const edit = editFor(action.data.listId)
        if (!edit) return [action]
        return edit.removedIds.length ? [{ ...action, data: { ...action.data, ids: edit.removedIds } }] : []
      }
      case 'list_music_move': {
        const { fromId, toId, musicInfos, addMusicLocationType } = action.data
        const from = editFor(fromId)
        const to = editFor(toId)
        if (!from && !to) return [action]
        const addedIds = to && new Set(to.addedIds)
        const added = addedIds ? musicInfos.filter(music => addedIds.has(music.id)) : musicInfos
        const removed = from?.removedIds ?? musicInfos.map(music => music.id)
        const actions: LX.Sync.List.ActionList[] = []
        if (added.length) actions.push({ action: 'list_music_add', data: { id: toId, musicInfos: added, addMusicLocationType }, ...(to ? { sourceEdits: [to] } : {}) })
        if (removed.length) actions.push({ action: 'list_music_remove', data: { listId: fromId, ids: removed }, ...(from ? { sourceEdits: [from] } : {}) })
        return actions
      }
      case 'list_music_clear': {
        const actions: LX.Sync.List.ActionList[] = []
        for (const edit of edits) if (edit.removedIds.length) actions.push({ action: 'list_music_remove', data: { listId: edit.listId, ids: edit.removedIds }, sourceEdits: [edit] })
        const ids = action.data.filter(id => !editFor(id))
        if (ids.length) actions.push({ action: 'list_music_clear', data: ids })
        return actions
      }
    }
  }
  if (action.action !== 'list_music_overwrite' || action.data.sourceMerge?.mode !== 'merge') return [action]
  const { listId, musicInfos, sourceMerge } = action.data
  const before = new Set(sourceMerge.ids)
  const after = new Set(musicInfos.map(music => music.id))
  const actions: LX.Sync.List.ActionList[] = []
  const removed = sourceMerge.ids.filter(id => !after.has(id))
  const added = musicInfos.filter(music => !before.has(music.id))
  if (added.length) actions.push({ action: 'list_music_add', data: { id: listId, musicInfos: added, addMusicLocationType: before.has(musicInfos[0].id) ? 'bottom' : 'top' } })
  if (removed.length) actions.push({ action: 'list_music_remove', data: { listId, ids: removed } })
  return actions
}

type ListSocket = LX.Sync.Server.Socket | LX.Sync.Client.Socket

const wireUpdates = (lists: LX.Sync.List.UpdatedList[]) => lists.map(list => ({
  ...list,
  source: list.source ?? null,
  sourceListId: list.sourceListId ?? null,
}))

/** 旧端自行生成移动时间，只能通过其已有的列表信息更新接口校准。迟到的回执不能覆盖新移动。 */
export const updateLegacyListPosition = async(socket: ListSocket, { ids, locationUpdateTime }: LX.List.ListActionUpdatePosition, knownPeer?: LX.List.UserListInfo[]) => {
  if (locationUpdateTime === undefined || !socket.moduleReadys.list) return
  // 服务端可以读取旧客户端的当前列表，跳过已并发改名、取消收藏或再次移动的目标。
  const peer = knownPeer ?? ('feature' in socket ? (await socket.remoteQueueList.list_sync_get_list_data()).userList : undefined)
  const local = await global.lx.worker.dbService.getAllUserList()
  // 移动后新端回读全部列表，旧端仅在收到元数据更新后回读。未移动的本地歌单也可能从缺省变为 NULL。
  const refresh = peer?.some((item, index) => {
    const current = local[index]
    return current?.id === item.id && current.source == null && item.source == null &&
      (current.source !== item.source || current.sourceListId !== item.sourceListId)
  })
  const moved = new Set(ids)
  const updates = local.filter((list, index) => {
    if (!moved.has(list.id) || list.locationUpdateTime !== locationUpdateTime) return false
    if (!peer) return true
    const current = peer[index]
    if (current?.id !== list.id || current.name !== list.name || current.source != list.source || current.sourceListId != list.sourceListId) return false
    return refresh === true || current.locationUpdateTime !== locationUpdateTime || current.source !== list.source || current.sourceListId !== list.sourceListId
  })
  if (updates.length) await socket.remoteQueueList.onListSyncAction({ action: 'list_update', data: wireUpdates(updates) })
}

export const sendListSyncAction = async(socket: ListSocket, action: LX.Sync.List.ActionList) => {
  const message = action.action === 'list_update' ? { ...action, data: wireUpdates(action.data) } : action
  const appliedTime = await socket.remoteQueueList.onListSyncAction(message)
  // 旧版不返回实际应用的时间戳。新端不需要再发送整份歌单元数据。
  if (action.action === 'list_update_position' && appliedTime == null) await updateLegacyListPosition(socket, action.data)
}

export const setLocalListData = async(listData: LX.Sync.List.ListData, expectedMD5?: string) => {
  await global.lx.event_list.list_data_overwrite(listData, true, expectedMD5)
}


export const registerListActionEvent = (sendListAction: (action: LX.Sync.List.ActionList) => (void | Promise<void>)) => {
  const list_data_overwrite = async(listData: MakeOptional<LX.List.ListDataFull, 'tempList'>, isRemote: boolean = false) => {
    if (isRemote) return
    await sendListAction({ action: 'list_data_overwrite', data: listData })
  }
  const list_create = async(position: number, listInfos: LX.List.UserListInfo[], isRemote: boolean = false) => {
    if (isRemote) return
    await sendListAction({ action: 'list_create', data: { position, listInfos } })
  }
  const list_remove = async(ids: string[], isRemote: boolean = false) => {
    if (isRemote) return
    await sendListAction({ action: 'list_remove', data: ids })
  }
  const list_update = async(lists: LX.List.UserListInfo[], isRemote: boolean = false) => {
    if (isRemote) return
    await sendListAction({ action: 'list_update', data: lists })
  }
  const list_update_position: typeof global.lx.event_list.list_update_position = async(position, ids, isRemote, locationUpdateTime) => {
    if (isRemote) return
    await sendListAction({ action: 'list_update_position', data: { position, ids, locationUpdateTime } })
  }
  const list_music_overwrite = async(listId: string, musicInfos: LX.Music.MusicInfo[], isRemote: boolean = false, sourceSyncState?: LX.List.SourceListSyncState | null, sourceMerge?: LX.List.ListActionMusicOverwrite['sourceMerge']) => {
    if (isRemote || listId == LIST_IDS.TEMP) return
    await sendListAction({ action: 'list_music_overwrite', data: { listId, musicInfos, sourceSyncState, sourceMerge } })
  }
  const list_music_add = async(id: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, isRemote: boolean = false, edit?: LX.List.SourceListManualEdit) => {
    if (isRemote) return
    await sendListAction({ action: 'list_music_add', data: { id, musicInfos, addMusicLocationType }, ...(edit ? { sourceEdits: [edit] } : {}) })
  }
  const list_music_move = async(fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, isRemote: boolean = false, sourceEdits?: LX.List.SourceListManualEdit[]) => {
    if (isRemote) return
    await sendListAction({ action: 'list_music_move', data: { fromId, toId, musicInfos, addMusicLocationType }, ...(sourceEdits?.length ? { sourceEdits } : {}) })
  }
  const list_music_remove = async(listId: string, ids: string[], isRemote: boolean = false, edit?: LX.List.SourceListManualEdit) => {
    if (isRemote || listId == LIST_IDS.TEMP) return
    await sendListAction({ action: 'list_music_remove', data: { listId, ids }, ...(edit ? { sourceEdits: [edit] } : {}) })
  }
  const list_music_update = async(musicInfos: LX.List.ListActionMusicUpdate, isRemote: boolean = false) => {
    musicInfos = musicInfos.filter(item => item.id != LIST_IDS.TEMP)
    if (isRemote || !musicInfos.length) return
    await sendListAction({ action: 'list_music_update', data: musicInfos })
  }
  const list_music_clear = async(ids: string[], isRemote: boolean = false, sourceEdits?: LX.List.SourceListManualEdit[]) => {
    if (isRemote) return
    await sendListAction({ action: 'list_music_clear', data: ids, ...(sourceEdits?.length ? { sourceEdits } : {}) })
  }
  const list_music_update_position = async(listId: string, position: number, ids: string[], isRemote: boolean = false) => {
    if (isRemote || listId == LIST_IDS.TEMP) return
    await sendListAction({ action: 'list_music_update_position', data: { listId, position, ids } })
  }
  global.lx.event_list.on('list_data_overwrite', list_data_overwrite)
  global.lx.event_list.on('list_create', list_create)
  global.lx.event_list.on('list_remove', list_remove)
  global.lx.event_list.on('list_update', list_update)
  global.lx.event_list.on('list_update_position', list_update_position)
  global.lx.event_list.on('list_music_overwrite', list_music_overwrite)
  global.lx.event_list.on('list_music_add', list_music_add)
  global.lx.event_list.on('list_music_move', list_music_move)
  global.lx.event_list.on('list_music_remove', list_music_remove)
  global.lx.event_list.on('list_music_update', list_music_update)
  global.lx.event_list.on('list_music_clear', list_music_clear)
  global.lx.event_list.on('list_music_update_position', list_music_update_position)
  return () => {
    global.lx.event_list.off('list_data_overwrite', list_data_overwrite)
    global.lx.event_list.off('list_create', list_create)
    global.lx.event_list.off('list_remove', list_remove)
    global.lx.event_list.off('list_update', list_update)
    global.lx.event_list.off('list_update_position', list_update_position)
    global.lx.event_list.off('list_music_overwrite', list_music_overwrite)
    global.lx.event_list.off('list_music_add', list_music_add)
    global.lx.event_list.off('list_music_move', list_music_move)
    global.lx.event_list.off('list_music_remove', list_music_remove)
    global.lx.event_list.off('list_music_update', list_music_update)
    global.lx.event_list.off('list_music_clear', list_music_clear)
    global.lx.event_list.off('list_music_update_position', list_music_update_position)
  }
}

export const handleRemoteListAction = async(syncAction: LX.Sync.List.ActionList, preferIncoming = false): Promise<LX.Sync.List.ActionList | undefined> => {
  const { action, data, sourceEdits } = syncAction
  let resolved = syncAction
  // console.log('handleRemoteListAction', action)

  switch (action) {
    case 'list_data_overwrite':
      await global.lx.event_list.list_data_overwrite(data, true)
      break
    case 'list_create':
      await global.lx.event_list.list_create(data.position, data.listInfos, true)
      break
    case 'list_remove':
      await global.lx.event_list.list_remove(data, true)
      break
    case 'list_update':
      await global.lx.event_list.list_update(data.map(list => ({
        ...list,
        source: list.source ?? undefined,
        sourceListId: list.sourceListId ?? undefined,
      })), true)
      break
    case 'list_update_position': {
      const { position, ids, locationUpdateTime = Date.now() } = data
      await global.lx.event_list.list_update_position(position, ids, true, locationUpdateTime)
      resolved = { action, data: { position, ids, locationUpdateTime } }
      break
    }
    case 'list_music_add':
      await global.lx.event_list.list_music_add(data.id, data.musicInfos, data.addMusicLocationType, true, sourceEdits?.find(edit => edit.listId === data.id))
      break
    case 'list_music_move':
      await global.lx.event_list.list_music_move(data.fromId, data.toId, data.musicInfos, data.addMusicLocationType, true, sourceEdits)
      break
    case 'list_music_remove':
      await global.lx.event_list.list_music_remove(data.listId, data.ids, true, sourceEdits?.find(edit => edit.listId === data.listId))
      break
    case 'list_music_update':
      await global.lx.event_list.list_music_update(data, true)
      break
    case 'list_music_update_position':
      await global.lx.event_list.list_music_update_position(data.listId, data.position, data.ids, true)
      break
    case 'list_music_overwrite':
      if (data.sourceMerge) {
        const result = await global.lx.event_list.list_remote_source_update(data, preferIncoming)
        if (!result) return
        resolved = { action, data: result }
      } else await global.lx.event_list.list_music_overwrite(data.listId, data.musicInfos, true, data.sourceSyncState ?? null)
      break
    case 'list_music_clear':
      await global.lx.event_list.list_music_clear(data, true, sourceEdits)
      break
    default:
      throw new Error('unknown list sync action')
  }
  if (preferIncoming) for (const order of syncAction.sourceOrders ?? []) await global.lx.event_list.list_remote_source_order(order)
  return resolved
}
