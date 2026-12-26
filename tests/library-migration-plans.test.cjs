const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { init, close, getDB } = require('@main/worker/dbService/db')
const migrate = require('@main/worker/dbService/migrate').default
const { PlaylistOrder } = require('@main/worker/dbService/modules/query/playlistOrder')

// 固定 v4–v6 未指定 INDEXED BY 的查询，防止新版强制选索引掩盖旧端的退化。
const legacySQL = `
  SELECT mInfo."id", mInfo."name", mInfo."singer", mInfo."source", mInfo."interval", mInfo."meta"
  FROM my_list_music_info mInfo
  LEFT JOIN my_list_music_info_order O ON mInfo.id=O.musicInfoId AND O.listId=@listId
  WHERE mInfo.listId=@listId ORDER BY O."order" ASC
`
const lists = [
  { listId: 'large', size: 50000, offset: 49800, limit: 100 },
  { listId: 'small49', size: 16, offset: 11, limit: 5 },
]

// 直接取业务入口生成的首屏和续页语句。后续用同一 SQL 隔离测量 SQLite 查询及返回行的开销。
const pageStatements = (t, db) => {
  const order = new PlaylistOrder(db, 'large', 'test')
  const prepare = t.mock.method(db, 'prepare')
  order.read('track', 0, 100)
  const first = prepare.mock.calls.at(-1).result
  order.read('track', 49800, 100, order.next(49800))
  const next = prepare.mock.calls.at(-1).result
  prepare.mock.restore()
  return { first, next }
}

const measure = (t, label, statement, args) => {
  const plan = getDB().prepare('EXPLAIN QUERY PLAN ' + statement.source).all(...args).map(row => row.detail).join(' | ')
  // 在执行 5 万行 LEFT JOIN 之前拦住只按 listId 查找排序行的平方级退化。
  if (statement.source === legacySQL) {
    assert.match(plan, /index_my_list_music_info_order \(listId=\? AND musicInfoId=\?\) LEFT-JOIN/)
  } else {
    assert.match(plan, args.length === 2
      ? /idx_playlist_order_range \(listId=\?\)/
      : /idx_playlist_order_range \(listId=\? AND order>\?\)/)
    assert.match(plan, /SEARCH m USING .*\((id=\? AND listId=\?|listId=\? AND id=\?)\)/)
    assert.doesNotMatch(plan, /TEMP B-TREE/)
  }

  const rows = statement.all(...args)
  const samples = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    const result = statement.all(...args)
    samples.push(performance.now() - start)
    assert.equal(result.length, rows.length)
  }
  samples.sort((a, b) => a - b)
  t.diagnostic(`${label} ×20 P50 ${samples[9].toFixed(3)} ms P95 ${samples[18].toFixed(3)} ms · ${plan}`)
  return rows
}

const readLegacy = (t, phase, { listId, size }) => {
  const rows = measure(t, phase + ' ' + listId + ' 旧端整单', getDB().prepare(legacySQL), [{ listId }])
  assert.equal(rows.length, size)
  for (const [index, row] of rows.entries()) {
    assert.equal(row.id, 't_' + (size - index - 1))
    assert.equal(row.name, listId + '/' + row.id)
  }
  return rows
}

test('5 万首与 100 张小歌单共存时，统计前后旧端按双键关联，新端按范围索引读首屏和深页', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-library-plans-'))
  t.after(() => {
    close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(init(dir), false)
  const db = getDB()
  // 同一批数据先测 v6，再迁移到 v7。每张小歌单与大歌单共用相同 ID，曲名不同。
  db.exec(`
    DROP INDEX idx_playlist_order_range;
    UPDATE db_info SET field_value='6' WHERE field_name='version';
    WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<51599),
      tracks AS (
        SELECT CASE WHEN i<50000 THEN 'large' ELSE 'small' || ((i-50000)/16) END AS listId,
               't_' || CASE WHEN i<50000 THEN i ELSE (i-50000)%16 END AS id FROM seq
      )
    INSERT INTO my_list_music_info SELECT id, listId, listId || '/' || id, '歌手', 'kw', NULL, '{}' FROM tracks;
    INSERT INTO my_list_music_info_order SELECT listId, id, -CAST(substr(id, 3) AS INTEGER) FROM my_list_music_info;
  `)
  assert.equal(db.prepare('SELECT COUNT(DISTINCT listId) FROM my_list_music_info').pluck().get(), 101)
  for (const list of lists) readLegacy(t, 'v6', list)

  migrate(db)
  const { first, next } = pageStatements(t, db)
  for (const phase of ['统计前', 'PRAGMA optimize', 'ANALYZE']) {
    if (phase === '统计前') {
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_stat1'").get(), undefined)
    } else {
      db.exec(phase)
      assert.ok(db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx='idx_playlist_order_range'").get())
    }
    for (const list of lists) {
      const { listId, offset, limit } = list
      const expected = readLegacy(t, phase, list)
      const order = new PlaylistOrder(db, listId, 'test')
      const anchor = order.next(offset)
      for (const [start, statement, args] of [
        [0, first, [listId, limit]],
        [offset, next, [listId, anchor.order, anchor.rowid, limit]],
      ]) {
        const page = measure(t, `${phase} ${listId} 第 ${start + 1} 首起`, statement, args)
        assert.deepEqual(page, order.read('track', start, limit, start ? anchor : undefined))
        assert.deepEqual(page.map(({ order, rowid, ...track }, i) => {
          assert.equal(order, start + i - list.size + 1)
          assert.ok(Number.isSafeInteger(rowid))
          return track
        }), expected.slice(start, start + limit))
      }
    }
  }
})
