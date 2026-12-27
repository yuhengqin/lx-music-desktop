import { setImmediate } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { LIST_IDS, SPLIT_CHAR } from '@common/constants'
import type { PlaylistPrewarm, PlaylistQuery } from '@common/ipcNames'
import { createPlaylistSearch, indexSearchItem, type SearchListMusicMatch } from '@common/utils/playlistSearch'
import { getDB } from '../db'
import { getPlaylistChanges, getPlaylistRevision } from '../libraryRevision'
import { createListExistsStatement } from './list/statements'
import { SearchBlock, blockSize } from './query/searchBlock'
import { PlaylistOrder, readDislikeField, readSearchField, readTrack, type TrackRow } from './query/playlistOrder'

const validId = (id: string) => typeof id === 'string' && id.length > 0 && !id.includes('\0')
const validCount = (count: number) => Number.isSafeInteger(count) && count > 0 && count <= 500

const validRequest = (query: PlaylistQuery) => {
  if (!query || !validId(query.listId) || (query.revision !== undefined && !validId(query.revision))) return false
  if ('speculativeToken' in query && (query.type !== 'prepareSearch' || !query.revision || !validId(query.speculativeToken))) return false
  switch (query.type) {
    case 'prepareSearch':
    case 'summary': return true
    case 'track':
    case 'index': return validId(query.id)
    case 'tracks':
      if (!Array.isArray(query.ids) || !validCount(query.ids.length)) return false
      for (const id of query.ids) if (!validId(id)) return false
      return true
    case 'ids': {
      const { anchor } = query
      return (query.rules === undefined || typeof query.rules === 'string') &&
        (anchor === undefined || (anchor != null && anchor.listId === query.listId && validId(anchor.id) &&
          validId(anchor.orderRevision) && Number.isSafeInteger(anchor.order) && Number.isSafeInteger(anchor.rowid)))
    }
    case 'candidate':
      return validId(query.anchorId) && (query.direction === 'next' || query.direction === 'prev') &&
        typeof query.wrap === 'boolean' && (query.rules === undefined || typeof query.rules === 'string')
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
  indexed: number
  last?: { text: string, matches: SearchListMusicMatch[] }
  bytes: number
  blocks: SearchBlock[]
}

interface QueryOrder extends PlaylistOrder {
  previousBlocked?: NonNullable<PlaylistOrder['previousBlocked']> & { positions?: ReadonlyMap<string, number> }
}

interface SearchCallers {
  required: boolean
  tokens: Set<string>
}

const connections = new WeakMap<Database.Database, {
  orders: IndexCache<QueryOrder>
  searches: IndexCache<SearchIndex>
  building: Map<string, { revision: string, callers: SearchCallers, task: Promise<SearchIndex> }>
}>()
const caches = (db: Database.Database) => {
  let cache = connections.get(db)
  if (!cache) connections.set(db, cache = { orders: new IndexCache(), searches: new IndexCache(), building: new Map() })
  return cache
}

export const cancelPlaylistPrepare = ({ listId, revision, speculativeToken }: PlaylistPrewarm) => {
  const pending = connections.get(getDB())?.building.get(listId)
  if (pending && pending.revision === revision) pending.callers.tokens.delete(speculativeToken)
}

export const trimPlaylistIndexes = (playing: string | null, search: string | null) => {
  const db = getDB()
  const cache = connections.get(db)
  cache?.building.forEach(({ callers }, id) => {
    if (id !== search) callers.tokens.clear()
  })
  cache?.searches.trim(search)
  cache?.orders.trim(playing)
  db.pragma('shrink_memory')
}

const matching = new WeakMap<PlaylistOrder, Map<string, Promise<SearchListMusicMatch[]>>>()

const cacheOrder = (order: QueryOrder) => {
  // 预留 64 个分页锚点、按 ID 定位用的 Map、屏蔽结果和按需建立的可播下标。
  let bytes = 8192 + order.listId.length * 2 + (order.blocked?.rules.length ?? 0) * 2
  if (order.blocked) bytes += order.total * 8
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

// 每批返回实际处理的行数，首尾块可能不满。达到缓存预算时可返回 0 提前结束。
const inBatches = async(order: PlaylistOrder, run: (offset: number, size: number, batch: number) => number, offset = 0) => {
  for (let batch = 0; offset < order.total; batch++) {
    if (offset) {
      // 不跨事件循环持有游标或读事务，允许插队的写入提交。换版后整次作废。
      await setImmediate()
      assertCurrent(order)
    }
    const count = run(offset, Math.min(order.total - offset, blockSize), batch)
    if (!count) break
    offset += count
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
  if (changes.insertions === 0) return { updated: null, unchanged: !changes.membershipOrOrder && previous.total === order.total }
  if (changes.insertions === 1 && order.total === previous.total + 1) return { updated: null, added: true }
}

const readIds = async(order: QueryOrder, rules = '') => {
  if (order.ids && (!rules || rules === order.blocked?.rules)) {
    return { ids: order.ids, blocked: rules ? order.blocked : undefined }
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
          const row = readDislikeField(order.db, order.listId, id)
          if (!row) throw new Error('PLAYLIST_INCONSISTENT')
          if (blocked(row.name, row.singer)) blockedIds.push(id)
        } else if (reuse?.has(id)) blockedIds.push(id)
      }
    }
    if (!order.positions) for (let i = offset; i < ids.length; i++) positions.set(ids[i], i)
    return size
  })
  assertCurrent(order)
  order.ids ??= ids
  order.positions ??= positions
  if (rules) {
    order.blocked = { rules, ids: blockedIds }
    order.previousBlocked = undefined
  }
  cacheOrder(order)
  return { ids: order.ids, blocked: rules ? order.blocked : undefined }
}

type Candidate = { id: string, index: number } | Exclude<LX.Playlist.Responses['candidate']['status'], 'found'>

const fullCandidate = async(order: QueryOrder, { anchorId, direction, wrap, rules }: LX.Playlist.CandidateQuery): Promise<Candidate> => {
  const { ids, blocked } = await readIds(order, rules)
  assertCurrent(order)
  const anchor = order.indexOf(anchorId)
  if (anchor < 0) return 'anchor_missing'
  if (blocked?.ids.length === ids.length) return 'all_blocked'

  // 屏蔽 ID 已按原顺序排列。只在走完整路径时建立可播下标，连续切歌无需再遍历屏蔽段。
  if (blocked?.ids.length && !blocked.available) {
    const available: number[] = []
    let skipped = 0
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === blocked.ids[skipped]) skipped++
      else available.push(i)
    }
    blocked.available = available
  }
  const available = blocked?.available
  const count = available?.length ?? ids.length
  const next = direction === 'next'
  // 锚点本身可能已被屏蔽，按原位置找严格后继或前驱。
  const target = next ? anchor + 1 : anchor
  let low = 0
  let high = count
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if ((available?.[mid] ?? mid) < target) low = mid + 1
    else high = mid
  }
  const position = next ? low : low - 1
  if (!wrap && (position < 0 || position === count)) return 'end'
  const offset = (position + count) % count
  const index = available?.[offset] ?? offset
  return { id: ids[index], index }
}

const candidateScanLimit = 2048

const findCandidate = async(order: QueryOrder, request: LX.Playlist.CandidateQuery): Promise<Candidate> => {
  const { anchorId, direction, wrap, rules } = request
  if (!order.total) return 'all_blocked'
  if (order.ids && (!rules || order.blocked?.rules === rules)) return fullCandidate(order, request)
  const anchor = order.candidateAnchor(anchorId)
  if (!anchor) return fullCandidate(order, request)
  const blocked = rules ? blockedBy(rules) : undefined
  const anchorBlocked = () => {
    if (!blocked) return false
    const row = readDislikeField(order.db, order.listId, anchorId)
    if (!row) throw new Error('PLAYLIST_INCONSISTENT')
    return blocked(row.name, row.singer)
  }

  const step = direction === 'next' ? 1 : -1
  const first = step > 0 ? order.total - anchor.index - 1 : anchor.index
  let scanned = 0
  let size = 64
  for (const otherSide of [false, true]) {
    // 不回绕时，锚点可播已足以证明只是到尾；否则另一侧只需判定是否有可播项。
    if (otherSide && !wrap && !anchorBlocked()) return 'end'
    let remaining = otherSide ? order.total - first - 1 : first
    let index = otherSide ? (step > 0 ? 0 : order.total - 1) : anchor.index + step
    let cursor: Pick<LX.Playlist.Cursor, 'order' | 'rowid'> | undefined = otherSide ? undefined : anchor
    while (remaining > 0) {
      if (scanned) {
        await setImmediate()
        assertCurrent(order)
        if (scanned >= candidateScanLimit) return fullCandidate(order, request)
      }
      const rows = order.readCandidates(cursor, direction, Math.min(size, remaining))
      for (const row of rows) {
        if (!blocked?.(row.name, row.singer)) return otherSide && !wrap ? 'end' : { id: row.id, index }
        index += step
      }
      cursor = rows.at(-1)
      remaining -= rows.length
      scanned += rows.length
      size = size === 64 ? 256 : 512
    }
  }
  return wrap && !anchorBlocked() ? { id: anchorId, index: anchor.index } : 'all_blocked'
}

const readSearchBlock = (order: PlaylistOrder, offset: number, size: number) => {
  const rows = order.read('search', offset, size)
  for (const row of rows) {
    if (typeof row.albumName !== 'string') throw new Error('PLAYLIST_INVALID_META: ' + row.id)
  }
  return new SearchBlock(rows)
}

const searchField = (order: PlaylistOrder, id: string) => {
  const row = readSearchField(order.db, order.listId, id)
  if (!row || typeof row.albumName !== 'string') throw new Error('PLAYLIST_INVALID_META: ' + id)
  return row
}

const updateSearchBlock = (order: PlaylistOrder, blocks: SearchBlock[], id: string) => {
  const fields = searchField(order, id)
  const position = order.indexOf(id)
  let offset = 0
  for (const [b, block] of blocks.entries()) {
    const local = position - offset
    if (local < block.ids.length) {
      if (block.ids[local] !== id) throw new Error('PLAYLIST_INCONSISTENT')
      const old = block.at(position, local)
      const item = indexSearchItem(fields, position)
      // 拼接原文相同也可能是字段边界移动。小写后的边界和分字段文本须一并核对。
      if (old.combined === item.combined && old.nameEnd === item.nameEnd &&
        old.singerEnd === item.singerEnd && old.fieldsLower === item.fieldsLower) return blocks
      const next = blocks.slice()
      next[b] = new SearchBlock(block.ids.map((_, i) => i === local ? item : block.at(offset + i, i)))
      return next
    }
    offset += block.ids.length
  }
  throw new Error('PLAYLIST_INCONSISTENT')
}

// R0 只能证明旧 ID 的文本未改。首尾增删还要逐块核对保留下来的全部 ID 和顺序。
const editSearchEdge = async(order: PlaylistOrder, previous: SearchIndex, checkCallers: () => void) => {
  const { blocks } = previous
  const adding = order.total > previous.total
  const first = order.read('id', 0, 1)[0].id
  const head = first !== blocks[0].ids[0]
  const edge = head ? 0 : blocks.length - 1
  let offset = head && adding ? 1 : 0
  for (const [b, block] of blocks.entries()) {
    if (b) {
      await setImmediate()
      checkCallers()
      assertCurrent(order)
    }
    const remove = b === edge && !adding
    const start = remove && head ? 1 : 0
    const size = block.ids.length - Number(remove)
    if (!size) continue
    const rows = order.read('id', offset, size)
    for (let i = 0; i < size; i++) {
      // 中间增删只需重查首个不匹配块及后缀。若首曲也换过，不能假定前缀仍然对齐。
      if (rows[i].id !== block.ids[start + i]) return head ? [] : blocks.slice(0, b)
    }
    offset += size
  }

  const next = blocks.slice()
  const block = blocks[edge]
  const start = head ? 0 : previous.total - block.ids.length
  // 连续置顶时先填满首块，避免每次都留下一个单曲块。
  const added = adding ? searchField(order, head ? first : order.read('id', offset, 1)[0].id) : undefined
  if (added && block.ids.length === blockSize) next.splice(head ? 0 : blocks.length, 0, new SearchBlock([added]))
  else if (!added && block.ids.length === 1) next.splice(edge, 1)
  else {
    const rows = block.ids.map((_, i) => block.at(start + i, i))
    if (added) rows.splice(head ? 0 : rows.length, 0, indexSearchItem(added, head ? 0 : offset))
    else rows.splice(head ? 0 : rows.length - 1, 1)
    next[edge] = new SearchBlock(rows)
  }
  return next
}

const buildSearch = async(order: PlaylistOrder, callers: SearchCallers, previous?: SearchIndex): Promise<SearchIndex> => {
  const checkCallers = () => {
    if (!callers.required && !callers.tokens.size) throw new Error('PLAYLIST_PREPARE_CANCELLED')
  }
  const delta = previous && reusableFields(order, previous)
  let reused: SearchBlock[] = []
  if (delta && previous) {
    if (!callers.required) {
      await setImmediate()
      checkCallers()
      assertCurrent(order)
    }
    if (delta.unchanged) reused = previous.blocks
    else if (previous.indexed === previous.total) {
      if (delta.updated != null) reused = updateSearchBlock(order, previous.blocks, delta.updated)
      else if (previous.total && order.total && Math.abs(previous.total - order.total) === 1) {
        reused = await editSearchEdge(order, previous, checkCallers)
      }
    }
  }
  const index: SearchIndex = { revision: order.revision, total: order.total, indexed: 0, blocks: [], bytes: 512 + order.listId.length * 2 }
  const append = (block: SearchBlock) => {
    if (index.bytes + block.bytes > INDEX_BUDGET) return false
    index.bytes += block.bytes
    index.indexed += block.ids.length
    index.blocks.push(block)
    return true
  }
  const fits = reused.every(append)
  if (fits && !delta?.unchanged && index.indexed < order.total) {
    const old = new Map<string, number>()
    if (delta && previous) {
      for (let b = reused.length; b < previous.blocks.length; b++) {
        // 编码块号和块内位置，不再假定首块已满。
        const ids = previous.blocks[b].ids
        for (let i = 0; i < ids.length; i++) old.set(ids[i], b * blockSize + i)
        if (!callers.required) {
          await setImmediate()
          checkCallers()
          assertCurrent(order)
        }
      }
    }
    await inBatches(order, (offset, size) => {
      checkCallers()
      let block: SearchBlock
      if (delta && previous) {
        const rows = order.read('id', offset, size).map(({ id }, i) => {
          const key = old.get(id)
          if (key == null || id === delta.updated) return searchField(order, id)
          return previous.blocks[Math.floor(key / blockSize)].at(offset + i, key % blockSize)
        })
        block = new SearchBlock(rows)
      } else block = readSearchBlock(order, offset, size)
      return append(block) ? size : 0
    }, index.indexed)
  }
  checkCallers()
  assertCurrent(order)
  caches(order.db).searches.set(order.listId, index, index.bytes)
  return index
}

const searchIndex = async(order: PlaylistOrder, speculativeToken?: string) => {
  const { searches, building } = caches(order.db)
  const cached = searches.get(order.listId)
  if (cached?.revision === order.revision) return cached
  // 顺序缓存可能已被淘汰。按连接、歌单和版本共享，正式查询一旦加入就不能再取消。
  const pending = building.get(order.listId)
  if (pending?.revision === order.revision) {
    if (speculativeToken) pending.callers.tokens.add(speculativeToken)
    else pending.callers.required = true
    return pending.task
  }
  const callers = { required: !speculativeToken, tokens: new Set(speculativeToken ? [speculativeToken] : []) }
  const task = buildSearch(order, callers, cached)
  building.set(order.listId, { revision: order.revision, callers, task })
  try {
    return await task
  } finally {
    if (building.get(order.listId)?.task === task) building.delete(order.listId)
  }
}

const findMatches = async(order: PlaylistOrder, text: string) => {
  const index = await searchIndex(order)
  assertCurrent(order)
  const search = createPlaylistSearch(text)
  await inBatches(order, (offset, size, batch) => {
    // 超预算时只重新读取未缓存的尾部，不让长文本把整张歌单挤出缓存。
    const block = index.blocks[batch] ?? readSearchBlock(order, offset, size)
    block.search(offset, search)
    return block.ids.length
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

export const queryPlaylist = async(request: PlaylistQuery): Promise<LX.Playlist.Result> => {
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
        const { rules, ids } = previous.blocked
        order.previousBlocked = { rules, ids, updated: delta.updated, positions: delta.added ? previous.positions : undefined }
      }
    }
    cacheOrder(order)
  }
  switch (type) {
    case 'prepareSearch': {
      const index = await searchIndex(order, 'speculativeToken' in request ? request.speculativeToken : undefined)
      assertCurrent(order)
      return { type, revision, indexed: index.indexed }
    }
    case 'summary': return { type, revision, total: order.total }
    case 'index': return { type, revision, index: order.indexOf(request.id) }
    case 'track': {
      const row = readTrack(db, listId, request.id)
      // 直接点播小歌单时也可能尚未展开队列。复用定位坐标，不再查一次排序表。
      const position = row && order.candidateAnchor(request.id)
      const index = position?.index ?? order.indexOf(request.id)
      if (!!row !== (index !== -1)) throw new Error('PLAYLIST_INCONSISTENT')
      const anchor = position && order.playbackAnchor(request.id, position)
      return { type, revision, track: row ? parseTrack(row) : null, index, total: order.total, ...(anchor && { anchor }) }
    }
    case 'page': {
      const { offset, limit, cursor } = request
      if (cursor && offset >= order.total) throw new Error('PLAYLIST_INVALID_CURSOR')
      const rows = order.read('summary', offset, limit, cursor).map(summarize)
      const next = order.next(offset + rows.length)
      return { type, revision, offset, total: order.total, rows, next }
    }
    case 'ids': {
      const { ids, blocked } = await readIds(order, request.rules)
      assertCurrent(order)
      const removedIndex = request.anchor && order.removedIndex(request.anchor)
      return { type, revision, ids: ids.slice(), blockedIds: blocked?.ids.slice() ?? [], ...(removedIndex != null && { removedIndex }) }
    }
    case 'candidate': {
      const candidate = await findCandidate(order, request)
      assertCurrent(order)
      const total = order.total
      if (typeof candidate === 'string') return { type, revision, status: candidate, track: null, index: -1, total }
      const row = readTrack(db, listId, candidate.id)
      if (!row) throw new Error('PLAYLIST_INCONSISTENT')
      const anchor = total > 500 && order.playbackAnchor(candidate.id)
      return { type, revision, status: 'found', track: parseTrack(row), index: candidate.index, total, ...(anchor && { anchor }) }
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
