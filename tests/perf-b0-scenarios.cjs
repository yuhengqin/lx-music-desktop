// 独立数据库 Worker。仅传回统计，夹具、正确性对照和复位均在计时区间外。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { Worker, parentPort, workerData: { tmpDir, full, l1, q1, s3, y1, y2, y2Database } } = require('node:worker_threads')
const { serialize, deserialize } = require('node:v8')
const { init, getDB, close } = require('@main/worker/dbService/db')
const { DB_VERSION } = require('@main/worker/dbService/tables')
const revision = require('@main/worker/dbService/libraryRevision')
const { getLibraryRevision } = revision
const { queryPlaylist, trimPlaylistIndexes } = require('@main/worker/dbService/modules/playlistQueries')
const { PlaylistOrder } = require('@main/worker/dbService/modules/query/playlistOrder')
const lists = require('@main/worker/dbService/modules/list')
const dbHelper = require('@main/worker/dbService/modules/list/dbHelper')
const { queryMusicIds, saveSourceListSyncState } = dbHelper
const { indexSearchItem, searchItems } = require('@common/utils/playlistSearch')
const { b0List, b0Track } = require('./library-perf-fixture.cjs')
const { b0Statistics, statistics } = require('./library-perf.cjs')

const samples = full ? 20 : 3
const sizes = full ? [1000, 5000, 10000, 50000] : [1000]
const ids = songs => songs.map(song => song.id)
const load = (...userList) => lists.listDataOverwrite({ defaultList: [], loveList: [], tempList: [], userList })
const page = listId => queryPlaylist({ type: 'page', listId, limit: 100, offset: 0 })

function group(name) {
  const times = []
  return {
    async measure(run, check) {
      try {
        const start = performance.now()
        const value = run()
        const result = value?.then ? await value : value
        const ms = performance.now() - start
        check(result)
        times.push(ms)
      } catch (error) {
        // 写入或对照失败后不能继续复用该库。仅报告失败类别和已完成的样本。
        const reason = error.code === 'ERR_ASSERTION' ? 'assertion' : 'operation'
        const failures = [{ sample: times.length + 1, reason }]
        throw new Error(JSON.stringify({ name, ...b0Statistics(times, failures) }), { cause: error })
      }
    },
    stats: () => b0Statistics(times),
    times,
  }
}

async function coldStart(size) {
  const info = b0List(size)
  load(info)
  const { id, list } = info
  const first = group('init+page')
  for (let i = 0; i < 5; i++) {
    close()
    await first.measure(async() => ({ reopened: init(tmpDir), result: await page(id) }), ({ reopened, result }) => {
      assert.equal(reopened, true)
      assert.equal(result.total, size)
      assert.deepEqual(ids(result.rows), ids(list.slice(0, 100)))
    })
  }
  const stats = first.stats()
  return { size, ...stats, rawMs: first.times, medianMs: [...first.times].sort((a, b) => a - b)[2] }
}

async function search(size, long) {
  const info = b0List(size, 'ordinary', long)
  load(info)
  const { id: listId, list } = info
  const extra = { ...b0Track(800001, long), name: '星辰大海 新增' }
  const items = list.map(({ id, name, singer, meta }, i) => indexSearchItem({ id, name, singer, albumName: meta.albumName ?? '' }, i))
  const first = searchItems(items, 'Artist 1')
  const changed = searchItems(items, '星辰大海')
  const updated = [{ id: extra.id, index: 0 }, ...changed.map(({ id, index }) => ({ id, index: index + 1 }))]
  const query = text => queryPlaylist({ type: 'search', listId, text, offset: 0, limit: 100 })
  const check = (result, matches) => {
    assert.equal(result.total, matches.length)
    assert.deepEqual(result.rows.map(({ id }, i) => ({ id, index: result.indices[i] })), matches.slice(0, 100))
  }
  const cold = group('coldBuild')
  const hit = group('changeWord')
  const edit = group('afterPrepend')
  for (let i = 0; i < samples; i++) {
    // 搜索缓存以连接为键。新连接仅读取首屏，不能沿用上次构建的索引。
    close()
    assert.equal(init(tmpDir), true)
    const opened = await page(listId)
    assert.equal(opened.total, size)
    for (const index of [5, 11]) {
      assert.equal(opened.rows[index].albumName, '')
      assert.equal(opened.rows[index].songId, list[index].meta.songId ?? list[index].meta.filePath)
    }
    await cold.measure(() => queryPlaylist({ type: 'prepareSearch', listId }), result => {
      assert.equal(result.revision, opened.revision)
      assert.equal(result.indexed, size)
    })
    check(await query('Artist 1'), first)
    await hit.measure(() => query('星辰大海'), result => {
      assert.equal(result.revision, opened.revision)
      check(result, changed)
    })
    lists.musicsAdd(listId, [extra], 'top')
    await edit.measure(() => query('星辰大海'), result => {
      assert.notEqual(result.revision, opened.revision)
      check(result, updated)
    })
    lists.musicsRemove(listId, [extra.id])
  }
  return { coldBuild: cold.stats(), changeWord: hit.stats(), afterPrepend: edit.stats() }
}

// 仅在独立 S3 Worker 里计时。匹配从创建查询到排序完成，包含批次间让出的时间。
async function profileSearch(run) {
  const order = require('@main/worker/dbService/modules/query/playlistOrder')
  const blocks = require('@main/worker/dbService/modules/query/searchBlock')
  const search = require('@common/utils/playlistSearch')
  const { SearchBlock } = blocks
  const { read, indexOf } = PlaylistOrder.prototype
  const { readSearchField } = order
  const { createPlaylistSearch } = search
  let trace
  let previous = new WeakSet()
  const timed = (stage, fn) => {
    const start = performance.now()
    const result = fn()
    trace[stage] += performance.now() - start
    return result
  }
  try {
    PlaylistOrder.prototype.read = function(kind, ...args) {
      if (kind !== 'search' && kind !== 'id') return read.call(this, kind, ...args)
      return timed(kind === 'id' ? 'idRead' : 'fieldRead', () => read.call(this, kind, ...args))
    }
    PlaylistOrder.prototype.indexOf = function(id) {
      return timed('idRead', () => indexOf.call(this, id))
    }
    order.readSearchField = (...args) => timed('fieldRead', () => readSearchField(...args))
    blocks.SearchBlock = class extends SearchBlock {
      constructor(rows) {
        const start = performance.now()
        super(rows)
        trace.construct += performance.now() - start
        trace.rebuiltBlocks++
      }

      search(...args) {
        if (previous.has(this)) trace.reusedBlocks++
        trace.blocks.add(this)
        return super.search(...args)
      }
    }
    search.createPlaylistSearch = text => {
      if (!trace) return createPlaylistSearch(text)
      const start = performance.now()
      const query = createPlaylistSearch(text)
      const { results } = query
      query.results = () => {
        const matches = results()
        trace.match = performance.now() - start
        return matches
      }
      return query
    }
    return await run(async request => {
      trace = { fieldRead: 0, idRead: 0, construct: 0, match: 0, rebuiltBlocks: 0, reusedBlocks: 0, blocks: new WeakSet() }
      const start = performance.now()
      const result = await queryPlaylist(request)
      const elapsed = performance.now() - start
      previous = trace.blocks
      const sample = { result, elapsed, trace }
      trace = undefined
      return sample
    })
  } finally {
    PlaylistOrder.prototype.read = read
    PlaylistOrder.prototype.indexOf = indexOf
    order.readSearchField = readSearchField
    blocks.SearchBlock = SearchBlock
    search.createPlaylistSearch = createPlaylistSearch
  }
}

async function searchEdits(size, long, measure) {
  const info = b0List(size, 'ordinary', long)
  load(info)
  const { id: listId, list } = info
  const request = { type: 'search', listId, text: '星辰大海', offset: 0, limit: 100 }
  // musicsUpdate 会同步原地改动列表缓存，保留独立的复位值。
  const original = { ...list[Math.floor(size / 2)] }
  const renamed = { ...original, name: original.name.includes(request.text) ? '改名' : request.text + ' 改名' }
  const cover = { ...renamed, meta: { ...renamed.meta, picUrl: 'cover' } }
  const extra = { ...b0Track(800001, long), name: '星辰大海 新增' }
  const expected = songs => searchItems(songs.map(({ id, name, singer, meta }, i) =>
    indexSearchItem({ id, name, singer, albumName: meta.albumName ?? '' }, i)), request.text)
  const base = expected(list)
  const edited = expected(list.map(song => song.id === original.id ? renamed : song))
  const prepended = expected([extra, ...list])
  const first = list[0]
  const deleted = expected(list.slice(1))
  const appended = expected([...list, extra])
  const update = musicInfo => lists.musicsUpdate([{ id: listId, musicInfo }])
  const cases = [
    ['afterRename', () => update(renamed), edited],
    ['afterPicUrl', () => update(cover), edited],
    [null, () => update(original), base],
    ['afterPrepend', () => lists.musicsAdd(listId, [extra], 'top'), prepended],
    ['undoPrepend', () => lists.musicsRemove(listId, [extra.id]), base],
    ['afterDelete', () => lists.musicsRemove(listId, [first.id]), deleted],
    [null, () => lists.musicsAdd(listId, [first], 'top'), base],
    ['afterAppend', () => lists.musicsAdd(listId, [extra], 'bottom'), appended],
    [null, () => lists.musicsRemove(listId, [extra.id]), base],
  ]
  const results = {}
  // 每次写入前已有同词索引，复位写入也先消化其版本。首轮只预热，不计样本。
  let { result: last } = await measure(request)
  for (let i = 0; i <= samples; i++) {
    for (const [name, write, matches] of cases) {
      write()
      const { result, elapsed, trace } = await measure(request)
      assert.notEqual(result.revision, last.revision)
      last = result
      assert.equal(result.total, matches.length, name ?? 'restore')
      assert.deepEqual(result.rows.map(({ id }, j) => ({ id, index: result.indices[j] })), matches.slice(0, request.limit))
      if (!name || !i) continue
      const { rebuiltBlocks, reusedBlocks } = trace
      const values = results[name] ??= { rebuiltBlocks, reusedBlocks, total: [], fieldRead: [], idRead: [], construct: [], match: [] }
      assert.equal(rebuiltBlocks, values.rebuiltBlocks)
      assert.equal(reusedBlocks, values.reusedBlocks)
      values.total.push(elapsed)
      for (const key of ['fieldRead', 'idRead', 'construct', 'match']) values[key].push(trace[key])
    }
  }
  return Object.fromEntries(Object.entries(results).map(([name, { total, rebuiltBlocks, reusedBlocks, ...stages }]) => [name, {
    ...b0Statistics(total),
    rebuiltBlocks,
    reusedBlocks,
    stages: Object.fromEntries(Object.entries(stages).map(([key, values]) => [key, statistics(values)])),
  }]))
}

// 每个样本观察实际批次和返回负载，不给生产查询增加计数器。
async function measureCandidate(timing, request, expected) {
  const read = PlaylistOrder.prototype.readCandidates
  const batches = []
  let order
  let probe
  PlaylistOrder.prototype.readCandidates = function(...args) {
    order = this
    const rows = read.apply(this, args)
    batches.push(rows.length)
    return rows
  }
  try {
    await timing.measure(() => queryPlaylist(request), result => {
      // 整单刚写入，排序版本与歌单版本一致。在计时外直接核对返回的单曲坐标。
      const { listId } = request
      const id = expected.track.id
      const position = getDB().prepare('SELECT "order", rowid FROM my_list_music_info_order WHERE listId=? AND musicInfoId=?').get(listId, id)
      assert.ok(position)
      assert.deepEqual(result, { ...expected, anchor: { id, listId, orderRevision: expected.revision, ...position } })
      assert.deepEqual(batches, [64])
      assert.equal(order.ids, undefined)
      const returnedIds = (result.ids?.length ?? 0) + (result.blockedIds?.length ?? 0)
      assert.equal(returnedIds, 0)
      probe = { batches: batches.length, batchRows: batches[0], returnedIds, v8Bytes: serialize(result).byteLength }
    })
    return probe
  } finally {
    PlaylistOrder.prototype.readCandidates = read
  }
}

async function firstIds(size) {
  const info = b0List(size)
  load(info)
  const expected = ids(info.list)
  const report = {}
  const candidates = {}
  for (const count of [0, 1, 2, 3]) {
    const blocked = info.list.slice(1, 1 + count)
    const query = { type: 'ids', listId: info.id }
    if (count) query.rules = blocked.map(song => song.name).join('\n')
    const timing = group('ids-' + count)
    const lookup = group('candidate-' + count)
    let v8Bytes
    let probe
    const baseline = async() => {
      trimPlaylistIndexes(null, null)
      const opened = await page(info.id)
      await timing.measure(() => queryPlaylist(query), result => {
        assert.equal(result.revision, opened.revision)
        assert.deepEqual(result.ids, expected)
        assert.deepEqual(result.blockedIds, ids(blocked))
        v8Bytes = serialize(result).byteLength
      })
    }
    const candidate = async() => {
      trimPlaylistIndexes(null, null)
      const { revision } = await page(info.id)
      const index = 1 + count
      probe = await measureCandidate(lookup, {
        type: 'candidate', listId: info.id, revision, anchorId: info.list[0].id, direction: 'next', wrap: false, rules: query.rules,
      }, { type: 'candidate', revision, status: 'found', track: info.list[index], index, total: size })
    }
    // 两种查询各自清缓存、打开首屏，再交替测量首次请求。
    const jobs = count ? [baseline, candidate] : [baseline]
    for (let i = 0; i < samples; i++) {
      for (const run of jobs) await run()
      jobs.reverse()
    }
    const name = count ? 'blocked' + count : 'unblocked'
    const baselineStats = timing.stats()
    report[name] = { ...baselineStats, rows: expected.length, blockedRows: count, v8Bytes }
    if (count) {
      const stats = lookup.stats()
      const reduction = 1 - stats.p50Ms / baselineStats.p50Ms
      candidates[name] = {
        ...stats, ...probe, blockedRows: count, idsP50Ms: baselineStats.p50Ms,
        p50ReductionPercent: +(reduction * 100).toFixed(2), meetsTarget: reduction >= 0.7,
      }
    }
  }
  return { baseline: report, candidates }
}

async function firstQueries(report) {
  report.q1 = { cacheState: 'page-open-first-candidate', targetReductionPercent: 70 }
  for (const size of full ? [5000, 10000, 50000] : [5000]) {
    const { baseline, candidates } = await firstIds(size)
    report.ids[size] = baseline
    report.q1[size] = candidates
  }
  return report
}

function probeChanges(run) {
  const db = getDB()
  const rows = { songs: 0, order: 0, state: 0, directory: 0 }
  db.function('b0_change', key => { rows[key]++ })
  const triggers = []
  for (const [key, table] of Object.entries({
    songs: 'my_list_music_info', order: 'my_list_music_info_order', state: 'my_list_source_sync', directory: 'my_list',
  })) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const name = 'b0_' + key + event
      db.exec(`CREATE TEMP TRIGGER ${name} AFTER ${event} ON ${table} BEGIN SELECT b0_change('${key}'); END`)
      triggers.push(name)
    }
  }
  try {
    run()
    return rows
  } finally {
    for (const name of triggers) db.exec('DROP TRIGGER temp.' + name)
  }
}

async function writes(size, kind) {
  const info = b0List(size, kind)
  load(info)
  const { id, list, sourceSyncState } = info
  const original = ids(list)
  const state = getDB().prepare('SELECT state FROM my_list_source_sync WHERE listId=?').pluck()
  const batch = Array.from({ length: 10 }, (_, i) => b0Track(800000 + i, true))
  const report = {}
  for (const [name, location, input] of [
    ['prepend', 'top', [batch[0]]], ['append', 'bottom', [batch[0]]],
    ['batch10', 'bottom', batch], ['duplicate', 'top', [list[1], b0Track(1, true, true)]],
  ]) {
    const additions = name === 'duplicate' ? [] : ids(input)
    const changed = additions.length > 0
    const expected = location === 'top' ? additions.concat(original) : original.concat(additions)
    const expectedState = sourceSyncState && { ...sourceSyncState, appliedIds: expected, localAddedIds: [...additions].sort() }
    const run = () => {
      const result = lists.musicsAddWithResult(id, input, location)
      return { result, revision: getLibraryRevision() }
    }
    // 逐轮还原来源意图及歌曲数量。移除刚加的歌曲本身也会写入手动删除意图。
    const restore = () => {
      if (changed) {
        lists.musicsRemove(id, additions)
        if (sourceSyncState) saveSourceListSyncState({ listId: id, state: sourceSyncState })
      }
      return getLibraryRevision()
    }
    getLibraryRevision()
    const changedRows = probeChanges(run)
    assert.deepEqual(changedRows, { songs: additions.length, order: additions.length, state: changed && sourceSyncState ? 1 : 0, directory: 0 })
    let before = restore()
    let stateJsonBytes
    const timing = group(kind + '-' + name)
    for (let i = 0; i < samples; i++) {
      await timing.measure(run, ({ result, revision }) => {
        assert.equal(result.changed, changed)
        assert.equal(revision !== before, changed)
        assert.deepEqual(queryMusicIds(id), expected)
        const raw = state.get(id)
        assert.deepEqual(raw && JSON.parse(raw), expectedState)
        stateJsonBytes = raw === undefined ? 0 : Buffer.byteLength(raw)
      })
      before = restore()
    }
    report[name] = { ...timing.stats(), changedRows, stateJsonBytes }
  }
  lists.trimMusicLists(null, null)
  assert.deepEqual(lists.getListMusics(id), list)
  assert.deepEqual(lists.getSourceListSyncState(id), sourceSyncState)
  return report
}

function legacyMerge() {
  const info = b0List(1000, 'legacy')
  load(info)
  const { id: listId, list, source, sourceListId } = info
  assert.equal(lists.isLegacySourceList(listId), true)
  const extra = b0Track(800001)
  const musicInfos = [b0Track(1, true, true), extra, extra]
  lists.updateSourceList({ listId, source, sourceListId, musicInfos, mode: 'merge' }, 'bottom')
  lists.trimMusicLists(null, null)
  assert.equal(lists.isLegacySourceList(listId), false)
  assert.deepEqual(lists.getListMusics(listId), [...list, extra])
  const state = lists.getSourceListSyncState(listId)
  assert.deepEqual(state.remoteIds, [list[1].id, extra.id])
  assert.deepEqual(state.appliedIds, [...ids(list), extra.id])
  assert.equal(state.preserveLocalOrder, true)
  return { before: list.length, after: state.appliedIds.length, remote: state.remoteIds.length }
}

async function sync(layout) {
  const userList = layout.map((size, i) => b0List(size, i === 0 ? 'source' : 'ordinary', true, i))
  load(...userList)
  const report = { listSizes: layout }
  for (const includeState of [true, false]) {
    const expected = { defaultList: [], loveList: [], userList: includeState ? userList : userList.map(({ sourceSyncState, ...info }) => info) }
    const expectedJson = JSON.stringify(expected)
    const groups = ['cold', 'hot'].map(name => ({ name, total: group('sync-' + name), reads: [], serializations: [], encodingChanges: 0 }))
    for (let i = 0; i < samples; i++) {
      lists.trimMusicLists(null, null)
      let previous
      for (const entry of groups) {
        await entry.total.measure(() => {
          const start = performance.now()
          const data = lists.getListDataForSync(includeState)
          const read = performance.now()
          const buffer = serialize(data)
          const end = performance.now()
          return { data, buffer, readMs: read - start, serializeMs: end - read }
        }, ({ data, buffer, readMs, serializeMs }) => {
          // V8 对相同文本可能选用单字节或双字节编码。冷读和热读都必须与同一份协议 JSON 完全一致。
          if (!entry.reference || !buffer.equals(entry.reference)) {
            assert.deepEqual(data, expected)
            assert.ok(JSON.stringify(data) === expectedJson, '相同视图的同步 JSON 字节发生变化')
            if (entry.reference) {
              assert.deepEqual(deserialize(buffer), expected)
              entry.encodingChanges++
            }
            entry.reference = buffer
          }
          entry.reads.push(readMs)
          entry.serializations.push(serializeMs)
          entry.reusedLists = data.userList.filter(({ list }, j) => list === previous?.userList[j].list).length
          previous = data
        })
      }
    }
    report[includeState ? 'withSourceState' : 'withoutSourceState'] = Object.fromEntries(groups.map(entry => [entry.name, {
      ...entry.total.stats(), read: b0Statistics(entry.reads), serialize: b0Statistics(entry.serializations),
      v8Bytes: entry.reference.byteLength, encodingChanges: entry.encodingChanges, reusedLists: entry.reusedLists,
    }]))
  }
  return report
}

function loadSnapshotLayout(count) {
  // 10 张包含默认和收藏。单张大单保留空的内置列表，便于单独改名。
  const size = 50000 / count
  const items = Array.from({ length: count }, (_, i) => b0List(size, i === 2 ? 'source' : 'ordinary', false, i))
  const userList = count === 1 ? items : items.slice(2)
  lists.listDataOverwrite({
    defaultList: count === 1 ? [] : items[0].list,
    loveList: count === 1 ? [] : items[1].list,
    tempList: [],
    userList,
  })
  const { list, ...info } = userList.at(-1)
  return { info, song: list[0], count, size }
}

function verifySnapshot({ revision, fullJson, stats }, budgetBytes) {
  assert.equal(revision, getLibraryRevision())
  assert.ok(stats.cacheBytes <= budgetBytes)
  assert.ok(fullJson === JSON.stringify(lists.getListDataForSync(true)), 'Y1 与 Y0 快照字节不同')
  return stats
}

function probeSnapshot(budgetBytes) {
  lists.trimMusicLists(null, null)
  return verifySnapshot(lists.getVersionedListSnapshot({ budgetBytes, includeJson: true }), budgetBytes)
}

async function snapshotSeries({ info, song, count, size }, budgetBytes, edit, expectedReused) {
  const timer = group('y1-' + count + 'x' + size + '-' + budgetBytes + '-' + edit)
  const heap = []
  let stats
  let reused = 0
  for (let i = 0; i < samples; i++) {
    const before = getLibraryRevision()
    if (edit === 'rename') lists.updateUserLists([{ ...info, name: '改名-' + i }])
    else lists.musicsUpdate([{ id: info.id, musicInfo: { ...song, name: '单曲-' + i } }])
    assert.notEqual(getLibraryRevision(), before)
    // 排除完整歌曲数组的命中。数据修改、Y0 字节对照和内存取样均在计时区间外。
    lists.trimMusicLists(null, null)
    await timer.measure(() => lists.getVersionedListSnapshot({ budgetBytes, includeJson: true }), result => {
      heap.push(process.memoryUsage().heapUsed)
      stats = verifySnapshot(result, budgetBytes)
      const emptyLists = count === 1 ? 2 : 0
      assert.equal(stats.hitLists, expectedReused + emptyLists)
      assert.equal(stats.missLists, count - expectedReused)
      assert.equal(stats.readSongRows, (count - expectedReused) * size)
      reused += stats.hitLists - emptyLists
    })
  }
  const steady = heap.slice(Math.floor(heap.length / 2)).sort((a, b) => a - b)
  return {
    ...timer.stats(), ...stats, budgetBytes, byteIdentical: true,
    reuseRate: reused / (count * samples),
    sampledPeakHeapBytes: Math.max(...heap), latterHalfMedianHeapBytes: steady[Math.floor(steady.length / 2)],
  }
}

async function snapshotScenarios() {
  const small = 8 * 1024 * 1024
  const large = 16 * 1024 * 1024
  const multi = loadSnapshotLayout(10)
  const warm = probeSnapshot(large)
  assert.equal(warm.cachedLists, 10)
  assert.equal(warm.readSongRows, 50000)
  const changeOne = await snapshotSeries(multi, large, 'changeOne', 9)
  const rename = await snapshotSeries(multi, large, 'rename', 10)
  const eviction = probeSnapshot(small)
  assert.ok(eviction.cachedLists > 0 && eviction.cachedLists < 10)
  assert.ok(eviction.readSongRows > 0)
  assert.equal(probeSnapshot(large).cachedLists, 10)
  const previous = getLibraryRevision()
  reopen()
  const reopened = probeSnapshot(large)
  assert.notEqual(getLibraryRevision(), previous)
  assert.equal(reopened.hitLists, 0)
  assert.equal(reopened.readSongRows, 50000)

  const single = {}
  for (const budgetBytes of [small, large]) {
    lists.trimSnapshotCache()
    const layout = loadSnapshotLayout(1)
    const warm = probeSnapshot(budgetBytes)
    assert.equal(warm.cachedLists, budgetBytes === small ? 2 : 3)
    single[budgetBytes / 1024 / 1024 + 'MiB'] = {
      warm,
      rename: await snapshotSeries(layout, budgetBytes, 'rename', budgetBytes === small ? 0 : 1),
      changeOne: await snapshotSeries(layout, budgetBytes, 'changeOne', 0),
    }
  }
  return {
    cacheState: '预热片段，每次计时前清空完整歌曲数组。复用率只计非空歌单，命中数含内置歌单。',
    '10x5000': { warm, changeOne, rename, eviction, reopened },
    '1x50000': single,
  }
}

// B0 的父线程收集结果，这里另开数据库线程，让 ListManage 走真实的 Comlink 传输和文件提交。
function exposeY2Database() {
  const Comlink = require('comlink')
  const nodeEndpoint = require('comlink/dist/umd/node-adapter')
  let layout
  const exposeWorker = api => Comlink.expose({
    ...api,
    setupLayout() {
      assert.equal(init(tmpDir), false)
      layout = loadSnapshotLayout(10)
      lists.trimMusicLists(null, null)
      return api.getVersionedListSnapshot({ includeJson: false, includeLegacy: false }).stats
    },
    changeOne(index) {
      const { info, song } = layout
      const before = getLibraryRevision()
      lists.musicsUpdate([{ id: info.id, musicInfo: { ...song, name: 'Y2-' + index } }])
      const revision = getLibraryRevision()
      assert.notEqual(revision, before)
      return revision
    },
    close,
  }, nodeEndpoint(parentPort))
  require.cache[require.resolve('@main/worker/utils/worker')] = { exports: { exposeWorker }, loaded: true }
  require('@main/worker/dbService')
}

async function compareSnapshots(db) {
  const path = require('node:path')
  require.cache[require.resolve('@main/modules/sync/log')] = { exports: { info() {}, warn() {}, error() {} }, loaded: true }
  const { ListManage } = require('@main/modules/sync/server/modules/list/manage')
  global.lx = { appSetting: { 'sync.server.maxSsnapshotNum': 1 }, worker: {} }
  const warm = await db.setupLayout()
  assert.equal(warm.cachedLists, 10)
  assert.equal(warm.readSongRows, 50000)
  const createCase = (name, methods) => {
    const manager = new ListManage({ userName: name, userDir: path.join(tmpDir, name) })
    const replies = []
    const service = Object.fromEntries(['getLibraryRevision', ...methods].map(method => [method, async(...args) => {
      const value = await db[method](...args)
      replies.push(value)
      return value
    }]))
    const saves = []
    const save = manager.snapshotDataManage.saveSnapshot
    manager.snapshotDataManage.saveSnapshot = async(...args) => {
      const start = performance.now()
      const file = await save(...args)
      saves.push(performance.now() - start)
      return file
    }
    return { manager, service, replies, saves, ready: group(name), bytes: [] }
  }
  const old = createCase('getVersionedListData', ['getVersionedListData'])
  const current = createCase('ensureSnapshot', ['getVersionedListSnapshot', 'getVersionedSourceListOrders'])
  const modern = group('client-full-md5')
  const legacy = group('client-legacy-md5')
  for (let i = 0; i < samples; i++) {
    const revision = await db.changeOne(i)
    for (const entry of i % 2 ? [current, old] : [old, current]) {
      global.lx.worker.dbService = entry.service
      await db.trimMusicLists(null, null)
      await entry.ready.measure(() => entry.manager.ensureSnapshot(), snapshot => {
        assert.equal(snapshot.revision, revision)
        assert.ok(snapshot.fileRevision)
        assert.equal(entry.saves.length, i + 1)
        entry.snapshot = snapshot
        // 在计时结束后统计所有返回值，包含版本和摘要，不含 Comlink 信封。
        entry.bytes.push(entry.replies.reduce((total, value) => total + serialize(value).byteLength, 0))
        entry.fullSongObjects = entry.replies.reduce((total, { data }) => data
          ? total + data.defaultList.length + data.loveList.length + data.userList.reduce((n, list) => n + list.list.length, 0)
          : total, 0)
        assert.equal(entry.fullSongObjects, entry === old ? 50000 : 0)
        if (entry === current) {
          const snapshots = entry.replies.filter(value => value.stats)
          assert.equal(snapshots.length, 1)
          const { fullBytes, fullJson, stats } = snapshots[0]
          assert.ok(fullBytes instanceof Uint8Array)
          assert.equal(fullJson, undefined)
          assert.equal(stats.hitLists, 9)
          assert.equal(stats.missLists, 1)
          assert.equal(stats.readSongRows, 5000)
          entry.fragmentStats = [stats]
        }
        entry.replies.length = 0
      })
    }
    assert.equal(current.snapshot.key, old.snapshot.key)
    assert.equal(current.snapshot.legacyKey, old.snapshot.legacyKey)
    for (const [timer, include, expected] of [[modern, true, old.snapshot.key], [legacy, false, old.snapshot.legacyKey]]) {
      await timer.measure(() => db.getListDataMD5(include), value => {
        assert.equal(value, expected)
        timer.v8Bytes = serialize(value).byteLength
      })
    }
  }

  // 每组只提交一次。用独立读取的两种摘要模拟设备回复，确认时间不含外网和设备计算。
  const devices = {}
  global.lx.worker.dbService = current.service
  for (const count of [1, 2, 8]) {
    const revision = await db.changeOne('devices-' + count)
    const key = await db.getListDataMD5(true)
    const legacyKey = await db.getListDataMD5(false)
    const before = current.saves.length
    current.replies.length = 0
    const start = performance.now()
    const snapshots = await Promise.all(Array.from({ length: count }, () => current.manager.ensureSnapshot()))
    const ready = performance.now()
    await Promise.all(snapshots.map(async(snapshot, i) => {
      assert.equal(snapshot.revision, revision)
      assert.equal(snapshot.key, key)
      assert.equal(snapshot.legacyKey, legacyKey)
      const sourceListSync = i % 2 === 0
      const peer = {
        keyInfo: { clientId: 'device-' + i }, feature: { list: { sourceListSync } },
        remoteQueueList: { list_sync_get_md5: async(include = false) => {
          assert.equal(include, sourceListSync)
          return include ? key : legacyKey
        } },
      }
      assert.equal(await current.manager.confirmDeviceSnapshot(peer, key), true)
    }))
    const confirmed = performance.now()
    const generated = current.replies.filter(value => value.fullBytes instanceof Uint8Array).length
    assert.equal(generated, 1)
    assert.equal(current.saves.length - before, 1)
    devices[count] = {
      modern: Math.ceil(count / 2), legacy: Math.floor(count / 2), generated,
      readyMs: ready - start, confirmationMs: confirmed - ready, totalMs: confirmed - start,
    }
  }
  const describe = entry => ({
    ...entry.ready.stats(), save: b0Statistics(entry.saves.slice(0, samples)),
    v8Bytes: Math.round(entry.bytes.reduce((a, b) => a + b, 0) / samples),
    fullSongObjects: entry.fullSongObjects, fragmentStats: entry.fragmentStats,
  })
  const digest = timer => ({ ...timer.stats(), v8Bytes: timer.v8Bytes, fullSongObjects: 0 })
  return {
    layout: '10x5000', changedLists: 1, warm,
    cacheState: '默认片段预算，预热后每次清空完整歌曲数组。v8Bytes 是每轮返回值序列化字节数均值。',
    getVersionedListData: describe(old), ensureSnapshot: describe(current),
    clientMD5: { withSourceState: digest(modern), withoutSourceState: digest(legacy) },
    devices, confirmationMode: '同版独立摘要模拟设备回复，不含网络与对端计算',
  }
}

async function y2Scenarios() {
  const worker = new Worker(__filename, { workerData: { tmpDir, y2Database: true }, stdout: true })
  worker.stdout.resume()
  const db = require('comlink').wrap(require('comlink/dist/umd/node-adapter')(worker))
  const failed = new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error('Y2 database worker exited: ' + code)))
  })
  try {
    const result = await Promise.race([compareSnapshots(db), failed])
    await Promise.race([db.close(), failed])
    return result
  } finally {
    await worker.terminate()
  }
}

// 只在独立 L1 Worker 的同步写入期间观察真实调用。保留内部事务、SQL 和版本观察器。
function withWriteProfiler(run) {
  const sync = require('@common/utils/listSync')
  const restore = []
  const stages = {}
  let active
  let currentStage
  function observe(target, key, stage, record, enabled) {
    stages[stage] = 0
    const original = target[key]
    target[key] = function(...args) {
      if (!active || (enabled && !enabled.call(this, ...args))) return original.apply(this, args)
      const outer = currentStage
      currentStage = stage
      try {
        const start = performance.now()
        const result = original.apply(this, args)
        active.ms[stage] += performance.now() - start
        record?.(active, result, ...args)
        return result
      } finally {
        currentStage = outer
      }
    }
    restore.push(() => { target[key] = original })
  }
  try {
    observe(dbHelper, 'assertListExists', 'listLookup', trace => { trace.rows.list++ })
    observe(dbHelper, 'hasMusic', 'hasMusic', (trace, found) => {
      trace.memberLookups++
      if (found) trace.rows.memberHits++
    })
    observe(dbHelper, 'ensureMusicOrder', 'ensureMusicOrder', (trace, order, id, checked) => {
      trace.rows.bounds++
      trace.checkedOrders.push(checked)
    })
    observe(dbHelper, 'queryMusicIds', 'queryMusicIds', (trace, ids) => { trace.rows.ids += ids.length })
    observe(dbHelper, 'querySourceListSyncState', 'stateRead', (trace, state) => {
      if (state) trace.rows.state++
    })
    observe(JSON, 'parse', 'parse', null, () => currentStage === 'stateRead')
    observe(sync, 'isSourceListSyncState', 'validate')
    observe(sync, 'accountSourceListEdits', 'accountSourceListEdits', trace => { trace.accountCalls++ })
    observe(dbHelper, 'saveSourceListSyncState', 'stateWrite')
    observe(JSON, 'stringify', 'stringify', (trace, json, state) => {
      trace.state = state
      trace.serialized.push(json)
    }, () => currentStage === 'stateWrite')
    // better-sqlite3 的 transaction 在回调返回后执行缓存的 COMMIT 语句。
    const statements = Object.getPrototypeOf(getDB().prepare('COMMIT'))
    observe(statements, 'run', 'commit', trace => { trace.commits++ }, function() { return this.source === 'COMMIT' })
    // 按单发布通常已在 editMusics 返回前完成，库版本读取只需取回新值。
    observe(revision, 'rememberOrderedPlaylists', 'publish')
    observe(revision, 'getLibraryRevision', 'publish')
    return run(write => {
      const trace = {
        ms: { ...stages },
        // 统计返回给业务层的行数。校验 SQL 内部扫描的索引项不算返回行。
        rows: { list: 0, memberHits: 0, bounds: 0, ids: 0, state: 0 },
        memberLookups: 0,
        accountCalls: 0,
        commits: 0,
        checkedOrders: [],
        serialized: [],
      }
      active = trace
      try {
        const start = performance.now()
        trace.results = write()
        trace.total = performance.now() - start
      } finally {
        active = undefined
      }
      // 读写辅助函数包含 JSON 处理，拆出两项后各阶段互不重叠。
      trace.ms.stateRead -= trace.ms.parse
      trace.ms.stateWrite -= trace.ms.stringify
      return trace
    })
  } finally {
    for (const reset of restore) reset()
  }
}

// V8 单独编码数组与编码对象内的数组可能走不同路径。保留独立实测值，另用
// 同结构对象只保留一段，扣除两段均为空的开销，再按各段用时之和估算占比。
// 均在写入计时外使用末次提交的对象，轮换起点，避免把探测计入真实写入。
function jsonParts(state, raw) {
  const { remoteIds, appliedIds } = state
  const values = [
    remoteIds, appliedIds, { ...state, appliedIds: [] }, { ...state, remoteIds: [] },
    { ...state, remoteIds: [], appliedIds: [] },
  ]
  const times = values.map(() => [])
  const bytes = []
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < values.length; i++) {
      const index = (round + i) % values.length
      const start = performance.now()
      const json = JSON.stringify(values[index])
      times[index].push(performance.now() - start)
      if (round === 0 && index < 2) bytes[index] = Buffer.byteLength(json)
    }
  }
  const ms = times.map(samples => samples.sort((a, b) => a - b)[1])
  const overhead = ms[4]
  const nested = [remoteIds, appliedIds].map((ids, i) => ids.length ? Math.max(0, ms[i + 2] - overhead) : 0)
  const stateJsonBytes = Buffer.byteLength(raw)
  const part = i => ({
    bytes: bytes[i],
    byteShare: bytes[i] / stateJsonBytes,
    standaloneMs: ms[i],
    nestedMs: nested[i],
    estimatedTimeShare: nested[i] / (nested[0] + nested[1] + overhead),
  })
  return { stateJsonBytes, remoteIds: part(0), appliedIds: part(1) }
}

function reopen() {
  lists.trimMusicLists(null, null)
  close()
  assert.equal(init(tmpDir), true)
}

function l1Cases(info, location) {
  const batch = Array.from({ length: 10 }, (_, i) => b0Track(800000 + i, true))
  const cases = [
    { name: 'firstEdit', cold: true, input: [batch[0]], added: [batch[0]] },
    { name: 'reuse', input: [batch[0]], added: [batch[0]] },
  ]
  // 十个输入位置不变。重复组包含批内同 ID 不同发行和原单已有曲，末项仍为新曲。
  for (const duplicates of [false, true]) {
    const input = [...batch]
    if (duplicates) input.splice(7, 2, b0Track(800001, true, true), info.list[1])
    const added = duplicates ? [...batch.slice(0, 7), batch[9]] : batch
    const prefix = duplicates ? 'duplicates' : 'unique'
    cases.push({ name: prefix + '10x1', singles: true, input, added }, { name: prefix + '1x10', input, added })
  }
  return cases.map(scene => {
    const requests = scene.singles ? scene.input.map(song => [song]) : [scene.input]
    const additions = ids(scene.added)
    const changes = scene.singles ? requests.map(([song]) => scene.added.includes(song)) : [true]
    const ordered = location === 'top' && scene.singles ? [...additions].reverse() : additions
    return { ...scene, requests, additions, changes, ordered }
  })
}

function l1Series(info, location, scene, measure) {
  const { id, list, sourceSyncState } = info
  const { cold, requests, additions, changes, ordered } = scene
  const prime = b0Track(900000)
  const original = ids(list)
  const base = cold ? original : [...original, prime.id]
  const expected = location === 'top' ? ordered.concat(base) : base.concat(ordered)
  const state = {
    ...(sourceSyncState ?? {
      source: info.source,
      sourceListId: info.sourceListId,
      updatedAt: 1,
      remoteIds: [],
      localRemovedIds: [],
      preserveLocalOrder: true,
      hasRemoteSnapshot: false,
    }),
    appliedIds: expected,
    localAddedIds: (cold ? [...additions] : [...additions, prime.id]).sort(),
  }
  const prepare = () => {
    reopen()
    getLibraryRevision()
    if (!cold) assert.equal(lists.musicsAddWithResult(id, [prime], 'bottom').changed, true)
    return getLibraryRevision()
  }
  const restore = () => {
    const db = getDB()
    db.transaction(() => {
      dbHelper.removeMusicInfos(id, [...additions, prime.id])
      if (sourceSyncState) saveSourceListSyncState({ listId: id, state: sourceSyncState })
      else db.prepare('DELETE FROM my_list_source_sync WHERE listId=?').run(id)
    })()
  }
  const write = () => requests.map(input => ({
    result: lists.musicsAddWithResult(id, input, location),
    version: revision.getLibraryRevision(),
  }))
  const readState = () => getDB().prepare('SELECT state FROM my_list_source_sync WHERE listId=?').pluck().get(id)
  const verify = () => {
    assert.deepEqual(queryMusicIds(id), expected)
    const raw = readState()
    assert.deepEqual(JSON.parse(raw), state)
    return raw
  }

  // 单独探测业务表和 WAL。清空旧 WAL 并仅在探测连接禁用自动检查点，避免文件复用低估增量。
  prepare()
  const db = getDB()
  db.pragma('wal_autocheckpoint = 0')
  db.pragma('wal_checkpoint(TRUNCATE)')
  const walSize = () => fs.statSync(db.name + '-wal').size
  const startBytes = walSize()
  const changedRows = probeChanges(write)
  const walBytes = walSize() - startBytes
  assert.ok(walBytes > 0)
  assert.deepEqual(changedRows, { songs: additions.length, order: additions.length, state: changes.filter(Boolean).length, directory: 0 })
  reopen()
  verify()
  for (const song of scene.added) {
    const row = getDB().prepare('SELECT meta FROM my_list_music_info WHERE listId=? AND id=?').pluck().get(id, song.id)
    assert.deepEqual(JSON.parse(row), song.meta)
  }
  restore()

  // 最后一首违反非空约束。单加保留此前提交的前缀，批加连同前面已插入的行一并撤销。
  prepare()
  for (const input of requests.slice(0, -1)) lists.musicsAddWithResult(id, input, location)
  const snapshot = () => ({
    order: queryMusicIds(id),
    raw: readState(),
    songs: getDB().prepare('SELECT count(*) FROM my_list_music_info WHERE listId=?').pluck().get(id),
  })
  const before = snapshot()
  const version = getLibraryRevision()
  const playlist = revision.getPlaylistRevision(id)
  const broken = [...requests.at(-1)]
  broken[broken.length - 1] = { ...broken.at(-1), name: null }
  assert.throws(() => lists.musicsAddWithResult(id, broken, location), /NOT NULL/)
  assert.equal(getLibraryRevision(), version)
  assert.equal(revision.getPlaylistRevision(id), playlist)
  assert.deepEqual(snapshot(), before)
  reopen()
  assert.deepEqual(snapshot(), before)
  restore()

  const times = []
  const phases = []
  const parts = []
  let counters
  function sample() {
    let previous = prepare()
    const trace = measure(write)
    for (const [index, { result, version }] of trace.results.entries()) {
      assert.equal(result.changed, changes[index])
      assert.equal(previous !== version, changes[index])
      previous = version
    }
    const raw = verify()
    assert.equal(trace.serialized.at(-1), raw)
    assert.equal(trace.commits, requests.length)
    assert.deepEqual(trace.checkedOrders, changes.filter(Boolean).map(() => !cold))
    assert.equal(trace.serialized.length, changedRows.state)
    const data = {
      queryRows: trace.rows,
      memberLookups: trace.memberLookups,
      commits: trace.commits,
      checkedOrdersHits: trace.checkedOrders.filter(Boolean).length,
      accountCalls: trace.accountCalls,
      serializedBytes: trace.serialized.reduce((sum, json) => sum + Buffer.byteLength(json), 0),
    }
    if (counters) assert.deepEqual(data, counters)
    else counters = data
    times.push(trace.total)
    phases.push(trace.ms)
    parts.push(jsonParts(trace.state, raw))
    restore()
  }
  const estimate = !!sourceSyncState && scene.name === 'reuse'
  return { sample, report: () => writeSummary(times, phases, parts, counters, changedRows, walBytes, estimate) }
}

function writeSummary(times, phases, parts, counters, changedRows, walBytes, estimate) {
  const medianShare = values => +values.sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1].toFixed(4)
  const stages = Object.fromEntries(Object.keys(phases[0]).map(key => [key, statistics(phases.map(ms => ms[key]))]))
  const partStats = key => {
    const { bytes, byteShare } = parts[0][key]
    return {
      bytes,
      byteShare,
      standalone: statistics(parts.map(p => p[key].standaloneMs)),
      nested: statistics(parts.map(p => p[key].nestedMs)),
      estimatedTimeShare: medianShare(parts.map(p => p[key].estimatedTimeShare)),
    }
  }
  const report = {
    ...b0Statistics(times, [], samples * counters.commits),
    stages,
    ...counters,
    changedRows,
    walBytes,
    finalState: { stateJsonBytes: parts[0].stateJsonBytes, remoteIds: partStats('remoteIds'), appliedIds: partStats('appliedIds') },
    verified: { reopen: true, rollback: true },
  }
  // 仅对快照有效且校验已命中的单首写入估算。逐样本相加，再取中位数。
  // 假设缓存命中和增量计算均免费，仍须生成 appliedIds 并向 SQLite 写入完整状态。
  if (estimate) {
    const cost = values => ({ ...statistics(values), shareP50: medianShare(values.map((value, i) => value / times[i])) })
    const readAndAccount = phases.map(ms => ms.queryMusicIds + ms.stateRead + ms.parse + ms.validate + ms.accountSourceListEdits)
    const remoteEncoding = phases.map((ms, i) => ms.stringify * parts[i].remoteIds.estimatedTimeShare)
    report.l2Ceiling = {
      readAndAccount: cost(readAndAccount),
      remoteEncoding: cost(remoteEncoding),
      combined: cost(readAndAccount.map((value, i) => value + remoteEncoding[i])),
    }
  }
  return report
}

function l1Writes(measure) {
  const report = {}
  for (const size of [1000, 5000, 10000, 50000]) {
    report[size] = {}
    for (const kind of ['noRemoteSnapshot', 'withRemoteSnapshot', 'manualOrder']) {
      const info = b0List(size, kind === 'noRemoteSnapshot' ? 'legacy' : 'source')
      if (kind === 'manualOrder') {
        info.list.reverse()
        info.sourceSyncState.appliedIds = ids(info.list)
        info.sourceSyncState.preserveLocalOrder = true
      }
      load(info)
      const result = report[size][kind] = { top: {}, bottom: {} }
      const jobs = Object.keys(result).flatMap(location => l1Cases(info, location).map(scene => ({ location, scene })))
      // 第 0 轮验证并探测，之后交替轮换场景，减少持续负载对某一组的偏差。
      for (let round = 0; round <= samples; round++) {
        for (const job of jobs) {
          const { location, scene } = job
          try {
            if (!round) job.series = l1Series(info, location, scene, measure)
            else job.series.sample()
            if (round === samples) result[location][scene.name] = job.series.report()
          } catch (cause) {
            throw new Error([size, kind, location, scene.name, round ? 'sample-' + round : 'probe'].join('/'), { cause })
          }
        }
        jobs.reverse()
      }
    }
  }
  return report
}

async function run() {
  // 现有 B0 启动器只传递已知开关，Worker 的 process.argv 不含父进程脚本参数。
  if (y2 ?? process.report.getReport().header.commandLine.includes('--y2')) {
    return { profile: full ? 'full' : 'quick', dbVersion: DB_VERSION, samples, y2: await y2Scenarios() }
  }
  assert.equal(init(tmpDir), false)
  const report = { profile: full ? 'full' : 'quick', dbVersion: DB_VERSION, samples, search: {}, ids: {}, writes: {}, sync: {} }
  if (y1) return { profile: report.profile, dbVersion: DB_VERSION, samples, y1: await snapshotScenarios() }
  if (l1) {
    return {
      profile: report.profile,
      dbVersion: DB_VERSION,
      samples,
      cacheState: 'firstEdit 重开连接，reuse 和批量对照先在同一连接追加一首',
      walProbe: '独立探测，写入前截断 WAL，探测期间禁用自动检查点',
      l1: withWriteProfiler(l1Writes),
    }
  }
  if (q1) return firstQueries(report)
  if (s3) {
    return profileSearch(async measure => {
      report.s3 = { cacheState: 'same-text-after-write', targetReductionPercent: 30 }
      for (const size of sizes) {
        report.s3[size] = { short: await searchEdits(size, false, measure), long: await searchEdits(size, true, measure) }
      }
      return report
    })
  }
  report.coldStart = await coldStart(sizes.at(-1))
  for (const size of sizes) {
    report.search[size] = { short: await search(size, false), long: await search(size, true) }
    report.writes[size] = { ordinary: await writes(size, 'ordinary'), source: await writes(size, 'source') }
  }
  await firstQueries(report)
  report.legacyMerge = legacyMerge()
  const layouts = full
    ? { '1x50000': [50000], '10x5000': Array(10).fill(5000), '1_large_many_small': [50000, ...Array(5).fill(1000)] }
    : { '1x1000': [1000] }
  for (const [name, layout] of Object.entries(layouts)) report.sync[name] = await sync(layout)
  return report
}

if (y2Database) exposeY2Database()
else run().finally(close).then(result => parentPort.postMessage(result))
