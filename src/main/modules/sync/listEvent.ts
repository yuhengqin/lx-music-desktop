import { legacyFormat, saveLegacyIds } from './legacyListFormat'
import { LIST_IDS } from '@common/constants'
import { storedId, storedEdit, storedSong, storedSongs, storedListInfo } from '@common/utils/playlistId'
import { SYNC_CLOSE_CODE } from '@common/constants_sync'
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
      ids: matching?.list.map(music => storedId(music.id)) ?? [],
      state: isSourceListSyncState(matching?.sourceSyncState, source, sourceListId) ? matching.sourceSyncState : undefined,
      mode: 'merge',
    },
  }
}

export const getAffectedSourceListIds = (action: LX.Sync.List.ActionList): string[] => {
  switch (action.action) {
    case 'list_music_add':
      return [storedId(action.data.id)]
    case 'list_music_move':
      return [storedId(action.data.fromId), storedId(action.data.toId)]
    case 'list_music_remove':
    case 'list_music_update_position':
    case 'list_music_overwrite':
      return [storedId(action.data.listId)]
    case 'list_music_clear':
      return action.data.map(storedId)
    default: return []
  }
}

// 顺序以服务端提交后的实际列表为准，附加在原同步操作上，兼容忽略此字段的旧客户端。
export const getSourceListOrders = (action: LX.Sync.List.ActionList | string[], data: LX.Sync.List.ListData): LX.List.SourceListOrder[] => {
  const affected = new Set(Array.isArray(action) ? action.map(storedId) : getAffectedSourceListIds(action))
  const orders: LX.List.SourceListOrder[] = []
  for (const list of data.userList) {
    const listId = storedId(list.id)
    if (!affected.has(listId) || !list.source || !list.sourceListId) continue
    orders.push({
      listId,
      source: list.source,
      sourceListId: list.sourceListId,
      ids: list.list.map(music => storedId(music.id)),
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

interface LegacyPositionSync {
  sending: number
  requested: boolean
  backupConflict?: boolean
  active?: { pending: LX.Sync.List.ActionList[], finished: boolean, backupConflict: boolean, expected?: string }
}

const positionSync = new WeakMap<LX.Sync.Client.Socket, LegacyPositionSync>()
export const getLegacyPositionSync = (socket: LX.Sync.Client.Socket) => positionSync.get(socket)?.active

// 旧服务端没有读取位置的接口，校时只能让它用共同快照合并歌单。
// 先归还旧端正在等待的移动回执，并在发出的编辑都返回后合并一次。
const refreshLegacyPosition = (socket: LX.Sync.Client.Socket, state: LegacyPositionSync) => {
  if (!state.requested || state.sending || state.active) return
  setImmediate(() => {
    if (!socket.isReady || !socket.moduleReadys.list || !state.requested || state.sending || state.active != null) return
    state.requested = false
    const backupConflict = !!state.backupConflict
    state.backupConflict = false
    state.active = { pending: [], finished: false, backupConflict }
    // v0.0.10 服务端不能回读元数据，且会把未确认的名称当作共同基线。
    // 仅本次新建碰到对端同 ID 时，交由旧端已有的同步模式选择处理冲突。
    void socket.remote.onFeatureChanged({ list: { skipSnapshot: backupConflict, sourceListSync: !!socket.sourceListSync, ...(socket.listBackupSync && { listBackupSync: true }) } }).then(async() => {
      // 旧服务端会吞掉模块错误，只有收到 list_sync_finished 才能继续发送增量。
      if (!state.active?.finished) {
        socket.moduleReadys.list = false
        socket.close(SYNC_CLOSE_CODE.listChanged)
        return
      }
      const { pending } = state.active
      state.active = undefined
      await Promise.all(pending.map(async action => sendListSyncAction(socket, action)))
      refreshLegacyPosition(socket, state)
    }).catch(error => {
      socket.moduleReadys.list = false
      socket.close(SYNC_CLOSE_CODE.failed)
      console.error('重新同步旧服务端歌单失败', error)
    })
  })
}

const getPositionState = (socket: LX.Sync.Client.Socket) => {
  let state = positionSync.get(socket)
  if (!state) positionSync.set(socket, state = { sending: 0, requested: false })
  return state
}

export const requestLegacyRefresh = (socket: LX.Sync.Client.Socket) => {
  if (!socket.isReady || !socket.moduleReadys.list) return
  const state = getPositionState(socket)
  state.requested = true
  refreshLegacyPosition(socket, state)
}

const sameList = (local: LX.List.UserListInfo, peer?: LX.List.UserListInfo) => peer?.id === local.id &&
  peer.name === local.name && peer.source == local.source && peer.sourceListId == local.sourceListId

// 旧客户端会自行给移动计时。多台设备在线时一份本机时间无法匹配各端的独立时钟。
// 只记本次连接、该次移动确实读到的时间对，后续仍核对完整顺序、名称、来源和歌曲。
type LegacyTimes = Map<string, { local: number, remote: number }>
const legacyTimes = new WeakMap<LX.Sync.Server.Socket, LegacyTimes>()
export const getLegacyTimes = (socket: LX.Sync.Server.Socket) => legacyTimes.get(socket)

export const updateLegacyListPosition = async(socket: ListSocket, move: LX.List.ListActionUpdatePosition, knownPeer?: LX.List.UserListInfo[]) => {
  const { ids, locationUpdateTime } = move
  if (locationUpdateTime === undefined || !socket.moduleReadys.list) return
  if (!('feature' in socket)) {
    // 只有支持条件合并的旧服务端才能主动校时，其他旧端在正常重连时对齐。
    if (socket.sourceListSync) requestLegacyRefresh(socket)
    return
  }
  const peer = knownPeer ?? (await socket.remoteQueueList.list_sync_get_list_data()).userList
  const local = await global.lx.worker.dbService.getAllUserList()
  // 旧端更新后会从 SQLite 重新读取可空字段。空更新能刷新缺省值，不会覆盖并发改名或来源。
  if (peer.some((item, index) => {
    const current = local[index]
    return current?.id === item.id && current.source == null && item.source == null &&
      (current.source !== item.source || current.sourceListId !== item.sourceListId)
  })) await socket.remoteQueueList.onListSyncAction({ action: 'list_update', data: [] })
  if (knownPeer) return
  const moved = new Set(ids)
  const times: Array<{ id: string, index: number, time: number }> = []
  for (const [index, list] of local.entries()) {
    if (!moved.has(list.id) || list.locationUpdateTime !== locationUpdateTime) continue
    const current = peer[index]
    if (!sameList(list, current)) continue
    const time = current.locationUpdateTime
    if (time != null && Number.isSafeInteger(time) && time >= 0 && time !== locationUpdateTime) {
      times.push({ id: list.id, index, time })
    }
  }
  if (!times.length || !socket.moduleReadys.list) return
  let multiple = false
  socket.broadcast(client => {
    if (client !== socket && client.moduleReadys?.list && client.userInfo.name === socket.userInfo.name) multiple = true
  })
  if (multiple) {
    let offsets = legacyTimes.get(socket)
    if (!offsets) legacyTimes.set(socket, offsets = new Map())
    for (const { id, time } of times) offsets.set(id, { local: locationUpdateTime, remote: time })
    return
  }
  // 单个旧端只在本机有条件地采用其时间，旧协议没有原子校准元数据的能力。
  return global.lx.event_list.list_align_position(locationUpdateTime, times)
}

// 旧客户端能回读歌单，旧服务端只提供写接口。单条创建只有目标 ID 冲突时才可继续覆盖歌曲。
const ensureLegacyBackupList = async(socket: ListSocket, { info, position, created }: LX.Sync.List.BackupList) => {
  if ('feature' in socket) {
    const peer = await socket.remoteQueueList.list_sync_get_list_data()
    const index = peer.userList.findIndex(list => list.id === info.id)
    if (index >= 0) {
      const { list, sourceSyncState, ...existing } = peer.userList[index]
      return { info: existing, position: index, created: false }
    }
  }
  try {
    await socket.remoteQueueList.onListSyncAction({ action: 'list_create', data: { position, listInfos: [info], legacyBackup: true } })
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'UNIQUE constraint failed: my_list.id') throw error
    if (created && !('feature' in socket) && !socket.sourceListSync) {
      const state = getPositionState(socket)
      state.backupConflict = true
      state.requested = true
    }
    // message2call 会在下一轮拒绝同组排队中的请求，等失败的调用退出队列后再写歌曲。
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

const legacyBackupWrites = new WeakMap<ListSocket, Promise<boolean | undefined>>()

export const sendListSyncAction = async(socket: ListSocket, action: LX.Sync.List.ActionList) => {
  const message = action.action === 'list_update' ? { ...action, data: wireUpdates(action.data) } : action
  const state = 'feature' in socket ? undefined : getPositionState(socket)
  if (state?.active) {
    // 旧服务端合并中不接收增量，等它重新就绪后再发尚未合并的部分。
    state.active.pending.push(action)
    return
  }
  if (state) state.sending++
  try {
    const deliver = async() => {
      const reply = await socket.remoteQueueList.onListSyncAction(message)
      if (!('feature' in socket)) {
        // 收到增量回执后才能更新配对记录。上一条操作的摘要请求可能在本次发送前到达。
        const format = legacyFormat(socket)
        if (format) {
          format.apply(message, !!socket.listBackupSync)
          await saveLegacyIds(format)
        }
      }
      return reply
    }
    const previous = legacyBackupWrites.get(socket)
    const backupList = action.action === 'list_music_overwrite' ? action.data.backupList : undefined
    const capable = 'feature' in socket ? socket.feature.list && socket.feature.list.listBackupSync : socket.listBackupSync
    if (backupList && !capable) {
      // 后续编辑不能插到旧端的建单与歌曲覆盖之间。
      const write = (previous ?? Promise.resolve()).then(async() => {
        const existing = await ensureLegacyBackupList(socket, backupList)
        await deliver()
        if (backupList.created && existing && !existing.info.source) return global.lx.event_list.list_backup_reply(backupList, existing)
      })
      legacyBackupWrites.set(socket, write)
      try {
        return await write
      } finally {
        if (legacyBackupWrites.get(socket) === write) legacyBackupWrites.delete(socket)
      }
    }
    if (previous) await previous
    const reply = await deliver()
    if (action.action === 'list_update_position' && reply == null) return await updateLegacyListPosition(socket, action.data)
    if (backupList?.created && reply && typeof reply === 'object' && !reply.created && !reply.info.source) {
      return await global.lx.event_list.list_backup_reply(backupList, reply)
    }
  } finally {
    if (state && !('feature' in socket)) {
      state.sending--
      refreshLegacyPosition(socket, state)
    }
  }
}

export const setLocalListData = async(listData: LX.Sync.List.ListData, expectedMD5?: string) => {
  await global.lx.event_list.list_data_overwrite(listData, true, expectedMD5)
}


export const registerListActionEvent = (sendListAction: (action: LX.Sync.List.ActionList) => (void | Promise<void>)) => {
  const list_data_overwrite = async(listData: MakeOptional<LX.List.ListDataFull, 'tempList'>, isRemote: boolean = false) => {
    if (isRemote) return
    await sendListAction({ action: 'list_data_overwrite', data: listData })
  }
  const list_create = async(position: number, listInfos: LX.List.UserListInfo[], isRemote: boolean = false, backupList?: LX.Sync.List.BackupList) => {
    // 普通歌单的批量恢复随歌曲一起回放。单独的创建通知仅供本机渲染进程使用。
    if (isRemote || backupList) return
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
  const list_music_overwrite = async(listId: string, musicInfos: LX.Music.MusicInfo[], isRemote: boolean = false, sourceSyncState?: LX.List.SourceListSyncState | null, sourceMerge?: LX.List.ListActionMusicOverwrite['sourceMerge'], _requestId?: string, backupList?: LX.Sync.List.BackupList) => {
    if (isRemote || listId == LIST_IDS.TEMP) return
    await sendListAction({ action: 'list_music_overwrite', data: { listId, musicInfos, sourceSyncState, sourceMerge, backupList } })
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
  // 渲染进程的增量通知与落库用同一套键。原始操作仍供旧协议按对端格式确认。
  const { action, data } = syncAction
  const sourceEdits = syncAction.sourceEdits?.map(storedEdit)
  let resolved = syncAction
  // console.log('handleRemoteListAction', action)

  switch (action) {
    case 'list_data_overwrite':
      await global.lx.event_list.list_data_overwrite(data, true)
      break
    case 'list_create':
      // 旧服务端会转发兼容用的创建操作，新端等后续歌曲一起提交。
      if (data.legacyBackup) return
      await global.lx.event_list.list_create(data.position, data.listInfos, true)
      break
    case 'list_remove':
      await global.lx.event_list.list_remove(data.map(storedId), true)
      break
    case 'list_update':
      await global.lx.event_list.list_update(data.map(list => storedListInfo({
        ...list,
        source: list.source ?? undefined,
        sourceListId: list.sourceListId ?? undefined,
      })), true)
      break
    case 'list_update_position': {
      const { position, ids, locationUpdateTime = Date.now() } = data
      await global.lx.event_list.list_update_position(position, ids.map(storedId), true, locationUpdateTime)
      resolved = { action, data: { position, ids, locationUpdateTime } }
      break
    }
    case 'list_music_add':
      await global.lx.event_list.list_music_add(storedId(data.id), storedSongs(data.musicInfos), data.addMusicLocationType, true, sourceEdits?.find(edit => edit.listId === storedId(data.id)))
      break
    case 'list_music_move':
      await global.lx.event_list.list_music_move(storedId(data.fromId), storedId(data.toId), storedSongs(data.musicInfos), data.addMusicLocationType, true, sourceEdits)
      break
    case 'list_music_remove':
      await global.lx.event_list.list_music_remove(storedId(data.listId), data.ids.map(storedId), true, sourceEdits?.find(edit => edit.listId === storedId(data.listId)))
      break
    case 'list_music_update':
      await global.lx.event_list.list_music_update(data.map(item => ({ ...item, id: storedId(item.id), musicInfo: storedSong(item.musicInfo) })), true)
      break
    case 'list_music_update_position':
      await global.lx.event_list.list_music_update_position(storedId(data.listId), data.position, data.ids.map(storedId), true)
      break
    case 'list_music_overwrite':
      if (data.backupList) {
        const backupList = await global.lx.event_list.list_remote_backup(storedId(data.listId), storedSongs(data.musicInfos), {
          ...data.backupList, info: { ...data.backupList.info, id: storedId(data.backupList.info.id) },
        })
        if (!backupList.info.source) resolved = { action, data: { ...data, backupList } }
      } else if (data.sourceMerge) {
        const result = await global.lx.event_list.list_remote_source_update(data, preferIncoming)
        if (!result) return
        resolved = { action, data: result }
      } else await global.lx.event_list.list_music_overwrite(storedId(data.listId), storedSongs(data.musicInfos), true, data.sourceSyncState ?? null)
      break
    case 'list_music_clear':
      await global.lx.event_list.list_music_clear(data.map(storedId), true, sourceEdits)
      break
    default:
      throw new Error('unknown list sync action')
  }
  if (preferIncoming) for (const order of syncAction.sourceOrders ?? []) await global.lx.event_list.list_remote_source_order({ ...order, listId: storedId(order.listId) })
  return resolved
}
