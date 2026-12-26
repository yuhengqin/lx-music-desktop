import { getDB } from '../../db'
import { prepareStatement } from '../../statementCache'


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

/**
 * 创建音乐信息查询语句
 * @returns 查询语句
 */
export const createMusicInfoQueryStatement = () => {
  return prepareStatement<[LX.DBService.MusicInfoQuery]>(getDB(), `
    SELECT mInfo."id", mInfo."name", mInfo."singer", mInfo."source", mInfo."interval", mInfo."meta"
    FROM my_list_music_info mInfo
    LEFT JOIN my_list_music_info_order O
    ON mInfo.id=O.musicInfoId AND O.listId=@listId
    WHERE mInfo.listId=@listId
    ORDER BY O."order" ASC
    `)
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

/**
 * 创建根据列表Id与音乐id查询音乐信息语句
 * @returns 删除语句
 */
export const createMusicInfoByListAndMusicInfoIdQueryStatement = () => {
  return prepareStatement<[LX.DBService.ListMusicInfoQuery]>(getDB(), `SELECT "id", "name", "singer", "source", "interval", "meta"
    FROM "main"."my_list_music_info"
    WHERE "id"=@musicInfoId
    AND "listId"=@listId`)
}

/**
 * 创建根据音乐id查询音乐信息语句
 * @returns 删除语句
 */
export const createMusicInfoByMusicInfoIdQueryStatement = () => {
  return prepareStatement<[string]>(getDB(), `SELECT "id", "name", "singer", "source", "interval", "meta", "listId"
    FROM "main"."my_list_music_info"
    WHERE "id"=?`)
}


/**
 * 创建根据列表Id与音乐id查询音乐排序语句
 * @returns 查询语句
 */
export const createMusicInfoOrderStatement = () => {
  return prepareStatement<[LX.DBService.ListMusicInfoQuery], LX.DBService.MusicInfoOrder>(getDB(), `SELECT "listId", "musicInfoId", "order"
    FROM "main"."my_list_music_info_order"
    WHERE "listId"=@listId AND "musicInfoId"=@musicInfoId`)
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


