const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { MessageChannel, Worker } = require('node:worker_threads')
const Database = require('better-sqlite3')
const { init, close, getDB } = require('@main/worker/dbService/db')
const { default: migrate, getDBVersion } = require('@main/worker/dbService/migrate')
const verifyDB = require('@main/worker/dbService/verifyDB').default

// 冻结旧库定义。旧客户端只逐项比对自己认识的表和索引，允许额外对象。
const v4 = `
  CREATE TABLE "db_info" ("id" INTEGER NOT NULL UNIQUE, "field_name" TEXT, "field_value" TEXT, PRIMARY KEY("id" AUTOINCREMENT));
  CREATE TABLE "my_list" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "source" TEXT, "sourceListId" TEXT, "position" INTEGER NOT NULL, "locationUpdateTime" INTEGER, PRIMARY KEY("id"));
  CREATE TABLE "my_list_source_sync" ("listId" TEXT NOT NULL, "source" TEXT NOT NULL, "sourceListId" TEXT NOT NULL, "state" TEXT NOT NULL, PRIMARY KEY("listId"));
  CREATE TABLE "my_list_music_info" ("id" TEXT NOT NULL, "listId" TEXT NOT NULL, "name" TEXT NOT NULL, "singer" TEXT NOT NULL, "source" TEXT NOT NULL, "interval" TEXT, "meta" TEXT NOT NULL, UNIQUE("id","listId"));
  CREATE INDEX "index_my_list_music_info" ON "my_list_music_info" ("id", "listId");
  CREATE TABLE "my_list_music_info_order" ("listId" TEXT NOT NULL, "musicInfoId" TEXT NOT NULL, "order" INTEGER NOT NULL);
  CREATE INDEX "index_my_list_music_info_order" ON "my_list_music_info_order" ("listId", "musicInfoId");
  CREATE TABLE "music_info_other_source" ("source_id" TEXT NOT NULL, "id" TEXT NOT NULL, "source" TEXT NOT NULL, "name" TEXT NOT NULL, "singer" TEXT NOT NULL, "meta" TEXT NOT NULL, "order" INTEGER NOT NULL, UNIQUE("source_id","id"));
  CREATE INDEX "index_music_info_other_source" ON "music_info_other_source" ("source_id", "id");
  CREATE TABLE "lyric" ("id" TEXT NOT NULL, "source" TEXT NOT NULL, "type" TEXT NOT NULL, "text" TEXT NOT NULL);
  CREATE TABLE "music_url" ("id" TEXT NOT NULL, "url" TEXT NOT NULL);
  CREATE TABLE "download_list" ("id" TEXT NOT NULL, "isComplate" INTEGER NOT NULL, "status" TEXT NOT NULL, "statusText" TEXT NOT NULL, "progress_downloaded" INTEGER NOT NULL, "progress_total" INTEGER NOT NULL, "url" TEXT, "quality" TEXT NOT NULL, "ext" TEXT NOT NULL, "fileName" TEXT NOT NULL, "filePath" TEXT NOT NULL, "musicInfo" TEXT NOT NULL, "position" INTEGER NOT NULL, PRIMARY KEY("id"));
  CREATE TABLE "dislike_list" ("type" TEXT NOT NULL, "content" TEXT NOT NULL, "meta" TEXT);
  CREATE TABLE "recent_play" ("sequence" INTEGER PRIMARY KEY AUTOINCREMENT, "musicId" TEXT NOT NULL UNIQUE, "playedAt" INTEGER NOT NULL, "musicInfo" TEXT NOT NULL, "downloadId" TEXT);
`
const v5 = `
  CREATE INDEX "idx_music_url_id" ON "music_url" ("id");
  CREATE INDEX "idx_lyric_lookup" ON "lyric" ("id", "source", "type");
  CREATE INDEX "idx_music_list_lookup" ON "my_list_music_info" ("listId", "id");
`
const v6 = `
  CREATE TABLE "music_url_cache" ("musicId" TEXT NOT NULL, "source" TEXT NOT NULL, "quality" TEXT NOT NULL, "providerId" TEXT NOT NULL, "providerRevision" TEXT NOT NULL, "url" TEXT NOT NULL, "resolvedAt" INTEGER NOT NULL, "expiresAt" INTEGER, "lastUsedAt" INTEGER NOT NULL, "requestSeq" INTEGER NOT NULL DEFAULT 0, PRIMARY KEY("musicId", "source", "quality", "providerId", "providerRevision"));
`
const rangeIndex = 'CREATE INDEX "idx_playlist_order_range" ON "my_list_music_info_order" ("listId", "order")'
const schema = db => new Map(db.prepare("SELECT name, sql FROM sqlite_master WHERE sql NOT NULL AND name NOT GLOB 'sqlite_*'").all().map(row => [row.name, row.sql]))
const readLegacy = db => db.prepare(`
  SELECT mInfo."id", mInfo."name", mInfo."singer", mInfo."source", mInfo."interval", mInfo."meta"
  FROM my_list_music_info mInfo
  LEFT JOIN my_list_music_info_order O ON mInfo.id=O.musicInfoId AND O.listId=@listId
  WHERE mInfo.listId=@listId ORDER BY O."order" ASC
`).all({ listId: 'list' })

let dir
let file
const handles = []
test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-library-migration-'))
  file = path.join(dir, 'lx.data.db')
})
test.afterEach(() => {
  close()
  for (const db of handles.splice(0)) if (db.open) db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
const open = (filename = file, options = { fileMustExist: true }) => {
  const db = new Database(filename, options)
  handles.push(db)
  return db
}
const backups = () => fs.readdirSync(dir).filter(name => name.endsWith('.bak'))
const legacy = version => {
  const db = open(file, {})
  db.pragma('journal_mode = WAL')
  db.pragma('wal_autocheckpoint = 0')
  db.exec(v4)
  if (version >= 5) db.exec(v5)
  if (version >= 6) db.exec(v6)
  db.prepare("INSERT INTO db_info (field_name, field_value) VALUES ('version', ?)").run(String(version))
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.exec(`
    INSERT INTO my_list VALUES ('list', '原歌单', NULL, NULL, 0, NULL);
    INSERT INTO my_list_music_info VALUES
      ('a', 'list', 'A', '歌手', 'kw', NULL, '{"songId":"a"}'),
      ('b', 'list', 'B', '歌手', 'kw', NULL, '{"songId":"b"}'),
      ('c', 'list', 'C', '歌手', 'kw', NULL, '{"songId":"c"}');
    INSERT INTO my_list_music_info_order VALUES ('list', 'a', 1), ('list', 'b', 0), ('list', 'c', 2);
  `)
  return db
}

// 和重启应用一样，每次使用新 Worker 加载真实歌单模块，不手工清理模块缓存。
const readInWorker = async() => {
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads')
    const { init, close, getDB } = require('@main/worker/dbService/db')
    const { getPlaylistRevision } = require('@main/worker/dbService/libraryRevision')
    const { PlaylistOrder } = require('@main/worker/dbService/modules/query/playlistOrder')
    const { getListMusics } = require('@main/worker/dbService/modules/list')
    try {
      if (init(workerData) !== true) throw new Error('Expected an existing database')
      const revision = getPlaylistRevision('list')
      const order = new PlaylistOrder(getDB(), 'list', revision)
      const ids = order.read('id', 0, order.total).map(row => row.id)
      parentPort.postMessage({ revision, ids, songs: getListMusics('list') })
    } finally {
      close()
    }
  `, { eval: true, workerData: dir })
  const [[session], [code]] = await Promise.all([once(worker, 'message'), once(worker, 'exit')])
  assert.equal(code, 0)
  assert.deepEqual(session.ids, session.songs.map(row => row.id))
  return session
}

test('新建 v7 只增加带双引号的两列范围索引', () => {
  assert.equal(init(dir), false)
  const db = getDB()
  assert.equal(getDBVersion(db), '7')
  assert.equal(schema(db).get('idx_playlist_order_range'), rangeIndex)
  assert.deepEqual(db.pragma('index_info(idx_playlist_order_range)').map(row => row.name), ['listId', 'order'])
  const expected = open(':memory:', {})
  expected.exec(v4 + v5 + v6 + rangeIndex)
  const normalized = db => new Map([...schema(db)].map(([name, sql]) => [name, sql.replace(/\s/g, '')]))
  assert.deepEqual(normalized(db), normalized(expected))
})

for (const version of [4, 5, 6]) {
  test(`v${version} 含 WAL 的歌单升级后可由旧端增删和重排，再次启动读取最新数据`, async() => {
    const writer = legacy(version)
    const original = schema(writer)
    const before = readLegacy(writer)
    assert.deepEqual(before.map(row => row.id), ['b', 'a', 'c'])
    const mainOnly = path.join(dir, 'main-only.db')
    fs.copyFileSync(file, mainOnly)
    assert.deepEqual(readLegacy(open(mainOnly)), [])
    assert.equal(init(dir), true)
    writer.close()
    const db = getDB()
    assert.equal(getDBVersion(db), '7')
    assert.equal(verifyDB(db), true)
    assert.equal(schema(db).get('idx_playlist_order_range'), rangeIndex)
    assert.deepEqual(readLegacy(db), before)
    const files = backups()
    assert.equal(files.length, 1)
    const backup = open(path.join(dir, files[0]), { readonly: true, fileMustExist: true })
    assert.equal(backup.pragma('quick_check', { simple: true }), 'ok')
    assert.equal(getDBVersion(backup), String(version))
    assert.deepEqual(schema(backup), original)
    assert.deepEqual(readLegacy(backup), before)

    db.exec('UPDATE my_list_music_info_order SET "order" = ("order" - 1) * 1024')
    close()
    const first = await readInWorker()
    assert.deepEqual(first.ids, ['b', 'a', 'c'])
    const old = open()
    const upgraded = schema(old)
    for (const [name, sql] of original) assert.equal(upgraded.get(name), sql)
    assert.deepEqual(readLegacy(old), before)
    old.transaction(() => {
      old.prepare('INSERT INTO "main"."my_list_music_info" ("id", "listId", "name", "singer", "source", "interval", "meta") VALUES (?, ?, ?, ?, ?, ?, ?)').run('d', 'list', 'D', '歌手', 'kw', null, '{"songId":"d"}')
      old.prepare('DELETE FROM "main"."my_list_music_info" WHERE "id"=? AND "listId"=?').run('a', 'list')
      old.prepare('DELETE FROM "main"."my_list_music_info_order" WHERE "listId"=?').run('list')
      const insert = old.prepare('INSERT INTO "main"."my_list_music_info_order" ("listId", "musicInfoId", "order") VALUES (?, ?, ?)')
      for (const [order, id] of ['c', 'd', 'b'].entries()) insert.run('list', id, order)
    })()
    const after = readLegacy(old)
    assert.deepEqual(after.map(row => row.id), ['c', 'd', 'b'])
    old.close()
    const reopened = await readInWorker()
    assert.notEqual(reopened.revision, first.revision)
    assert.deepEqual(reopened.songs, after.map(row => ({ ...row, meta: JSON.parse(row.meta) })))
    assert.deepEqual(backups(), files)
  })
}

test('v6 已有正确的范围索引时幂等升级，不重写旧歌单异常行', () => {
  const old = legacy(6)
  old.exec(rangeIndex)
  old.exec(`
    DELETE FROM my_list_music_info_order WHERE musicInfoId='b';
    INSERT INTO my_list_music_info_order VALUES ('list', 'a', 2), ('list', 'orphan', 2);
    UPDATE my_list_music_info SET meta='{' WHERE id='c';
  `)
  const snapshot = db => ['my_list_music_info', 'my_list_music_info_order'].map(name => db.prepare('SELECT rowid, * FROM ' + name + ' ORDER BY rowid').all())
  const before = snapshot(old)
  old.close()
  assert.equal(init(dir), true)
  migrate(getDB())
  assert.equal(verifyDB(getDB()), true)
  assert.equal(getDBVersion(getDB()), '7')
  assert.deepEqual(snapshot(getDB()), before)
  assert.equal(backups().length, 1)
})

for (const index of [
  'CREATE INDEX "idx_playlist_order_range" ON "my_list_music_info_order" ("listId", "order", "musicInfoId")',
  'CREATE INDEX idx_playlist_order_range ON my_list_music_info_order (listId, "order")',
]) {
  test('同名错误索引阻止升级并回滚新增表和索引 ' + index, () => {
    const old = legacy(4)
    old.exec(index)
    const original = schema(old)
    const before = readLegacy(old)
    old.close()
    assert.throws(() => init(dir), /schema verification failed.+idx_playlist_order_range/)
    assert.equal(getDB().open, false)
    const db = open()
    assert.equal(getDBVersion(db), '4')
    assert.deepEqual(schema(db), original)
    assert.deepEqual(readLegacy(db), before)
  })
}

for (const action of ["ABORT, 'interrupted'", 'IGNORE']) {
  test('v6 写入版本号被阻止时回滚范围索引 ' + action, () => {
    const old = legacy(6)
    old.exec(`CREATE TRIGGER stop_update BEFORE UPDATE ON db_info BEGIN SELECT RAISE(${action}); END`)
    const original = schema(old)
    old.close()
    assert.throws(() => init(dir), /migration/i)
    assert.equal(getDB().open, false)
    const db = open()
    assert.equal(getDBVersion(db), '6')
    assert.deepEqual(schema(db), original)
    assert.equal(backups().length, 1)
  })
}

for (const version of ['8', '10', '0', '6.5', '6x', '']) {
  test(`版本 "${version}" 不受支持时两个入口都拒绝，保留原库且不备份或重建`, () => {
    const old = legacy(6)
    old.pragma('journal_mode = DELETE')
    old.prepare("UPDATE db_info SET field_value=? WHERE field_name='version'").run(version)
    // 模拟新版已删除旧表，普通校验失败会让主进程移走原库。
    old.exec('DROP TABLE music_url')
    old.close()
    const original = fs.readFileSync(file)
    const expected = Number(version) > 7
      ? { name: 'DatabaseVersionTooHighError', message: /Database version too high/ }
      : /Invalid database version/
    const db = open()
    assert.throws(() => migrate(db), expected)
    db.close()
    assert.throws(() => init(dir), expected)
    assert.equal(getDB().open, false)
    assert.deepEqual(backups(), [])
    assert.deepEqual(fs.readFileSync(file), original)
  })
}

test('多条版本记录不能用第一条掩盖高版本', () => {
  const old = legacy(6)
  old.exec("INSERT INTO db_info (field_name, field_value) VALUES ('version', '10')")
  old.close()
  assert.throws(() => init(dir), /Invalid database version/)
  assert.deepEqual(backups(), [])
  const db = open()
  assert.deepEqual(db.prepare("SELECT field_value FROM db_info WHERE field_name='version' ORDER BY id").pluck().all(), ['6', '10'])
  assert.equal(schema(db).has('idx_playlist_order_range'), false)
})

for (const failure of ['完整性检查失败', '版本不符']) {
  test('v6 备份' + failure + '时停止升级并保留原库', t => {
    const old = legacy(6)
    old.pragma('journal_mode = DELETE')
    old.close()
    const original = fs.readFileSync(file)
    const pragma = Database.prototype.pragma
    t.mock.method(Database.prototype, 'pragma', function(source, ...args) {
      if (this.readonly && source === 'quick_check') {
        if (failure === '完整性检查失败') return 'corrupt'
        const backup = open(this.name)
        backup.exec("UPDATE db_info SET field_value='5' WHERE field_name='version'")
        backup.close()
      }
      return pragma.call(this, source, ...args)
    })
    assert.throws(() => init(dir), error => {
      assert.match(error.message, /Database backup failed/)
      assert.equal(error.cause.message, 'Backup verification failed')
      return true
    })
    assert.equal(getDB().open, false)
    assert.deepEqual(fs.readFileSync(file), original)
  })
}

test('WAL 中的高版本经 Comlink 传到主进程，明确提示更新并退出，不移走原库', async t => {
  const old = legacy(6)
  old.exec("UPDATE db_info SET field_value='10' WHERE field_name='version'; DROP TABLE music_url")
  const { expose, wrap } = require('comlink')
  const { port1, port2 } = new MessageChannel()
  t.after(() => {
    port1.close()
    port2.close()
    delete global.lx
    delete global.lxDataPath
  })
  expose({ init }, port1)
  global.lxDataPath = dir
  global.lx = { inited: true, worker: { dbService: wrap(port2) } }
  const stub = (id, exports = {}) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  const quit = t.mock.fn()
  const showErrorBox = t.mock.fn()
  const showMessageBoxSync = t.mock.fn()
  stub('electron', { app: { quit }, dialog: { showErrorBox, showMessageBoxSync } })
  for (const id of [
    '@main/utils/store', '@main/utils', '@common/config', '@common/defaultSetting', '@main/modules/winMain',
    '@main/event', '@common/utils', '@main/worker', '@main/utils/migrate', '@common/utils/electron', '@common/utils/request',
  ]) stub(id)
  const { initAppSetting } = require('@main/app')
  await assert.rejects(initAppSetting(), { name: 'DatabaseVersionTooHighError' })
  assert.equal(quit.mock.callCount(), 1)
  assert.equal(showMessageBoxSync.mock.callCount(), 0)
  assert.equal(showErrorBox.mock.callCount(), 1)
  const [title, message] = showErrorBox.mock.calls[0].arguments
  assert.match(title, /数据库版本过高/)
  assert.match(message, /原数据库已保留.+更新版本/)
  assert.match(message, /newer version/)
  assert.deepEqual(backups(), [])
  assert.equal(getDBVersion(open()), '10')
})
