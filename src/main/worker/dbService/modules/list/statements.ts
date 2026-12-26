import { getDB } from '../../db'
import { prepareStatement } from '../../statementCache'
import type { OrderRow } from './musicOrder'


/**
 * 创建列表查询语句
 * @returns 查询语句
 */
export const createListQueryStatement = () => {
  return prepareStatement<[]>(getDB(), `
    SELECT "id", "name", "source", "sourceListId", "position", "locationUpdateTime"
    FROM "main"."my_list"
    ORDER BY "position" ASC
    `)
}

/**
 * 创建列表插入语句
 * @returns 插入语句
 */
export const createListInsertStatement = () => {
  return prepareStatement<[LX.DBService.UserListInfo]>(getDB(), `
    INSERT INTO "main"."my_list" ("id", "name", "source", "sourceListId", "position", "locationUpdateTime")
    VALUES (@id, @name, @source, @sourceListId, @position, @locationUpdateTime)`)
}

/**
 * 创建列表清空语句
 * @returns 清空语句
 */
export const createListClearStatement = () => {
  return prepareStatement<[]>(getDB(), 'DELETE FROM "main"."my_list"')
}

/**
 * 创建列表删除语句
 * @returns 删除语句
 */
export const createListDeleteStatement = () => {
  return prepareStatement<[string]>(getDB(), 'DELETE FROM "main"."my_list" WHERE "id"=?')
}

/**
 * 创建列表更新语句
 * @returns 更新语句
 */
export const createListUpdateStatement = () => {
  return prepareStatement<[LX.DBService.UserListInfo]>(getDB(), `
    UPDATE "main"."my_list"
    SET "name"=@name, "source"=@source, "sourceListId"=@sourceListId, "locationUpdateTime"=@locationUpdateTime
    WHERE "id"=@id`)
}

// 兼容缺少排序记录的旧歌单。相同位置按排序行的 rowid 排列，与范围查询保持一致。
const listOrderJoin = `
  FROM my_list_music_info mInfo
  LEFT JOIN my_list_music_info_order O INDEXED BY index_my_list_music_info_order
    ON mInfo.id=O.musicInfoId AND O.listId=@listId
  WHERE mInfo.listId=@listId
  ORDER BY O."order" ASC, O.rowid ASC, mInfo.rowid ASC`

export const createMusicInfoQueryStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoQuery], LX.DBService.MusicInfo>(getDB(), `
    SELECT mInfo."id", mInfo."name", mInfo."singer", mInfo."source", mInfo."interval", mInfo."meta"
    ${listOrderJoin}`)
}

export const createLegacyMusicIdsStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoQuery], string>(getDB(), `SELECT mInfo.id ${listOrderJoin}`).pluck()
}

export const createListExistsStatement = () => {
  return prepareStatement<[string]>(getDB(), 'SELECT 1 FROM my_list WHERE id=?')
}

/**
 * 创建音乐信息插入语句
 * @returns 插入语句
 */
export const createMusicInfoInsertStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfo]>(getDB(), `
    INSERT INTO "main"."my_list_music_info" ("id", "listId", "name", "singer", "source", "interval", "meta")
    VALUES (@id, @listId, @name, @singer, @source, @interval, @meta)`)
}

/**
 * 创建音乐信息更新语句
 * @returns 更新语句
 */
export const createMusicInfoUpdateStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfo]>(getDB(), `
    UPDATE "main"."my_list_music_info"
    SET "name"=@name, "singer"=@singer, "source"=@source, "interval"=@interval, "meta"=@meta
    WHERE "id"=@id AND "listId"=@listId`)
}


/**
 * 创建清空音乐信息语句
 * @returns 删除语句
 */
export const createMusicInfoClearStatement = () => {
  return prepareStatement<[]>(getDB(), 'DELETE FROM "main"."my_list_music_info"')
}

/**
 * 创建根据列表id批量删除音乐信息语句
 * @returns 删除语句
 */
export const createMusicInfoDeleteByListIdStatement = () => {
  return prepareStatement<[string]>(getDB(), 'DELETE FROM "main"."my_list_music_info" WHERE "listId"=?')
}

/**
 * 创建根据列表Id与音乐id批量删除音乐信息语句
 * @returns 删除语句
 */
export const createMusicInfoDeleteStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoRemove]>(getDB(), 'DELETE FROM "main"."my_list_music_info" WHERE "id"=@id AND "listId"=@listId')
}

export const createMusicExistsStatement = () => {
  return prepareStatement<[string, string]>(getDB(), 'SELECT 1 FROM my_list_music_info WHERE listId=? AND id=?')
}

export const createMusicListIdsStatement = () => {
  return prepareStatement<[string], string>(getDB(), 'SELECT listId FROM my_list_music_info WHERE id=?').pluck()
}

// 歌曲各有一条关联且两表行数相同，才能排除缺行、重复关联和孤立排序行。
export const createInvalidOrderStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoQuery]>(getDB(), `
    SELECT 1 WHERE
      (SELECT COUNT(*) FROM my_list_music_info WHERE listId=@listId) <>
      (SELECT COUNT(*) FROM my_list_music_info_order WHERE listId=@listId)
    OR EXISTS (
      SELECT id FROM my_list_music_info WHERE listId=@listId
      EXCEPT SELECT musicInfoId FROM my_list_music_info_order WHERE listId=@listId
      ORDER BY 1 LIMIT 1
    )
    OR EXISTS (
      SELECT 1 FROM my_list_music_info_order WHERE listId=@listId AND typeof("order") <> 'integer'
    )`)
}

// 不合并两个聚合，确保 SQLite 能分别利用 (listId, order) 索引的首尾。
export const createOrderBoundsStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoQuery], { min: number | null, max: number | null }>(getDB(), `
    SELECT (SELECT MIN("order") FROM my_list_music_info_order WHERE listId=@listId) AS min,
           (SELECT MAX("order") FROM my_list_music_info_order WHERE listId=@listId) AS max`)
}

export const createOrderedIdsStatement = () => {
  return prepareStatement<[string], string>(getDB(), `
    SELECT musicInfoId FROM my_list_music_info_order WHERE listId=? ORDER BY "order", rowid`).pluck()
}

export const createMusicOrderSliceStatement = (reverse: boolean) => {
  return prepareStatement<[string, number, number], string>(getDB(), `
    SELECT musicInfoId FROM my_list_music_info_order WHERE listId=?
    ORDER BY ${reverse ? '"order" DESC, rowid DESC' : '"order", rowid'} LIMIT ? OFFSET ?`).pluck()
}

export const createMusicInfoOrderStatement = () => {
  return prepareStatement<[string, string], OrderRow & { rowid: string }>(getDB(), `
    SELECT musicInfoId AS id, "order", CAST(rowid AS TEXT) AS rowid
    FROM my_list_music_info_order WHERE listId=? AND musicInfoId=?`)
}

export const createMusicIndexStatement = () => {
  return prepareStatement<[string, number, string], number>(getDB(), `
    SELECT COUNT(*) FROM my_list_music_info_order
    WHERE listId=? AND ("order", rowid) < (?, CAST(? AS INTEGER))`).pluck()
}

export const createMusicOrderCountStatement = () => {
  return prepareStatement<[string], number>(getDB(), 'SELECT COUNT(*) FROM my_list_music_info_order WHERE listId=?').pluck()
}

export const createMusicOrderWindowStatement = () => {
  return prepareStatement<[string, string, number, number], OrderRow>(getDB(), `
    SELECT musicInfoId AS id, "order" FROM my_list_music_info_order
    WHERE listId=? AND musicInfoId NOT IN (SELECT value FROM json_each(?))
    ORDER BY "order", rowid LIMIT ? OFFSET ?`)
}

export const createMusicOrderUpdateStatement = () => {
  return prepareStatement<[number, string, string]>(getDB(), `
    UPDATE my_list_music_info_order SET "order"=? WHERE listId=? AND musicInfoId=?`)
}

// 换源保留原 rowid，避免与其他歌曲同序号时移到它们之后。
export const createReplacementOrderStatement = () => {
  return prepareStatement<[string, string, string, number]>(getDB(), `
    INSERT INTO my_list_music_info_order (rowid, listId, musicInfoId, "order") VALUES (?, ?, ?, ?)`)
}

/**
 * 创建音乐信息排序插入语句
 * @returns 插入语句
 */
export const createMusicInfoOrderInsertStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoOrder]>(getDB(), `
    INSERT INTO "main"."my_list_music_info_order" ("listId", "musicInfoId", "order")
    VALUES (@listId, @musicInfoId, @order)`)
}

/**
 * 创建清空音乐排序语句
 * @returns 删除语句
 */
export const createMusicInfoOrderClearStatement = () => {
  return prepareStatement<[]>(getDB(), 'DELETE FROM "main"."my_list_music_info_order"')
}

/**
 * 创建根据列表id删除音乐排序语句
 * @returns 删除语句
 */
export const createMusicInfoOrderDeleteByListIdStatement = () => {
  return prepareStatement<[string]>(getDB(), 'DELETE FROM "main"."my_list_music_info_order" WHERE "listId"=?')
}

/**
 * 创建根据列表Id与音乐id删除音乐排序语句
 * @returns 删除语句
 */
export const createMusicInfoOrderDeleteStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoRemove]>(getDB(), 'DELETE FROM "main"."my_list_music_info_order" WHERE "musicInfoId"=@id AND "listId"=@listId')
}
