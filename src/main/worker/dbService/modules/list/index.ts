import { getDB } from '../../db'
import { bumpLibraryRevision, createRevisionReader, getDirectoryRevision, hasVerifiedOrder, rememberOrderedPlaylists } from '../../libraryRevision'
import { LIST_IDS } from '@common/constants'
import { LIST_SYNC_CHANGED } from '@common/constants_sync'
import { arrPush, arrPushByPosition, arrUnshift } from '@common/utils/common'
import { moveListItems } from '@common/utils/listOrder'
import { restoreSourceListState, accountSourceListDelta, accountSourceListEdits, buildUserListInfoFull, hasSourceListSnapshot, isSourceListSyncState, mergeSourceList, mergeSourceListReplicas } from '@common/utils/listSync'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { storedId, storedEdit, storedSong, storedSongs, needsStoredSong, storedInterval, storedListInfo } from '@common/utils/playlistId'
import { initialOrder } from './musicOrder'
import { getSnapshotCacheStats, readListSongsJson } from './snapshotCache'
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
  queryAllUserList as queryUserListsFromDB,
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

export { trimSnapshotCache } from './snapshotCache'

const { assertPlaylistRevision, getLibraryRevision, getPlaylistChanges, getPlaylistRevision } = createRevisionReader(getDB)
let userLists: LX.DBService.UserListInfo[] | undefined
let userListsRevision: string | undefined
let rawPoss = new Map<string, number>()
let appendedSource: { id: string, revision: string } | undefined

const listPositions = (lists: LX.DBService.UserListInfo[]) => new Map(lists.map(list => [list.id, list.position]))
const cacheUserLists = (lists: LX.DBService.UserListInfo[], revision?: string) => {
  const db = getDB()
  if (!db.inTransaction) {
    userListsRevision = revision ?? getDirectoryRevision(db)
    userLists = lists
    rawPoss = listPositions(lists)
  }
  return lists
}

// 只跟踪 my_list 自身的变更，歌曲和来源快照可以跨多个版本独立写入。
const getUserLists = () => {
  const db = getDB()
  if (db.inTransaction) return queryUserListsFromDB()
  const revision = getDirectoryRevision(db)
  if (userLists && userListsRevision === revision) return userLists
  return cacheUserLists(queryUserListsFromDB(), revision)
}

const sameDirectoryRows = (a: LX.DBService.UserListInfo[], b: LX.DBService.UserListInfo[]) => a.length === b.length &&
  a.every((list, index) => {
    const other = b[index]
    return list.id === other.id && list.name === other.name && list.locationUpdateTime === other.locationUpdateTime &&
      list.source === other.source && list.sourceListId === other.sourceListId
  })

const hasOmittedSource = (list: LX.List.UserListInfo) => list.source === undefined || list.sourceListId === undefined
const hasNullSource = (list: LX.Sync.List.UpdatedList) => list.source === null && list.sourceListId === null

// 与旧端的 list_update 一样回读整个目录。等值写入也可能把同步 JSON 中省略的来源字段补成 null。
const reloadUserLists = (before: string) => {
  const db = getDB()
  const rows = queryUserListsFromDB()
  if (getLibraryRevision() === before && userLists && !sameDirectoryRows(userLists, rows)) bumpLibraryRevision(db)
  const revision = getDirectoryRevision(db)
  const directoryChanged = revision !== userListsRevision
  cacheUserLists(rows, revision)
  return { rows, directoryChanged }
}

const musicLists = new Map<string, LX.Music.MusicInfo[]>()
const musicListRevisions = new Map<string, string>()
const dropMusicList = (id: string) => {
  musicLists.delete(id)
  musicListRevisions.delete(id)
}

// 完整歌曲的版本跟随缓存本身，与是否关联来源、是否已校验排序无关。
const getCachedMusics = (id: string, revision?: string) => {
  const list = musicLists.get(id)
  if (!list || getDB().inTransaction) return
  revision ??= getPlaylistRevision(id)
  const previous = musicListRevisions.get(id)
  if (previous !== revision) {
    const changes = previous != null ? getPlaylistChanges(id, previous, revision) : undefined
    if (!changes || changes.membershipOrOrder || changes.trackFields) {
      dropMusicList(id)
      return
    }
    musicListRevisions.set(id, revision)
  }
  return list
}

interface MusicEdit {
  extendedList?: string
  checked: ReadonlySet<string>
  checkOrder: (listId: string, prependCount?: number) => ReturnType<typeof ensureMusicOrder>
  sourceEdit: (listId: string, addedIds?: string[], removedIds?: string[]) => LX.List.SourceListManualEdit | undefined
}

// 删除时同时移除歌曲和排序行，字段更新不改变关联。两者都只能延续写前已验证的顺序。
const prepareMusicWrite = (db: ReturnType<typeof getDB>, ids: string[]) => {
  const checked = new Set<string>()
  if (db.inTransaction) return checked
  for (const id of ids) {
    const revision = getPlaylistRevision(id)
    getCachedMusics(id, revision)
    if (hasVerifiedOrder(db, id, revision)) checked.add(id)
  }
  return checked
}

const editMusics = <T>(ids: string[], write: (edit: MusicEdit) => T) => {
  const db = getDB()
  // 只在事务外核对已提交版本。事务内首次加载的目录仅供本次编辑使用。
  let directory = !db.inTransaction && userLists ? getUserLists() : undefined
  const checked = prepareMusicWrite(db, ids)
  const repaired = new Set<string>()
  const edit: MusicEdit = {
    checked,
    checkOrder(listId, prependCount) {
      const order = ensureMusicOrder(listId, checked.has(listId), prependCount)
      checked.add(listId)
      if (order.repaired) repaired.add(listId)
      return order
    },
    sourceEdit(listId, addedIds = [], removedIds = []) {
      directory ??= queryUserListsFromDB()
      const list = directory.find(item => item.id === listId)
      if (!list?.source || !list.sourceListId) return
      return { listId, source: list.source, sourceListId: list.sourceListId, addedIds, removedIds }
    },
  }
  const result = db.transaction(() => write(edit))()
  if (db.inTransaction) return result
  if (checked.size) rememberOrderedPlaylists(checked, db, edit.extendedList)
  for (const id of repaired) dropMusicList(id)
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

// 仅在写前已核对、提交后会同步更新歌曲数组的路径推进缓存版本。
const recordListWrites = (ids: Iterable<string>) => {
  const db = getDB()
  const edits = sourceEdits.get(db)
  for (const id of ids) {
    if (db.inTransaction) {
      dropMusicList(id)
      continue
    }
    edits?.delete(id)
    if (musicLists.has(id)) musicListRevisions.set(id, getPlaylistRevision(id))
  }
}

const readSourceEdit = (list: LX.List.UserListInfo) => {
  const edits = sourceEdits.get(getDB())
  const entry = edits?.get(list.id)
  if (!entry) return
  const { state, revision } = entry
  if (revision === getPlaylistRevision(list.id) && state.source === list.source && state.sourceListId === list.sourceListId) return state
  edits?.delete(list.id)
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
    if (id !== playing && id !== display && id !== LIST_IDS.TEMP) dropMusicList(id)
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
    dropMusicList(id)
  }
  // 小型默认和收藏歌单仍优先保留，但二者也不能突破完整歌曲总预算。
  for (const [id, list] of musicLists) {
    if (count <= DB_TRACK_CACHE_LIMIT) break
    if (id === activeId) continue
    count -= list.length
    dropMusicList(id)
  }
}

export const setMusicListCacheLimit = (limit: number) => {
  dbListCacheLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_DB_LIST_CACHE_LIMIT
  evictDBMusicLists()
}

const setDBMusicList = (listId: string, list: LX.Music.MusicInfo[]) => {
  if (getDB().inTransaction) return
  dropMusicList(listId)
  if (list.length > DB_TRACK_CACHE_LIMIT) return
  musicListRevisions.set(listId, getPlaylistRevision(listId))
  musicLists.set(listId, storedSongs(list))
  evictDBMusicLists(listId)
}

const toDBMusicInfo = (musicInfos: LX.Music.MusicInfo[], listId: string): LX.DBService.MusicInfo[] => {
  return musicInfos.map((info, index) => {
    return {
      ...info,
      id: storedId(info.id),
      interval: storedInterval(info.interval),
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
  return getUserLists().map(({ position, ...list }) => list)
}

/**
 * 批量创建列表
 * @param position 列表位置
 * @param lists 列表信息
 */
export const createUserLists = (position: number, lists: LX.List.UserListInfo[]) => {
  if (lists.some(list => typeof list.id === 'number' || typeof list.sourceListId === 'number')) lists = lists.map(storedListInfo)
  const current = getUserLists()
  if (position < 0 || position >= current.length) {
    // 删除后位置可能有空档，从最后一张歌单的实际位置继续追加。
    const order = (current.at(-1)?.position ?? -1) + 1
    const newLists = lists.map((list, index) => ({ ...list, position: order + index }))
    insertUserLists(newLists)
    // 普通备份带显式 null。来源备份要等紧随其后的重置快照，不能让常规收藏提前补齐缺省字段。
    const added = position >= 0 && newLists.length === 1 ? newLists[0] : undefined
    const needsReadback = added && !hasOmittedSource(added) && current.some(hasOmittedSource)
    if (needsReadback && hasNullSource(added)) cacheUserLists(queryUserListsFromDB())
    else {
      cacheUserLists([...current, ...newLists])
      if (needsReadback && added.source && !getDB().inTransaction) appendedSource = { id: added.id, revision: getLibraryRevision() }
    }
  } else {
    const inserted = lists.map((list, index) => ({ ...list, position: position + index }))
    const newUserLists = [...current.slice(0, position), ...inserted, ...current.slice(position)]
    const moved = newUserLists.flatMap((list, index) => list.position === index ? [] : [{ ...list, position: index }])
    getDB().transaction(() => {
      updateUserListsFromDB([], moved)
      insertUserLists(inserted)
    })()
    cacheUserLists(queryUserListsFromDB())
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
  ids = ids.map(storedId)
  deleteUserLists(ids)
  if (userLists && !getDB().inTransaction) getUserLists()
  for (const id of ids) {
    dropMusicList(id)
    sourceEdits.get(getDB())?.delete(id)
  }
}

/**
 * 批量更新列表信息
 * @param lists 列表信息
 */
export const updateUserLists = (lists: LX.List.UserListInfo[]) => {
  const current = getUserLists()
  const positionMap = current === userLists ? rawPoss : listPositions(current)
  const dbList: LX.DBService.UserListInfo[] = []
  for (const item of lists) {
    const list = storedListInfo(item)
    const position = positionMap.get(list.id)
    if (position == null) continue
    getCachedMusics(list.id)
    dbList.push({ ...list, position })
  }
  const before = getDB().inTransaction ? undefined : getLibraryRevision()
  updateUserListsFromDB(dbList)
  if (before == null) return
  const { directoryChanged } = reloadUserLists(before)
  if (directoryChanged) recordListWrites(dbList.map(list => list.id))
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
  const current = getUserLists()
  ids = ids.map(storedId)
  const moved = new Set(ids)
  const newUserLists = moveListItems(current, position, ids).map((list, index) => ({
    ...list,
    position: index,
    locationUpdateTime: moved.has(list.id) ? locationUpdateTime : list.locationUpdateTime,
  }))
  updateUserListsFromDB(newUserLists.filter(list => moved.has(list.id)), newUserLists)
  // 补齐新建本地歌单的可空来源字段。旧端更新语句需要显式的 NULL，JSON 会省略 undefined。
  if (!getDB().inTransaction) getUserLists()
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
  listId = storedId(listId)
  let targetList = getCachedMusics(listId)
  if (!targetList) {
    targetList = readListMusics(listId)
    setDBMusicList(listId, targetList)
  } else touchDBMusicList(listId)
  return targetList
}

// 同步快照只统一顶层字段，键序与 readListMusics 一致。
const musicInfoKeys = ['id', 'name', 'singer', 'source', 'interval', 'meta']
const canonicalizeMusicInfo = (info: LX.Music.MusicInfo): LX.Music.MusicInfo => {
  const keys = Object.keys(info)
  if (keys.length === musicInfoKeys.length && keys.every((key, index) => key === musicInfoKeys[index])) return info
  const { id, name, singer, source, interval, meta } = info
  const canonical = { id, name, singer, source, interval, meta }
  return canonical as LX.Music.MusicInfo
}

/** 全量扫描不算访问热度。缓存已满时直接读取缺失歌单，避免顺序扫描逐个挤掉下一项。 */
const getSnapshotMusics = (listId: string, stats?: { readSongRows: number }) => {
  let list = getCachedMusics(listId)
  if (!list) {
    list = readListMusics(listId)
    if (stats) stats.readSongRows += list.length
    if (musicLists.size < dbListCacheLimit && list.length + cachedTrackCount() <= DB_TRACK_CACHE_LIMIT) setDBMusicList(listId, list)
  }
  // 仅遇到非规范歌曲时复制数组，保留缓存的数组和歌曲对象。
  let canonical: LX.Music.MusicInfo[] | undefined
  for (let i = 0; i < list.length; i++) {
    const song = canonicalizeMusicInfo(list[i])
    if (song === list[i]) continue
    canonical ??= list.slice()
    canonical[i] = song
  }
  return canonical ?? list
}

/**
 * 覆盖列表内的歌曲
 * @param listId 列表id
 * @param musicInfos 歌曲列表
 */
export const musicOverwrite = (listId: string, musicInfos: LX.Music.MusicInfo[], sourceSyncState?: LX.List.SourceListSyncState | null, expectedRevision?: string) => {
  listId = storedId(listId)
  assertPlaylistRevision(listId, expectedRevision)
  getCachedMusics(listId)
  if (sourceSyncState) {
    const list = getUserLists().find(item => item.id === listId)
    if (!isSourceListSyncState(sourceSyncState, list?.source, list?.sourceListId)) throw new Error('source list changed: ' + listId)
  }
  const restoreDirectory = sourceSyncState?.resetId && appendedSource?.id === listId && !getDB().inTransaction &&
    appendedSource.revision === getLibraryRevision()
  overwriteMusicInfo(listId, toDBMusicInfo(musicInfos, listId), sourceSyncState)
  if (restoreDirectory) cacheUserLists(queryUserListsFromDB())
  // 来源更新和对端合并也通过这里覆盖。
  sourceEdits.get(getDB())?.delete(listId)
  rememberOrderedPlaylists([listId], getDB())
  if (musicInfos.length > DB_TRACK_CACHE_LIMIT) dropMusicList(listId)
  else setDBMusicList(listId, [...musicInfos])
}

const getSourceList = (listId: string) => {
  listId = storedId(listId)
  const list = getUserLists().find(item => item.id === listId)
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

const readSourceListSyncState = (list: Pick<LX.List.UserListInfo, 'id' | 'source' | 'sourceListId'>) => {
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

const buildSnapshotUserList = (list: LX.List.UserListInfo, songs: LX.Music.MusicInfo[], includeSourceSyncState: boolean) => {
  // UserListInfo 的可选来源字段在 SQLite 冷读时为 null，JSON 会省略 undefined。
  const entry = {
    id: list.id,
    name: list.name,
    source: list.source ?? null,
    sourceListId: list.sourceListId ?? null,
    locationUpdateTime: list.locationUpdateTime ?? null,
    list: songs,
    ...(includeSourceSyncState && list.source && list.sourceListId ? { sourceSyncState: readSourceListSyncState(list) } : {}),
  }
  return buildUserListInfoFull(entry as LX.List.UserListInfoFull)
}

export const getListDataForSync = (includeSourceSyncState: boolean): LX.Sync.List.ListData => ({
  defaultList: getSnapshotMusics(LIST_IDS.DEFAULT),
  loveList: getSnapshotMusics(LIST_IDS.LOVE),
  userList: getAllUserList().map(list => buildSnapshotUserList(list, getSnapshotMusics(list.id), includeSourceSyncState)),
})

const snapshotKey = (json: string) => createHash('md5').update(json, 'utf8').digest('hex')

const snapshotBytes = (json: string) => {
  const bytes = Buffer.from(json, 'utf8')
  // 小快照可能共用 Buffer 池。只在这种情况下复制，避免跨线程带上池中其他数据。
  return bytes.byteLength === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes)
}

export const getVersionedListSnapshot = ({ budgetBytes, includeLegacy, includeJson, includeBytes }: {
  budgetBytes?: number
  includeLegacy?: boolean
  includeJson?: boolean
  includeBytes?: boolean
} = {}) => {
  const revision = getLibraryRevision()
  const stats = { hitLists: 0, missLists: 0, readSongRows: 0 }
  const songsJson = (id: string) => readListSongsJson(id, {
    revision: getPlaylistRevision(id),
    readSongs: () => getSnapshotMusics(id, stats),
    stats,
    budgetBytes,
  })
  const prefix = `{"defaultList":${songsJson(LIST_IDS.DEFAULT)},"loveList":${songsJson(LIST_IDS.LOVE)},"userList":[`
  const legacy: string[] = []
  let full: string[] | undefined
  for (const list of getAllUserList()) {
    if (typeof list.name !== 'string' || (!(typeof list.id === 'string' && list.id !== '') && !Number.isFinite(list.id))) {
      throw new Error('Invalid list snapshot data')
    }
    const { list: _, sourceSyncState, ...info } = buildSnapshotUserList(list, [], true)
    // 目录字段由完整路径确定顺序。只替换结尾的右括号，歌曲片段不再解析或转义。
    const entry = `${JSON.stringify(info).slice(0, -1)},"list":${songsJson(list.id)}`
    const plain = entry + '}'
    if (sourceSyncState !== undefined) {
      full ??= legacy.slice()
      full.push(`${entry},"sourceSyncState":${JSON.stringify(sourceSyncState)}}`)
    } else full?.push(plain)
    legacy.push(plain)
  }
  const legacyJson = prefix + legacy.join(',') + ']}'
  const fullJson = full ? prefix + full.join(',') + ']}' : legacyJson
  const key = snapshotKey(fullJson)
  const legacyKey = full ? snapshotKey(legacyJson) : key
  if (getLibraryRevision() !== revision) throw new Error(LIST_SYNC_CHANGED)
  return {
    revision,
    key,
    legacyKey,
    ...(includeJson ? { fullJson, ...(includeLegacy ? { legacyJson } : {}) } : {}),
    ...(includeBytes ? { fullBytes: snapshotBytes(fullJson) } : {}),
    stats: { ...stats, ...getSnapshotCacheStats() },
  }
}

export const getListDataMD5 = (includeSourceSyncState: boolean): string => {
  const { key, legacyKey } = getVersionedListSnapshot({ includeJson: false, includeLegacy: false })
  return includeSourceSyncState ? key : legacyKey
}

const getListMusicIds = (listId: string) => {
  // 未核实过排序的旧库沿用完整读取的左连接和去重规则。
  const revision = getPlaylistRevision(listId)
  const cached = getCachedMusics(listId, revision)
  if (cached) return cached.map(song => song.id)
  return hasVerifiedOrder(getDB(), listId, revision) ? queryMusicIds(listId) : legacyMusicIds(listId)
}

export const getVersionedSourceListOrders = (revision: string, listIds: string[]): { revision: string, orders: LX.List.SourceListOrder[] } | null => {
  if (getLibraryRevision() !== revision) return null
  const affected = new Set(listIds.map(storedId))
  const orders: LX.List.SourceListOrder[] = []
  for (const list of getUserLists()) {
    if (!affected.has(list.id) || !list.source || !list.sourceListId) continue
    orders.push({
      listId: list.id,
      source: list.source,
      sourceListId: list.sourceListId,
      ids: getListMusicIds(list.id),
      preserveLocalOrder: !!readSourceListSyncState(list)?.preserveLocalOrder,
    })
  }
  return getLibraryRevision() === revision ? { revision, orders } : null
}

const matchesSourceEdit = (edit: LX.List.SourceListManualEdit, transaction?: MusicEdit) => {
  const info = transaction ? transaction.sourceEdit(edit.listId) : getSourceList(edit.listId)
  return info?.source === edit.source && info.sourceListId === edit.sourceListId
}

const getSourceListEditState = (list: LX.List.SourceListManualEdit, beforeIds: string[], afterIds: string[], location: LX.AddMusicLocationType, preserveOrder = false, remoteEdit?: LX.List.SourceListManualEdit) => {
  const { listId } = list
  if (beforeIds.length === afterIds.length && beforeIds.every((id, index) => id === afterIds[index]) &&
    !remoteEdit?.addedIds.length && !remoteEdit?.removedIds.length) return
  const previous: LX.List.SourceListSyncState = readSourceListSyncState({ id: listId, ...list }) ?? {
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
  listId = storedId(listId)
  const list = getSourceList(listId)
  if (!list || list.source !== source || list.sourceListId !== sourceListId) throw new Error('source list changed: ' + listId)
  if (mode !== 'merge' && mode !== 'overwrite') throw new Error('invalid source list update mode')

  const current = getSourceListData(listId)
  const sourceMerge = { ids: current.musicInfos.map(music => music.id), state: current.sourceSyncState, mode }
  const result = mergeSourceList(current.musicInfos, storedSongs(musicInfos), current.sourceSyncState, mode, location)
  const sourceSyncState: LX.List.SourceListSyncState = { ...result.snapshot, source, sourceListId, updatedAt: Date.now(), ...(mode === 'overwrite' ? { resetId: randomUUID() } : {}) }
  musicOverwrite(listId, result.musicInfos, sourceSyncState)
  return { listId, musicInfos: result.musicInfos, sourceSyncState, sourceMerge }
}

export const applyRemoteSourceListUpdate = (data: LX.List.ListActionMusicOverwrite, location: LX.AddMusicLocationType, preferIncoming: boolean) => {
  const { sourceSyncState, sourceMerge } = data
  const listId = storedId(data.listId)
  const list = getSourceList(listId)
  if (!sourceMerge || !isSourceListSyncState(sourceSyncState, list?.source, list?.sourceListId)) return
  const current = getSourceListData(listId)
  const incoming = { ...data, musicInfos: storedSongs(data.musicInfos) }
  const base = { ids: sourceMerge.ids.map(storedId), state: isSourceListSyncState(sourceMerge.state, list?.source, list?.sourceListId) ? sourceMerge.state : undefined }
  const result = mergeSourceListReplicas(preferIncoming ? incoming : current, preferIncoming ? current : incoming, base, location, false)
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
  write: (transaction: MusicEdit, cached?: LX.List.SourceListSyncState) => T,
): T => {
  const db = getDB()
  const list = !remoteEdit && !db.inTransaction ? getSourceList(listId) : undefined
  const cached = list && readSourceEdit(list)
  const result = editMusics([listId], transaction => write(transaction, cached))
  if (!result.changed) return result
  recordListWrites([listId])
  if (list && result.saved && hasSourceListSnapshot(result.saved.state)) rememberSourceEdit(listId, result.saved)
  return result
}

/** 新增与跨单移动共用同一条写入路径。只跟踪本次请求内的重复项。 */
const addMusics = (transaction: MusicEdit, listId: string, musics: LX.Music.MusicInfo[], location: LX.AddMusicLocationType, remoteEdit?: LX.List.SourceListManualEdit, cached?: LX.List.SourceListSyncState) => {
  const { checked, checkOrder, sourceEdit } = transaction
  assertListExists(listId)
  const allowed = remoteEdit && new Set(remoteEdit.addedIds)
  const seen = new Set<string>()
  const added = storedSongs(musics).filter(({ id }) => {
    if (seen.has(id) || (allowed && !allowed.has(id))) return false
    seen.add(id)
    return !hasMusic(listId, id)
  })
  const edit = sourceEdit(listId, added.map(music => music.id))
  if (!added.length && !remoteEdit?.addedIds.length && !remoteEdit?.removedIds.length) return { added, edit, changed: false }

  const bounds = added.length ? checkOrder(listId, location === 'top' ? added.length : 0) : undefined
  let saved
  if (edit) {
    // 仅重放来源意图时，不为一次可能完全无变化的请求重写旧排序。
    if (bounds?.repaired) cached = undefined
    const before = cached?.appliedIds ?? (bounds != null || checked.has(listId) ? queryMusicIds(listId) : legacyMusicIds(listId))
    const after = location === 'top' ? edit.addedIds.concat(before) : before.concat(edit.addedIds)
    const update = cached
      ? { listId, state: accountSourceListDelta(cached, after, 'add', edit.addedIds) }
      : getSourceListEditState(edit, before, after, location, false, remoteEdit)
    if (!added.length && !update) return { added, edit, changed: false }
    saved = saveSourceListSyncState(update)
  }
  if (bounds && insertMusicInfoList(listId, toDBMusicInfo(added, listId), location, bounds)) {
    // 首尾扩展不挪动旧行，连续删除和追加的通知合并时仍可计算原曲的后继。
    transaction.extendedList = listId
  }
  return { added, edit, changed: true, saved }
}

const addCachedMusics = (listId: string, added: LX.Music.MusicInfo[], location: LX.AddMusicLocationType) => {
  const list = musicLists.get(listId)
  if (!list || !added.length) return
  if (list.length + added.length > DB_TRACK_CACHE_LIMIT) {
    dropMusicList(listId)
    return
  }
  // 缓存保留广播对象的字段顺序，生成同步快照时统一键序。
  if (location === 'top') arrUnshift(list, added)
  else arrPush(list, added)
  touchDBMusicList(listId)
  evictDBMusicLists(listId)
}

export const musicsAddWithResult = (listId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, remoteEdit?: LX.List.SourceListManualEdit): { changed: boolean, edit?: LX.List.SourceListManualEdit } => {
  listId = storedId(listId)
  if (remoteEdit) remoteEdit = storedEdit(remoteEdit)
  if (remoteEdit && (remoteEdit.listId !== listId || !matchesSourceEdit(remoteEdit))) return { changed: false }
  const { added, edit, changed } = editSingleList(listId, remoteEdit, (transaction, cached) => addMusics(transaction, listId, musicInfos, addMusicLocationType, remoteEdit, cached))
  addCachedMusics(listId, added, addMusicLocationType)
  return edit ? { changed, edit } : { changed }
}

export const musicsAdd = (...args: Parameters<typeof musicsAddWithResult>) => musicsAddWithResult(...args).edit

const hasAnyMusic = (listId: string, ids: Iterable<string>) => {
  for (const id of ids) if (hasMusic(listId, id)) return true
  return false
}

const removeMusics = ({ checkOrder, sourceEdit }: MusicEdit, listId: string, ids: Set<string> | undefined, remoteEdit?: LX.List.SourceListManualEdit, cached?: LX.List.SourceListSyncState) => {
  const edit = sourceEdit(listId)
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
  listId = storedId(listId)
  assertPlaylistRevision(listId, expectedRevision)
  if (remoteEdit) remoteEdit = storedEdit(remoteEdit)
  if (remoteEdit && (remoteEdit.listId !== listId || !matchesSourceEdit(remoteEdit))) return { changed: false }
  const removed = new Set(remoteEdit?.removedIds ?? ids.map(storedId))
  const { changed, edit } = editSingleList(listId, remoteEdit, (transaction, cached) => removeMusics(transaction, listId, removed, remoteEdit, cached))
  if (changed) removeCachedMusics(listId, removed)
  return edit ? { changed, edit } : { changed }
}

export const musicsRemove = (...args: Parameters<typeof musicsRemoveWithResult>) => musicsRemoveWithResult(...args).edit

export const musicsMoveWithResult = (fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, remoteEdits?: LX.List.SourceListManualEdit[], expectedRevision?: string) => {
  fromId = storedId(fromId)
  toId = storedId(toId)
  assertPlaylistRevision(fromId, expectedRevision)
  if (fromId === toId) return { changed: false }
  remoteEdits = remoteEdits?.map(storedEdit)
  const fromEdit = remoteEdits?.find(edit => edit.listId === fromId)
  const toEdit = remoteEdits?.find(edit => edit.listId === toId)
  const validFromEdit = fromEdit && matchesSourceEdit(fromEdit) ? fromEdit : undefined
  if (toEdit && !matchesSourceEdit(toEdit)) throw new Error('source list changed: ' + toId)
  const removed = new Set(fromEdit ? validFromEdit?.removedIds ?? [] : musicInfos.map(music => storedId(music.id)))
  const { from, to } = editMusics([fromId, toId], transaction => {
    const to = addMusics(transaction, toId, musicInfos, addMusicLocationType, toEdit)
    const from = removeMusics(transaction, fromId, removed, validFromEdit)
    return { from, to }
  })
  if (from.changed) recordListWrites([fromId])
  if (to.changed) recordListWrites([toId])
  if (from.changed) removeCachedMusics(fromId, removed)
  addCachedMusics(toId, to.added, addMusicLocationType)
  const edits = [from.edit, to.edit].filter(edit => edit !== undefined)
  return { changed: from.changed || to.changed, edits }
}

export const musicsMove = (...args: Parameters<typeof musicsMoveWithResult>) => musicsMoveWithResult(...args).edits

/** 换源以提交时的原曲位置为准，不能删除等待确认时新出现的重复项。 */
export const musicReplace = ({ listId, oldId, musicInfo, replaceDuplicate }: LX.List.ListActionMusicReplace, expectedRevision?: string) => {
  listId = storedId(listId)
  oldId = storedId(oldId)
  musicInfo = storedSong(musicInfo)
  assertPlaylistRevision(listId, expectedRevision)
  const result = editMusics([listId], ({ checkOrder, sourceEdit }) => {
    assertListExists(listId)
    checkOrder(listId)
    const removeEdit = sourceEdit(listId, [], [oldId])
    const before = removeEdit && queryMusicIds(listId)
    const { position, existing } = replaceMusicInfo(toDBMusicInfo([musicInfo], listId)[0], oldId, replaceDuplicate)
    // 已有目标曲仍是手动选中的歌曲。随原曲移除同步这项意图，无需在对端删除再添加。
    if (removeEdit && before) {
      if (existing) removeEdit.addedIds.push(musicInfo.id)
      const after = before.filter(id => id !== oldId && id !== musicInfo.id)
      after.splice(position, 0, musicInfo.id)
      saveSourceListSyncState(getSourceListEditState(removeEdit, before, after, 'bottom', false, removeEdit))
    }
    const addEdit = existing ? undefined : sourceEdit(listId, [musicInfo.id])
    return { position, existing, removeEdit, addEdit }
  })
  recordListWrites([listId])
  const list = musicLists.get(listId)
  if (list) {
    if (result.existing) {
      const duplicate = list.findIndex(music => music.id === musicInfo.id)
      if (duplicate < 0) {
        dropMusicList(listId)
        return result
      }
      list.splice(duplicate, 1)
    }
    if (list[result.position]?.id === oldId) {
      list[result.position] = musicInfo
      touchDBMusicList(listId)
    } else dropMusicList(listId)
  }
  return result
}

/**
 * 批量更新歌曲信息
 * @param musicInfos 歌曲&列表信息
 */
export const musicsUpdateWithResult = (musicInfos: LX.List.ListActionMusicUpdate) => {
  if (musicInfos.some(item => typeof item.id === 'number' || needsStoredSong(item.musicInfo))) {
    musicInfos = musicInfos.map(item => ({ ...item, id: storedId(item.id), musicInfo: storedSong(item.musicInfo) }))
  }
  const ids = [...new Set(musicInfos.map(item => item.id))]
  const db = getDB()
  const checked = prepareMusicWrite(db, ids)
  const changed = updateMusicInfos(musicInfos.map(({ id, musicInfo }) => {
    return {
      ...musicInfo,
      listId: id,
      meta: JSON.stringify(musicInfo.meta),
      order: 0,
    }
  }))
  if (!changed) return { changed }
  if (!db.inTransaction && checked.size) rememberOrderedPlaylists(checked, db)
  recordListWrites(ids)
  for (const { id, musicInfo } of musicInfos) {
    const targetList = musicLists.get(id)
    if (targetList == null) continue
    const index = targetList.findIndex(item => item.id === musicInfo.id)
    if (index < 0) continue
    touchDBMusicList(id)
    // 同一次导入可在多张歌单中引用同一首歌。只替换本次写入的行。
    targetList[index] = musicInfo
  }
  return { changed }
}

export const musicsUpdate = (musicInfos: LX.List.ListActionMusicUpdate) => {
  musicsUpdateWithResult(musicInfos)
}

export const musicsClearWithResult = (ids: string[], remoteEdits?: LX.List.SourceListManualEdit[]) => {
  ids = ids.map(storedId)
  remoteEdits = remoteEdits?.map(storedEdit)
  const removals = new Map<string, Set<string> | undefined>()
  const edits = editMusics(ids, transaction => {
    const edits = []
    for (const id of new Set(ids)) {
      const remote = remoteEdits?.find(edit => edit.listId === id)
      if (remote && !matchesSourceEdit(remote, transaction)) continue
      const removed = remote && new Set(remote.removedIds)
      const { changed, edit } = removeMusics(transaction, id, removed, remote)
      if (changed) removals.set(id, removed)
      // 混合清空中，空的来源编辑仍限定对端可删除的范围。
      if (edit) edits.push(edit)
    }
    return edits
  })
  recordListWrites(removals.keys())
  for (const [id, removed] of removals) removeCachedMusics(id, removed)
  return { changed: removals.size > 0, edits }
}

export const musicsClear = (...args: Parameters<typeof musicsClearWithResult>) => musicsClearWithResult(...args).edits

export const musicsPositionUpdateWithResult = (listId: string, position: number, ids: string[], expectedRevision?: string) => {
  listId = storedId(listId)
  ids = ids.map(storedId)
  assertPlaylistRevision(listId, expectedRevision)
  if (!ids.length) return { changed: false }
  const { changed, move } = editMusics([listId], ({ checkOrder, sourceEdit }) => {
    if (!hasAnyMusic(listId, ids)) return { changed: false }
    const { repaired } = checkOrder(listId)
    const source = sourceEdit(listId)
    const move = moveMusicOrder(listId, position, ids, !!source)
    if (!move) return { changed: repaired }
    if (source && move.before) {
      saveSourceListSyncState(getSourceListEditState(source, move.before, queryMusicIds(listId), 'bottom', true))
    }
    return { changed: true, move }
  })
  if (changed) recordListWrites([listId])
  const list = musicLists.get(listId)
  if (!list || !move) return { changed }
  const selected = new Set(move.movedIds)
  const moved = new Map<string, LX.Music.MusicInfo>()
  for (const item of list) {
    if (selected.has(item.id)) moved.set(item.id, item)
  }
  if (moved.size !== selected.size) {
    dropMusicList(listId)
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
  const listId = storedId(order.listId)
  const info = getSourceList(listId)
  if (!info || info.source !== order.source || info.sourceListId !== order.sourceListId) return
  const current = getSourceListData(listId)
  const remaining = new Map(current.musicInfos.map(music => [music.id, music]))
  const ordered: LX.Music.MusicInfo[] = []
  for (const raw of order.ids) {
    const id = storedId(raw)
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
  const db = getDB()
  const wasVerified = unchanged && !db.inTransaction && hasVerifiedOrder(db, listId, getPlaylistRevision(listId))
  db.transaction(() => {
    assertListExists(listId)
    if (!unchanged) resetMusicOrder(listId, musics.map(music => music.id))
    if (state) saveSourceListSyncState({ listId, state })
  })()
  sourceEdits.get(db)?.delete(listId)
  if (!unchanged || wasVerified) rememberOrderedPlaylists([listId], db)
  setDBMusicList(listId, musics)
  return { musicInfos: musics, sourceSyncState: state }
}

/**
 * 覆盖所有列表数据
 * @param myListData 完整列表数据
 */
export const listDataOverwrite = (myListData: MakeOptional<LX.List.ListDataFull, 'tempList'>, expectedMD5?: string) => {
  if (expectedMD5 !== undefined && snapshotKey(JSON.stringify(getListDataForSync(true))) !== expectedMD5) throw new Error(LIST_SYNC_CHANGED)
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
  listData.userList.forEach(({ list, sourceSyncState, ...info }, index) => {
    const listInfo = storedListInfo(info)
    dbLists.push({ ...listInfo, position: index })
    arrPush(dbMusicInfos, toDBMusicInfo(list, listInfo.id))
    if (isSourceListSyncState(sourceSyncState, listInfo.source, listInfo.sourceListId)) sourceSyncStates.set(listInfo.id, sourceSyncState)
    else if (sourceSyncState !== undefined) sourceSyncStates.set(listInfo.id, null)
  })
  overwriteListData(dbLists, dbMusicInfos, sourceSyncStates)
  if (getDB().inTransaction) return
  trimSourceListEdits()
  cacheUserLists(dbLists)
  musicLists.clear()
  musicListRevisions.clear()
  rememberOrderedPlaylists([LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP, ...dbLists.map(list => list.id)], getDB())
  // 同一次覆盖里只有第二次及以后引用相同数组的歌单需要复制，独立数组继续直接入缓存。
  const cachedArrays = new Set<LX.Music.MusicInfo[]>()
  const cacheList = (id: string, songs: LX.Music.MusicInfo[]) => {
    if (songs.length > DB_TRACK_CACHE_LIMIT) return
    setDBMusicList(id, cachedArrays.has(songs) ? songs.slice() : songs)
    cachedArrays.add(songs)
  }
  cacheList(LIST_IDS.DEFAULT, listData.defaultList)
  cacheList(LIST_IDS.LOVE, listData.loveList)
  cacheList(LIST_IDS.TEMP, listData.tempList)
  for (const list of listData.userList) cacheList(storedId(list.id), list.list)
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
  const db = getDB()
  const replaced = part && writes[0].position == null ? existing.get(writes[0].id) : undefined
  const before = rows && !db.inTransaction ? getLibraryRevision() : undefined
  const written = new Set(writes.map(write => write.id))
  // 整目录重写也会推进其他歌单的版本。写前和提交后分别核对，避免连续导入跨过相邻版本。
  const untouched = before == null ? [] : [...musicLists.keys()].filter(id => !written.has(id) && getCachedMusics(id) != null)
  db.transaction(() => {
    // 普通歌单覆盖沿用 list_update 的更新语句。恢复来源快照时保留原有的整目录失效行为。
    if (rows && replaced && !writes[0].sourceSyncState) updateUserListsFromDB([rows[replaced.position]])
    else if (rows) insertUserLists(rows, true)
    for (const { id, list, sourceSyncState } of writes) overwriteMusicInfo(id, toDBMusicInfo(list, id), sourceSyncState)
  })()
  if (before != null) {
    const { rows: saved, directoryChanged } = reloadUserLists(before)
    if (directoryChanged) trimSourceListEdits()
    // list_create 和批量补建共用 info，发送与本地快照相同的可空字段。
    for (const { info, position } of writes) {
      if (!info || position == null) continue
      info.source = saved[position].source
      info.sourceListId = saved[position].sourceListId
    }
    for (const id of untouched) getCachedMusics(id)
  }
  rememberOrderedPlaylists(written, db)
  for (const { id, list } of writes) {
    sourceEdits.get(db)?.delete(id)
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
  const current = getUserLists()
  const index = current.findIndex(list => list.id === listId)
  const reload = backup.created && hasNullSource(backup.info) && current.some(hasOmittedSource)
  if (index >= 0) {
    const before = reload && !getDB().inTransaction ? getLibraryRevision() : undefined
    musicOverwrite(listId, musicInfos)
    const { position, ...info } = (before == null ? current : reloadUserLists(before).rows)[index]
    return { info, position: index, created: false }
  }
  const position = Math.min(backup.position, current.length)
  const order = current[position]?.position ?? (current.at(-1)?.position ?? -1) + 1
  const row = { ...backup.info, position: order }
  overwriteMusicInfo(listId, toDBMusicInfo(musicInfos, listId), null, row)
  if (reload) cacheUserLists(queryUserListsFromDB())
  else {
    for (let i = position; i < current.length; i++) current[i].position++
    current.splice(position, 0, row)
    cacheUserLists(current)
  }
  rememberOrderedPlaylists([listId], getDB())
  setDBMusicList(listId, musicInfos)
  return { info: backup.info, position, created: true }
}

/** 导入方刚从备份创建，另一端已有此歌单时，保留现用的名称和位置。迟到的回执不能改写随后的编辑。 */
export const applyBackupListReply = (sent: LX.Sync.List.BackupList, reply: LX.Sync.List.BackupList) => {
  const id = sent.info?.id
  checkBackupList(id, sent)
  checkBackupList(id, reply)
  if (!sent.created || reply.created) return
  const lists = getUserLists()
  const index = lists.findIndex(list => list.id === id)
  const current = lists[index]
  if (!current || current.source != null || current.sourceListId != null || current.name !== sent.info.name ||
    current.locationUpdateTime !== sent.info.locationUpdateTime) return
  const { info } = reply
  const position = Math.min(reply.position, lists.length - 1)
  if (current.name === info.name && current.locationUpdateTime === info.locationUpdateTime && index === position) return
  const rows = moveListItems(lists, position, [id])
  // 复用原位置值（删除歌单后可能有空档），仅移动受影响的区间，不重写其他歌单的元数据。
  const start = Math.min(index, position)
  const end = Math.max(index, position)
  for (let i = start; i <= end; i++) rows[i] = { ...(i === position ? info : rows[i]), position: lists[i].position }
  updateUserListsFromDB([rows[position]], start === end ? undefined : rows.slice(start, end + 1))
  cacheUserLists(rows)
  return { info, position, moved: index !== position }
}
