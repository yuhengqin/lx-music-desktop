// 默认每种布局 4 × 320 条。显式设置 LX_LIBRARY_V8_FULL=1 运行 4 × 25000 条。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { performance } = require('node:perf_hooks')
const test = require('node:test')
const { fixture, legacyWriter } = require('./library-v8-fixture.cjs')

const listSize = process.env.LX_LIBRARY_V8_FULL === '1' ? 25000 : 320
const listIds = Array.from({ length: 4 }, (_, i) => 'playlist-20261226-81b5-45d5-a921-00000000000' + i)
const samples = 20
const windowSize = 64

function seed(db, repeated) {
  const add = legacyWriter(db)
  const list = db.prepare("INSERT INTO my_list VALUES (?, '合成歌单', NULL, NULL, ?, NULL)")
  db.transaction(() => {
    for (const [i, listId] of listIds.entries()) {
      list.run(listId, i)
      for (let j = 0; j < listSize; j++) {
        const index = j < repeated ? j : i * listSize + j
        const id = 'kg_' + index
        const hash = 'hash-' + index
        // 同一 ID 的第四份有时是另一发行，不能按 ID 直接去重。
        const variant = j < repeated && i === 3 && j % 4 === 0
        const quality = { size: null, hash }
        const meta = {
          songId: index,
          hash,
          albumAudioId: String(index),
          albumName: (variant ? '另一发行 ' : 'Album ') + index % 100,
          picUrl: 'mock:cover/' + index,
          qualitys: [{ ...quality, type: '128k' }],
          _qualitys: { '128k': quality },
        }
        add({ listId, id, rank: (j + 1) * 1024, name: '歌曲 Track ' + index, singer: '歌手 ' + index % 31, source: 'kg', interval: null, meta: JSON.stringify(meta) })
      }
    }
  })()
  // 新旧均以压缩、检查点完成后的文件比较，避免把未回写的 WAL 或空闲页算成结构差异。
  db.exec('VACUUM')
  db.pragma('wal_checkpoint(TRUNCATE)')
}

function survey(db) {
  // 字段字节估算不含保留在关联表中的 ID，也不扣除新增散列、提取列、页头和索引。
  return db.prepare(`WITH variants AS (
    SELECT id, count(*) AS copies, length(CAST((name || singer || source || ifnull(interval,'') || meta) AS BLOB)) AS bytes
    FROM my_list_music_info GROUP BY id, name, singer, source, interval, meta
  ), songs AS (
    SELECT id, sum(copies) AS links, count(*) AS versions, sum(bytes*(copies-1)) AS saved FROM variants GROUP BY id
  )
  SELECT sum(links) AS members, sum(links>1) AS sharedIds, sum(links>1 AND versions=1) AS identicalIds,
    sum(links-versions) AS reusable, sum(saved) AS estimatedFieldBytes FROM songs`).get()
}

function bytes(db) {
  const file = fs.statSync(db.name).size
  const pages = db.prepare('SELECT name, pgsize FROM dbstat WHERE aggregate=1').all()
  assert.equal(pages.reduce((sum, p) => sum + p.pgsize, 0), file)
  return { file, sizes: Object.fromEntries(pages.map(row => [row.name, row.pgsize])) }
}

function indexes(db, sizes, withoutRowid) {
  const all = db.pragma('index_list(playlist_tracks)')
  const unique = all.find(row => row.origin === 'u').name
  const pk = all.find(row => row.origin === 'pk').name
  const secondary = [unique, 'idx_playlist_tracks_music', 'idx_playlist_tracks_payload']
  for (const name of secondary) {
    const columns = db.pragma(`index_xinfo(${name})`).map(row => row.name)
    assert.equal(columns.includes('rank'), withoutRowid)
    assert.equal(columns.includes(null), !withoutRowid)
    if (withoutRowid) assert.ok(columns.includes('listId'))
    assert.ok(sizes[name] > 0)
  }
  assert.equal(sizes[pk] == null, withoutRowid)
  return {
    membership: sizes[unique],
    music: sizes.idx_playlist_tracks_music,
    payload: sizes.idx_playlist_tracks_payload,
    secondaryTotal: secondary.reduce((sum, name) => sum + sizes[name], 0),
    rankIndex: withoutRowid ? 0 : sizes[pk],
    hashLookup: sizes.idx_track_payload_lookup,
  }
}

function measure(run, db) {
  for (let i = 0; i < 4; i++) run(i)
  if (db) db.pragma('wal_checkpoint(TRUNCATE)')
  const times = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    run(i)
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  const ms = p => Number(times[Math.ceil(p * samples) - 1].toFixed(4))
  const result = { p50Ms: ms(0.5), p95Ms: ms(0.95) }
  if (db) {
    result.walBytes = fs.statSync(db.name + '-wal').size
    assert.ok(result.walBytes > 32)
  }
  return result
}

function timings(db) {
  const list = listIds[1]
  const start = Math.floor(listSize / 2) * 1024
  const end = start + (windowSize - 1) * 1024
  const page = db.prepare(`SELECT p.musicId, p.rank, t.name, t.singer, t.albumName, t.source, t.interval
    FROM playlist_tracks p JOIN track_payloads t USING(payloadId)
    WHERE p.listId=? AND p.rank>? ORDER BY p.rank LIMIT 100`)
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + page.source).all(list, start)
  assert.ok(plan.some(row => row.detail.includes('listId=? AND rank>?')), JSON.stringify(plan))
  assert.ok(!plan.some(row => row.detail.includes('TEMP B-TREE')))
  assert.equal(page.all(list, start).length, 100)
  const cursor100 = measure(() => page.all(list, start))

  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
  db.pragma('wal_autocheckpoint = 0')
  const read = db.prepare('SELECT * FROM playlist_tracks WHERE listId=? AND rank BETWEEN ? AND ? ORDER BY rank')
  const original = read.all(list, start, end)
  assert.equal(original.length, windowSize)
  // 单独改变位置数值，观察主键变化对二级索引写入量的影响。相邻槽位有足够间隙。
  const shift = db.prepare('UPDATE playlist_tracks SET rank=rank+? WHERE listId=? AND rank BETWEEN ? AND ?')
  assert.equal(shift.run(1, list, start, end + 1).changes, windowSize)
  assert.equal(shift.run(-1, list, start, end + 1).changes, windowSize)
  const shiftRanks = measure(i => shift.run(i % 2 ? -1 : 1, list, start, end + 1), db)
  assert.deepEqual(read.all(list, start, end), original)

  // 真实变更顺序时窗口内的目标位置已被占用，先暂存再重插，避免唯一键的中间冲突。
  const remove = db.prepare('DELETE FROM playlist_tracks WHERE listId=? AND rank BETWEEN ? AND ?')
  const add = db.prepare('INSERT INTO playlist_tracks VALUES (?, ?, ?, ?)')
  const reverse = db.transaction(() => {
    const rows = read.all(list, start, end)
    remove.run(list, start, end)
    for (const [i, row] of rows.entries()) add.run(list, row.musicId, row.payloadId, rows[rows.length - 1 - i].rank)
  })
  reverse()
  assert.deepEqual(read.all(list, start, end), original.slice().reverse().map((row, i) => ({ ...row, rank: original[i].rank })))
  reverse()
  const reorder = measure(reverse, db)
  assert.deepEqual(read.all(list, start, end), original)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  return { cursor100, shiftRanks, reorder }
}

for (const [name, fraction] of [['低重复', 0.05], ['高重复', 0.9]]) {
  for (const withoutRowid of [false, true]) {
    const layout = withoutRowid ? 'WITHOUT ROWID' : 'rowid'
    test(`候选布局对照 ${name} ${layout}`, async t => {
      const f = fixture(t)
      const repeated = Math.floor(listSize * fraction)
      seed(f.original, repeated)
      const copy = await f.backup()
      const stats = survey(copy)
      assert.equal(stats.sharedIds, repeated)
      assert.equal(stats.identicalIds, repeated - Math.ceil(repeated / 4))
      assert.equal(stats.reusable, 2 * repeated + stats.identicalIds)
      assert.ok(stats.estimatedFieldBytes > 0)
      const legacyBytes = bytes(copy).file
      const { db, observedPeakBytes } = await f.migrate(copy, withoutRowid)
      assert.equal(db.prepare('SELECT count(*) FROM track_payloads').pluck().get(), stats.members - stats.reusable)
      const { file, sizes } = bytes(db)
      const indexBytes = indexes(db, sizes, withoutRowid)
      assert.ok(observedPeakBytes >= legacyBytes * 2 + file)
      const metrics = timings(db)
      t.diagnostic(JSON.stringify({
        layout,
        ...stats,
        identicalIdRatio: stats.identicalIds / stats.sharedIds,
        legacyBytes,
        candidateBytes: file,
        netSavedBytes: legacyBytes - file,
        observedPeakBytes,
        indexBytes,
        samples,
        windowSize,
        ...metrics,
      }))
    })
  }
}
