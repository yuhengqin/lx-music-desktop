import type Database from 'better-sqlite3'
import type { SearchListMusicField } from '@common/utils/playlistSearch'
import { getOrderRevision, hasVerifiedOrder } from '../../libraryRevision'
import { prepareStatement } from '../../statementCache'
import { createLegacyMusicIdsStatement, createMusicOrderCountStatement } from '../list/statements'

export type TrackRow = Omit<LX.DBService.MusicInfo, 'order' | 'listId'>

interface Fields {
  summary: TrackRow
  search: SearchListMusicField
  dislike: Pick<TrackRow, 'id' | 'name' | 'singer'>
  id: Pick<TrackRow, 'id'>
}

// 旧本地歌曲可能只保存 filePath。与本地导入保持一致，仅在缺少 songId 时采用该路径。
const legacyPath = `m.source = 'local' AND json_type(m.meta, '$.songId') IS NULL
  AND json_type(m.meta, '$.filePath') = 'text' AND length(m.meta ->> '$.filePath') > 0`

// 只有明确按 ID 请求的歌曲才将完整 meta 交给 JS。-> 可保留字符串 ID 与数字 ID 的区别。
const columns = {
  track: 'm.id, m.name, m.singer, m.source, m.interval, m.meta',
  summary: `m.id, m.name, m.singer, m.source, m.interval,
    CASE WHEN json_valid(m.meta) THEN json_object(
      'songId', CASE WHEN ${legacyPath} THEN m.meta -> '$.filePath' ELSE m.meta -> '$.songId' END,
      'albumName', m.meta -> '$.albumName',
      'albumId', m.meta -> '$.albumId', 'copyrightId', m.meta -> '$.copyrightId',
      'albumAudioId', m.meta -> '$.albumAudioId',
      'toggleMusicInfo', CASE WHEN m.meta ->> '$.toggleMusicInfo.source' = 'wy' THEN m.meta -> '$.toggleMusicInfo' END
    ) END AS meta`,
  search: `m.id, m.name, m.singer,
    CASE WHEN json_valid(m.meta) THEN
      CASE WHEN (json_type(m.meta, '$.songId') IN ('text', 'integer', 'real') OR (${legacyPath}))
        AND coalesce(json_type(m.meta, '$.albumName'), 'null') IN ('text', 'null')
        THEN coalesce(json_extract(m.meta, '$.albumName'), '') END
    END AS albumName`,
  dislike: 'm.id, m.name, m.singer',
  id: 'o.musicInfoId AS id',
}
type Anchor = Pick<LX.Playlist.Cursor, 'order' | 'rowid'>

export const readTrack = (db: Database.Database, listId: string, id: string, kind: 'track' | 'summary' = 'track') => {
  return prepareStatement<[string, string], TrackRow>(db, `
    SELECT ${columns[kind]} FROM my_list_music_info m WHERE m.listId=? AND m.id=?
  `).get(listId, id)
}

export const readSearchField = (db: Database.Database, listId: string, id: string) =>
  prepareStatement<[string, string], Fields['search']>(db, `
    SELECT ${columns.search} FROM my_list_music_info m WHERE m.listId=? AND m.id=?
  `).get(listId, id)

export const readDislikeField = (db: Database.Database, listId: string, id: string) =>
  prepareStatement<[string, string], Fields['dislike']>(db, `
    SELECT ${columns.dislike} FROM my_list_music_info m WHERE m.listId=? AND m.id=?
  `).get(listId, id)

const isReliableOrder = (db: Database.Database, listId: string, total: number) => {
  // 两表等长且每个歌曲 ID 都有排序记录，才能排除重复、缺失和孤立关联相互抵消。
  // ORDER BY 让 EXCEPT 可以顺序合并两个覆盖索引，避免逐首回表。
  const count = createMusicOrderCountStatement().get(listId)
  if (count !== total || prepareStatement<[string, string]>(db, `
    SELECT id FROM my_list_music_info WHERE listId=?
    EXCEPT SELECT musicInfoId FROM my_list_music_info_order WHERE listId=?
    ORDER BY 1 LIMIT 1
  `).get(listId, listId)) return false

  // 同序号由 rowid 区分，完整读取也使用此顺序。游标中的两个整数都需要无损往返。
  return !prepareStatement<[string]>(db, `
    SELECT 1 FROM my_list_music_info_order WHERE listId=? AND (typeof("order") != 'integer'
      OR "order" NOT BETWEEN -9007199254740991 AND 9007199254740991
      OR rowid NOT BETWEEN -9007199254740991 AND 9007199254740991)
    LIMIT 1
  `).get(listId)
}

const compatibleIds = (listId: string) => {
  console.warn('歌单排序存在缺失、冲突或无效位置，按旧版顺序读取', listId)
  // 同一成员的重复关联保留首次出现的位置，不能舍弃缺少排序记录的歌曲。
  return [...new Set(createLegacyMusicIdsStatement().iterate({ listId }))]
}

export class PlaylistOrder {
  readonly total: number
  private readonly legacy: boolean
  private readonly anchors = new Map<number, Anchor>()
  positions?: Map<string, number>
  ids?: string[]
  blocked?: { rules: string, ids: string[], available?: number[] }
  previousBlocked?: { rules: string, ids: string[], updated: string | null }

  constructor(readonly db: Database.Database, readonly listId: string, readonly revision: string) {
    this.total = prepareStatement<[string], number>(db, 'SELECT count(*) FROM my_list_music_info WHERE listId=?').pluck().get(listId)!
    // 受控增量写入已核对关联并限定排序值，但旧库可能存在超出安全整数的 rowid。
    const verified = hasVerifiedOrder(db, listId, revision) && !prepareStatement<[]>(db, `
      SELECT 1 FROM my_list_music_info_order WHERE rowid < -9007199254740991 OR rowid > 9007199254740991 LIMIT 1
    `).get()
    this.legacy = !verified && !isReliableOrder(db, listId, this.total)
    if (this.legacy) {
      this.ids = compatibleIds(listId)
      if (this.ids.length !== this.total) throw new Error('PLAYLIST_INCONSISTENT')
    }
  }

  private coordinate(id: string) {
    return prepareStatement<[string, string], Anchor>(this.db, `
      SELECT "order", rowid FROM my_list_music_info_order
      WHERE listId=? AND musicInfoId=? ORDER BY "order", rowid LIMIT 1
    `).get(this.listId, id)
  }

  indexOf(id: string) {
    if (this.ids) {
      if (!this.positions) {
        this.positions = new Map()
        for (const [index, id] of this.ids.entries()) this.positions.set(id, index)
      }
      return this.positions.get(id) ?? -1
    }
    return this.candidateAnchor(id)?.index ?? -1
  }

  candidateAnchor(id: string) {
    if (this.legacy) return
    // 冷启动恢复单曲时只数排序索引中的前驱，不先物化整单 ID。
    const anchor = this.coordinate(id)
    if (!anchor) return
    return { ...anchor, index: this.positions?.get(id) ?? this.countBefore(anchor) }
  }

  private countBefore(anchor: Anchor) {
    return prepareStatement<[string, number, number], number>(this.db, `
      SELECT count(*) FROM my_list_music_info_order WHERE listId=? AND ("order", rowid) < (?, ?)
    `).pluck().get(this.listId, anchor.order, anchor.rowid)!
  }

  playbackAnchor(id: string, position?: Anchor) {
    if (this.legacy) return
    position ??= this.coordinate(id)
    if (position) return { id, listId: this.listId, orderRevision: getOrderRevision(this.db, this.listId), order: position.order, rowid: position.rowid }
  }

  removedIndex(anchor: LX.Playlist.PlaybackAnchor) {
    if (this.legacy || this.positions?.has(anchor.id) === true || anchor.orderRevision !== getOrderRevision(this.db, this.listId)) return
    return this.countBefore(anchor)
  }

  private anchorAt(offset: number) {
    if (!offset) return
    const known = this.anchors.get(offset)
    if (known) return known
    if (this.ids) return this.coordinate(this.ids[offset - 1])
    return prepareStatement<[string, number], Anchor>(this.db, `
      SELECT "order", rowid FROM my_list_music_info_order WHERE listId=?
      ORDER BY "order", rowid LIMIT 1 OFFSET ?
    `).get(this.listId, offset - 1)
  }

  read<K extends keyof Fields>(kind: K, offset: number, limit: number, cursor?: LX.Playlist.Cursor): Array<Fields[K]> {
    if (offset >= this.total) return []
    const anchor = this.legacy && !cursor ? undefined : this.anchorAt(offset)
    if (cursor && (anchor?.order !== cursor.order || anchor.rowid !== cursor.rowid)) throw new Error('PLAYLIST_INVALID_CURSOR')
    if (this.legacy) {
      const statement = prepareStatement<[string, string], Fields[K]>(this.db, `
        SELECT ${kind === 'id' ? 'm.id' : columns[kind]} FROM my_list_music_info m WHERE m.listId=? AND m.id=?
      `)
      return this.ids!.slice(offset, offset + limit).map(id => {
        const row = statement.get(this.listId, id)
        if (!row) throw new Error('PLAYLIST_INCONSISTENT')
        return row
      })
    }
    if (offset && !anchor) throw new Error('PLAYLIST_INCONSISTENT')
    const rows = this.readRange(kind, anchor, Math.min(limit, this.total - offset), false)
    const { order, rowid } = rows.at(-1)!
    this.anchors.set(offset + rows.length, { order, rowid })
    if (this.anchors.size > 64) this.anchors.delete(this.anchors.keys().next().value!)
    return rows
  }

  readCandidates(anchor: Anchor | undefined, direction: LX.Playlist.CandidateQuery['direction'], limit: number) {
    return this.readRange('dislike', anchor, limit, direction === 'prev')
  }

  private readRange<K extends keyof Fields>(kind: K, anchor: Anchor | undefined, limit: number, reverse: boolean) {
    // 由排序表驱动，避免 ANALYZE 后把歌曲表放到外层并为每一页重新排序。
    const range = reverse ? 'AND (o."order", o.rowid) < (?, ?)' : 'AND (o."order", o.rowid) > (?, ?)'
    const sort = reverse ? 'o."order" DESC, o.rowid DESC' : 'o."order", o.rowid'
    const rows = prepareStatement<unknown[], Fields[K] & Anchor>(this.db, `
      SELECT o."order", o.rowid, ${columns[kind]} FROM my_list_music_info_order o
      ${kind === 'id' ? '' : 'CROSS JOIN my_list_music_info m ON m.listId=o.listId AND m.id=o.musicInfoId'}
      WHERE o.listId=? ${anchor ? range : ''}
      ORDER BY ${sort} LIMIT ?
    `).all(...(anchor ? [this.listId, anchor.order, anchor.rowid, limit] : [this.listId, limit]))
    if (rows.length !== limit) throw new Error('PLAYLIST_INCONSISTENT')
    return rows
  }

  next(offset: number): LX.Playlist.Cursor | undefined {
    if (offset >= this.total) return
    const anchor = this.anchorAt(offset)
    // 缺少排序或超出 JS 精度的旧记录只能按 offset 续读。
    if (anchor && Number.isSafeInteger(anchor.order) && Number.isSafeInteger(anchor.rowid)) {
      return { ...anchor, offset, revision: this.revision, listId: this.listId }
    }
  }
}
