import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { LIST_IDS } from '@common/constants'
import { getDB } from './db'
import { storedId } from '@common/utils/playlistId'

const Change = {
  Directory: 1,
  SourceState: 2,
  MembershipOrOrder: 4,
  TrackFields: 8,
  // 新建、删除或更换歌单 ID 时，旧歌单游标也必须失效。
  PlaylistIdentity: 16,
  // 更换 my_list 上的来源也会改变目录，单独保存来源快照则不会。
  SourceIdentity: 32,
  // 单纯删除不会改变保留行的 (order, rowid)。插入只有在写入方确认未改动原排序时才能沿用分界。
  OrderRewrite: 64,
} as const

export interface PlaylistChanges {
  readonly directory: boolean
  readonly sourceState: boolean
  readonly membershipOrOrder: boolean
  readonly trackFields: boolean
  readonly singleTrackId: string | null
  // 新增行或换入新键。只区分零、一、多行，供查询核对旧 ID 是否仍代表原曲。
  readonly insertions: 0 | 1 | 'many'
}

interface PendingChange {
  id: string
  flags: number
  trackId: string | null
  insertions: number
}

// 每个歌单只保留一行。第二次触发即无法排除多个提交，哪怕两次改写的歌曲 ID 相同。
const mark = (id: string, flags: number | string, { when = '1', trackId = 'NULL', insertions = 0 } = {}) => `
  INSERT INTO changed_playlists (id, flags, trackId, insertions)
  SELECT ${id}, ${flags}, ${trackId}, ${insertions} WHERE ${when}
  ON CONFLICT(id) DO UPDATE SET flags = flags | excluded.flags, trackId = NULL,
    insertions = min(2, insertions + excluded.insertions)
  WHERE (flags | excluded.flags) != flags OR trackId IS NOT NULL OR (excluded.insertions AND insertions < 2);`

// 临时表和业务写入一起提交或回滚，不改动磁盘结构。
const watchPlaylists = (db: Database.Database) => {
  db.exec(`CREATE TEMP TABLE changed_playlists (
    id TEXT PRIMARY KEY, flags INTEGER NOT NULL, trackId TEXT, insertions INTEGER NOT NULL
  ) WITHOUT ROWID`)
  const watch = (table: string, operation: 'INSERT' | 'DELETE' | 'UPDATE', body: string) => {
    db.exec(`CREATE TEMP TRIGGER watch_${table}_${operation} AFTER ${operation} ON main."${table}"
      BEGIN ${body} END`)
  }
  const { Directory, SourceState, MembershipOrOrder, TrackFields, PlaylistIdentity, SourceIdentity } = Change
  const markIdentity = (row: 'OLD' | 'NEW', when = '1') => mark(`${row}.id`, `${Directory | PlaylistIdentity} |
    CASE WHEN ${row}.source IS NOT NULL OR ${row}.sourceListId IS NOT NULL THEN ${SourceState} ELSE 0 END`, { when })
  watch('my_list', 'INSERT', markIdentity('NEW'))
  watch('my_list', 'DELETE', markIdentity('OLD'))
  watch('my_list', 'UPDATE',
    markIdentity('OLD', 'OLD.id IS NOT NEW.id') + markIdentity('NEW', 'OLD.id IS NOT NEW.id') +
    mark('NEW.id', Directory, {
      when: `OLD.id IS NEW.id AND (OLD.name IS NOT NEW.name OR
        OLD.position IS NOT NEW.position OR OLD.locationUpdateTime IS NOT NEW.locationUpdateTime)`,
    }) +
    mark('NEW.id', SourceState | SourceIdentity, { when: 'OLD.id IS NEW.id AND (OLD.source IS NOT NEW.source OR OLD.sourceListId IS NOT NEW.sourceListId)' }))

  for (const [table, flag] of [['my_list_source_sync', SourceState], ['my_list_music_info_order', MembershipOrOrder]] as const) {
    const rewrite = flag === MembershipOrOrder ? flag | Change.OrderRewrite : flag
    watch(table, 'INSERT', mark('NEW.listId', rewrite))
    watch(table, 'DELETE', mark('OLD.listId', flag))
    watch(table, 'UPDATE', mark('NEW.listId', rewrite) + mark('OLD.listId', rewrite, { when: 'OLD.listId IS NOT NEW.listId' }))
  }

  const sameTrack = 'OLD.listId IS NEW.listId AND OLD.id IS NEW.id'
  watch('my_list_music_info', 'INSERT', mark('NEW.listId', MembershipOrOrder, { insertions: 1 }))
  watch('my_list_music_info', 'DELETE', mark('OLD.listId', MembershipOrOrder))
  watch('my_list_music_info', 'UPDATE',
    mark('OLD.listId', MembershipOrOrder, { when: 'OLD.listId IS NOT NEW.listId' }) +
    mark('NEW.listId', MembershipOrOrder, { when: `NOT (${sameTrack})`, insertions: 1 }) +
    mark('NEW.listId', TrackFields, { when: sameTrack, trackId: 'NEW.id' }))
}

const observe = (db: Database.Database) => {
  db.transaction(watchPlaylists)(db)
  const session = randomUUID() + '/'
  const dirty = db.prepare<[], PendingChange>('SELECT id, flags, trackId, insertions FROM temp.changed_playlists')
  const clear = db.prepare('DELETE FROM temp.changed_playlists')
  const versions = new Map<string, { version: string, previous: string, orderRevision: string, changes: PlaylistChanges }>()
  let sequence = 0
  const initial = session + sequence
  let library = initial
  let directory = initial
  let previousLibrary: string | undefined
  let libraryChanges = new Map<string, PlaylistChanges>()
  const playlistRevision = (id: string) => versions.get(storedId(id))?.version ?? initial
  const orderRevision = (id: string) => versions.get(storedId(id))?.orderRevision ?? initial
  const read = (listId?: string, extendedList?: string) => {
    const pending = dirty.all()
    if (pending.length) {
      clear.run()
      const version = session + ++sequence
      const changed = new Map<string, PlaylistChanges>()
      for (const { id, flags, trackId, insertions } of pending) {
        if (flags & (Change.Directory | Change.SourceIdentity)) directory = version
        const changes: PlaylistChanges = {
          directory: !!(flags & Change.Directory),
          sourceState: !!(flags & Change.SourceState),
          membershipOrOrder: !!(flags & Change.MembershipOrOrder),
          trackFields: !!(flags & Change.TrackFields),
          singleTrackId: pending.length === 1 && flags === Change.TrackFields ? trackId : null,
          insertions: insertions === 0 || insertions === 1 ? insertions : 'many',
        }
        if (flags !== Change.Directory) {
          const previous = playlistRevision(id)
          const resetOrder = (flags & Change.PlaylistIdentity) || (id !== extendedList && (flags & Change.OrderRewrite))
          versions.set(id, { version, previous, changes, orderRevision: resetOrder ? version : orderRevision(id) })
        }
        if (id !== LIST_IDS.TEMP) changed.set(id, changes)
      }
      if (changed.size) {
        previousLibrary = library
        library = version
        libraryChanges = changed
      }
    }
    return listId == null ? library : playlistRevision(listId)
  }
  const changes = (id: string, before: string, after: string) => {
    if (read(id) !== after) return
    const version = versions.get(storedId(id))
    if (version && version.previous === before) return version.changes
  }
  const snapshotChanges = (before: string, after: string): ReadonlyMap<string, PlaylistChanges> | undefined => {
    if (read() === after && previousLibrary != null && before === previousLibrary) return libraryChanges
  }
  const directoryRevision = () => {
    read()
    return directory
  }
  // 仅同步数据的序列化发生变化，没有可供增量查询的数据库变更。
  const bumpLibrary = () => {
    if (db.inTransaction) return
    library = session + ++sequence
    previousLibrary = undefined
  }
  return { read, playlistRevision, orderRevision, directoryRevision, changes, snapshotChanges, bumpLibrary }
}

const connections = new WeakMap<Database.Database, ReturnType<typeof observe>>()
const observer = (db: Database.Database) => {
  // 首次调用也不能在事务内安装观察器，否则外层回滚会一并撤销临时表和触发器。
  if (db.inTransaction) throw new Error('Cannot publish an uncommitted playlist revision')
  let current = connections.get(db)
  if (!current) connections.set(db, current = observe(db))
  return current
}

// 读版本和读写歌单必须使用同一连接。重开数据库后按调用方的当前连接重新取观察器。
export const createRevisionReader = (database: typeof getDB) => {
  const getLibraryRevision = () => observer(database()).read()
  const getPlaylistRevision = (listId: string) => observer(database()).read(listId)
  // 仅保留各自最近一次发布的相邻版本。纯目录改动通过库版本查询，临时歌单只查自身。
  const getLibraryChanges = (before: string, after: string) => observer(database()).snapshotChanges(before, after)
  const getPlaylistChanges = (id: string, before: string, after: string) => observer(database()).changes(id, before, after)
  const assertPlaylistRevision = (listId: string, expected?: string) => {
    if (expected != null && expected !== getPlaylistRevision(listId)) throw new Error('PLAYLIST_STALE')
  }
  return { getLibraryRevision, getPlaylistRevision, getLibraryChanges, getPlaylistChanges, assertPlaylistRevision }
}
export const { getLibraryRevision, getPlaylistRevision, getLibraryChanges, getPlaylistChanges, assertPlaylistRevision } = createRevisionReader(getDB)
// PlaylistOrder 已在同一轮同步读取中核对了歌单版本。
export const getOrderRevision = (db: Database.Database, listId: string) => observer(db).orderRevision(listId)
export const getDirectoryRevision = (db = getDB()) => observer(db).directoryRevision()
export const bumpLibraryRevision = (db = getDB()) => {
  if (!db.inTransaction) observer(db).bumpLibrary()
}
export const getTrackChanges = (id: string, before: string, after: string) => {
  const updated = getPlaylistChanges(id, before, after)?.singleTrackId
  if (updated != null) return { updated }
}

// 只复用本连接已提交的受控排序写入。其他写入产生新版本，下次读取仍做完整校验。
const ordered = new WeakMap<Database.Database, Map<string, string>>()
export const rememberOrderedPlaylists = (ids: Iterable<string>, db = getDB(), extendedList?: string) => {
  if (db.inTransaction) return
  const current = observer(db)
  current.read(undefined, extendedList)
  let verified = ordered.get(db)
  if (!verified) ordered.set(db, verified = new Map())
  for (const id of ids) verified.set(id, current.playlistRevision(id))
}
export const hasVerifiedOrder = (db: Database.Database, id: string, revision: string) => ordered.get(db)?.get(id) === revision
