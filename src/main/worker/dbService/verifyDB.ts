import type Database from 'better-sqlite3'
import tables from './tables'

const rxp = /\n|\s|;|--.+/g

// 只比对本版要求的定义，保留引号，不拒绝更新客户端附加的对象。
export const getSchemaMismatch = (db: Database.Database) => {
  const result = db.prepare<[], { name: string, sql: string }>('SELECT name, sql FROM "main".sqlite_master WHERE sql NOT NULL').all()
  const dbTableMap = new Map<string, string>()
  for (const info of result) dbTableMap.set(info.name, info.sql.replace(rxp, ''))
  for (const [name, sql] of tables) {
    if (dbTableMap.get(name) !== sql.replace(rxp, '')) return name
  }
  return null
}

export default (db: Database.Database) => getSchemaMismatch(db) == null
