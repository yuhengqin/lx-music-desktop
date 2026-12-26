import Database from 'better-sqlite3'
import { existsSync } from 'fs'
import path from 'path'
import { clearStatementCache } from './statementCache'
import tables, { DB_VERSION } from './tables'
import verifyDB from './verifyDB'
import migrateData, { getDBVersion, getSupportedDBVersion } from './migrate'
import { deduplicateLyrics } from './modules/lyric/dbHelper'

const nativeBinding = process.versions.electron
  ? path.join(__dirname, '../node_modules/better-sqlite3/build/Release/better_sqlite3.node')
  : undefined
let db: Database.Database


const initTables = (db: Database.Database) => {
  db.exec(`
    ${Array.from(tables.values()).join('\n')}
    INSERT INTO "main"."db_info" ("field_name", "field_value") VALUES ('version', '${DB_VERSION}');
  `)
}


const backupBeforeMigration = (db: Database.Database, databasePath: string, version: string) => {
  const backupPath = `${databasePath}.v${version}.migrate-${Date.now()}.bak`
  try {
    db.prepare('VACUUM INTO ?').run(backupPath)
    const backup = new Database(backupPath, { fileMustExist: true, readonly: true, nativeBinding })
    try {
      if (backup.pragma('quick_check', { simple: true }) !== 'ok' || getDBVersion(backup) !== version) {
        throw new Error('Backup verification failed')
      }
    } finally {
      backup.close()
    }
  } catch (error) {
    throw new Error(`Database backup failed before migration: ${backupPath}`, { cause: error })
  }
}

export const close = () => {
  clearStatementCache(db)
  if (db?.open) db.close()
}

process.once('exit', close)

// 打开、初始化数据库
export const init = (lxDataPath: string): boolean | null => {
  const databasePath = path.join(lxDataPath, 'lx.data.db')
  const dbFileExists = existsSync(databasePath)
  close()
  db = new Database(databasePath, { fileMustExist: dbFileExists, nativeBinding })
  try {
    if (!dbFileExists) initTables(db)
    const version = getSupportedDBVersion(db)
    const needsMigration = version < Number(DB_VERSION)
    if (needsMigration) {
      if (!db.memory) backupBeforeMigration(db, databasePath, String(version))
      migrateData(db)
    }
    db.pragma('journal_mode = WAL')
    // https://www.sqlite.org/pragma.html#pragma_optimize
    if (dbFileExists) db.exec('PRAGMA optimize;')
    if (!verifyDB(db)) {
      if (needsMigration) throw new Error('Database schema verification failed after migration')
      close()
      return null
    }
    deduplicateLyrics(db)
  } catch (error) {
    close()
    throw error
  }

  // https://www.sqlite.org/lang_vacuum.html
  // db.exec('VACUUM "main"')

  console.log('db inited')
  // require('./test')
  return dbFileExists
}

// 获取数据库实例
export const getDB = (): Database.Database => db
