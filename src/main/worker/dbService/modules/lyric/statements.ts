import { getDB } from '../../db'
import { prepareStatement } from '../../statementCache'

const RAW_LYRIC = 'raw'
const EDITED_LYRIC = 'edited'

/**
 * 创建歌词查询语句
 * @returns 查询语句
 */
export const createLyricQueryStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    SELECT "type", "text", "source"
    FROM "main"."lyric"
    WHERE "id"=?
    ORDER BY rowid ASC
    `)
}

/**
 * 创建原始歌词查询语句
 * @returns 查询语句
 */
export const createRawLyricQueryStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    SELECT "type", "text"
    FROM "main"."lyric"
    WHERE "id"=? AND "source"='${RAW_LYRIC}'
    ORDER BY rowid ASC
    `)
}

/**
 * 创建原始歌词插入语句
 * @returns 插入语句
 */
export const createRawLyricInsertStatement = () => {
  return prepareStatement<[LX.DBService.Lyricnfo]>(getDB(), `
    INSERT INTO "main"."lyric" ("id", "type", "text", "source")
    VALUES (@id, @type, @text, '${RAW_LYRIC}')`)
}

/**
 * 创建原始歌词清空语句
 * @returns 清空语句
 */
export const createRawLyricClearStatement = () => {
  return prepareStatement<[]>(getDB(), `
    DELETE FROM "main"."lyric"
    WHERE "source"='${RAW_LYRIC}'
  `)
}

/**
 * 创建原始歌词删除语句
 * @returns 删除语句
 */
export const createRawLyricDeleteStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    DELETE FROM "main"."lyric"
    WHERE "id"=? AND "source"='${RAW_LYRIC}'
  `)
}

/**
 * 创建原始歌词按类型删除语句
 * @returns 删除语句
 */
export const createRawLyricDeleteByTypeStatement = () => {
  return prepareStatement<[LX.DBService.Lyricnfo]>(getDB(), `
    DELETE FROM "main"."lyric"
    WHERE "id"=@id AND "source"='${RAW_LYRIC}' AND "type"=@type`)
}


/**
 * 创建原始歌词数量统计语句
 * @returns 统计语句
 */
export const createRawLyricCountStatement = () => {
  return prepareStatement<[]>(getDB(), `SELECT COUNT(*) as count FROM "main"."lyric" WHERE "source"='${RAW_LYRIC}'`)
}


/**
 * 创建已编辑歌词查询语句
 * @returns 查询语句
 */
export const createEditedLyricQueryStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    SELECT "type", "text"
    FROM "main"."lyric"
    WHERE "id"=? AND "source"='${EDITED_LYRIC}'
    ORDER BY rowid ASC
    `)
}

/**
 * 创建已编辑歌词插入语句
 * @returns 插入语句
 */
export const createEditedLyricInsertStatement = () => {
  return prepareStatement<[LX.DBService.Lyricnfo]>(getDB(), `
    INSERT INTO "main"."lyric" ("id", "type", "text", "source")
    VALUES (@id, @type, @text, '${EDITED_LYRIC}')`)
}

/**
 * 创建已编辑歌词清空语句
 * @returns 清空语句
 */
export const createEditedLyricClearStatement = () => {
  return prepareStatement<[]>(getDB(), `
    DELETE FROM "main"."lyric"
    WHERE "source"='${EDITED_LYRIC}'
  `)
}

/**
 * 创建已编辑歌词删除语句
 * @returns 删除语句
 */
export const createEditedLyricDeleteStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    DELETE FROM "main"."lyric"
    WHERE "id"=? AND "source"='${EDITED_LYRIC}'
  `)
}

/**
 * 创建已编辑歌词按类型删除语句
 * @returns 删除语句
 */
export const createEditedLyricDeleteByTypeStatement = () => {
  return prepareStatement<[LX.DBService.Lyricnfo]>(getDB(), `
    DELETE FROM "main"."lyric"
    WHERE "id"=@id AND "source"='${EDITED_LYRIC}' AND "type"=@type`)
}

/**
 * 创建已编辑歌词数量统计语句
 * @returns 统计语句
 */
export const createEditedLyricCountStatement = () => {
  return prepareStatement<[]>(getDB(), `SELECT COUNT(*) as count FROM "main"."lyric" WHERE "source"='${EDITED_LYRIC}'`)
}
