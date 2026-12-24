import type Database from 'better-sqlite3'

const statementCaches = new WeakMap<Database.Database, Map<string, Database.Statement>>()

export const clearStatementCache = (db?: Database.Database) => {
  if (db) statementCaches.delete(db)
}

export const prepareStatement = <BindParameters extends unknown[] | NonNullable<unknown> = unknown[], Result = unknown>(
  db: Database.Database,
  sql: string,
): Database.Statement<BindParameters, Result> => {
  if (!db.open) {
    clearStatementCache(db)
    throw new TypeError('The database connection is not open')
  }

  let cache = statementCaches.get(db)
  if (!cache) {
    cache = new Map()
    statementCaches.set(db, cache)
  }
  let statement = cache.get(sql)
  if (!statement) {
    statement = db.prepare(sql)
    cache.set(sql, statement)
  }
  return statement as Database.Statement<BindParameters, Result>
}
