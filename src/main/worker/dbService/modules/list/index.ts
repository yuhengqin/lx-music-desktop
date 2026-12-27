import { getDB } from '../../db'
import { assertPlaylistRevision, getPlaylistChanges, getPlaylistRevision, hasVerifiedOrder, rememberOrderedPlaylists } from '../../libraryRevision'
import { LIST_IDS } from '@common/constants'
import { LIST_SYNC_CHANGED } from '@common/constants_sync'
import { arrPush, arrPushByPosition, arrUnshift } from '@common/utils/common'
import { moveListItems } from '@common/utils/listOrder'
import { restoreSourceListState, accountSourceListDelta, accountSourceListEdits, buildUserListInfoFull, hasSourceListSnapshot, isSourceListSyncState, mergeSourceList, mergeSourceListReplicas } from '@common/utils/listSync'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { initialOrder } from './musicOrder'
import {
  deleteUserLists,
  insertUserLists,
  insertMusicInfoList,
  assertListExists,
  ensureMusicOrder,
  hasMusic,
  getMusicListIds,
  moveMusicOrder,
  overwriteListData,
  overwriteMusicInfo,
  queryAllUserList,
  queryListHasMusic,
  querySourceListSyncState,
  queryMusicInfoByListId,
  queryMusicIds,
  legacyMusicIds,
  removeMusicInfoByListId,
  removeMusicInfos,
  replaceMusicInfo,
  resetMusicOrder,
  updateMusicInfos,
  updateUserLists as updateUserListsFromDB,
  saveSourceListSyncState,
} from './dbHelper'

let userLists: LX.DBService.UserListInfo[]
const musicLists = new Map<string, LX.Music.MusicInfo[]>()
let rawPoss = new Map<string, number>()

// 仅记录当前连接中已验证的歌单。旧端重开数据库后须重新核对关联完整性。
const checkedOrders = new WeakMap<ReturnType<typeof getDB>, Set<string>>()
const getCheckedOrders = () => {
  const db = getDB()
  let checked = checkedOrders.get(db)
  if (!checked) {
    checked = new Set()
    checkedOrders.set(db, checked)
  }
  return checked
}

type CheckOrder = (listId: string, prependCount?: number) => ReturnType<typeof ensureMusicOrder>

const editMusics = <T>(write: (checkOrder: CheckOrder) => T) => {
  const checked = getCheckedOrders()
  const verified = new Map<string, ReturnType<typeof ensureMusicOrder>>()
  const result = getDB().transaction(() => write((listId, prependCount) => {
    const order = ensureMusicOrder(listId, checked.has(listId), prependCount)
    verified.set(listId, order)
    return order
  }))()
  if (getDB().inTransaction) return result
  if (verified.size) rememberOrderedPlaylists(verified.keys())
  for (const [id, order] of verified) {
    checked.add(id)
    if (order.repaired) musicLists.delete(id)
  }
  return result
}

export const DEFAULT_DB_LIST_CACHE_LIMIT = 12
// 编辑快照只供连续写入复用，播放和显示都不依赖它。后台可全部释放。
const SOURCE_EDIT_BUDGET = 8 * 1024 * 1024
type SavedSourceState = NonNullable<ReturnType<typeof saveSourceListSyncState>>
interface SourceEditEntry {
  revision: string
  state: LX.List.SourceListSyncState
  bytes: number
}
const sourceEdits = new WeakMap<ReturnType<typeof getDB>, Map<string, SourceEditEntry>>()
export const trimSourceListEdits = () => {
  sourceEdits.delete(getDB())
}
const invalidateSourceEdit = (id: string) => {
  sourceEdits.get(getDB())?.delete(id)
}

const readSourceEdit = (list: LX.List.UserListInfo) => {
  const { id } = list
  const db = getDB()
  const revision = getPlaylistRevision(id)
  const entry = sourceEdits.get(db)?.get(id)
  if (entry?.revision === revision) {
    if (entry.state.source === list.source && entry.state.sourceListId === list.sourceListId) return entry.state
    return
  }
  // 淘汰后只可沿用同版的排序校验，仍要读取整单 ID 和来源状态。
  if (!entry && hasVerifiedOrder(db, id, revision)) return
  // 未经本模块发布的提交也可能改变目录、完整歌曲或排序校验的前提。
  const changes = entry && getPlaylistChanges(id, entry.revision, revision)
  if (!changes || changes.sourceState) userLists = queryAllUserList()
  if (!changes || changes.membershipOrOrder) getCheckedOrders().delete(id)
  if (!changes || changes.membershipOrOrder || changes.trackFields) musicLists.delete(id)
  invalidateSourceEdit(id)
}

const rememberSourceEdit = (id: string, { state, jsonLength }: SavedSourceState) => {
  // 估算 UTF-16 字符及各 ID 的字符串对象和数组槽位，避免额外遍历整单。
  const count = state.remoteIds.length + state.appliedIds.length + state.localAddedIds.length + state.localRemovedIds.length
  const bytes = jsonLength * 2 + count * 32
  if (bytes > SOURCE_EDIT_BUDGET) return
  const db = getDB()
  let cache = sourceEdits.get(db)
  if (!cache) sourceEdits.set(db, cache = new Map())
  cache.set(id, { revision: getPlaylistRevision(id), state, bytes })
  let total = 0
  for (const entry of cache.values()) total += entry.bytes
  for (const [key, entry] of cache) {
    if (cache.size <= DEFAULT_DB_LIST_CACHE_LIMIT && total <= SOURCE_EDIT_BUDGET) break
    cache.delete(key)
    total -= entry.bytes
  }
}

// 按每首约 1 KiB 折算 8 MiB 完整歌曲缓存。独立于分页和搜索索引的预算。
const DB_TRACK_CACHE_LIMIT = 8192
let dbListCacheLimit = DEFAULT_DB_LIST_CACHE_LIMIT

export const getMusicListCacheSize = () => musicLists.size

export const trimMusicLists = (playing: string | null, display: string | null) => {
  for (const id of musicLists.keys()) {
    if (id !== playing && id !== display && id !== LIST_IDS.TEMP) musicLists.delete(id)
  }
}

const touchDBMusicList = (listId: string) => {
  const list = musicLists.get(listId)
  if (!list) return
  musicLists.delete(listId)
  musicLists.set(listId, list)
}

const cachedTrackCount = () => {
  let count = 0
  for (const list of musicLists.values()) count += list.length
  return count
}

const evictDBMusicLists = (activeId?: string) => {
  let count = cachedTrackCount()
  for (const [id, list] of musicLists) {
    if (musicLists.size <= dbListCacheLimit && count <= DB_TRACK_CACHE_LIMIT) return
    if (id === activeId || id === LIST_IDS.DEFAULT || id === LIST_IDS.LOVE) continue
    count -= list.length
    musicLists.delete(id)
  }
  // 小型默认和收藏歌单仍优先保留，但二者也不能突破完整歌曲总预算。
  for (const [id, list] of musicLists) {
    if (count <= DB_TRACK_CACHE_LIMIT) break
    if (id === activeId) continue
    count -= list.length
    musicLists.delete(id)
  }
}

export const setMusicListCacheLimit = (limit: number) => {
  dbListCacheLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_DB_LIST_CACHE_LIMIT
  evictDBMusicLists()
}

const setDBMusicList = (listId: string, list: LX.Music.MusicInfo[]) => {
  musicLists.delete(listId)
  if (list.length > DB_TRACK_CACHE_LIMIT) return
  musicLists.set(listId, list)
  evictDBMusicLists(listId)
}

const toDBMusicInfo = (musicInfos: LX.Music.MusicInfo[], listId: string): LX.DBService.MusicInfo[] => {
  return musicInfos.map((info, index) => {
    return {
      ...info,
      listId,
      meta: JSON.stringify(info.meta),
      order: initialOrder(index),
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
    const inserted = lists.map((list, index) => ({ ...list, position: position + index }))
    const newUserLists = [...userLists.slice(0, position), ...inserted, ...userLists.slice(position)]
    const moved = newUserLists.flatMap((list, index) => list.position === index ? [] : [{ ...list, position: index }])
    getDB().transaction(() => {
      updateUserListsFromDB([], moved)
      insertUserLists(inserted)
    })()
    userLists = queryAllUserList()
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
    invalidateSourceEdit(id)
    getCheckedOrders().delete(id)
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
  for (const { id } of dbList) invalidateSourceEdit(id)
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
  updateUserListsFromDB(newUserLists.filter(list => moved.has(list.id)), newUserLists)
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
  const cached = musicLists.get(listId)
  if (cached) return cached
  const list = readListMusics(listId)
  if (musicLists.size < dbListCacheLimit && list.length + cachedTrackCount() <= DB_TRACK_CACHE_LIMIT) setDBMusicList(listId, list)
  return list
}

/**
 * 覆盖列表内的歌曲
 * @param listId 列表id
 * @param musicInfos 歌曲列表
 */
export const musicOverwrite = (listId: string, musicInfos: LX.Music.MusicInfo[], sourceSyncState?: LX.List.SourceListSyncState | null, expectedRevision?: string) => {
  assertPlaylistRevision(listId, expectedRevision)
  if (sourceSyncState) {
    userLists ??= queryAllUserList()
    const list = userLists.find(item => item.id === listId)
    if (!isSourceListSyncState(sourceSyncState, list?.source, list?.sourceListId)) throw new Error('source list changed: ' + listId)
  }
  overwriteMusicInfo(listId, toDBMusicInfo(musicInfos, listId), sourceSyncState)
  // 来源更新和对端合并也通过这里覆盖。
  invalidateSourceEdit(listId)
  getCheckedOrders().add(listId)
  if (musicInfos.length > DB_TRACK_CACHE_LIMIT) musicLists.delete(listId)
  else setDBMusicList(listId, [...musicInfos])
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
  defaultList: getSnapshotMusics(LIST_IDS.DEFAULT),
  loveList: getSnapshotMusics(LIST_IDS.LOVE),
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

const getSourceListEditState = (list: LX.List.SourceListManualEdit, beforeIds: string[], afterIds: string[], location: LX.AddMusicLocationType, preserveOrder = false, remoteEdit?: LX.List.SourceListManualEdit) => {
  const { listId } = list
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
    if (isDeepStrictEqual(previous, state)) return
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

/** 只有本地单歌单增删可复用已核对的顺序。两个版本读取都必须在 editMusics 事务外。 */
const editSingleList = <T extends { changed: boolean, saved?: SavedSourceState }>(
  listId: string, remoteEdit: LX.List.SourceListManualEdit | undefined,
  write: (check: CheckOrder, cached?: LX.List.SourceListSyncState) => T,
): T => {
  const db = getDB()
  const list = !remoteEdit && !db.inTransaction ? getSourceList(listId) : undefined
  const cached = list && readSourceEdit(list)
  const result = editMusics(check => write(check, cached))
  if (!result.changed) return result
  if (db.inTransaction) {
    // 保存点释放后外层仍可回滚，不能把增删应用到已返回的歌曲数组。
    musicLists.delete(listId)
    return result
  }
  invalidateSourceEdit(listId)
  // 未命中时完整核对编辑前的真实顺序。写回的 appliedIds 即本次提交后的顺序。
  if (list && result.saved && hasSourceListSnapshot(result.saved.state)) rememberSourceEdit(listId, result.saved)
  return result
}

/** 新增与跨单移动共用同一条写入路径。只跟踪本次请求内的重复项。 */
const addMusics = (checkOrder: CheckOrder, listId: string, musics: LX.Music.MusicInfo[], location: LX.AddMusicLocationType, remoteEdit?: LX.List.SourceListManualEdit, cached?: LX.List.SourceListSyncState) => {
  assertListExists(listId)
  const allowed = remoteEdit && new Set(remoteEdit.addedIds)
  const seen = new Set<string>()
  const added = musics.filter(({ id }) => {
    if (seen.has(id) || (allowed && !allowed.has(id))) return false
    seen.add(id)
    return !hasMusic(listId, id)
  })
  const edit = getSourceListEditInfo(listId, added.map(music => music.id), [])
  if (!added.length && !remoteEdit?.addedIds.length && !remoteEdit?.removedIds.length) return { added, edit, changed: false }

  const bounds = added.length ? checkOrder(listId, location === 'top' ? added.length : 0) : undefined
  let saved
  if (edit) {
    // 仅重放来源意图时，不为一次可能完全无变化的请求重写旧排序。
    if (bounds?.repaired) cached = undefined
    const before = cached?.appliedIds ?? (bounds != null || getCheckedOrders().has(listId) ? queryMusicIds(listId) : legacyMusicIds(listId))
    const after = location === 'top' ? edit.addedIds.concat(before) : before.concat(edit.addedIds)
    const update = cached
      ? { listId, state: accountSourceListDelta(cached, after, 'add', edit.addedIds) }
      : getSourceListEditState(edit, before, after, location, false, remoteEdit)
    if (!added.length && !update) return { added, edit, changed: false }
    saved = saveSourceListSyncState(update)
  }
  if (bounds) insertMusicInfoList(listId, toDBMusicInfo(added, listId), location, bounds)
  return { added, edit, changed: true, saved }
}

const addCachedMusics = (listId: string, added: LX.Music.MusicInfo[], location: LX.AddMusicLocationType) => {
  const list = musicLists.get(listId)
  if (!list || !added.length) return
  if (list.length + added.length > DB_TRACK_CACHE_LIMIT) {
    musicLists.delete(listId)
    return
  }
  if (location === 'top') arrUnshift(list, added)
  else arrPush(list, added)
  setDBMusicList(listId, list)
}

export const musicsAddWithResult = (listId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, remoteEdit?: LX.List.SourceListManualEdit): { changed: boolean, edit?: LX.List.SourceListManualEdit } => {
  if (remoteEdit && (remoteEdit.listId !== listId || !matchesSourceEdit(remoteEdit))) return { changed: false }
  const { added, edit, changed } = editSingleList(listId, remoteEdit, (check, cached) => addMusics(check, listId, musicInfos, addMusicLocationType, remoteEdit, cached))
  addCachedMusics(listId, added, addMusicLocationType)
  return edit ? { changed, edit } : { changed }
}

export const musicsAdd = (...args: Parameters<typeof musicsAddWithResult>) => musicsAddWithResult(...args).edit

const hasAnyMusic = (listId: string, ids: Iterable<string>) => {
  for (const id of ids) if (hasMusic(listId, id)) return true
  return false
}

const removeMusics = (checkOrder: CheckOrder, listId: string, ids: Set<string> | undefined, remoteEdit?: LX.List.SourceListManualEdit, cached?: LX.List.SourceListSyncState) => {
  const edit = getSourceListEditInfo(listId, [], [])
  let changed = false
  let saved
  if (edit) {
    assertListExists(listId)
    // 本机未命中无需读取整单 ID。对端的增删意图即使没有对应成员也可能改变快照。
    if (!remoteEdit?.addedIds.length && !remoteEdit?.removedIds.length) {
      const hasMembers = ids ? hasAnyMusic(listId, ids) : queryListHasMusic(listId)
      if (!hasMembers) return { changed: false, edit }
    }
    const { repaired } = checkOrder(listId)
    if (repaired) cached = undefined
    const before = cached?.appliedIds ?? queryMusicIds(listId)
    const after: string[] = []
    if (ids) {
      for (const id of before) {
        if (ids.has(id)) edit.removedIds.push(id)
        else after.push(id)
      }
    } else edit.removedIds = before
    const update = cached
      ? { listId, state: accountSourceListDelta(cached, after, 'remove', edit.removedIds) }
      : getSourceListEditState(edit, before, after, 'bottom', false, remoteEdit)
    saved = saveSourceListSyncState(update)
    changed = repaired || update != null
  }
  const deleted = ids ? removeMusicInfos(listId, ids) : removeMusicInfoByListId(listId)
  return { changed: changed || deleted, edit, saved }
}

const removeCachedMusics = (listId: string, ids?: Set<string>) => {
  const list = musicLists.get(listId)
  if (!list || (ids && !ids.size)) return
  let count = 0
  if (ids) {
    for (const music of list) {
      if (!ids.has(music.id)) list[count++] = music
    }
  }
  list.length = count
  touchDBMusicList(listId)
}

export const musicsRemoveWithResult = (listId: string, ids: string[], remoteEdit?: LX.List.SourceListManualEdit, expectedRevision?: string): { changed: boolean, edit?: LX.List.SourceListManualEdit } => {
  assertPlaylistRevision(listId, expectedRevision)
  if (remoteEdit && (remoteEdit.listId !== listId || !matchesSourceEdit(remoteEdit))) return { changed: false }
  const removed = new Set(remoteEdit?.removedIds ?? ids)
  const { changed, edit } = editSingleList(listId, remoteEdit, (check, cached) => removeMusics(check, listId, removed, remoteEdit, cached))
  if (changed) removeCachedMusics(listId, removed)
  return edit ? { changed, edit } : { changed }
}

export const musicsRemove = (...args: Parameters<typeof musicsRemoveWithResult>) => musicsRemoveWithResult(...args).edit

export const musicsMoveWithResult = (fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, remoteEdits?: LX.List.SourceListManualEdit[], expectedRevision?: string) => {
  assertPlaylistRevision(fromId, expectedRevision)
  if (fromId === toId) return { changed: false }
  const fromEdit = remoteEdits?.find(edit => edit.listId === fromId)
  const toEdit = remoteEdits?.find(edit => edit.listId === toId)
  const validFromEdit = fromEdit && matchesSourceEdit(fromEdit) ? fromEdit : undefined
  if (toEdit && !matchesSourceEdit(toEdit)) throw new Error('source list changed: ' + toId)
  const removed = new Set(fromEdit ? validFromEdit?.removedIds ?? [] : musicInfos.map(music => music.id))
  const { from, to } = editMusics(check => {
    const to = addMusics(check, toId, musicInfos, addMusicLocationType, toEdit)
    const from = removeMusics(check, fromId, removed, validFromEdit)
    return { from, to }
  })
  if (from.changed) invalidateSourceEdit(fromId)
  if (to.changed) invalidateSourceEdit(toId)
  if (from.changed) removeCachedMusics(fromId, removed)
  addCachedMusics(toId, to.added, addMusicLocationType)
  const edits = [from.edit, to.edit].filter(edit => edit !== undefined)
  return { changed: from.changed || to.changed, edits }
}

export const musicsMove = (...args: Parameters<typeof musicsMoveWithResult>) => musicsMoveWithResult(...args).edits

/** 换源以提交时的原曲位置为准，不能删除等待确认时新出现的重复项。 */
export const musicReplace = ({ listId, oldId, musicInfo, replaceDuplicate }: LX.List.ListActionMusicReplace, expectedRevision?: string) => {
  assertPlaylistRevision(listId, expectedRevision)
  const result = editMusics(check => {
    assertListExists(listId)
    check(listId)
    const removeEdit = getSourceListEditInfo(listId, [], [oldId])
    const before = removeEdit && queryMusicIds(listId)
    const { position, existing } = replaceMusicInfo(toDBMusicInfo([musicInfo], listId)[0], oldId, replaceDuplicate)
    // 已有目标曲仍是手动选中的歌曲。随原曲移除同步这项意图，无需在对端删除再添加。
    if (removeEdit && before) {
      if (existing) removeEdit.addedIds.push(musicInfo.id)
      const after = before.filter(id => id !== oldId && id !== musicInfo.id)
      after.splice(position, 0, musicInfo.id)
      saveSourceListSyncState(getSourceListEditState(removeEdit, before, after, 'bottom', false, removeEdit))
    }
    const addEdit = existing ? undefined : getSourceListEditInfo(listId, [musicInfo.id], [])
    return { position, existing, removeEdit, addEdit }
  })
  invalidateSourceEdit(listId)
  const list = musicLists.get(listId)
  if (list) {
    if (result.existing) {
      const duplicate = list.findIndex(music => music.id === musicInfo.id)
      if (duplicate < 0) {
        musicLists.delete(listId)
        return result
      }
      list.splice(duplicate, 1)
    }
    if (list[result.position]?.id === oldId) {
      list[result.position] = musicInfo
      touchDBMusicList(listId)
    } else musicLists.delete(listId)
  }
  return result
}

/**
 * 批量更新歌曲信息
 * @param musicInfos 歌曲&列表信息
 */
export const musicsUpdateWithResult = (musicInfos: LX.List.ListActionMusicUpdate) => {
  const changed = updateMusicInfos(musicInfos.map(({ id, musicInfo }) => {
    return {
      ...musicInfo,
      listId: id,
      meta: JSON.stringify(musicInfo.meta),
      order: 0,
    }
  }))
  if (!changed) return { changed }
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
  return { changed }
}

export const musicsUpdate = (musicInfos: LX.List.ListActionMusicUpdate) => {
  musicsUpdateWithResult(musicInfos)
}

export const musicsClearWithResult = (ids: string[], remoteEdits?: LX.List.SourceListManualEdit[]) => {
  const removals = new Map<string, Set<string> | undefined>()
  const edits = editMusics(check => {
    const edits = []
    for (const id of new Set(ids)) {
      const remote = remoteEdits?.find(edit => edit.listId === id)
      if (remote && !matchesSourceEdit(remote)) continue
      const removed = remote && new Set(remote.removedIds)
      const { changed, edit } = removeMusics(check, id, removed, remote)
      if (changed) removals.set(id, removed)
      // 混合清空中，空的来源编辑仍限定对端可删除的范围。
      if (edit) edits.push(edit)
    }
    return edits
  })
  for (const [id, removed] of removals) {
    invalidateSourceEdit(id)
    removeCachedMusics(id, removed)
  }
  return { changed: removals.size > 0, edits }
}

export const musicsClear = (...args: Parameters<typeof musicsClearWithResult>) => musicsClearWithResult(...args).edits

export const musicsPositionUpdateWithResult = (listId: string, position: number, ids: string[], expectedRevision?: string) => {
  assertPlaylistRevision(listId, expectedRevision)
  if (!ids.length) return { changed: false }
  const { changed, move } = editMusics(check => {
    if (!hasAnyMusic(listId, ids)) return { changed: false }
    const { repaired } = check(listId)
    const source = getSourceListEditInfo(listId, [], [])
    const move = moveMusicOrder(listId, position, ids, !!source)
    if (!move) return { changed: repaired }
    if (source && move.before) {
      saveSourceListSyncState(getSourceListEditState(source, move.before, queryMusicIds(listId), 'bottom', true))
    }
    return { changed: true, move }
  })
  if (changed) invalidateSourceEdit(listId)
  const list = musicLists.get(listId)
  if (!list || !move) return { changed }
  const selected = new Set(move.movedIds)
  const moved = new Map<string, LX.Music.MusicInfo>()
  for (const item of list) {
    if (selected.has(item.id)) moved.set(item.id, item)
  }
  if (moved.size !== selected.size) {
    musicLists.delete(listId)
    return { changed }
  }
  removeCachedMusics(listId, selected)
  arrPushByPosition(list, move.movedIds.map(id => moved.get(id)!), move.index)
  return { changed }
}

export const musicsPositionUpdate = (...args: Parameters<typeof musicsPositionUpdateWithResult>) => {
  musicsPositionUpdateWithResult(...args)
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
  getDB().transaction(() => {
    assertListExists(listId)
    if (!unchanged) resetMusicOrder(listId, musics.map(music => music.id))
    if (state) saveSourceListSyncState({ listId, state })
  })()
  invalidateSourceEdit(listId)
  if (!unchanged) getCheckedOrders().add(listId)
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
  trimSourceListEdits()

  if (userLists) userLists.splice(0, userLists.length, ...dbLists)
  else userLists = dbLists

  rawPoss.clear()
  for (const list of userLists) rawPoss.set(list.id, list.position)
  musicLists.clear()
  const checked = getCheckedOrders()
  checked.clear()
  for (const id of [LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP, ...dbLists.map(list => list.id)]) checked.add(id)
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
export const checkListExistMusic = hasMusic

export const getMusicExistListIds = getMusicListIds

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
    // 重写目录也会使未导入歌单的版本失效。
    trimSourceListEdits()
    // 覆盖已有单歌单和对端 list_update 一样，回读 SQLite 规范化的可空字段。
    userLists = part && writes[0].position == null ? queryAllUserList() : rows
    rawPoss = new Map(rows.map(row => [row.id, row.position]))
  }
  for (const { id, list } of writes) {
    invalidateSourceEdit(id)
    getCheckedOrders().add(id)
    setDBMusicList(id, list)
  }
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
  getCheckedOrders().add(listId)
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
