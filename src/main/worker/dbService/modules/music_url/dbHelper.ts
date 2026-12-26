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
export const clearMusicUrl = (cutoff?: { session: number, clearedThrough: number }) => {
  const db = getDB()
  const current = committed.get(db)
  if (cutoff && current && cutoff.session < current.session) throw new Error('Stale music URL cache session')
  db.transaction(() => {
    clearCacheStatement().run()
    createClearStatement().run()
  })()
  // 提交后释放逐曲序号，保留会话内的清理界限，拒绝清理前已发出但仍在途的写入。
  if (cutoff) committed.set(db, { ...cutoff, sequences: new Map() })
  else current?.sequences.clear()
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

// 只保留当前渲染会话的序号。不可按 LRU 逐出单个键，否则迟到写入能覆盖已提交的地址。
const committed = new WeakMap<Database.Database, { session: number, clearedThrough: number, sequences: Map<string, number> }>()

export const saveMusicUrlCache = (entry: MusicUrlCacheEntry, session = 0): boolean => {
  const db = getDB()
  let current = committed.get(db)
  if (current && session < current.session) return false
  if (current?.session !== session) {
    current = { session, clearedThrough: 0, sequences: new Map() }
    committed.set(db, current)
  }
  if (entry.requestSeq <= current.clearedThrough) return false
  const key = JSON.stringify([entry.musicId, entry.source, entry.quality, entry.providerId, entry.providerRevision])
  const previous = current.sequences.get(key)
  if (previous != null && entry.requestSeq <= previous) return false
  saveCacheStatement().run(entry)
  current.sequences.set(key, entry.requestSeq)
  return true
}
