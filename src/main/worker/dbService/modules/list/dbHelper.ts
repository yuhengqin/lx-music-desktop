import { LIST_IDS } from '@common/constants'
import { moveListItems } from '@common/utils/listOrder'
import { allocateOrders, getInsertionIndex, initialOrder, ORDER_LIMIT, planOrderMove, type OrderRow } from './musicOrder'
import { getDB } from '../../db'
import {
  createListQueryStatement,
  createListInsertStatement,
  createListDeleteStatement,
  createListClearStatement,
  createListUpdateStatement,
  createMusicInfoQueryStatement,
  createMusicInfoInsertStatement,
  createMusicInfoUpdateStatement,
  createMusicInfoDeleteStatement,
  createMusicInfoDeleteByListIdStatement,
  createMusicInfoOrderInsertStatement,
  createMusicInfoOrderDeleteStatement,
  createMusicInfoOrderDeleteByListIdStatement,
  createMusicInfoClearStatement,
  createMusicInfoOrderClearStatement,
  createListExistsStatement,
  createMusicExistsStatement,
  createMusicListIdsStatement,
  createInvalidOrderStatement,
  createOrderBoundsStatement,
  createOrderedIdsStatement,
  createMusicOrderSliceStatement,
  createLegacyMusicIdsStatement,
  createMusicIndexStatement,
  createMusicOrderCountStatement,
  createMusicOrderWindowStatement,
  createMusicOrderUpdateStatement,
  createReplacementOrderStatement,
  createMusicInfoOrderStatement,
} from './statements'

const sourceSyncUpsert = () => getDB().prepare<[{
  listId: string
  source: LX.OnlineSource
  sourceListId: string
  state: string
}]>(`
  INSERT INTO "my_list_source_sync" ("listId", "source", "sourceListId", "state")
  VALUES (@listId, @source, @sourceListId, @state)
  ON CONFLICT("listId") DO UPDATE SET "source"=excluded.source, "sourceListId"=excluded.sourceListId, "state"=excluded.state
`)

/** 与歌曲和排序写入共用调用方事务。 */
export const saveSourceListSyncState = (update?: { listId: string, state: LX.List.SourceListSyncState }) => {
  if (!update) return
  const { listId, state } = update
  const json = JSON.stringify(state)
  sourceSyncUpsert().run({ listId, source: state.source, sourceListId: state.sourceListId, state: json })
  return { state, jsonLength: json.length }
}

export const queryListHasMusic = (listId: string): boolean => {
  return getDB().prepare<[string]>('SELECT 1 FROM "my_list_music_info" WHERE "listId"=? LIMIT 1').get(listId) != null
}

export const querySourceListSyncState = (listId: string): unknown => {
  const row = getDB().prepare<[string]>('SELECT "state" FROM "my_list_source_sync" WHERE "listId"=?').get(listId) as { state: string } | undefined
  if (!row) return
  try {
    return JSON.parse(row.state)
  } catch (error) {
    console.warn('读取来源列表同步快照失败', error)
  }
}
/**
 * 获取用户列表
 * @returns
 */
export const queryAllUserList = () => {
  const list = createListQueryStatement().all() as LX.DBService.UserListInfo[]
  for (const info of list) {
    // 旧版数值绑定会多出 .0。来源快照明确记录的字符串身份必须保留，否则重启会丢失编辑意图。
    if (!info.sourceListId || !/^-?\d+\.0$/.test(info.sourceListId)) continue
    const exact = getDB().prepare(`
      SELECT 1 FROM my_list_source_sync WHERE listId=? AND source=? AND sourceListId=?
    `).get(info.id, info.source, info.sourceListId)
    if (!exact) info.sourceListId = info.sourceListId.slice(0, -2)
  }
  return list
}

/**
 * 批量插入用户列表
 * @param lists 列表
 * @param isClear 是否清空列表
 */
export const insertUserLists = (lists: LX.DBService.UserListInfo[], isClear: boolean = false) => {
  const db = getDB()
  const listClearStatement = createListClearStatement()
  const listInsertStatement = createListInsertStatement()
  db.transaction((lists: LX.DBService.UserListInfo[]) => {
    if (isClear) listClearStatement.run()
    for (const list of lists) {
      listInsertStatement.run({
        id: list.id,
        name: list.name,
        source: list.source,
        sourceListId: list.sourceListId,
        locationUpdateTime: list.locationUpdateTime,
        position: list.position,
      })
    }
  })(lists)
}

/**
 * 批量删除用户列表及列表内歌曲
 * @param listIds 列表id
 */
export const deleteUserLists = (listIds: string[]) => {
  const db = getDB()
  const listDeleteStatement = createListDeleteStatement()
  const musicInfoDeleteByListIdStatement = createMusicInfoDeleteByListIdStatement()
  const musicInfoOrderDeleteByListIdStatement = createMusicInfoOrderDeleteByListIdStatement()
  const deleteSourceSync = db.prepare<[string]>('DELETE FROM "my_list_source_sync" WHERE "listId"=?')
  db.transaction((listIds: string[]) => {
    for (const id of listIds) {
      listDeleteStatement.run(id)
      musicInfoDeleteByListIdStatement.run(id)
      musicInfoOrderDeleteByListIdStatement.run(id)
      deleteSourceSync.run(id)
    }
  })(listIds)
}

/**
 * 批量更新用户列表
 * @param lists 列表
 */
export const updateUserLists = (lists: LX.DBService.UserListInfo[], moved?: LX.DBService.UserListInfo[]) => {
  const db = getDB()
  const listUpdateStatement = createListUpdateStatement()
  const deleteSourceSync = db.prepare<[string, LX.OnlineSource | null, string | null]>(`
    DELETE FROM "my_list_source_sync" WHERE "listId"=? AND ("source" IS NOT ? OR "sourceListId" IS NOT ?)
  `)
  db.transaction((lists: LX.DBService.UserListInfo[]) => {
    if (moved?.length) {
      const move = db.prepare('UPDATE my_list SET position = ? WHERE id = ?')
      for (const row of moved) move.run(row.position, row.id)
    }
    for (const list of lists) {
      // JSON 会省略普通歌单的来源字段，和插入时一样显式绑定两个可空参数。
      const { source, sourceListId } = list
      listUpdateStatement.run({ ...list, source, sourceListId })
      deleteSourceSync.run(list.id, source ?? null, sourceListId ?? null)
    }
  })(lists)
}


// 内置歌单没有 my_list 记录。其他目标必须在写入歌曲的同一事务内核对。
export const assertListExists = (listId: string) => {
  if (listId === LIST_IDS.DEFAULT || listId === LIST_IDS.LOVE || listId === LIST_IDS.TEMP) return
  if (!createListExistsStatement().get(listId)) throw new Error('list no longer exists: ' + listId)
}

export const hasMusic = (listId: string, id: string) => createMusicExistsStatement().get(listId, id) != null

export const getMusicListIds = (id: string) => createMusicListIdsStatement().all(id)

export const queryMusicIds = (listId: string) => createOrderedIdsStatement().all(listId)

export const legacyMusicIds = (listId: string) => [...new Set(createLegacyMusicIdsStatement().iterate({ listId }))]

/** 只重建关联行，不读取歌曲元数据。也用于恢复缺行、重复关联及越界位置。 */
export const resetMusicOrder = (listId: string, ids: string[], offset = 0) => {
  createMusicInfoOrderDeleteByListIdStatement().run(listId)
  const insert = createMusicInfoOrderInsertStatement()
  for (const [index, musicInfoId] of ids.entries()) insert.run({ listId, musicInfoId, order: initialOrder(index + offset) })
}

/** 在本次编辑事务内验证旧歌单。成功后由调用方记录，重复添加无需调用。 */
export const ensureMusicOrder = (listId: string, checked: boolean, prependCount = 0) => {
  const bounds = createOrderBoundsStatement().get({ listId })!
  if ((bounds.min == null || (Number.isSafeInteger(bounds.min) && bounds.min >= -ORDER_LIMIT)) &&
    (bounds.max == null || (Number.isSafeInteger(bounds.max) && bounds.max <= ORDER_LIMIT)) &&
    (checked || !createInvalidOrderStatement().get({ listId }))) return { ...bounds, repaired: false }
  console.warn('歌单排序记录异常，按兼容读取顺序重建', listId)
  const ids = legacyMusicIds(listId)
  // 预留同一事务本次置顶的空间，避免修复后再次全量重排。
  resetMusicOrder(listId, ids, prependCount)
  return {
    min: ids.length ? initialOrder(prependCount) : null,
    max: ids.length ? initialOrder(prependCount + ids.length - 1) : null,
    repaired: true,
  }
}

/** 同一事务内已校验目标及顺序。整批占用连续间隔，避免多次置顶反转。 */
export const insertMusicInfoList = (listId: string, list: LX.DBService.MusicInfo[], location: LX.AddMusicLocationType, bounds: ReturnType<typeof ensureMusicOrder>) => {
  const top = location === 'top'
  const orders = top ? allocateOrders(list.length, undefined, bounds.min ?? undefined) : allocateOrders(list.length, bounds.max ?? undefined)
  const insert = createMusicInfoInsertStatement()
  for (const music of list) insert.run(music)
  if (!orders) {
    const ids = queryMusicIds(listId)
    const added = list.map(item => item.id)
    resetMusicOrder(listId, top ? [...added, ...ids] : [...ids, ...added])
    return false
  }
  const insertOrder = createMusicInfoOrderInsertStatement()
  for (const [index, music] of list.entries()) insertOrder.run({ listId, musicInfoId: music.id, order: orders[index] })
  return !bounds.repaired && bounds.max != null
}

/**
 * 批量更新歌曲
 * @param list
 */
export const updateMusicInfos = (list: LX.DBService.MusicInfo[]) => {
  const musicInfoUpdateStatement = createMusicInfoUpdateStatement()
  const db = getDB()
  return db.transaction((musics: LX.DBService.MusicInfo[]) => {
    let changes = 0
    for (const music of musics) changes += musicInfoUpdateStatement.run(music).changes
    return changes > 0
  })(list)
}

/**
 * 获取列表内的歌曲
 * @param listId 列表Id
 * @returns 列表歌曲
 */
export const queryMusicInfoByListId = (listId: string) => {
  const rows = createMusicInfoQueryStatement().all({ listId })
  const seen = new Set<string>()
  let count = 0
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    rows[count++] = row
  }
  if (count !== rows.length) {
    console.warn('歌单存在重复排序记录，按第一次出现的位置读取', listId)
    rows.length = count
  }
  return rows
}

/** 以下增量写入均由上层将成员、排序和来源意图置于同一事务。 */
export const removeMusicInfos = (listId: string, ids: Iterable<string>) => {
  const remove = createMusicInfoDeleteStatement()
  const removeOrder = createMusicInfoOrderDeleteStatement()
  let changes = 0
  for (const id of ids) {
    changes += remove.run({ listId, id }).changes
    changes += removeOrder.run({ listId, id }).changes
  }
  return changes > 0
}

export const removeMusicInfoByListId = (listId: string) => {
  const members = createMusicInfoDeleteByListIdStatement().run(listId)
  const orders = createMusicInfoOrderDeleteByListIdStatement().run(listId)
  return members.changes + orders.changes > 0
}

export const replaceMusicInfo = (music: LX.DBService.MusicInfo, oldId: string, replaceDuplicate: boolean) => {
  const { listId, id } = music
  const old = createMusicInfoOrderStatement().get(listId, oldId)
  const existing = hasMusic(listId, id)
  if (!old || id === oldId || (existing && !replaceDuplicate)) throw new Error('list music changed: ' + oldId)
  if (existing) removeMusicInfos(listId, [id])
  const position = createMusicIndexStatement().get(listId, old.order, old.rowid)!
  if (!createMusicInfoDeleteStatement().run({ listId, id: oldId }).changes) throw new Error('list music changed: ' + oldId)
  createMusicInfoOrderDeleteStatement().run({ listId, id: oldId })
  createMusicInfoInsertStatement().run(music)
  createReplacementOrderStatement().run(old.rowid, listId, id, old.order)
  return { position, existing }
}

export const moveMusicOrder = (listId: string, position: number, ids: string[], includePrevious = false) => {
  const lookup = createMusicInfoOrderStatement()
  const moved: OrderRow[] = []
  for (const id of new Set(ids)) {
    const row = lookup.get(listId, id)
    if (row) moved.push(row)
  }
  if (!moved.length) return
  const remaining = createMusicOrderCountStatement().get(listId)! - moved.length
  const index = getInsertionIndex(position, remaining)
  const movedIds = moved.map(row => row.id)
  // 从索引较近的一端核对目标区间，避免移到末尾时从头遍历。整个选区顺序一致才跳过。
  const reverse = index > remaining - index
  const offset = reverse ? remaining - index : index
  let matched = 0
  for (const id of createMusicOrderSliceStatement(reverse).iterate(listId, movedIds.length, offset)) {
    if (id !== movedIds[reverse ? movedIds.length - 1 - matched : matched]) break
    matched++
  }
  if (matched === movedIds.length) return

  // 来源歌单只有实际移动时才需要原顺序来计算手动编辑意图。
  const before = includePrevious ? queryMusicIds(listId) : undefined
  const selected = JSON.stringify(movedIds)
  const changes = planOrderMove(moved, index, remaining, (offset, count) => {
    return createMusicOrderWindowStatement().all(listId, selected, count, offset)
  })
  if (changes) {
    const update = createMusicOrderUpdateStatement()
    for (const { id, order } of changes) update.run(order, listId, id)
  } else {
    const order = remaining
      ? moveListItems((before ?? queryMusicIds(listId)).map(id => ({ id })), index, movedIds).map(item => item.id)
      : movedIds
    resetMusicOrder(listId, order)
  }
  return before ? { index, movedIds, before } : { index, movedIds }
}

/**
 * 覆盖列表内的歌曲
 * @param listId 列表id
 * @param musicInfos 歌曲列表
 */
export const overwriteMusicInfo = (listId: string, musicInfos: LX.DBService.MusicInfo[], sourceSyncState?: LX.List.SourceListSyncState | null, create?: LX.DBService.UserListInfo) => {
  const db = getDB()
  const musicInfoDeleteByListIdStatement = createMusicInfoDeleteByListIdStatement()
  const musicInfoOrderDeleteByListIdStatement = createMusicInfoOrderDeleteByListIdStatement()
  const musicInfoInsertStatement = createMusicInfoInsertStatement()
  const musicInfoOrderInsertStatement = createMusicInfoOrderInsertStatement()
  const saveSourceSync = sourceSyncState && sourceSyncUpsert()
  db.transaction((listId: string, musicInfos: LX.DBService.MusicInfo[]) => {
    if (create) {
      db.prepare('UPDATE my_list SET position = position + 1 WHERE position >= ?').run(create.position)
      insertUserLists([create])
    } else assertListExists(listId)
    musicInfoDeleteByListIdStatement.run(listId)
    musicInfoOrderDeleteByListIdStatement.run(listId)
    for (const musicInfo of musicInfos) {
      musicInfoInsertStatement.run(musicInfo)
      musicInfoOrderInsertStatement.run({
        listId: musicInfo.listId,
        musicInfoId: musicInfo.id,
        order: musicInfo.order,
      })
    }
    if (sourceSyncState && saveSourceSync) {
      saveSourceSync.run({ listId, source: sourceSyncState.source, sourceListId: sourceSyncState.sourceListId, state: JSON.stringify(sourceSyncState) })
    } else if (sourceSyncState === null) db.prepare('DELETE FROM "my_list_source_sync" WHERE "listId"=?').run(listId)
  })(listId, musicInfos)
}

/**
 * 覆盖整个列表
 * @param lists 列表
 * @param musicInfos 歌曲列表
 */
export const overwriteListData = (lists: LX.DBService.UserListInfo[], musicInfos: LX.DBService.MusicInfo[], sourceSyncStates: Map<string, LX.List.SourceListSyncState | null>) => {
  const db = getDB()
  const listClearStatement = createListClearStatement()
  const listInsertStatement = createListInsertStatement()
  const musicInfoClearStatement = createMusicInfoClearStatement()
  const musicInfoInsertStatement = createMusicInfoInsertStatement()
  const musicInfoOrderClearStatement = createMusicInfoOrderClearStatement()
  const musicInfoOrderInsertStatement = createMusicInfoOrderInsertStatement()
  const saveSourceSync = sourceSyncUpsert()
  const deleteSourceSync = db.prepare<[string]>('DELETE FROM "my_list_source_sync" WHERE "listId"=?')
  const cleanupSourceSync = db.prepare(`
    DELETE FROM "my_list_source_sync" WHERE NOT EXISTS (
      SELECT 1 FROM "my_list" WHERE "my_list"."id"="my_list_source_sync"."listId"
      AND "my_list"."source"="my_list_source_sync"."source"
      AND "my_list"."sourceListId"="my_list_source_sync"."sourceListId"
    )
  `)
  db.transaction((lists: LX.DBService.UserListInfo[], musicInfos: LX.DBService.MusicInfo[]) => {
    listClearStatement.run()
    for (const list of lists) {
      listInsertStatement.run({
        id: list.id,
        name: list.name,
        source: list.source,
        sourceListId: list.sourceListId,
        locationUpdateTime: list.locationUpdateTime,
        position: list.position,
      })
    }
    cleanupSourceSync.run()
    for (const [listId, state] of sourceSyncStates) {
      if (state) saveSourceSync.run({ listId, source: state.source, sourceListId: state.sourceListId, state: JSON.stringify(state) })
      else deleteSourceSync.run(listId)
    }
    musicInfoClearStatement.run()
    musicInfoOrderClearStatement.run()
    for (const musicInfo of musicInfos) {
      musicInfoInsertStatement.run(musicInfo)
      musicInfoOrderInsertStatement.run({
        listId: musicInfo.listId,
        musicInfoId: musicInfo.id,
        order: musicInfo.order,
      })
    }
  })(lists, musicInfos)
}
