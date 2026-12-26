// 仅在本测试新建的临时目录内演练。原库、完整备份、候选库和回退库各自独立。
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Database = require('better-sqlite3')
const { LIST_IDS } = require('@common/constants')
const { isSourceListSyncState } = require('@common/utils/listSync')
const { default: tables, DB_VERSION } = require('@main/worker/dbService/tables')
const verifyDB = require('@main/worker/dbService/verifyDB').default

const builtins = [LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP]
const legacyTables = ['my_list_music_info', 'my_list_music_info_order']
const schema = `
  CREATE TABLE track_payloads (
    payloadId INTEGER PRIMARY KEY, musicId TEXT NOT NULL, source TEXT NOT NULL,
    name TEXT NOT NULL, singer TEXT NOT NULL, albumName TEXT, interval TEXT,
    meta TEXT NOT NULL, contentHash BLOB NOT NULL
  );
  CREATE INDEX idx_track_payload_lookup ON track_payloads(musicId, contentHash);
  CREATE TABLE playlist_tracks (
    listId TEXT NOT NULL, musicId TEXT NOT NULL, payloadId INTEGER NOT NULL, rank INTEGER NOT NULL,
    PRIMARY KEY (listId, rank), UNIQUE (listId, musicId),
    FOREIGN KEY (payloadId) REFERENCES track_payloads(payloadId)
  )`

const legacyRows = `SELECT m.listId, o."order" AS rank, m.id, m.name, m.singer, m.source, m.interval, m.meta
  FROM my_list_music_info m LEFT JOIN my_list_music_info_order o
  ON m.listId=o.listId AND m.id=o.musicInfoId ORDER BY m.listId, o."order"`
const candidateRows = `SELECT p.listId, p.rank, p.musicId AS id, t.name, t.singer, t.source, t.interval, t.meta
  FROM playlist_tracks p JOIN track_payloads t USING(payloadId) ORDER BY p.listId, p.rank`

function legacyWriter(db) {
  const info = db.prepare('INSERT INTO my_list_music_info VALUES (@id, @listId, @name, @singer, @source, @interval, @meta)')
  const order = db.prepare('INSERT INTO my_list_music_info_order VALUES (@listId, @id, @rank)')
  return row => {
    info.run(row)
    order.run(row)
  }
}

function payloadFields(row) {
  const { id, name, singer, source, interval, meta } = row
  const invalid = () => new Error('歌曲字段或元数据损坏 ' + id)
  if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || typeof singer !== 'string' ||
    typeof source !== 'string' || !source || (interval !== null && typeof interval !== 'string') || typeof meta !== 'string') throw invalid()
  let parsed
  try {
    parsed = JSON.parse(meta)
  } catch {
    throw invalid()
  }
  if (!(Number.isSafeInteger(parsed?.songId) || (typeof parsed?.songId === 'string' && parsed.songId.trim())) ||
    (parsed.albumName != null && typeof parsed.albumName !== 'string')) throw invalid()
  // 直接散列并保存原始 JSON，避免重排键、遗失扩展字段或把 null 和缺失等同。
  const contentHash = createHash('sha256').update(JSON.stringify([id, name, singer, source, interval, meta])).digest()
  return { ...row, albumName: parsed.albumName ?? null, contentHash }
}

function payloadWriter(db) {
  const find = db.prepare(`SELECT payloadId FROM track_payloads WHERE musicId=@id AND contentHash=@contentHash
    AND name=@name AND singer=@singer AND source=@source AND interval IS @interval AND meta=@meta AND albumName IS @albumName`).pluck()
  const insert = db.prepare(`INSERT INTO track_payloads (musicId, source, name, singer, albumName, interval, meta, contentHash)
    VALUES (@id, @source, @name, @singer, @albumName, @interval, @meta, @contentHash)`)
  return row => {
    const fields = payloadFields(row)
    return find.get(fields) ?? insert.run(fields).lastInsertRowid
  }
}

function checkLists(db, table) {
  const reserved = db.prepare('SELECT id FROM my_list WHERE id IN (?, ?, ?) LIMIT 1').get(...builtins)
  assert.ok(!reserved, '用户歌单占用内置 ID ' + reserved?.id)
  const unknown = db.prepare(`SELECT listId FROM ${table} p WHERE listId NOT IN (?, ?, ?)
    AND NOT EXISTS (SELECT 1 FROM my_list WHERE id=p.listId) LIMIT 1`).get(...builtins)
  assert.ok(!unknown, '歌单不存在 ' + unknown?.listId)
  for (const row of db.prepare(`SELECT s.*, m.id FROM my_list_source_sync s LEFT JOIN my_list m
    ON s.listId=m.id AND s.source=m.source AND s.sourceListId=m.sourceListId`).iterate()) {
    assert.ok(row.id && isSourceListSyncState(JSON.parse(row.state), row.source, row.sourceListId), '来源状态不匹配 ' + row.listId)
  }
}

function checkLegacy(db) {
  assert.ok(verifyDB(db), '旧库结构不兼容')
  checkLists(db, 'my_list_music_info')
  const order = 'my_list_music_info_order'
  for (const [message, query] of [
    ['缺失排序', `SELECT * FROM my_list_music_info m WHERE NOT EXISTS
      (SELECT 1 FROM ${order} o WHERE o.listId=m.listId AND o.musicInfoId=m.id)`],
    ['孤立排序', `SELECT * FROM ${order} o WHERE NOT EXISTS
      (SELECT 1 FROM my_list_music_info m WHERE m.listId=o.listId AND m.id=o.musicInfoId)`],
    ['重复关联', `SELECT listId FROM ${order} GROUP BY listId, musicInfoId HAVING count(*)>1`],
    ['位置冲突', `SELECT listId FROM ${order} GROUP BY listId, "order" HAVING count(*)>1`],
    ['无效位置', `SELECT * FROM ${order} WHERE typeof("order")!='integer' OR "order" NOT BETWEEN -9007199254740991 AND 9007199254740991`],
  ]) {
    const bad = db.prepare(query + ' LIMIT 1').get()
    assert.ok(!bad, message + ' ' + bad?.listId)
  }
}

function checkCandidate(db) {
  checkLists(db, 'playlist_tracks')
  assert.equal(db.prepare(`SELECT 1 FROM playlist_tracks p JOIN track_payloads t USING(payloadId)
    WHERE p.musicId!=t.musicId LIMIT 1`).get(), undefined, '成员与数据的歌曲 ID 不符')
  assert.equal(db.prepare(`SELECT 1 FROM track_payloads t WHERE NOT EXISTS
    (SELECT 1 FROM playlist_tracks WHERE payloadId=t.payloadId) LIMIT 1`).get(), undefined, '遗留无引用数据')
  for (const row of db.prepare('SELECT *, musicId AS id FROM track_payloads').iterate()) {
    const { albumName, contentHash } = payloadFields(row)
    assert.equal(row.albumName, albumName)
    assert.deepEqual(row.contentHash, contentHash)
  }
}

function check(db, candidate) {
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }])
  assert.deepEqual(db.prepare("SELECT field_value FROM db_info WHERE field_name='version'").pluck().all(), [candidate ? '8' : DB_VERSION])
  if (candidate) checkCandidate(db)
  else checkLegacy(db)
}

// 按旧库可见顺序逐行精确比较，尤其核对 rank、NULL、未解析的 meta 和空歌单目录。
function compare(a, b, aCandidate, bCandidate) {
  const expected = a.prepare(aCandidate ? candidateRows : legacyRows).iterate()
  try {
    for (const row of b.prepare(bCandidate ? candidateRows : legacyRows).iterate()) {
      assert.deepEqual(row, expected.next().value)
    }
    assert.ok(expected.next().done, '转换后少歌')
  } finally {
    expected.return()
  }
  for (const [name, sql] of tables) {
    if (!sql.includes('CREATE TABLE') || legacyTables.includes(name)) continue
    const where = name === 'db_info' ? "WHERE field_name IS NOT 'version'" : ''
    const query = `SELECT * FROM "${name}" ${where} ORDER BY rowid`
    assert.deepEqual(b.prepare(query).safeIntegers().all(), a.prepare(query).safeIntegers().all(), name)
  }
}

function upgrade(from, to, withoutRowid) {
  to.exec(schema + (withoutRowid ? ' WITHOUT ROWID' : '') + `;
    CREATE INDEX idx_playlist_tracks_music ON playlist_tracks(musicId, listId);
    CREATE INDEX idx_playlist_tracks_payload ON playlist_tracks(payloadId);`)
  checkLists(to, 'my_list_music_info')
  const payload = payloadWriter(to)
  const add = to.prepare('INSERT INTO playlist_tracks VALUES (@listId, @id, @payloadId, @rank)')
  for (const row of from.prepare(legacyRows).iterate()) add.run({ ...row, payloadId: payload(row) })
  to.exec('DROP TABLE my_list_music_info_order; DROP TABLE my_list_music_info')
}

function downgrade(from, to) {
  for (const sql of tables.values()) {
    if (legacyTables.some(name => sql.includes('"' + name + '"'))) to.exec(sql)
  }
  const add = legacyWriter(to)
  for (const row of from.prepare(candidateRows).iterate()) add(row)
  to.exec('DROP TABLE playlist_tracks; DROP TABLE track_payloads')
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-library-v8-'))
  const handles = []
  t.after(() => {
    for (const db of handles) if (db.open) db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const open = (file, options = { fileMustExist: true }) => {
    const db = new Database(file, options)
    handles.push(db)
    db.pragma('foreign_keys = ON')
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
    return db
  }
  const original = open(path.join(dir, 'original.db'), {})
  original.pragma('journal_mode = WAL')
  original.pragma('wal_autocheckpoint = 0')
  original.exec([...tables.values()].join('\n'))
  original.prepare("INSERT INTO db_info(field_name, field_value) VALUES ('version', ?)").run(DB_VERSION)
  original.pragma('wal_checkpoint(TRUNCATE)')
  const size = () => fs.readdirSync(dir).reduce((bytes, name) => bytes + fs.statSync(path.join(dir, name)).size, 0)
  const backup = async() => {
    const source = open(original.name, { readonly: true, fileMustExist: true })
    check(source, false)
    const { bavail, bsize } = fs.statfsSync(dir)
    // 预留备份、工作副本、建表与压缩空间，实际写入失败仍须终止。
    const bytes = source.pragma('page_count', { simple: true }) * source.pragma('page_size', { simple: true })
    if (bavail * bsize < bytes * 5) throw new Error('演练空间不足')
    const file = path.join(dir, 'backup.db')
    assert.ok(!fs.existsSync(file))
    await source.backup(file)
    const copy = open(file, { readonly: true, fileMustExist: true })
    check(copy, false)
    compare(source, copy, false, false)
    source.close()
    return copy
  }
  const convert = async(from, restore, withoutRowid) => {
    check(from, restore)
    const file = path.join(dir, restore ? 'restored.db' : 'candidate.db')
    const stage = file + '.partial'
    assert.ok(!fs.existsSync(file) && !fs.existsSync(stage))
    await from.backup(stage)
    const work = open(stage)
    work.pragma('wal_autocheckpoint = 0')
    work.transaction(() => {
      if (restore) downgrade(from, work)
      else upgrade(from, work, withoutRowid)
      work.prepare("UPDATE db_info SET field_value=? WHERE field_name='version'").run(restore ? DB_VERSION : '8')
      check(work, !restore)
      compare(from, work, restore, !restore)
    })()
    // 仅统计临时目录各阶段可观测的峰值，不含 SQLite 内部临时文件。
    const beforeVacuum = size()
    work.exec('VACUUM')
    const observedPeakBytes = Math.max(beforeVacuum, size())
    work.close()
    const verified = open(stage, { readonly: true, fileMustExist: true })
    check(verified, !restore)
    compare(from, verified, restore, !restore)
    verified.close()
    fs.renameSync(stage, file)
    return { db: open(file), observedPeakBytes }
  }
  return {
    dir,
    original,
    backup,
    migrate: (copy, withoutRowid = false) => convert(copy, false, withoutRowid),
    restore: candidate => convert(candidate, true),
  }
}

module.exports = { fixture, legacyWriter, payloadWriter, candidateRows, checkCandidate, builtins }
