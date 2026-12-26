import { getDB } from '../../db'
import { prepareStatement } from '../../statementCache'

/**
 * 创建下载列表查询语句
 * @returns 查询语句
 */
export const createQueryStatement = () => {
  return prepareStatement<[]>(getDB(), `
    SELECT "id", "isComplate", "status", "statusText", "progress_downloaded", "progress_total", "url", "quality", "ext", "fileName", "filePath", "musicInfo", "position"
    FROM download_list
    ORDER BY "position" ASC, rowid ASC
  `)
}

/**
 * 创建下载记录插入语句
 * @returns 插入语句
 */
export const createInsertStatement = () => {
  return prepareStatement<[LX.DBService.DownloadMusicInfo]>(getDB(), `
    INSERT INTO "main"."download_list" ("id", "isComplate", "status", "statusText", "progress_downloaded", "progress_total", "url", "quality", "ext", "fileName", "filePath", "musicInfo", "position")
    VALUES (@id, @isComplate, @status, @statusText, @progress_downloaded, @progress_total, @url, @quality, @ext, @fileName, @filePath, @musicInfo, @position)`)
}

/**
 * 创建下载记录清空语句
 * @returns 清空语句
 */
export const createClearStatement = () => {
  return prepareStatement<[]>(getDB(), `
    DELETE FROM "main"."download_list"
  `)
}

/**
 * 创建下载记录删除语句
 * @returns 删除语句
 */
export const createDeleteStatement = () => {
  return prepareStatement<[string]>(getDB(), `
    DELETE FROM "main"."download_list"
    WHERE "id"=?
  `)
}

/**
 * 创建下载记录更新语句
 * @returns 更新语句
 */
export const createUpdateStatement = () => {
  return prepareStatement<[LX.DBService.DownloadMusicInfo]>(getDB(), `
    UPDATE "main"."download_list"
    SET "isComplate"=@isComplate, "status"=@status, "statusText"=@statusText, "progress_downloaded"=@progress_downloaded, "progress_total"=@progress_total, "url"=@url, "filePath"=@filePath, "musicInfo"=@musicInfo
    WHERE "id"=@id`)
}

export const createShiftPositionsStatement = () => {
  return prepareStatement<[number]>(getDB(), `
    UPDATE "main"."download_list" SET "position" = "position" + ?
  `)
}

export const createNextPositionStatement = () => {
  return prepareStatement<[], number>(getDB(), `
    SELECT COALESCE(MAX("position") + 1, 0) FROM "main"."download_list"
  `)
}
