import type Database from 'better-sqlite3'
import { LIST_IDS } from '@common/constants'
import { getDB } from '../../db'

export const DEFAULT_SNAPSHOT_CACHE_BUDGET = 16 * 1024 * 1024

interface SnapshotFragment {
  revision: string
  songsJson: string
  bytes: number
}

interface SnapshotCacheState {
  lists: Map<string, SnapshotFragment>
  bytes: number
}

const caches = new WeakMap<Database.Database, SnapshotCacheState>()

export const trimSnapshotCache = (db = getDB()) => {
  caches.delete(db)
}

export const getSnapshotCacheStats = (db = getDB()) => {
  const cache = caches.get(db)
  return { cacheBytes: cache?.bytes ?? 0, cachedLists: cache?.lists.size ?? 0 }
}

const remove = (cache: SnapshotCacheState, id: string, entry: SnapshotFragment) => {
  cache.lists.delete(id)
  cache.bytes -= entry.bytes
}

const evict = (cache: SnapshotCacheState, budgetBytes: number) => {
  for (const [id, entry] of cache.lists) {
    if (cache.bytes <= budgetBytes) break
    remove(cache, id, entry)
  }
}

interface SnapshotRead {
  revision: string
  readSongs: () => LX.Music.MusicInfo[]
  stats: { hitLists: number, missLists: number }
  budgetBytes?: number
}

export const readListSongsJson = (listId: string, { revision, readSongs, stats, budgetBytes = DEFAULT_SNAPSHOT_CACHE_BUDGET }: SnapshotRead) => {
  if (listId === LIST_IDS.TEMP) throw new Error('Temporary playlist cannot be included in a snapshot')
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0) throw new RangeError('Invalid snapshot cache budget')
  const db = getDB()
  let cache = caches.get(db)
  if (!cache) caches.set(db, cache = { lists: new Map(), bytes: 0 })
  if (cache.bytes > budgetBytes) evict(cache, budgetBytes)
  const cached = cache.lists.get(listId)
  if (cached?.revision === revision) {
    cache.lists.delete(listId)
    cache.lists.set(listId, cached)
    stats.hitLists++
    return cached.songsJson
  }
  if (cached) remove(cache, listId, cached)
  stats.missLists++
  const songs = readSongs()
  for (const song of songs) {
    if (!(typeof song.id === 'string' && song.id !== '') && !Number.isFinite(song.id)) throw new Error('Invalid list snapshot data: ' + listId)
  }
  const songsJson = JSON.stringify(songs)
  const bytes = Buffer.byteLength(songsJson, 'utf8')
  if (bytes <= budgetBytes) {
    evict(cache, budgetBytes - bytes)
    cache.lists.set(listId, { revision, songsJson, bytes })
    cache.bytes += bytes
  }
  return songsJson
}
