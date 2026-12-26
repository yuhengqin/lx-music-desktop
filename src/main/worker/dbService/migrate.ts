import type Database from 'better-sqlite3'
import tables, { DB_VERSION } from './tables'
import { getSchemaMismatch } from './verifyDB'

// const migrateV1 = (db: Database.Database) => {
//   const sql = `
//     DROP TABLE "main"."download_list";

//     CREATE TABLE "download_list" (
//       "id" TEXT NOT NULL,
//       "isComplate" INTEGER NOT NULL,
//       "status" TEXT NOT NULL,
//       "statusText" TEXT NOT NULL,
//       "progress_downloaded" INTEGER NOT NULL,
//       "progress_total" INTEGER NOT NULL,
//       "url" TEXT,
//       "quality" TEXT NOT NULL,
//       "ext" TEXT NOT NULL,
//       "fileName" TEXT NOT NULL,
//       "filePath" TEXT NOT NULL,
//       "musicInfo" TEXT NOT NULL,
//       "position" INTEGER NOT NULL,
//       PRIMARY KEY("id")
//     );
//   `
//   db.exec(sql)
//   db.prepare('UPDATE "main"."db_info" SET "field_value"=@value WHERE "field_name"=@name').run({ name: 'version', value: '2' })
// }

const migrateV1 = (db: Database.Database) => {
  // 修复 v2.4.0 的默认数据库版本号不对的问题
  const existsTable = db.prepare('SELECT name FROM "main".sqlite_master WHERE type=\'table\' AND name=\'dislike_list\';').get()
  if (!existsTable) {
    const sql = tables.get('dislike_list')!
    db.exec(sql)
  }
}

export const getDBVersion = (db: Database.Database): string => {
  const versions = db.prepare<[string], string>('SELECT "field_value" FROM "main"."db_info" WHERE "field_name" = ? LIMIT 2').pluck().all('version')
  const version = versions[0]
  if (versions.length !== 1 || typeof version !== 'string' || !/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version))) {
    throw new Error('Invalid database version')
  }
  return version
}

export const getSupportedDBVersion = (db: Database.Database): number => {
  const version = Number(getDBVersion(db))
  if (version > Number(DB_VERSION)) {
    const error = new Error(`Database version too high: v${version}, maximum supported v${DB_VERSION}`)
    // Comlink 会将错误名称和消息传回主进程。
    error.name = 'DatabaseVersionTooHighError'
    throw error
  }
  return version
}

export default (db: Database.Database) => {
  const version = getSupportedDBVersion(db)
  if (version === Number(DB_VERSION)) return

  try {
    db.transaction(() => {
      if (version === 1) migrateV1(db)
      if (version < 3) db.exec(tables.get('my_list_source_sync')!)
      if (version < 4) db.exec(tables.get('recent_play')!)

      const exists = db.prepare<[string]>('SELECT 1 FROM "main".sqlite_master WHERE type = \'index\' AND name = ?')
      for (const name of ['idx_music_url_id', 'idx_lyric_lookup', 'idx_music_list_lookup', 'idx_playlist_order_range'] as const) {
        if (!exists.get(name)) db.exec(tables.get(name)!)
      }
      if (version < 6 && !db.prepare('SELECT 1 FROM "main".sqlite_master WHERE type = \'table\' AND name = \'music_url_cache\'').get()) {
        db.exec(tables.get('music_url_cache')!)
      }
      const mismatch = getSchemaMismatch(db)
      if (mismatch) throw new Error(`Database schema verification failed during migration: ${mismatch}`)
      db.prepare('UPDATE "main"."db_info" SET "field_value"=@value WHERE "field_name"=@name').run({ name: 'version', value: DB_VERSION })
      if (getDBVersion(db) !== DB_VERSION) throw new Error('Database version update failed')
    })()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Database migration from v${version} to v${DB_VERSION} failed: ${detail}`, { cause: error })
  }
}
