import { setImmediate } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { LIST_IDS, SPLIT_CHAR } from '@common/constants'
import { createPlaylistSearch, type SearchListMusicMatch } from '@common/utils/playlistSearch'
import { getDB } from '../db'
import { getPlaylistChanges, getPlaylistRevision } from '../libraryRevision'
import { createListExistsStatement } from './list/statements'
import { SearchBlock, blockSize } from './query/searchBlock'
import { PlaylistOrder, readSearchField, readTrack, type TrackRow } from './query/playlistOrder'

const validId = (id: string) => typeof id === 'string' && id.length > 0 && !id.includes('\0')
const validCount = (count: number) => Number.isSafeInteger(count) && count > 0 && count <= 500

const validRequest = (query: LX.Playlist.Query) => {
  if (!query || !validId(query.listId) || (query.revision !== undefined && !validId(query.revision))) return false
  switch (query.type) {
    case 'prepareSearch':
    case 'summary': return true
    case 'track':
    case 'index': return validId(query.id)
    case 'tracks':
      if (!Array.isArray(query.ids) || !validCount(query.ids.length)) return false
      for (const id of query.ids) if (!validId(id)) return false
      return true
    case 'ids': return query.rules === undefined || typeof query.rules === 'string'
    case 'search':
    case 'page':
      if (!Number.isSafeInteger(query.offset) || query.offset < 0 || !validCount(query.limit)) return false
      if (query.type === 'search') return typeof query.text === 'string'
      if (query.cursor === undefined) return true
      return query.cursor != null && query.offset > 0 && query.cursor.offset === query.offset &&
        query.cursor.listId === query.listId && validId(query.cursor.revision) &&
        Number.isSafeInteger(query.cursor.order) && Number.isSafeInteger(query.cursor.rowid)
    default: return false
  }
}

const parseTrack = ({ id, name, singer, source, interval, meta: raw }: TrackRow): LX.Music.MusicInfo => {
  let meta
  try {
    meta = JSON.parse(raw)
  } catch (error) {
    throw new Error('PLAYLIST_INVALID_META: ' + id, { cause: error })
  }
  if (source === 'local' && meta?.songId === undefined && typeof meta?.filePath === 'string' && meta.filePath) meta.songId = meta.filePath
  if (!meta || (typeof meta.songId !== 'string' && typeof meta.songId !== 'number') ||
    (meta.albumName != null && typeof meta.albumName !== 'string')) throw new Error('PLAYLIST_INVALID_META: ' + id)
  return { id, name, singer, source, interval, meta }
}

const summarize = (row: TrackRow): LX.Playlist.Summary => {
  const { id, name, singer, source, interval, meta } = parseTrack(row)
  const summary: LX.Playlist.Summary = { id, name, singer, source, interval, songId: meta.songId, albumName: meta.albumName ?? '' }
  if ('albumId' in meta && meta.albumId != null) summary.albumId = meta.albumId
  if ('copyrightId' in meta && meta.copyrightId != null) summary.copyrightId = meta.copyrightId
  if ('albumAudioId' in meta && meta.albumAudioId != null) summary.albumAudioId = meta.albumAudioId
  if (meta.toggleMusicInfo?.source === 'wy') summary.toggleMusicInfo = meta.toggleMusicInfo
  return summary
}

// 每类索引各自按估算字节淘汰。活动请求持有自己的引用，淘汰只影响下一次读取。
const INDEX_BUDGET = 16 * 1024 * 1024

class IndexCache<T> {
  private readonly entries = new Map<string, { value: T, bytes: number }>()
  private used = 0

  trim(keep: string | null) {
    for (const [id, entry] of this.entries) {
      if (id === keep) continue
      this.entries.delete(id)
      this.used -= entry.bytes
    }
  }

  get(id: string) {
    const hit = this.entries.get(id)
    if (!hit) return
    this.entries.delete(id)
    this.entries.set(id, hit)
    return hit.value
  }

  set(id: string, value: T, bytes: number) {
    this.used -= this.entries.get(id)?.bytes ?? 0
    this.entries.delete(id)
    if (bytes > INDEX_BUDGET) return
    this.entries.set(id, { value, bytes })
    this.used += bytes
    while (this.used > INDEX_BUDGET) {
      const [key, entry] = this.entries.entries().next().value!
      this.entries.delete(key)
      this.used -= entry.bytes
    }
  }
}

interface SearchIndex {
  revision: string
  total: number
  last?: { text: string, matches: SearchListMusicMatch[] }
  bytes: number
  blocks: SearchBlock[]
}

interface QueryOrder extends PlaylistOrder {
  previousBlocked?: NonNullable<PlaylistOrder['previousBlocked']> & { positions?: ReadonlyMap<string, number> }
}

const connections = new WeakMap<Database.Database, {
  orders: IndexCache<QueryOrder>
  searches: IndexCache<SearchIndex>
}>()
const caches = (db: Database.Database) => {
  let cache = connections.get(db)
  if (!cache) connections.set(db, cache = { orders: new IndexCache(), searches: new IndexCache() })
  return cache
}
export const trimPlaylistIndexes = (playing: string | null, search: string | null) => {
  const db = getDB()
  const cache = connections.get(db)
  cache?.searches.trim(search)
  cache?.orders.trim(playing)
  db.pragma('shrink_memory')
}

const building = new WeakMap<PlaylistOrder, Promise<SearchIndex>>()
const matching = new WeakMap<PlaylistOrder, Map<string, Promise<SearchListMusicMatch[]>>>()

const cacheOrder = (order: QueryOrder) => {
  // 预留 64 个分页锚点、按 ID 定位用的 Map 和屏蔽结果的引用。
  let bytes = 8192 + order.listId.length * 2 + (order.blocked?.rules.length ?? 0) * 2
  if (order.ids) for (const id of order.ids) bytes += 96 + id.length * 2
  if (order.previousBlocked) {
    bytes += order.previousBlocked.rules.length * 2
    for (const id of order.previousBlocked.ids) bytes += 32 + id.length * 2
    if (order.previousBlocked.positions) for (const id of order.previousBlocked.positions.keys()) bytes += 96 + id.length * 2
  }
  caches(order.db).orders.set(order.listId, order, bytes)
}

const assertCurrent = ({ db, listId, revision }: PlaylistOrder) => {
  if (db !== getDB() || !db.open || revision !== getPlaylistRevision(listId)) throw new Error('PLAYLIST_STALE')
}

const inBatches = async(order: PlaylistOrder, run: (offset: number, size: number) => void) => {
  const size = blockSize
  for (let offset = 0; offset < order.total; offset += size) {
    if (offset) {
      // 不跨事件循环持有游标或读事务，允许插队的写入提交。换版后整次作废。
      await setImmediate()
      assertCurrent(order)
    }
    run(offset, Math.min(order.total - offset, size))
  }
}

const normalize = (text: string) => text.replaceAll(SPLIT_CHAR.DISLIKE_NAME, SPLIT_CHAR.DISLIKE_NAME_ALIAS).toLocaleLowerCase().trim()

const blockedBy = (rules: string) => {
  const names = new Set<string>()
  const singers = new Set<string>()
  const both = new Set<string>()
  const separator = SPLIT_CHAR.DISLIKE_NAME
  for (const rule of rules.split('\n')) {
    const [name, singer] = rule.split(separator)
    if (name && singer) both.add(normalize(name) + separator + normalize(singer))
    else if (name) names.add(normalize(name))
    else if (singer) singers.add(normalize(singer))
  }
  return (name: string, singer: string) => {
    name = normalize(name)
    singer = normalize(singer)
    return names.has(name) || singers.has(singer) || both.has(name + separator + singer)
  }
}

// 改写只接受明确的单曲提示。纯重排、删除可按当前 ID 核对，单行插入还须证明没有替换旧行。
const reusableFields = (order: PlaylistOrder, previous: { revision: string, total: number }) => {
  const changes = getPlaylistChanges(order.listId, previous.revision, order.revision)
  if (!changes) return
  if (changes.trackFields) {
    if (!changes.membershipOrOrder && changes.singleTrackId != null) return { updated: changes.singleTrackId }
    return
  }
  if (changes.insertions === 0) return { updated: null }
  if (changes.insertions === 1 && order.total === previous.total + 1) return { updated: null, added: true }
}

const readIds = async(order: QueryOrder, rules = '') => {
  if (order.ids && (!rules || rules === order.blocked?.rules)) {
    return { ids: order.ids.slice(), blockedIds: rules ? order.blocked!.ids.slice() : [] }
  }
  const ids: string[] = []
  const positions = order.positions ?? new Map<string, number>()
  const blockedIds: string[] = []
  const blocked = rules && blockedBy(rules)
  const previous = order.previousBlocked
  const reuse = blocked && previous?.rules === rules ? new Set(previous.ids) : undefined
  await inBatches(order, (offset, size) => {
    if (blocked && !reuse) {
      for (const { id, name, singer } of order.read('dislike', offset, size)) {
        ids.push(id)
        if (blocked(name, singer)) blockedIds.push(id)
      }
    } else {
      for (const { id } of order.read('id', offset, size)) {
        ids.push(id)
        if (blocked && (id === previous?.updated || (previous?.positions && !previous.positions.has(id)))) {
          const row = readTrack(order.db, order.listId, id)
          if (!row) throw new Error('PLAYLIST_INCONSISTENT')
          if (blocked(row.name, row.singer)) blockedIds.push(id)
        } else if (reuse?.has(id)) blockedIds.push(id)
      }
    }
    if (!order.positions) for (let i = offset; i < ids.length; i++) positions.set(ids[i], i)
  })
  assertCurrent(order)
  order.ids ??= ids
  order.positions ??= positions
  if (rules) {
    order.blocked = { rules, ids: blockedIds }
    order.previousBlocked = undefined
  }
  cacheOrder(order)
  return { ids: ids.slice(), blockedIds: blockedIds.slice() }
}

const readSearchBlock = (order: PlaylistOrder, offset: number, size: number) => {
  const rows = order.read('search', offset, size)
  for (const row of rows) {
    if (typeof row.albumName !== 'string') throw new Error('PLAYLIST_INVALID_META: ' + row.id)
  }
  return new SearchBlock(rows)
}

const buildSearch = async(order: PlaylistOrder, previous?: SearchIndex): Promise<SearchIndex> => {
  const delta = previous && reusableFields(order, previous)
  const updated = delta?.updated == null ? undefined : readSearchField(order.db, order.listId, delta.updated)
  const old = new Map<string, number>()
  if (delta && previous) {
    for (const block of previous.blocks) for (const id of block.ids) old.set(id, old.size)
  }
  const index: SearchIndex = { revision: order.revision, total: order.total, blocks: [], bytes: 512 + order.listId.length * 2 }
  await inBatches(order, (offset, size) => {
    if (offset !== index.blocks.length * blockSize) return
    let block: SearchBlock
    if (delta && previous) {
      const rows = order.read('id', offset, size).map(({ id }) => {
        const position = old.get(id)
        if (position != null && id !== delta.updated) return previous.blocks[Math.floor(position / blockSize)].at(position)
        const fields = id === delta.updated ? updated : readSearchField(order.db, order.listId, id)
        if (!fields || typeof fields.albumName !== 'string') throw new Error('PLAYLIST_INVALID_META: ' + id)
        return fields
      })
      block = new SearchBlock(rows)
    } else block = readSearchBlock(order, offset, size)
    if (index.bytes + block.bytes > INDEX_BUDGET) return
    index.bytes += block.bytes
    index.blocks.push(block)
  })
  assertCurrent(order)
  caches(order.db).searches.set(order.listId, index, index.bytes)
  return index
}

const searchIndex = async(order: PlaylistOrder) => {
  const cached = caches(order.db).searches.get(order.listId)
  if (cached?.revision === order.revision) return cached
  const pending = building.get(order)
  if (pending) return pending
  const task = buildSearch(order, cached)
  building.set(order, task)
  try {
    return await task
  } finally {
    building.delete(order)
  }
}

const findMatches = async(order: PlaylistOrder, text: string) => {
  const index = await searchIndex(order)
  assertCurrent(order)
  const search = createPlaylistSearch(text)
  await inBatches(order, (offset, size) => {
    // 超预算时只重新读取未缓存的尾部，不让长文本把整张歌单挤出缓存。
    const block = index.blocks[offset / blockSize] ?? readSearchBlock(order, offset, size)
    block.search(offset, search)
  })
  assertCurrent(order)
  const matches = search.results()
  const bytes = index.bytes + text.length * 2 + matches.length * 32
  if (bytes <= INDEX_BUDGET) {
    index.last = { text, matches }
    caches(order.db).searches.set(order.listId, index, bytes)
  }
  return matches
}

const searchPlaylist = async(order: PlaylistOrder, text: string) => {
  const cached = caches(order.db).searches.get(order.listId)
  if (cached?.revision === order.revision && cached.last?.text === text) return cached.last.matches
  let requests = matching.get(order)
  if (!requests) matching.set(order, requests = new Map())
  const pending = requests.get(text)
  if (pending) return pending
  const task = findMatches(order, text)
  requests.set(text, task)
  try {
    return await task
  } finally {
    requests.delete(text)
  }
}

export const queryPlaylist = async(request: LX.Playlist.Query): Promise<LX.Playlist.Result> => {
  if (!validRequest(request)) throw new Error('PLAYLIST_INVALID_QUERY')
  const { type, listId } = request
  if (listId !== LIST_IDS.DEFAULT && listId !== LIST_IDS.LOVE && listId !== LIST_IDS.TEMP && !createListExistsStatement().get(listId)) {
    throw new Error('PLAYLIST_NOT_FOUND')
  }
  const db = getDB()
  const revision = getPlaylistRevision(listId)
  if ((request.revision !== undefined && revision !== request.revision) ||
    (type === 'page' && request.cursor && request.cursor.revision !== revision)) throw new Error('PLAYLIST_STALE')

  if (type === 'tracks') {
    const tracks = request.ids.map(id => {
      const row = readTrack(db, listId, id)
      return row ? parseTrack(row) : null
    })
    return { type, revision, tracks }
  }

  let order = caches(db).orders.get(listId)
  if (order?.revision !== revision || order.db !== db) {
    const previous = order
    order = new PlaylistOrder(db, listId, revision)
    if (previous?.blocked) {
      const delta = reusableFields(order, previous)
      if (delta && (!delta.added || previous.positions)) {
        order.previousBlocked = { ...previous.blocked, updated: delta.updated, positions: delta.added ? previous.positions : undefined }
      }
    }
    cacheOrder(order)
  }
  switch (type) {
    case 'prepareSearch': {
      const index = await searchIndex(order)
      return { type, revision, indexed: Math.min(order.total, index.blocks.length * blockSize) }
    }
    case 'summary': return { type, revision, total: order.total }
    case 'index': return { type, revision, index: order.indexOf(request.id) }
    case 'track': {
      const row = readTrack(db, listId, request.id)
      const index = order.indexOf(request.id)
      if (!!row !== (index !== -1)) throw new Error('PLAYLIST_INCONSISTENT')
      return { type, revision, track: row ? parseTrack(row) : null, index, total: order.total }
    }
    case 'page': {
      const { offset, limit, cursor } = request
      if (cursor && offset >= order.total) throw new Error('PLAYLIST_INVALID_CURSOR')
      const rows = order.read('summary', offset, limit, cursor).map(summarize)
      const next = order.next(offset + rows.length)
      return { type, revision, offset, total: order.total, rows, next }
    }
    case 'ids': {
      const result = await readIds(order, request.rules)
      assertCurrent(order)
      return { type, revision, ...result }
    }
    case 'search': {
      const { offset, limit, text } = request
      const matches = await searchPlaylist(order, text)
      assertCurrent(order)
      const page = matches.slice(offset, offset + limit)
      const rows = page.map(({ id }) => {
        const row = readTrack(db, listId, id, 'summary')
        if (!row) throw new Error('PLAYLIST_INCONSISTENT')
        return summarize(row)
      })
      return { type, revision, offset, total: matches.length, rows, indices: page.map(item => item.index) }
    }
  }
}
