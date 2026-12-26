import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { LIST_IDS } from '@common/constants'
import { getDB } from './db'

// 每个连接只跟踪写过的歌单，和业务事务一起提交或回滚。临时表不会改变旧版磁盘结构。
const observe = (db: Database.Database) => {
  db.transaction(() => {
    // 一张歌单每类最多一行，批量写入不会积累整单 ID。0 为目录，1 为顺序或删除，2 为新增或改写歌曲。
    db.exec('CREATE TEMP TABLE changed_playlists (id TEXT, kind INTEGER, trackId TEXT, PRIMARY KEY(id, kind)) WITHOUT ROWID')
    for (const name of ['my_list', 'my_list_music_info', 'my_list_music_info_order', 'my_list_source_sync']) {
      const column = name === 'my_list' ? 'id' : 'listId'
      for (const op of ['INSERT', 'DELETE', 'UPDATE']) {
        const key = op === 'DELETE' ? 'OLD' : 'NEW'
        // 目录内的移动、重命名和时间对齐只改变同步快照。来源切换同时影响编辑语义。
        const fields = name === 'my_list_music_info' && op !== 'DELETE'
        const kind = name === 'my_list' && op === 'UPDATE'
          ? '(OLD.id IS NOT NEW.id OR OLD.source IS NOT NEW.source OR OLD.sourceListId IS NOT NEW.sourceListId)'
          : fields ? '2' : '1'
        const conflict = fields
          ? 'DO UPDATE SET trackId=NULL WHERE trackId IS NOT NULL AND trackId IS NOT excluded.trackId'
          : 'DO NOTHING'
        db.exec(`CREATE TEMP TRIGGER watch_${name}_${op} AFTER ${op} ON main."${name}"
          BEGIN
            INSERT INTO changed_playlists VALUES (${key}.${column}, ${kind}, ${fields ? 'NEW.id' : 'NULL'}) ON CONFLICT ${conflict};
            ${op === 'UPDATE' ? `INSERT INTO changed_playlists SELECT OLD.${column}, 1, NULL WHERE OLD.${column} IS NOT NEW.${column} ON CONFLICT DO NOTHING;` : ''}
          END`)
      }
    }
  })()
  const session = randomUUID()
  const dirty = db.prepare<[], { id: string, kind: number, trackId: string | null }>(
    'SELECT id, max(kind) AS kind, max(trackId) AS trackId FROM temp.changed_playlists GROUP BY id')
  const clear = db.prepare('DELETE FROM temp.changed_playlists')
  const versions = new Map<string, { version: number, previous: number, delta?: { updated: string | null } }>()
  let sequence = 0
  let library = 0
  const read = (listId?: string) => {
    if (db.inTransaction) throw new Error('Cannot publish an uncommitted playlist revision')
    const ids = dirty.all()
    if (ids.length) {
      clear.run()
      sequence++
      for (const { id, kind, trackId } of ids) {
        if (kind) {
          const previous = versions.get(id)?.version ?? 0
          const delta = kind === 2 && trackId == null ? undefined : { updated: trackId }
          versions.set(id, { version: sequence, previous, delta })
        }
        if (id !== LIST_IDS.TEMP) library = sequence
      }
    }
    return session + '/' + (listId == null ? library : versions.get(listId)?.version ?? 0)
  }
  const changes = (id: string, before: string, after: string) => {
    const version = versions.get(id)
    if (version && before === session + '/' + version.previous && after === session + '/' + version.version) return version.delta
  }
  return { read, changes }
}

const connections = new WeakMap<Database.Database, ReturnType<typeof observe>>()
const revision = (listId?: string) => {
  const db = getDB()
  let observer = connections.get(db)
  if (!observer) {
    observer = observe(db)
    connections.set(db, observer)
  }
  return observer.read(listId)
}

// 仅供已读到最新版本的查询复用索引。跨版本、跨连接或多首改写都需重新核对字段。
export const getTrackChanges = (id: string, before: string, after: string) => connections.get(getDB())?.changes(id, before, after)
export const getLibraryRevision = () => revision()
export const getPlaylistRevision = (listId: string) => revision(listId)
// 只复用本连接已提交的受控排序写入。其他写入产生新版本，下次读取仍做完整校验。
const ordered = new WeakMap<Database.Database, Map<string, string>>()
export const rememberOrderedPlaylists = (ids: Iterable<string>) => {
  const db = getDB()
  if (db.inTransaction || !connections.has(db)) return
  let verified = ordered.get(db)
  if (!verified) ordered.set(db, verified = new Map())
  for (const id of ids) verified.set(id, getPlaylistRevision(id))
}
export const hasVerifiedOrder = (db: Database.Database, id: string, revision: string) => ordered.get(db)?.get(id) === revision

export const assertPlaylistRevision = (listId: string, expected?: string) => {
  if (expected != null && expected !== getPlaylistRevision(listId)) throw new Error('PLAYLIST_STALE')
}
