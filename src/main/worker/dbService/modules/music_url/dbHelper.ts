import type Database from 'better-sqlite3'
import type { MusicUrlCacheEntry, MusicUrlCacheKey } from '@common/ipcNames'
import { getDB } from '../../db'
import {
  createQueryStatement,
  createInsertStatement,
  createDeleteStatement,
  queryCacheStatement,
  touchCacheStatement,
  saveCacheStatement,
  clearCacheStatement,
  createClearStatement,
  createCountStatement,
} from './statements'

/**
 * 查询歌曲url
 * @param id 歌曲id
 * @returns url
 */
export const queryMusicUrl = (id: string) => {
  const queryStatement = createQueryStatement()
  return (queryStatement.get(id) as { url: string } | null)?.url ?? null
}

/**
 * 批量插入歌曲url
 * @param urlInfo 列表
 */
export const insertMusicUrl = (urlInfo: LX.DBService.MusicUrlInfo[]) => {
  const db = getDB()
  const insertStatement = createInsertStatement()
  const deleteStatement = createDeleteStatement()
  db.transaction((urlInfo: LX.DBService.MusicUrlInfo[]) => {
    for (const info of urlInfo) {
      deleteStatement.run(info.id)
      insertStatement.run(info)
    }
  })(urlInfo)
}

/**
 * 批量删除歌曲url
 * @param ids 列表
 */
export const deleteMusicUrl = (ids: string[]) => {
  const db = getDB()
  const deleteStatement = createDeleteStatement()
  db.transaction((ids: string[]) => {
    for (const id of ids) deleteStatement.run(id)
  })(ids)
}

/**
 * 批量更新歌曲url
 * @param urlInfo 列表
 */
// export const updateMusicUrl = (urlInfo: LX.DBService.MusicUrlInfo[]) => {
//   const db = getDB()
//   const updateStatement = createUpdateStatement()
//   db.transaction((urlInfo: LX.DBService.MusicUrlInfo[]) => {
//     for (const info of urlInfo) updateStatement.run(info)
//   })(urlInfo)
// }

/**
 * 清空歌曲url
 */
export const clearMusicUrl = () => {
  getDB().transaction(() => {
    clearCacheStatement().run()
    createClearStatement().run()
  })()
}

/**
 * 统计歌曲信息数量
 */
export const countMusicUrl = () => {
  const countStatement = createCountStatement()
  return (countStatement.get() as { count: number }).count
}

export const getMusicUrlCache = (key: MusicUrlCacheKey & { now?: number }): MusicUrlCacheEntry | null => {
  const entry = queryCacheStatement().get(key)
  const now = key.now ?? Date.now()
  if (!entry || (entry.expiresAt != null && entry.expiresAt <= now)) return null
  touchCacheStatement().run({ ...key, now })
  return { ...entry, lastUsedAt: now }
}

// 请求序号只在同一渲染会话内可比，不能沿用上一窗口或磁盘中的序号。
const committed = new WeakMap<Database.Database, Map<string, { session: string, seq: number }>>()

export const saveMusicUrlCache = (entry: MusicUrlCacheEntry, session = ''): boolean => {
  const db = getDB()
  let sequences = committed.get(db)
  if (!sequences) {
    sequences = new Map()
    committed.set(db, sequences)
  }
  const key = JSON.stringify([entry.musicId, entry.source, entry.quality, entry.providerId, entry.providerRevision])
  const saved = db.transaction(() => {
    const previous = sequences.get(key)
    if (previous?.session === session && entry.requestSeq <= previous.seq) return false
    saveCacheStatement().run(entry)
    return true
  })()
  if (saved) sequences.set(key, { session, seq: entry.requestSeq })
  return saved
}
