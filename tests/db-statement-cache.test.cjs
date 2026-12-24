const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const Database = require('better-sqlite3')
const { init, close, getDB } = require('@main/worker/dbService/db')
const { prepareStatement, clearStatementCache } = require('@main/worker/dbService/statementCache')
const tables = require('@main/worker/dbService/tables').default
const urls = require('@main/worker/dbService/modules/music_url/statements')

const memoryDB = t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  db.exec([...tables.values()].join('\n'))
  return db
}

test('按连接和 SQL 复用语句，清理仅影响指定连接', t => {
  const db = memoryDB(t)
  const other = memoryDB(t)
  const sql = 'SELECT 1'
  const first = prepareStatement(db, sql)
  const second = prepareStatement(db, 'SELECT 2')
  const separate = prepareStatement(other, sql)
  assert.equal(prepareStatement(db, sql), first)
  assert.equal(prepareStatement(db, 'SELECT 2'), second)
  assert.notEqual(first, second)
  assert.notEqual(first, separate)
  clearStatementCache(db)
  assert.notEqual(prepareStatement(db, sql), first)
  assert.notEqual(prepareStatement(db, 'SELECT 2'), second)
  assert.equal(prepareStatement(other, sql), separate)
  db.close()
  assert.throws(() => prepareStatement(db, sql), /not open/)
})

test('交替初始化两个磁盘库，重连后只读写当前库', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-statements-'))
  t.after(() => {
    close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const statements = new Set()
  for (const name of ['a', 'b']) fs.mkdirSync(path.join(root, name))
  for (const name of ['a', 'b', 'a', 'b']) {
    const previous = getDB()
    const existing = init(path.join(root, name))
    if (previous) assert.equal(previous.open, false)
    const query = urls.createQueryStatement()
    assert.equal(statements.has(query), false)
    statements.add(query)
    assert.equal(query, urls.createQueryStatement())
    if (!existing) {
      assert.equal(query.get('track'), undefined)
      urls.createInsertStatement().run({ id: 'track', url: name })
    }
    assert.deepEqual(query.all('track'), [{ url: name }])
  }
})

test('仅提供 getDB 的测试桩支持地址、歌词和歌单语句复用', t => {
  const db = memoryDB(t)
  const dbPath = require.resolve('@main/worker/dbService/db')
  const original = require.cache[dbPath]
  require.cache[dbPath] = { loaded: true, exports: { getDB: () => db } }
  t.after(() => { require.cache[dbPath] = original })
  for (const [name, method, args] of [
    ['music_url', 'createQueryStatement', ['track']],
    ['lyric', 'createLyricQueryStatement', ['track']],
    ['list', 'createListQueryStatement', []],
  ]) {
    const file = require.resolve(`@main/worker/dbService/modules/${name}/statements`)
    const saved = require.cache[file]
    delete require.cache[file]
    t.after(() => {
      if (saved) require.cache[file] = saved
      else delete require.cache[file]
    })
    const create = require(file)[method]
    const statement = create()
    assert.equal(statement, create())
    assert.equal(statement.database, db)
    assert.deepEqual(statement.all(...args), [])
  }
})

test('比较 10,000 次播放地址查询的耗时', t => {
  const db = memoryDB(t)
  db.prepare('INSERT INTO music_url VALUES (?, ?)').run('track', 'url')
  const sql = 'SELECT url FROM music_url WHERE id = ?'
  const measure = (label, create) => {
    const samples = []
    for (let i = 0; i < 100; i++) create().get('track')
    const start = performance.now()
    for (let i = 0; i < 10000; i++) {
      const before = performance.now()
      const row = create().get('track')
      samples.push((performance.now() - before) * 1000)
      assert.equal(row.url, 'url')
    }
    const elapsed = performance.now() - start
    samples.sort((a, b) => a - b)
    t.diagnostic(`${label} 总计 ${elapsed.toFixed(2)} ms，P50 ${samples[4999].toFixed(2)} µs，P95 ${samples[9499].toFixed(2)} µs`)
    return samples[4999]
  }
  const uncached = measure('未缓存', () => db.prepare(sql))
  const cached = measure('缓存', () => prepareStatement(db, sql))
  assert.ok(cached < uncached)
})
