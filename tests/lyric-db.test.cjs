const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Database = require('better-sqlite3')
const { init, getDB } = require('@main/worker/dbService/db')
const tables = require('@main/worker/dbService/tables').default
const { deduplicateLyrics } = require('@main/worker/dbService/modules/lyric/dbHelper')
const {
  rawLyricAdd, rawLyricUpdate, getRawLyric, rawLyricCount,
  editedLyricAdd, editedLyricUpdate, editedLyricUpdateAddAndUpdate, editedLyricRemove,
  getEditedLyric, editedLyricCount, getPlayerLyric,
} = require('@main/worker/dbService/modules/lyric')

function openDB(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-lyric-'))
  t.after(() => {
    if (getDB()?.open) getDB().close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(init(dir), false)
  return dir
}

const extra = { tlyric: '翻译', rlyric: '罗马音', lxlyric: '逐字' }

test('重复保存和更新原始歌词只替换传入的类型，保留空字符串', t => {
  openDB(t)
  rawLyricAdd('a', { lyric: '初稿', ...extra })
  for (const save of [rawLyricAdd, rawLyricUpdate]) {
    for (const lyric of ['第一版', '第二版']) {
      save('a', { lyric })
      assert.deepEqual(getRawLyric('a'), { lyric, ...extra })
      assert.equal(rawLyricCount(), 4)
    }
  }
  rawLyricUpdate('a', { tlyric: '', rlyric: null })
  rawLyricAdd('a', {})
  assert.deepEqual(getRawLyric('a'), { lyric: '第二版', ...extra, tlyric: '' })
  assert.equal(rawLyricCount(), 4)
})

test('已有编辑歌词可新增类型，删除编辑后播放器回退到原始歌词', t => {
  openDB(t)
  const raw = { lyric: '原文', tlyric: '原翻译' }
  rawLyricAdd('a', raw)
  editedLyricAdd('a', { lyric: '初稿' })
  editedLyricAdd('a', { lyric: '编辑' })
  editedLyricUpdateAddAndUpdate('a', extra)
  assert.deepEqual(getPlayerLyric('a'), { lyric: '编辑', ...extra, rawlrcInfo: raw })
  assert.equal(editedLyricCount(), 4)
  editedLyricRemove(['a'])
  assert.equal(editedLyricCount(), 0)
  assert.deepEqual(getPlayerLyric('a'), { ...raw, rawlrcInfo: raw })
  editedLyricUpdate('a', { lyric: '重写' })
  editedLyricUpdate('a', extra)
  assert.deepEqual(getEditedLyric('a'), { lyric: '重写', ...extra })
})

test('第二种歌词插入失败时整组回滚', t => {
  openDB(t)
  const original = { lyric: '原文', tlyric: '原翻译' }
  rawLyricAdd('a', original)
  editedLyricAdd('a', original)
  getDB().exec(`
    CREATE TRIGGER fail_translation BEFORE INSERT ON lyric WHEN NEW.type = 'tlyric'
    BEGIN SELECT RAISE(ABORT, 'translation failed'); END;
  `)
  for (const save of [rawLyricUpdate, editedLyricUpdateAddAndUpdate]) {
    assert.throws(() => save('a', { lyric: '新版', ...extra }), /translation failed/)
  }
  assert.deepEqual(getRawLyric('a'), original)
  assert.deepEqual(getEditedLyric('a'), original)
})

test('历史去重失败可回滚，成功后每个键只保留最大 rowid，重复执行无变化', t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  db.exec(tables.get('lyric'))
  db.exec(`
    INSERT INTO lyric (id, source, type, text) VALUES
      ('a', 'raw', 'lyric', 'old'),
      ('a', 'edited', 'lyric', 'old'),
      ('a', 'raw', 'tlyric', 'translation'),
      ('b', 'raw', 'lyric', 'other'),
      ('a', 'edited', 'lyric', 'new'),
      ('a', 'raw', 'lyric', 'new');
    CREATE TRIGGER fail_cleanup BEFORE DELETE ON lyric WHEN OLD.rowid = 2
    BEGIN SELECT RAISE(FAIL, 'cleanup failed'); END;
  `)
  const rows = db.prepare('SELECT rowid, * FROM lyric ORDER BY rowid')
  const before = rows.all()
  assert.throws(() => deduplicateLyrics(db), /cleanup failed/)
  assert.deepEqual(rows.all(), before)
  db.exec('DROP TRIGGER fail_cleanup')
  assert.equal(deduplicateLyrics(db), 2)
  assert.equal(deduplicateLyrics(db), 0)
  assert.deepEqual(rows.all(), before.slice(2))
})

test('v4 升级及旧客户端再次写入后重开 v5 均去重，清理前读取最新行', t => {
  const dir = openDB(t)
  const db = getDB()
  db.exec(`
    DROP INDEX idx_lyric_lookup;
    DROP INDEX idx_music_url_id;
    DROP INDEX idx_music_list_lookup;
    UPDATE db_info SET field_value = '4' WHERE field_name = 'version';
  `)
  function append(text) {
    getDB().prepare("INSERT INTO lyric (id, source, type, text) VALUES ('a', 'raw', 'lyric', ?)").run(Buffer.from(text).toString('base64'))
  }
  append('旧版')
  append('升级前')
  db.close()
  assert.equal(init(dir), true)
  assert.equal(rawLyricCount(), 1)
  assert.equal(getRawLyric('a').lyric, '升级前')
  append('再次写入')
  assert.equal(rawLyricCount(), 2)
  getDB().pragma('reverse_unordered_selects = ON')
  assert.equal(getPlayerLyric('a').lyric, '再次写入')
  assert.equal(getRawLyric('a').lyric, '再次写入')
  getDB().close()
  assert.equal(init(dir), true)
  assert.equal(rawLyricCount(), 1)
  assert.equal(getPlayerLyric('a').lyric, '再次写入')
})
