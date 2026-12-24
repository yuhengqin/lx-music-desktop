import type { MusicUrlCacheEntry, MusicUrlCacheKey } from '@common/ipcNames'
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
  return prepareStatement<[]>(getDB(), 'SELECT (SELECT COUNT(*) FROM "main"."music_url") + (SELECT COUNT(*) FROM "main"."music_url_cache") AS count')
}

const cacheWhere = `"musicId"=@musicId AND "source"=@source AND "quality"=@quality
  AND "providerId"=@providerId AND "providerRevision"=@providerRevision`

export const queryCacheStatement = () => prepareStatement<[MusicUrlCacheKey], MusicUrlCacheEntry>(getDB(), `
  SELECT * FROM "main"."music_url_cache" WHERE ${cacheWhere}`)

export const touchCacheStatement = () => prepareStatement<[MusicUrlCacheKey & { now: number }]>(getDB(), `
  UPDATE "main"."music_url_cache" SET "lastUsedAt"=@now WHERE ${cacheWhere}`)

export const saveCacheStatement = () => prepareStatement<[MusicUrlCacheEntry]>(getDB(), `
  INSERT INTO "main"."music_url_cache"
    (musicId, source, quality, providerId, providerRevision, url, resolvedAt, expiresAt, lastUsedAt, requestSeq)
  VALUES (@musicId, @source, @quality, @providerId, @providerRevision, @url, @resolvedAt, @expiresAt, @lastUsedAt, @requestSeq)
  ON CONFLICT(musicId, source, quality, providerId, providerRevision) DO UPDATE SET
    url=excluded.url, resolvedAt=excluded.resolvedAt, expiresAt=excluded.expiresAt,
    lastUsedAt=excluded.lastUsedAt, requestSeq=excluded.requestSeq`)

export const clearCacheStatement = () => prepareStatement<[]>(getDB(), 'DELETE FROM "main"."music_url_cache"')
