const assert = require('node:assert/strict')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { Worker } = require('node:worker_threads')
const { serialize } = require('node:v8')
const Comlink = require('comlink')
const nodeEndpoint = require('comlink/dist/umd/node-adapter')
const { fixture, queries, track, seed } = require('./library-perf-fixture.cjs')

const round = n => +n.toFixed(4)
function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const at = p => round(sorted[Math.ceil(p * sorted.length) - 1])
  return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) }
}

function b0Metadata(buildMode, cacheState) {
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim()
  return { commit, platform: process.platform, arch: process.arch, node: process.version, buildMode, seed, cacheState }
}

function b0Statistics(values, failures = [], requestCount = values.length + failures.length) {
  const successCount = values.length
  const samples = successCount + failures.length
  const times = successCount ? statistics(values) : { p50Ms: null, p95Ms: null, maxMs: null }
  return {
    ...times, samples, successCount, failureCount: failures.length,
    successRate: samples ? successCount / samples : null, requestCount, failures,
  }
}

// DB 初始化会写 stdout。只传递结构化结果，错误仍由 Worker 的 error 事件及 stderr 报告。
function databaseWorker(script, workerData) {
  const worker = new Worker(require.resolve(script), { workerData, stdout: true })
  worker.stdout.resume()
  return worker
}

async function benchB0(tmpDir, full) {
  fs.mkdirSync(tmpDir)
  // npm run test:perf -- --b0-only --s3 --full（候选查询用 --q1，来源写入用 --l1，快照片段用 --y1，快速检查用 --quick）。
  const worker = databaseWorker('./perf-b0-scenarios.cjs', {
    tmpDir, full, l1: process.argv.includes('--l1'), q1: process.argv.includes('--q1'), s3: process.argv.includes('--s3'),
    y1: process.argv.includes('--y1'),
  })
  try {
    return await new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error('B0 Worker exited: ' + code)))
    })
  } finally {
    await worker.terminate()
  }
}

function measure(count, operation, check) {
  const times = []
  for (let i = 0; i < count; i++) {
    const start = performance.now()
    const value = operation()
    times.push(performance.now() - start)
    check?.(value)
  }
  return statistics(times)
}

async function transfer(tmpDir, { id, size }, samples, second) {
  const worker = databaseWorker('./library-perf-worker.cjs', { tmpDir, list: { id, size } })
  const remote = Comlink.wrap(nodeEndpoint(worker))
  const failure = new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error('Database Worker exited: ' + code)))
  })
  const result = {}
  try {
    const version = await Promise.race([remote.ready(), failure])
    const cases = {
      full: () => remote.full(),
      sqlFirst100: () => remote.sqlFirst100(),
      sqlOrderedIds: () => remote.sqlOrderedIds(),
    }
    if (version !== '6') {
      const page = { listId: id, offset: 0, limit: 100 }
      cases.page = () => remote.queryPlaylist({ ...page, type: 'page' })
      cases.ids = () => remote.queryPlaylist({ type: 'ids', listId: id })
      // 交替查询，避免仅命中同一关键词的结果集。
      const search = (listId, i) => remote.queryPlaylist({ ...page, listId, type: 'search', text: i % 2 ? '星辰大海' : 'Artist 1' })
      cases.search = i => search(id, i)
      if (second?.size === 10000) cases.search10k = i => search(second.id, i)
    }
    for (const [name, run] of Object.entries(cases)) {
      const rows = ['full', 'ids', 'sqlOrderedIds'].includes(name) ? size : 100
      const start = performance.now()
      const value = await Promise.race([run(-1), failure])
      const firstCallMs = round(performance.now() - start)
      const items = value.rows ?? value.ids ?? value
      assert.equal(items.length, rows)
      for (const i of [0, rows - 1]) {
        const expected = track((name === 'search10k' ? size : 0) + (value.indices?.[i] ?? i))
        assert.equal(items[i].id ?? items[i], expected.id)
      }
      // V8 序列化大小是负载估算，不包含 Comlink 信封和 Electron IPC。
      const bytes = serialize(value).byteLength
      const times = []
      for (let i = 0; i < samples; i++) {
        const start = performance.now()
        const value = await Promise.race([run(i), failure])
        times.push(performance.now() - start)
        assert.equal((value.rows ?? value.ids ?? value).length, rows)
      }
      result[name] = { firstCallMs, ...statistics(times), rows, v8Bytes: bytes }
    }
    await Promise.race([remote.close(), failure])
    return result
  } finally {
    await worker.terminate()
  }
}

function writeBenchmark(db, lists, listId, targetId, expected, moved, samples) {
  // 与已运行分页查询的生产连接一致，计入变更追踪和读取已提交的版本。
  const { getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
  getLibraryRevision()
  const changes = db.prepare('SELECT total_changes()').pluck()
  const results = {}
  let next = 200000
  // 使用独立数组计算预期顺序。数据生成、统计和对照均在计时区间外。
  const operations = {
    prepend: () => {
      const song = track(next++)
      expected.unshift(song)
      return () => lists.musicsAdd(listId, [song], 'top')
    },
    duplicate: () => () => lists.musicsAdd(listId, [expected[0]], 'top'),
    append: () => {
      const song = track(next++)
      expected.push(song)
      return () => lists.musicsAdd(listId, [song], 'bottom')
    },
    dragToMiddle: () => {
      const song = expected.pop()
      const position = Math.floor(expected.length / 2)
      expected.splice(position, 0, song)
      return () => lists.musicsPositionUpdate(listId, position, [song.id])
    },
    moveAcrossLists: () => {
      const song = expected.pop()
      moved.push(song)
      return () => lists.musicsMove(listId, targetId, [song], 'bottom')
    },
    import1000: () => {
      const batch = Array.from({ length: 1000 }, () => track(next++))
      moved.push(...batch)
      return () => lists.musicsAdd(targetId, batch, 'bottom')
    },
  }
  // 单独统计预热操作实际改动的表行，计时前移除所有计数触发器。
  let rows
  db.function('count_change', table => { rows[table]++ })
  const triggers = []
  for (const [label, table] of [['songs', 'my_list_music_info'], ['order', 'my_list_music_info_order']]) {
    for (const event of ['INSERT', 'DELETE', 'UPDATE']) {
      const name = label + '_' + event
      db.exec(`CREATE TEMP TRIGGER ${name} AFTER ${event} ON ${table} BEGIN SELECT count_change('${label}'); END`)
      triggers.push(name)
    }
  }
  for (const [name, prepare] of Object.entries(operations)) {
    rows = { songs: 0, order: 0 }
    const run = prepare()
    run()
    results[name] = { probeChangedRows: rows }
  }
  for (const name of triggers) db.exec('DROP TRIGGER temp.' + name)
  let version = getLibraryRevision()
  for (const [name, prepare] of Object.entries(operations)) {
    const times = []
    const counts = []
    for (let i = 0; i < samples; i++) {
      const run = prepare()
      const before = changes.get()
      const start = performance.now()
      run()
      const committed = getLibraryRevision()
      times.push(performance.now() - start)
      assert.equal(committed === version, name === 'duplicate')
      version = committed
      counts.push(changes.get() - before)
    }
    Object.assign(results[name], statistics(times), {
      changesIncludingTemp: { min: Math.min(...counts), max: Math.max(...counts), total: counts.reduce((a, b) => a + b, 0) },
    })
  }
  return results
}

function verify(actual, expected) {
  assert.equal(actual.length, expected.length)
  for (let i = 0; i < expected.length; i++) assert.deepEqual(actual[i], expected[i], 'Track mismatch at ' + i)
}

async function benchLibrary(tmpDir, full) {
  const { init, getDB, close } = require('@main/worker/dbService/db')
  const lists = require('@main/worker/dbService/modules/list')
  const { queryMusicInfoByListId } = require('@main/worker/dbService/modules/list/dbHelper')
  const { DB_VERSION } = require('@main/worker/dbService/tables')
  const data = fixture(full)
  const samples = full ? 20 : 5
  const primary = data.lists[0]
  const target = data.lists.at(-1)
  const expected = primary.tracks()
  const moved = []
  fs.mkdirSync(tmpDir)
  try {
    const startup = measure(1, () => init(tmpDir), result => assert.equal(result, false))
    const db = getDB()
    const report = {
      profile: full ? 'full' : 'quick',
      seed: data.seed,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      dbVersion: DB_VERSION,
      sqlite: db.prepare('SELECT sqlite_version()').pluck().get(),
      journalMode: db.pragma('journal_mode', { simple: true }),
      synchronous: db.pragma('synchronous', { simple: true }),
      uniqueTracks: data.unique,
      links: data.links,
      lists: data.lists.length,
      primaryTracks: primary.size,
      startup,
    }
    const directory = data.lists.map(({ id }) => ({ id, name: id, source: null, sourceListId: null, locationUpdateTime: null }))
    const inputs = data.lists.map(list => list.tracks())
    report.initialImport = measure(1, () => {
      lists.createUserLists(0, directory)
      data.lists.forEach(({ id }, index) => lists.musicOverwrite(id, inputs[index]))
    })
    inputs.length = 0
    const { read, plans, offset } = queries(db, primary)
    report.plans = { initial: plans() }
    report.sql = {}
    for (const [name, query] of Object.entries(read)) {
      const start = name === 'cursor100' || name === 'offset100' ? offset : 0
      const rows = name === 'full' || name === 'orderedIds' ? primary.size : 100
      const first = query()
      assert.deepEqual(name === 'orderedIds' ? first : first.map(row => row.id), expected.slice(start, start + rows).map(row => row.id))
      report.sql[name] = { ...measure(samples, query, result => assert.equal(result.length, rows)), rows, offset: start }
    }
    // 超预算的大单可能主动跳过完整数组缓存，同时测量可复用的千首小单。
    report.repeatFullRead = {}
    const small = data.lists.find(list => list.size === 1000)
    for (const list of new Set([primary, small])) {
      const readList = () => lists.getListMusics(list.id)
      const initial = readList()
      verify(initial, list === primary ? expected : list.tracks())
      let reusedArrays = 0
      const times = measure(samples, readList, result => {
        assert.equal(result.length, list.size)
        if (result === initial) reusedArrays++
      })
      report.repeatFullRead[list.size] = { ...times, reusedArrays }
    }
    report.workerRoundTrip = await transfer(tmpDir, primary, samples, data.lists[1])
    report.write = writeBenchmark(db, lists, primary.id, target.id, expected, moved, samples)
    verify(lists.getListMusics(primary.id), expected)
    verify(lists.getListMusics(target.id), moved)
    const browse = data.lists.slice(1, -1)
    const durations = []
    for (const list of browse) {
      const start = performance.now()
      const items = lists.getListMusics(list.id)
      durations.push(performance.now() - start)
      assert.equal(items.length, list.size)
    }
    report.browseFullLists = { ...statistics(durations), retainedLists: lists.getMusicListCacheSize() }
    db.exec('PRAGMA optimize')
    report.plans.optimized = plans()
    db.exec('ANALYZE')
    report.plans.analyzed = plans()
    close()
    report.reopen = measure(1, () => init(tmpDir), result => assert.equal(result, true))
    // 直接走 DB 查询，避免进程内旧数组掩盖写入错误。核对每一行及同 ID 不同发行。
    const stored = getDB().prepare('SELECT id FROM my_list ORDER BY position').pluck().all()
    assert.deepEqual(stored, directory.map(item => item.id))
    for (const list of data.lists) {
      const songs = queryMusicInfoByListId(list.id).map(song => ({ ...song, meta: JSON.parse(song.meta) }))
      verify(songs, list === primary ? expected : list === target ? moved : list.tracks())
    }
    assert.equal(getDB().pragma('quick_check', { simple: true }), 'ok')
    report.verifiedLists = data.lists.length
    report.databaseBytes = getDB().pragma('page_count', { simple: true }) * getDB().pragma('page_size', { simple: true })
    report.processPeakRssMiB = round(process.resourceUsage().maxRSS / 1024)
    report.failures = 0
    return report
  } finally {
    close()
  }
}

module.exports = { benchLibrary, statistics, benchB0, b0Statistics, b0Metadata }
