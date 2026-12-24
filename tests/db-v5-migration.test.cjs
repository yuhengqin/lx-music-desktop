const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Database = require('better-sqlite3')
const { init, getDB } = require('@main/worker/dbService/db')
const { getDBVersion } = require('@main/worker/dbService/migrate')
const verifyDB = require('@main/worker/dbService/verifyDB').default

// 固定 v4 客户端的定义与校验逻辑，避免随新版表结构一起变化。
const v4Tables = new Map([
  ['db_info', `
  CREATE TABLE "db_info" (
    "id" INTEGER NOT NULL UNIQUE,
    "field_name" TEXT,
    "field_value" TEXT,
    PRIMARY KEY("id" AUTOINCREMENT)
  );
`],
  ['my_list', `
  CREATE TABLE "my_list" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source" TEXT,
    "sourceListId" TEXT,
    "position" INTEGER NOT NULL,
    "locationUpdateTime" INTEGER,
    PRIMARY KEY("id")
  );
`],
  ['my_list_source_sync', `
  CREATE TABLE "my_list_source_sync" (
    "listId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceListId" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    PRIMARY KEY("listId")
  );
`],
  ['my_list_music_info', `
  CREATE TABLE "my_list_music_info" (
    "id" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "singer" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "interval" TEXT,
    "meta" TEXT NOT NULL,
    UNIQUE("id","listId")
  );
`],
  ['index_my_list_music_info', `
  CREATE INDEX "index_my_list_music_info" ON "my_list_music_info" (
    "id",
    "listId"
  );
`],
  ['my_list_music_info_order', `
  CREATE TABLE "my_list_music_info_order" (
    "listId" TEXT NOT NULL,
    "musicInfoId" TEXT NOT NULL,
    "order" INTEGER NOT NULL
  );
`],
  ['index_my_list_music_info_order', `
  CREATE INDEX "index_my_list_music_info_order" ON "my_list_music_info_order" (
    "listId",
    "musicInfoId"
  );
`],
  ['music_info_other_source', `
  CREATE TABLE "music_info_other_source" (
    "source_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "singer" TEXT NOT NULL,
    "meta" TEXT NOT NULL,
    "order" INTEGER NOT NULL,
    UNIQUE("source_id","id")
  );
`],
  ['index_music_info_other_source', `
  CREATE INDEX "index_music_info_other_source" ON "music_info_other_source" (
    "source_id",
    "id"
  );
`],
  ['lyric', `
  -- TODO  "meta" TEXT NOT NULL,
  CREATE TABLE "lyric" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "text" TEXT NOT NULL
  );
`],
  ['music_url', `
  CREATE TABLE "music_url" (
    "id" TEXT NOT NULL,
    "url" TEXT NOT NULL
  );
`],
  ['download_list', `
  CREATE TABLE "download_list" (
    "id" TEXT NOT NULL,
    "isComplate" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "statusText" TEXT NOT NULL,
    "progress_downloaded" INTEGER NOT NULL,
    "progress_total" INTEGER NOT NULL,
    "url" TEXT,
    "quality" TEXT NOT NULL,
    "ext" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "musicInfo" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    PRIMARY KEY("id")
  );
`],
  ['dislike_list', `
  CREATE TABLE "dislike_list" (
    "type" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "meta" TEXT
  );
`],
  ['recent_play', `
  CREATE TABLE "recent_play" (
    "sequence" INTEGER PRIMARY KEY AUTOINCREMENT,
    "musicId" TEXT NOT NULL UNIQUE,
    "playedAt" INTEGER NOT NULL,
    "musicInfo" TEXT NOT NULL,
    "downloadId" TEXT
  );
`],
])

const v5Indexes = new Map([
  ['idx_music_url_id', 'CREATE INDEX "idx_music_url_id" ON "music_url" ("id");'],
  ['idx_lyric_lookup', 'CREATE INDEX "idx_lyric_lookup" ON "lyric" ("id", "source", "type");'],
  ['idx_music_list_lookup', 'CREATE INDEX "idx_music_list_lookup" ON "my_list_music_info" ("listId", "id");'],
])

const verifySchema = (db, schema) => {
  const rxp = /\n|\s|;|--.+/g
  const result = db.prepare('SELECT type,name,tbl_name,sql FROM "main".sqlite_master WHERE sql NOT NULL;').all()
  const dbTableMap = new Map()
  for (const info of result) dbTableMap.set(info.name, info.sql.replace(rxp, ''))
  return Array.from(schema.entries()).every(([name, sql]) => {
    const dbSql = dbTableMap.get(name)
    return dbSql && dbSql == sql.replace(rxp, '')
  })
}

const verifyV4 = db => verifySchema(db, v4Tables)

let dir
let file
const handles = []
test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lx-db-v5'-"))
  file = path.join(dir, 'lx.data.db')
})
test.afterEach(() => {
  if (getDB()?.open) getDB().close()
  for (const db of handles.splice(0)) if (db.open) db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const open = (filename = file, options = { fileMustExist: true }) => {
  const db = new Database(filename, options)
  handles.push(db)
  return db
}
const backups = () => fs.readdirSync(dir).filter(name => name.endsWith('.bak'))
const indexes = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB 'idx_*' ORDER BY name").pluck().all()
const urls = db => db.prepare('SELECT url FROM music_url WHERE id = ?').pluck().all('a')
const legacy = version => {
  const db = open(file, {})
  db.pragma('journal_mode = WAL')
  db.pragma('wal_autocheckpoint = 0')
  for (const [name, sql] of v4Tables) {
    if (version === '1' && name === 'dislike_list') continue
    if (version < '3' && name === 'my_list_source_sync') continue
    if (version < '4' && name === 'recent_play') continue
    db.exec(sql)
  }
  if (version === '5') for (const sql of v5Indexes.values()) db.exec(sql)
  db.prepare('INSERT INTO db_info (field_name, field_value) VALUES (?, ?)').run('version', version)
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.exec("INSERT INTO music_url VALUES ('a', 'first'), ('a', 'second')")
  return db
}

test('新库直接使用 v6，三类查询命中新增索引', () => {
  assert.equal(init(dir), false)
  const db = getDB()
  assert.equal(getDBVersion(db), '6')
  assert.equal(verifyDB(db), true)
  assert.deepEqual(backups(), [])
  for (const [index, query] of [
    ['idx_music_url_id', "SELECT url FROM music_url WHERE id = 'a'"],
    ['idx_lyric_lookup', "SELECT text FROM lyric WHERE id = 'a' AND source = 'kw' AND type = 'raw'"],
    ['idx_music_list_lookup', "SELECT * FROM my_list_music_info WHERE listId = 'list'"],
  ]) {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all()
    assert.ok(plan.some(row => row.detail.includes(index)), JSON.stringify(plan))
  }
})

for (const version of ['1', '2', '3', '4', '5']) {
  test('v' + version + ' 升级前备份包含尚未写回主库的 WAL 数据', () => {
    const writer = legacy(version)
    assert.ok(fs.statSync(file + '-wal').size > 32)
    const mainOnly = path.join(dir, 'main-only.db')
    fs.copyFileSync(file, mainOnly)
    assert.deepEqual(urls(open(mainOnly)), [])
    assert.equal(init(dir), true)
    writer.close()
    assert.equal(getDBVersion(getDB()), '6')
    assert.equal(verifyDB(getDB()), true)
    assert.deepEqual(urls(getDB()), ['first', 'second'])
    const files = backups()
    assert.equal(files.length, 1)
    assert.match(files[0], new RegExp('^lx\\.data\\.db\\.v' + version + '\\.migrate-\\d+\\.bak$'))
    const backup = open(path.join(dir, files[0]), { fileMustExist: true, readonly: true })
    assert.equal(backup.pragma('quick_check', { simple: true }), 'ok')
    assert.equal(getDBVersion(backup), version)
    assert.deepEqual(indexes(backup), version === '5' ? [...v5Indexes.keys()].sort() : [])
    assert.equal(verifyV4(getDB()), true)
    assert.equal(verifySchema(getDB(), v5Indexes), true)
    assert.deepEqual(urls(backup), ['first', 'second'])
  })
}

test('备份路径冲突时关闭连接并保留 v4 原库', t => {
  const old = legacy('4')
  old.pragma('journal_mode = DELETE')
  old.close()
  const original = fs.readFileSync(file)
  t.mock.method(Date, 'now', () => 123)
  fs.mkdirSync(file + '.v4.migrate-123.bak')
  assert.throws(() => init(dir), /Database backup failed/)
  assert.equal(getDB().open, false)
  assert.deepEqual(fs.readFileSync(file), original)
  const db = open()
  assert.equal(getDBVersion(db), '4')
  assert.equal(verifyV4(db), true)
  assert.deepEqual(urls(db), ['first', 'second'])
  assert.deepEqual(indexes(db), [])
})

test('事务内结构校验失败时回滚所有新增索引和版本变更', () => {
  const old = legacy('4')
  old.exec('DROP INDEX index_my_list_music_info')
  old.close()
  assert.throws(() => init(dir), /schema verification failed/)
  assert.equal(getDB().open, false)
  const db = open()
  assert.equal(getDBVersion(db), '4')
  assert.deepEqual(indexes(db), [])
  assert.deepEqual(urls(db), ['first', 'second'])
})

test('v4 已有部分新索引时可继续升级', () => {
  const old = legacy('4')
  old.exec('CREATE INDEX "idx_music_url_id" ON "music_url" ("id");')
  old.close()
  assert.equal(init(dir), true)
  assert.equal(verifyDB(getDB()), true)
  assert.equal(getDBVersion(getDB()), '6')
})

test('v4 可读写升级后的数据库，v6 再次启动保留写入且不重复备份', () => {
  const old = legacy('4')
  old.exec(`
    INSERT INTO my_list VALUES ('list', '原歌单', 'kw', '42', 0, NULL);
    INSERT INTO my_list_music_info VALUES
      ('a', 'list', 'A', '歌手', 'kw', NULL, '{}'),
      ('b', 'list', 'B', '歌手', 'kw', NULL, '{}');
    INSERT INTO my_list_music_info_order VALUES ('list', 'a', 1), ('list', 'b', 0);
    INSERT INTO recent_play (musicId, playedAt, musicInfo) VALUES ('b', 12, '{"id":"b"}');
    INSERT INTO lyric VALUES ('a', 'kw', 'raw', '原歌词');
    INSERT INTO my_list_source_sync VALUES ('list', 'kw', '42', '{"ids":["b","a"]}');
  `)
  const snapshot = db => ({
    playlists: db.prepare('SELECT * FROM my_list ORDER BY position').all(),
    songs: db.prepare('SELECT m.*, o."order" FROM my_list_music_info m JOIN my_list_music_info_order o ON m.listId = o.listId AND m.id = o.musicInfoId ORDER BY o."order"').all(),
    recent: db.prepare('SELECT * FROM recent_play ORDER BY sequence').all(),
    lyrics: db.prepare('SELECT * FROM lyric').all(),
    sync: db.prepare('SELECT * FROM my_list_source_sync').all(),
  })
  const before = snapshot(old)
  assert.deepEqual(before.songs.map(row => row.id), ['b', 'a'])
  old.close()
  assert.equal(init(dir), true)
  getDB().close()
  const files = backups()
  assert.equal(files.length, 1)
  const v4 = open()
  assert.equal(verifyV4(v4), true)
  assert.deepEqual(snapshot(v4), before)
  v4.exec(`
    UPDATE my_list SET name = '新歌单';
    UPDATE my_list_music_info_order SET "order" = 1 - "order";
    INSERT INTO recent_play (musicId, playedAt, musicInfo) VALUES ('a', 13, '{"id":"a"}');
    UPDATE lyric SET text = '新歌词';
    UPDATE my_list_source_sync SET state = '{"ids":["a","b"]}';
  `)
  const after = snapshot(v4)
  v4.close()
  assert.equal(init(dir), true)
  assert.equal(verifyDB(getDB()), true)
  assert.equal(getDBVersion(getDB()), '6')
  assert.deepEqual(snapshot(getDB()), after)
  assert.deepEqual(backups(), files)
})

test('当前版本结构损坏仍返回 null，不触发升级备份', () => {
  assert.equal(init(dir), false)
  getDB().exec('DROP INDEX idx_music_url_id')
  getDB().close()
  assert.equal(init(dir), null)
  assert.equal(getDB().open, false)
  assert.deepEqual(backups(), [])
})
