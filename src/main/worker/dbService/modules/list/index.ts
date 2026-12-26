import { getDB } from '../../db'
import { LIST_IDS } from '@common/constants'
import { LIST_SYNC_CHANGED } from '@common/constants_sync'
import { arrPush, arrUnshift } from '@common/utils/common'
import { moveListItems } from '@common/utils/listOrder'
import { restoreSourceListState, accountSourceListEdits, buildUserListInfoFull, hasSourceListSnapshot, isSourceListSyncState, mergeSourceList, mergeSourceListReplicas } from '@common/utils/listSync'
import { createHash, randomUUID } from 'node:crypto'
import {
  deleteUserLists,
  insertUserLists,
  insertMusicInfoList,
  insertMusicInfoListAndRefreshOrder,
  moveMusicInfo,
  moveMusicInfoAndRefreshOrder,
  overwriteListData,
  overwriteMusicInfo,
  queryAllUserList,
  queryListHasMusic,
  querySourceListSyncState,
  queryMusicInfoByListId,
  queryMusicInfoByListIdAndMusicInfoId,
  queryMusicInfoByMusicInfoId,
  removeMusicInfoByListId,
  removeMusicInfos,
  replaceMusicInfo,
  updateMusicInfoOrder,
  updateMusicInfos,
  updateUserLists as updateUserListsFromDB,
  getMusicInfoOrder,
  writeWithSourceListSyncStates,
} from './dbHelper'

let userLists: LX.DBService.UserListInfo[]
const musicLists = new Map<string, LX.Music.MusicInfo[]>()
let rawPoss = new Map<string, number>()

export const DEFAULT_DB_LIST_CACHE_LIMIT = 12
let dbListCacheLimit = DEFAULT_DB_LIST_CACHE_LIMIT

export const getMusicListCacheSize = () => musicLists.size

const touchDBMusicList = (listId: string) => {
  const list = musicLists.get(listId)
  if (!list) return
  musicLists.delete(listId)
  musicLists.set(listId, list)
}

const evictDBMusicLists = (protectedIds?: Iterable<string>) => {
  if (musicLists.size <= dbListCacheLimit) return
  const keep = new Set([LIST_IDS.DEFAULT, LIST_IDS.LOVE, ...(protectedIds ?? [])])
  for (const id of musicLists.keys()) {
    if (musicLists.size <= dbListCacheLimit) break
    if (!keep.has(id)) musicLists.delete(id)
  }
}

export const setMusicListCacheLimit = (limit: number) => {
  dbListCacheLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_DB_LIST_CACHE_LIMIT
  evictDBMusicLists()
}

const setDBMusicList = (listId: string, list: LX.Music.MusicInfo[], protectedIds?: Iterable<string>) => {
  musicLists.delete(listId)
  musicLists.set(listId, list)
  evictDBMusicLists([listId, ...(protectedIds ?? [])])
}

const toDBMusicInfo = (musicInfos: LX.Music.MusicInfo[], listId: string, offset: number = 0): LX.DBService.MusicInfo[] => {
  return musicInfos.map((info, index) => {
    return {
      ...info,
      listId,
      meta: JSON.stringify(info.meta),
      order: offset + index,
    }
  })
}

/**
 * 获取所有用户列表
 * @returns
 */
export const getAllUserList = (): LX.List.UserListInfo[] => {
  userLists ??= queryAllUserList()

  rawPoss.clear()
  return userLists.map(list => {
    const { position, ...newList } = list
    rawPoss.set(list.id, position)
    return newList
  })
}

/**
 * 批量创建列表
 * @param position 列表位置
 * @param lists 列表信息
 */
export const createUserLists = (position: number, lists: LX.List.UserListInfo[]) => {
  userLists ??= queryAllUserList()
  if (position < 0 || position >= userLists.length) {
    // 如果是最末尾，那么取最后一个列表的原始位置 + 1 作为新列表的原始位置，否则新列表的原始位置为 position
    // 因为原始 pos 可能比 userLists.length 大，所以不能直接用 userLists.length 作为新列表的原始位置
    const order = userLists.length ? (rawPoss.get(userLists.at(-1)!.id) ?? userLists.length) + 1 : 0
    const newLists: LX.DBService.UserListInfo[] = lists.map((list, index) => {
      const pos = order + index
      rawPoss.set(list.id, pos)
      return {
        ...list,
        position: pos,
      }
    })
    insertUserLists(newLists)
    userLists = [...userLists, ...newLists]
  } else {
    const newUserLists = [...userLists]
    // @ts-expect-error
    newUserLists.splice(position, 0, ...lists)
    newUserLists.forEach((list, index) => {
      list.position = index
    })
    insertUserLists(newUserLists, true)
    userLists = newUserLists
    rawPoss.clear()
    for (const list of userLists) rawPoss.set(list.id, list.position)
  }
}

/**
 * 覆盖列表
 * @param lists 列表信息
 */
// const setUserLists = (lists: LX.List.UserListInfo[]) => {
//   const newUserLists: LX.DBService.UserListInfo[] = lists.map((list, index) => {
//     return {
//       ...list,
//       position: index,
//     }
//   })
//   insertUserLists(newUserLists, true)
//   userLists = newUserLists
// }

/**
 * 批量删除列表
 * @param ids 列表ids
 */
export const removeUserLists = (ids: string[]) => {
  deleteUserLists(ids)
  userLists &&= queryAllUserList()
  for (const id of ids) {
    rawPoss.delete(id)
    musicLists.delete(id)
  }
}

/**
 * 批量更新列表信息
 * @param lists 列表信息
 */
export const updateUserLists = (lists: LX.List.UserListInfo[]) => {
  const positionMap = new Map<string, number>()
  for (const list of userLists) {
    positionMap.set(list.id, list.position)
  }
  const dbList: LX.DBService.UserListInfo[] = lists.map(list => {
    const position = positionMap.get(list.id)
    if (position == null) return null
    return {
      ...list,
      position,
    }
  }).filter(Boolean) as LX.DBService.UserListInfo[]
  updateUserListsFromDB(dbList)
  userLists &&= queryAllUserList()
}

// 与其他歌单编辑在同一数据库线程内串行执行。回执过期时不改变顺序或时间。
export const alignListPositionTimes = (expected: number, times: Array<{ id: string, index: number, time: number }>) => {
  const current = getAllUserList()
  const changed: LX.List.UserListInfo[] = []
  for (const { id, index, time } of times) {
    const list = current[index]
    if (list?.id === id && list.locationUpdateTime === expected) changed.push({ ...list, locationUpdateTime: time })
  }
  if (changed.length) updateUserLists(changed)
  return changed
}

/**
 * 批量更新列表位置
 * @param position 列表位置
 * @param ids 列表ids
 */
export const updateUserListsPosition = (position: number, ids: string[], locationUpdateTime = Date.now()) => {
  if (!Number.isSafeInteger(locationUpdateTime) || locationUpdateTime < 0) throw new Error('invalid list locationUpdateTime')
  userLists ??= queryAllUserList()
  const moved = new Set(ids)
  const newUserLists = moveListItems(userLists, position, ids).map((list, index) => ({
    ...list,
    position: index,
    locationUpdateTime: moved.has(list.id) ? locationUpdateTime : list.locationUpdateTime,
  }))
  insertUserLists(newUserLists, true)
  // 补齐新建本地歌单的可空来源字段。旧端更新语句需要显式的 NULL，JSON 会省略 undefined。
  userLists = queryAllUserList()
  rawPoss.clear()
  for (const list of userLists) rawPoss.set(list.id, list.position)
}

const readListMusics = (listId: string): LX.Music.MusicInfo[] => queryMusicInfoByListId(listId).map(info => ({
  id: info.id,
  name: info.name,
  singer: info.singer,
  source: info.source,
  interval: info.interval,
  meta: JSON.parse(info.meta),
}))

/** 按需读取时维护 LRU。 */
export const getListMusics = (listId: string): LX.Music.MusicInfo[] => {
  let targetList = musicLists.get(listId)
  if (!targetList) {
    targetList = readListMusics(listId)
    setDBMusicList(listId, targetList)
  } else touchDBMusicList(listId)
  return targetList
}

/** 全量扫描不算访问热度。缓存已满时直接读取缺失歌单，避免顺序扫描逐个挤掉下一项。 */
const getSnapshotMusics = (listId: string) => {
  return musicLists.get(listId) ?? (musicLists.size < dbListCacheLimit ? getListMusics(listId) : readListMusics(listId))
}

/**
 * 覆盖列表内的歌曲
 * @param listId 列表id
 * @param musicInfos 歌曲列表
 */
export const musicOverwrite = (listId: string, musicInfos: LX.Music.MusicInfo[], sourceSyncState?: LX.List.SourceListSyncState | null) => {
  if (sourceSyncState) {
    userLists ??= queryAllUserList()
    const list = userLists.find(item => item.id === listId)
    if (!isSourceListSyncState(sourceSyncState, list?.source, list?.sourceListId)) throw new Error('source list changed: ' + listId)
  }
  let targetList = getListMusics(listId)
  overwriteMusicInfo(listId, toDBMusicInfo(musicInfos, listId), sourceSyncState)
  if (targetList) {
    targetList.splice(0, targetList.length)
    arrPush(targetList, musicInfos)
  }
}

const getSourceList = (listId: string) => {
  userLists ??= queryAllUserList()
  const list = userLists.find(item => item.id === listId)
  if (list?.source && list.sourceListId) return list
}

/** 核对弹窗对应的收藏，防止在等待确认期间移除已被其他设备修改的歌单。 */
export const uncollectSourceList = (data: LX.List.SourceListUncollect) => {
  const list = getSourceList(data.listId)
  if (!list || list.source !== data.source || list.sourceListId !== data.sourceListId || list.name !== data.name) return false
  if (data.mode === 'remove') {
    const songs = getListMusics(list.id)
    if (songs.length !== data.expectedMusicIds.length || songs.some((song, i) => song.id !== data.expectedMusicIds[i])) return false
    removeUserLists([list.id])
    return 'removed'
  }
  if (data.mode !== 'keep') throw new Error('invalid source list uncollect mode')
  // 原地解除关联。保留列表 ID、名称、位置和全部歌曲，更新事务同时清理来源快照。
  updateUserLists([{ ...list, source: undefined, sourceListId: undefined }])
  return getAllUserList().find(item => item.id === list.id)!
}

const readSourceListSyncState = (list: LX.List.UserListInfo) => {
  const state = querySourceListSyncState(list.id)
  if (isSourceListSyncState(state, list.source, list.sourceListId)) return state
}

export const getSourceListSyncState = (listId: string): LX.List.SourceListSyncState | undefined => {
  const list = getSourceList(listId)
  if (list) return readSourceListSyncState(list)
}

export const isLegacySourceList = (listId: string): boolean => {
  const list = getSourceList(listId)
  return !!list && !hasSourceListSnapshot(readSourceListSyncState(list)) && queryListHasMusic(listId)
}

export const getSourceListData = (listId: string) => ({
  musicInfos: getListMusics(listId),
  sourceSyncState: getSourceListSyncState(listId),
})

export const getListDataForSync = (includeSourceSyncState: boolean): LX.Sync.List.ListData => ({
  defaultList: getListMusics(LIST_IDS.DEFAULT),
  loveList: getListMusics(LIST_IDS.LOVE),
  userList: getAllUserList().map(list => buildUserListInfoFull({
    ...list,
    list: getSnapshotMusics(list.id),
    ...(includeSourceSyncState && list.source && list.sourceListId ? { sourceSyncState: readSourceListSyncState(list) } : {}),
  })),
})

const getSourceListEditInfo = (listId: string, addedIds: string[], removedIds: string[]): LX.List.SourceListManualEdit | undefined => {
  userLists ??= queryAllUserList()
  const list = userLists.find(item => item.id === listId)
  if (!list?.source || !list.sourceListId) return
  return { listId, source: list.source, sourceListId: list.sourceListId, addedIds, removedIds }
}

const matchesSourceEdit = (edit: LX.List.SourceListManualEdit) => {
  const info = getSourceListEditInfo(edit.listId, [], [])
  return info?.source === edit.source && info.sourceListId === edit.sourceListId
}

const getSourceListEditState = (listId: string, before: LX.Music.MusicInfo[], after: LX.Music.MusicInfo[], location: LX.AddMusicLocationType, preserveOrder = false, remoteEdit?: LX.List.SourceListManualEdit) => {
  const list = getSourceListEditInfo(listId, [], [])
  if (!list) return
  const beforeIds = before.map(music => music.id)
  const afterIds = after.map(music => music.id)
  if (beforeIds.length === afterIds.length && beforeIds.every((id, index) => id === afterIds[index]) &&
    !remoteEdit?.addedIds.length && !remoteEdit?.removedIds.length) return
  const previous: LX.List.SourceListSyncState = getSourceListSyncState(listId) ?? {
    source: list.source,
    sourceListId: list.sourceListId,
    updatedAt: 1,
    remoteIds: [],
    appliedIds: beforeIds,
    localAddedIds: [],
    localRemovedIds: [],
    preserveLocalOrder: beforeIds.length > 0,
    hasRemoteSnapshot: false,
  }
  const state = accountSourceListEdits(accountSourceListEdits(previous, beforeIds, location), afterIds, location, preserveOrder)
  if (remoteEdit) {
    // 对端已经实际执行了这些操作。即使本端歌曲恰好存在或缺失，也要同步用户意图。
    const added = new Set<string>(state.localAddedIds)
    const removed = new Set<string>(state.localRemovedIds)
    const afterSet = new Set(afterIds)
    for (const id of remoteEdit.addedIds) {
      if (!afterSet.has(id)) continue
      added.add(id)
      removed.delete(id)
    }
    for (const id of remoteEdit.removedIds) {
      if (afterSet.has(id)) continue
      added.delete(id)
      removed.add(id)
    }
    state.localAddedIds = [...added].sort()
    state.localRemovedIds = [...removed].sort()
  }
  return { listId, state }
}

/** 在数据库进程读取最新本地内容并完成合并，歌曲与来源快照一起提交。 */
export const updateSourceList = ({ listId, source, sourceListId, musicInfos, mode }: LX.List.SourceListUpdate, location: LX.AddMusicLocationType) => {
  userLists ??= queryAllUserList()
  const list = userLists.find(item => item.id === listId)
  if (!list || list.source !== source || list.sourceListId !== sourceListId) throw new Error('source list changed: ' + listId)
  if (mode !== 'merge' && mode !== 'overwrite') throw new Error('invalid source list update mode')

  const current = getSourceListData(listId)
  const sourceMerge = { ids: current.musicInfos.map(music => music.id), state: current.sourceSyncState, mode }
  const result = mergeSourceList(current.musicInfos, musicInfos, current.sourceSyncState, mode, location)
  const sourceSyncState: LX.List.SourceListSyncState = { ...result.snapshot, source, sourceListId, updatedAt: Date.now(), ...(mode === 'overwrite' ? { resetId: randomUUID() } : {}) }
  musicOverwrite(listId, result.musicInfos, sourceSyncState)
  return { listId, musicInfos: result.musicInfos, sourceSyncState, sourceMerge }
}

export const applyRemoteSourceListUpdate = (data: LX.List.ListActionMusicOverwrite, location: LX.AddMusicLocationType, preferIncoming: boolean) => {
  const { listId, sourceSyncState, sourceMerge } = data
  userLists ??= queryAllUserList()
  const list = userLists.find(item => item.id === listId)
  if (!sourceMerge || !isSourceListSyncState(sourceSyncState, list?.source, list?.sourceListId)) return
  const current = getSourceListData(listId)
  const base = { ids: sourceMerge.ids, state: isSourceListSyncState(sourceMerge.state, list?.source, list?.sourceListId) ? sourceMerge.state : undefined }
  const result = mergeSourceListReplicas(preferIncoming ? data : current, preferIncoming ? current : data, base, location, false)
  const resolved = {
    listId,
    ...result,
    sourceMerge: { ids: current.musicInfos.map(music => music.id), state: current.sourceSyncState, mode: sourceMerge.mode },
  }
  musicOverwrite(listId, resolved.musicInfos, resolved.sourceSyncState)
  return resolved
}

/**
 * 批量添加歌曲
 * @param listId 列表id
 * @param musicInfos 添加的歌曲信息
 * @param addMusicLocationType 添加在到列表的位置
 */
export const musicsAdd = (listId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, remoteEdit?: LX.List.SourceListManualEdit) => {
  if (remoteEdit) {
    if (!matchesSourceEdit(remoteEdit)) return
    const ids = new Set(remoteEdit.addedIds)
    musicInfos = musicInfos.filter(music => ids.has(music.id))
  }
  // 导入期间目标可能已被删除，提交成功后再写入缓存。
  const targetList = musicLists.get(listId) ?? readListMusics(listId)

  const set = new Set<string>()
  for (const item of targetList) set.add(item.id)
  musicInfos = musicInfos.filter(item => {
    if (set.has(item.id)) return false
    set.add(item.id)
    return true
  })

  const after = addMusicLocationType === 'top' ? [...musicInfos, ...targetList] : [...targetList, ...musicInfos]
  const edit = getSourceListEditState(listId, targetList, after, addMusicLocationType, false, remoteEdit)

  switch (addMusicLocationType) {
    case 'top':
      writeWithSourceListSyncStates([edit], () => { insertMusicInfoListAndRefreshOrder(toDBMusicInfo(musicInfos, listId), listId, toDBMusicInfo(targetList, listId, musicInfos.length)) })
      arrUnshift(targetList, musicInfos)
      break
    case 'bottom':
    default: {
      // 如果是添加到最后，那么取最后一个歌曲的原始位置 + 1 作为新歌曲的原始位置，否则新歌曲的原始位置为 position
      // 因为原始 pos 可能比 targetList.length 大，所以不能直接用 targetList.length 作为新歌曲的原始位置
      const order = targetList.length ? (getMusicInfoOrder(listId, targetList.at(-1)!.id)?.order ?? targetList.length) + 1 : 0
      writeWithSourceListSyncStates([edit], () => { insertMusicInfoList(toDBMusicInfo(musicInfos, listId, order), listId) })
      arrPush(targetList, musicInfos)
      break
    }
  }
  setDBMusicList(listId, targetList)
  return getSourceListEditInfo(listId, musicInfos.map(music => music.id), [])
}

/**
 * 批量删除歌曲
 * @param listId 列表Id
 * @param ids 要删除歌曲的id
 */
export const musicsRemove = (listId: string, ids: string[], remoteEdit?: LX.List.SourceListManualEdit) => {
  if (remoteEdit) {
    if (!matchesSourceEdit(remoteEdit)) return
    ids = remoteEdit.removedIds
  }
  let targetList = getListMusics(listId)
  const idsSet = new Set<string>(ids)
  const after = targetList.filter(mInfo => !idsSet.has(mInfo.id))
  const edit = getSourceListEditState(listId, targetList, after, 'bottom', false, remoteEdit)
  if (targetList.length || edit) writeWithSourceListSyncStates([edit], () => { removeMusicInfos(listId, ids) })
  setDBMusicList(listId, after)
  return getSourceListEditInfo(listId, [], targetList.filter(music => idsSet.has(music.id)).map(music => music.id))
}

/**
 * 批量移动歌曲
 * @param fromId 源列表id
 * @param toId 目标列表id
 * @param musicInfos 添加的歌曲信息
 * @param addMusicLocationType 添加在到列表的位置
 */
export const musicsMove = (fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, remoteEdits?: LX.List.SourceListManualEdit[]) => {
  if (fromId === toId) return
  let fromList = getListMusics(fromId)
  let toList = getListMusics(toId)

  const fromEdit = remoteEdits?.find(edit => edit.listId === fromId)
  const toEdit = remoteEdits?.find(edit => edit.listId === toId)
  const validFromEdit = fromEdit && matchesSourceEdit(fromEdit) ? fromEdit : undefined
  const validToEdit = toEdit && matchesSourceEdit(toEdit) ? toEdit : undefined
  if (toEdit && !validToEdit) throw new Error('source list changed: ' + toId)
  const ids = fromEdit ? validFromEdit?.removedIds ?? [] : musicInfos.map(musicInfo => musicInfo.id)
  if (toEdit) {
    const addedIds = new Set(validToEdit?.addedIds)
    musicInfos = musicInfos.filter(music => addedIds.has(music.id))
  }

  const listSet = new Set<string>()
  for (const item of toList) listSet.add(item.id)
  musicInfos = musicInfos.filter(item => {
    if (listSet.has(item.id)) return false
    listSet.add(item.id)
    return true
  })

  const removedIds = new Set(ids)
  const fromAfter = fromList.filter(music => !removedIds.has(music.id))
  const toAfter = addMusicLocationType === 'top' ? [...musicInfos, ...toList] : [...toList, ...musicInfos]
  const edits = [getSourceListEditState(fromId, fromList, fromAfter, 'bottom', false, validFromEdit), getSourceListEditState(toId, toList, toAfter, addMusicLocationType, false, validToEdit)]
  const sourceEdits = [getSourceListEditInfo(fromId, [], fromList.filter(music => removedIds.has(music.id)).map(music => music.id)),
    getSourceListEditInfo(toId, musicInfos.map(music => music.id), [])].filter(edit => edit !== undefined)

  switch (addMusicLocationType) {
    case 'top':
      writeWithSourceListSyncStates(edits, () => { moveMusicInfoAndRefreshOrder(fromId, ids, toId, toDBMusicInfo(musicInfos, toId), toDBMusicInfo(toList, toId, musicInfos.length)) })
      arrUnshift(toList, musicInfos)
      break
    case 'bottom':
    default:{
      // 如果是添加到最后，那么取最后一个歌曲的原始位置 + 1 作为新歌曲的原始位置，否则新歌曲的原始位置为 position
      // 因为原始 pos 可能比 targetList.length 大，所以不能直接用 targetList.length 作为新歌曲的原始位置
      const order = toList.length ? (getMusicInfoOrder(toId, toList.at(-1)!.id)?.order ?? toList.length) + 1 : 0
      writeWithSourceListSyncStates(edits, () => { moveMusicInfo(fromId, ids, toId, toDBMusicInfo(musicInfos, toId, order)) })
      arrPush(toList, musicInfos)
      break
    }
  }

  setDBMusicList(fromId, fromAfter, [toId])
  setDBMusicList(toId, toList, [fromId])
  evictDBMusicLists()
  return sourceEdits
}

/** 换源以提交时的原曲位置为准，不能删除等待确认时新出现的重复项。 */
export const musicReplace = ({ listId, oldId, musicInfo, replaceDuplicate }: LX.List.ListActionMusicReplace) => {
  const before = getListMusics(listId)
  const oldIndex = before.findIndex(music => music.id === oldId)
  const duplicate = before.findIndex(music => music.id === musicInfo.id)
  if (oldIndex < 0 || musicInfo.id === oldId || (duplicate >= 0 && !replaceDuplicate)) throw new Error('list music changed: ' + oldId)
  const removeIds = duplicate >= 0 ? [oldId, musicInfo.id] : [oldId]
  const position = duplicate >= 0 && duplicate < oldIndex ? oldIndex - 1 : oldIndex
  const after = before.filter(music => !removeIds.includes(music.id))
  // 与对端的移除再加入语义一致。重复项重新加入时也要记为手动添加。
  const edit = getSourceListEditState(listId, before, after, 'bottom')
  after.splice(position, 0, musicInfo)
  if (edit) edit.state = accountSourceListEdits(edit.state, after.map(music => music.id), 'bottom')
  const removeEdit = getSourceListEditInfo(listId, [], removeIds)
  const addEdit = getSourceListEditInfo(listId, [musicInfo.id], [])
  writeWithSourceListSyncStates([edit], () => {
    replaceMusicInfo(toDBMusicInfo([musicInfo], listId, position)[0], oldId, duplicate >= 0,
      after.map(({ id }, order) => ({ listId, musicInfoId: id, order })))
  })
  setDBMusicList(listId, after)
  return { position, removeIds, removeEdit, addEdit }
}

/**
 * 批量更新歌曲信息
 * @param musicInfos 歌曲&列表信息
 */
export const musicsUpdate = (musicInfos: LX.List.ListActionMusicUpdate) => {
  updateMusicInfos(musicInfos.map(({ id, musicInfo }) => {
    return {
      ...musicInfo,
      listId: id,
      meta: JSON.stringify(musicInfo.meta),
      order: 0,
    }
  }))
  for (const { id, musicInfo } of musicInfos) {
    const targetList = musicLists.get(id)
    if (targetList == null) continue
    const targetMusic = targetList.find(item => item.id == musicInfo.id)
    if (!targetMusic) continue
    touchDBMusicList(id)
    targetMusic.name = musicInfo.name
    targetMusic.singer = musicInfo.singer
    targetMusic.source = musicInfo.source
    targetMusic.interval = musicInfo.interval
    targetMusic.meta = musicInfo.meta
  }
}

/**
 * 清空列表内的歌曲
 * @param listId 列表Id
 */
export const musicsClear = (ids: string[], remoteEdits?: LX.List.SourceListManualEdit[]) => {
  const fullIds: string[] = []
  const scopedRemovals = new Map<string, string[]>()
  const afterLists = new Map<string, LX.Music.MusicInfo[]>()
  const edits = []
  const sourceEdits = []
  for (const id of ids) {
    const before = getListMusics(id)
    const remoteEdit = remoteEdits?.find(edit => edit.listId === id)
    if (remoteEdit && !matchesSourceEdit(remoteEdit)) continue
    const removedIds = remoteEdit?.removedIds ?? before.map(music => music.id)
    const removedSet = new Set(removedIds)
    const after = before.filter(music => !removedSet.has(music.id))
    if (remoteEdit) scopedRemovals.set(id, removedIds)
    else fullIds.push(id)
    afterLists.set(id, after)
    edits.push(getSourceListEditState(id, before, after, 'bottom', false, remoteEdit))
    const sourceEdit = getSourceListEditInfo(id, [], before.filter(music => removedSet.has(music.id)).map(music => music.id))
    if (sourceEdit) sourceEdits.push(sourceEdit)
  }
  writeWithSourceListSyncStates(edits, () => {
    if (fullIds.length) removeMusicInfoByListId(fullIds)
    for (const [id, removedIds] of scopedRemovals) removeMusicInfos(id, removedIds)
  })
  for (const [id, list] of afterLists) setDBMusicList(id, list, afterLists.keys())
  evictDBMusicLists()
  return sourceEdits
}

/**
 * 批量更新歌曲位置
 * @param listId 列表id
 * @param position 新位置
 * @param ids 要更新位置的歌曲id
 */
export const musicsPositionUpdate = (listId: string, position: number, ids: string[]) => {
  let targetList = getListMusics(listId)
  if (!targetList.length) return

  const newTargetList = moveListItems(targetList, position, ids)

  const edit = getSourceListEditState(listId, targetList, newTargetList, 'bottom', true)
  writeWithSourceListSyncStates([edit], () => {
    updateMusicInfoOrder(listId, newTargetList.map((info, index) => {
      return {
        listId,
        musicInfoId: info.id,
        order: index,
      }
    }))
  })
  setDBMusicList(listId, newTargetList)
}

/** 服务端确认的顺序只调整已存在歌曲，保留尚未同步的本地操作。 */
export const applySourceListOrder = (order: LX.List.SourceListOrder, location: LX.AddMusicLocationType) => {
  const { listId } = order
  const info = getSourceListEditInfo(listId, [], [])
  if (!info || info.source !== order.source || info.sourceListId !== order.sourceListId) return
  const current = getSourceListData(listId)
  const remaining = new Map(current.musicInfos.map(music => [music.id, music]))
  const ordered: LX.Music.MusicInfo[] = []
  for (const id of order.ids) {
    const music = remaining.get(id)
    if (!music) continue
    ordered.push(music)
    remaining.delete(id)
  }
  const extras = [...remaining.values()]
  const musics = location === 'top' ? [...extras, ...ordered] : [...ordered, ...extras]
  const previous = current.sourceSyncState
  const unchanged = musics.every((music, index) => music.id === current.musicInfos[index].id)
  if (unchanged && (!previous || previous.preserveLocalOrder || !order.preserveLocalOrder)) return
  const state = previous && accountSourceListEdits(previous, current.musicInfos.map(music => music.id), location)
  if (state) {
    state.appliedIds = musics.map(music => music.id)
    state.preserveLocalOrder ||= order.preserveLocalOrder
  }
  writeWithSourceListSyncStates([state ? { listId, state } : undefined], () => {
    if (!unchanged) updateMusicInfoOrder(listId, musics.map((music, index) => ({ listId, musicInfoId: music.id, order: index })))
  })
  setDBMusicList(listId, musics)
  return { musicInfos: musics, sourceSyncState: state }
}

/**
 * 覆盖所有列表数据
 * @param myListData 完整列表数据
 */
export const listDataOverwrite = (myListData: MakeOptional<LX.List.ListDataFull, 'tempList'>, expectedMD5?: string) => {
  if (expectedMD5 !== undefined && createHash('md5').update(JSON.stringify(getListDataForSync(true))).digest('hex') !== expectedMD5) throw new Error(LIST_SYNC_CHANGED)
  const dbLists: LX.DBService.UserListInfo[] = []
  const sourceSyncStates = new Map<string, LX.List.SourceListSyncState | null>()
  const listData: LX.List.ListDataFull = {
    ...myListData,
    tempList: myListData.tempList ?? getListMusics(LIST_IDS.TEMP),
  }

  const dbMusicInfos: LX.DBService.MusicInfo[] = [
    ...toDBMusicInfo(listData.defaultList, LIST_IDS.DEFAULT),
    ...toDBMusicInfo(listData.loveList, LIST_IDS.LOVE),
    ...toDBMusicInfo(listData.tempList, LIST_IDS.TEMP),
  ]
  listData.userList.forEach(({ list, sourceSyncState, ...listInfo }, index) => {
    dbLists.push({ ...listInfo, position: index })
    arrPush(dbMusicInfos, toDBMusicInfo(list, listInfo.id))
    if (isSourceListSyncState(sourceSyncState, listInfo.source, listInfo.sourceListId)) sourceSyncStates.set(listInfo.id, sourceSyncState)
    else if (sourceSyncState !== undefined) sourceSyncStates.set(listInfo.id, null)
  })
  overwriteListData(dbLists, dbMusicInfos, sourceSyncStates)

  if (userLists) userLists.splice(0, userLists.length, ...dbLists)
  else userLists = dbLists

  rawPoss.clear()
  for (const list of userLists) rawPoss.set(list.id, list.position)
  musicLists.clear()
  setDBMusicList(LIST_IDS.DEFAULT, listData.defaultList)
  setDBMusicList(LIST_IDS.LOVE, listData.loveList)
  setDBMusicList(LIST_IDS.TEMP, listData.tempList)
  for (const list of listData.userList) setDBMusicList(list.id, list.list)
  evictDBMusicLists()
}

/**
 * 检查音乐是否存在列表中
 * @param listId 列表id
 * @param musicInfoId 音乐id
 * @returns
 */
export const checkListExistMusic = (listId: string, musicInfoId: string): boolean => {
  const musicInfo = queryMusicInfoByListIdAndMusicInfoId(listId, musicInfoId)
  return musicInfo != null
}

/**
 * 获取所有存在该音乐的列表id
 * @param musicInfoId 音乐id
 * @returns
 */
export const getMusicExistListIds = (musicInfoId: string): string[] => {
  const musicInfos = queryMusicInfoByMusicInfoId(musicInfoId)
  return musicInfos.map(m => m.listId)
}

/** 只写本次导入的歌单。先在同一事务中保存列表信息、歌曲及来源状态，成功后再更新缓存和通知。 */
export const importListBackup = ({ lists, part }: LX.List.BackupImport) => {
  if (!lists.length || (part && lists.length !== 1)) throw new Error('Invalid playlist backup')
  const users = getAllUserList()
  const existing = new Map(users.map((info, position) => [info.id, { info, position, created: false }]))
  const writes = lists.map(({ list, sourceSyncState, ...incoming }) => {
    const { id } = incoming
    if (id === LIST_IDS.TEMP || id === LIST_IDS.DOWNLOAD) throw new Error('Invalid playlist ID')
    const builtin = id === LIST_IDS.DEFAULT || id === LIST_IDS.LOVE
    const current = existing.get(id)
    let info = current?.info
    let position: number | undefined
    if (!builtin) {
      if (part && part.expectedName !== (info?.name ?? null)) throw new Error(LIST_SYNC_CHANGED)
      if (!info) {
        info = incoming
        position = part && part.position >= 0 ? Math.min(users.length, part.position) : users.length
        if (part) info.locationUpdateTime = part.position >= 0 ? Date.now() : null
        users.splice(position, 0, info)
      } else if (part) {
        info.source = incoming.source
        info.sourceListId = incoming.sourceListId
      }
    }
    const state = restoreSourceListState(info?.source, info?.sourceListId, list.map(item => item.id), sourceSyncState, randomUUID())
    const target = info && position != null ? { info, position, created: true } : current
    const backupList = !part && !state ? target : undefined
    return { id, info: part != null || position != null ? info : undefined, position, list, sourceSyncState: state, backupList }
  })
  const rows = writes.some(write => write.info) ? users.map((info, position) => ({ ...info, position })) : null
  getDB().transaction(() => {
    if (rows) insertUserLists(rows, true)
    for (const { id, list, sourceSyncState } of writes) overwriteMusicInfo(id, toDBMusicInfo(list, id), sourceSyncState)
  })()
  if (rows) {
    // 覆盖已有单歌单和对端 list_update 一样，回读 SQLite 规范化的可空字段。
    userLists = part && writes[0].position == null ? queryAllUserList() : rows
    rawPoss = new Map(rows.map(row => [row.id, row.position]))
  }
  for (const { id, list } of writes) setDBMusicList(id, list)
  // 先补前面的歌单，避免按备份文件的顺序插入时挤错原来的位置。
  const order = (write: typeof writes[number]) => write.backupList?.position ?? write.position ?? -1
  return writes.sort((a, b) => order(a) - order(b))
}

const checkBackupList = (listId: string, { info, position, created }: LX.Sync.List.BackupList) => {
  if (typeof created !== 'boolean' || !info || info.id !== listId || typeof listId !== 'string' || !listId || Object.values(LIST_IDS).some(id => id === listId) ||
    typeof info.name !== 'string' || !info.name.trim() || info.source != null || info.sourceListId != null ||
    (info.locationUpdateTime !== null && !Number.isFinite(info.locationUpdateTime)) || !Number.isSafeInteger(position) || position < 0) {
    throw new Error('Invalid backup playlist')
  }
}

/** 只补缺失的普通歌单。已有目标可能已改名、移动或关联来源，恢复时仅替换歌曲。 */
export const applyRemoteListBackup = (listId: string, musicInfos: LX.Music.MusicInfo[], backup: LX.Sync.List.BackupList): LX.Sync.List.BackupList => {
  checkBackupList(listId, backup)
  userLists ??= queryAllUserList()
  const index = userLists.findIndex(list => list.id === listId)
  if (index >= 0) {
    const { position, ...info } = userLists[index]
    musicOverwrite(listId, musicInfos)
    return { info, position: index, created: false }
  }
  const position = Math.min(backup.position, userLists.length)
  const order = userLists[position]?.position ?? (userLists.at(-1)?.position ?? -1) + 1
  const row = { ...backup.info, position: order }
  overwriteMusicInfo(listId, toDBMusicInfo(musicInfos, listId), null, row)
  for (let i = position; i < userLists.length; i++) userLists[i].position++
  userLists.splice(position, 0, row)
  rawPoss = new Map(userLists.map(list => [list.id, list.position]))
  setDBMusicList(listId, musicInfos)
  return { info: backup.info, position, created: true }
}

/** 导入方刚从备份创建，另一端已有此歌单时，保留现用的名称和位置。迟到的回执不能改写随后的编辑。 */
export const applyBackupListReply = (sent: LX.Sync.List.BackupList, reply: LX.Sync.List.BackupList) => {
  const id = sent.info?.id
  checkBackupList(id, sent)
  checkBackupList(id, reply)
  if (!sent.created || reply.created) return
  userLists ??= queryAllUserList()
  const index = userLists.findIndex(list => list.id === id)
  const current = userLists[index]
  if (!current || current.source != null || current.sourceListId != null || current.name !== sent.info.name ||
    current.locationUpdateTime !== sent.info.locationUpdateTime) return
  const { info } = reply
  const position = Math.min(reply.position, userLists.length - 1)
  if (current.name === info.name && current.locationUpdateTime === info.locationUpdateTime && index === position) return
  const rows = moveListItems(userLists, position, [id])
  // 复用原位置值（删除歌单后可能有空档），仅移动受影响的区间，不重写其他歌单的元数据。
  const start = Math.min(index, position)
  const end = Math.max(index, position)
  for (let i = start; i <= end; i++) rows[i] = { ...(i === position ? info : rows[i]), position: userLists[i].position }
  updateUserListsFromDB([rows[position]], start === end ? undefined : rows.slice(start, end + 1))
  userLists = rows
  rawPoss = new Map(rows.map(list => [list.id, list.position]))
  return { info, position, moved: index !== position }
}
