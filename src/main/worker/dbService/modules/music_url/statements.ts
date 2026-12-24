import { getDB } from '../../db'
import { prepareStatement } from '../../statementCache'

/**
 * 创建歌曲url查询语句
 * @returns 查询语句
 */
export const createQueryStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    SELECT "url"
    FROM "main"."music_url"
    WHERE "id"=?
    `)
}

/**
 * 创建歌曲url插入语句
 * @returns 插入语句
 */
export const createInsertStatement = () => {
  return prepareStatement<[LX.DBService.MusicUrlInfo]>(getDB(), `
    INSERT INTO "main"."music_url" ("id", "url")
    VALUES (@id, @url)`)
}

/**
 * 创建歌曲url清空语句
 * @returns 清空语句
 */
export const createClearStatement = () => {
  return prepareStatement<[]>(getDB(), `
    DELETE FROM "main"."music_url"
  `)
}

/**
 * 创建歌曲url删除语句
 * @returns 删除语句
 */
export const createDeleteStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    DELETE FROM "main"."music_url"
    WHERE "id"=?
  `)
}

/**
 * 创建歌曲url更新语句
 * @returns 更新语句
 */
export const createUpdateStatement = () => {
  return prepareStatement<[LX.DBService.MusicUrlInfo]>(getDB(), `
    UPDATE "main"."music_url"
    SET "url"=@url
    WHERE "id"=@id`)
}

/**
 * 创建数量统计语句
 * @returns 统计语句
 */
export const createCountStatement = () => {
  return prepareStatement<[]>(getDB(), 'SELECT COUNT(*) as count FROM "main"."music_url"')
}
