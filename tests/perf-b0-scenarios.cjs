// 独立数据库 Worker。仅传回统计，夹具、正确性对照和复位均在计时区间外。
const assert = require('node:assert/strict')
const { parentPort, workerData: { tmpDir, full } } = require('node:worker_threads')
const { serialize } = require('node:v8')
const { init, getDB, close } = require('@main/worker/dbService/db')
const { DB_VERSION } = require('@main/worker/dbService/tables')
const { getLibraryRevision } = require('@main/worker/dbService/libraryRevision')
const { queryPlaylist, trimPlaylistIndexes } = require('@main/worker/dbService/modules/playlistQueries')
const lists = require('@main/worker/dbService/modules/list')
const { queryMusicIds, saveSourceListSyncState } = require('@main/worker/dbService/modules/list/dbHelper')
const { indexSearchItem, searchItems } = require('@common/utils/playlistSearch')
const { b0List, b0Track } = require('./library-perf-fixture.cjs')
const { b0Statistics } = require('./library-perf.cjs')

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

async function firstIds(size) {
  const info = b0List(size)
  load(info)
  const expected = ids(info.list)
  const report = {}
  for (const count of [0, 1, 2, 3]) {
    const blocked = info.list.slice(1, 1 + count)
    const query = { type: 'ids', listId: info.id }
    if (count) query.rules = blocked.map(song => song.name).join('\n')
    const timing = group('ids-' + count)
    let v8Bytes
    for (let i = 0; i < samples; i++) {
      trimPlaylistIndexes(null, null)
      const opened = await page(info.id)
      await timing.measure(() => queryPlaylist(query), result => {
        assert.equal(result.revision, opened.revision)
        assert.deepEqual(result.ids, expected)
        assert.deepEqual(result.blockedIds, ids(blocked))
        v8Bytes = serialize(result).byteLength
      })
    }
    report[count ? 'blocked' + count : 'unblocked'] = { ...timing.stats(), rows: expected.length, blockedRows: count, v8Bytes }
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
    const groups = ['cold', 'hot'].map(name => ({ name, total: group('sync-' + name), reads: [], serializations: [] }))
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
          // 两种读法分别保留首份字节。缓存命中与冷读允许字段顺序不同。
          if (!entry.reference) {
            assert.deepEqual(data, expected)
            entry.reference = buffer
          } else assert.ok(buffer.equals(entry.reference), '相同视图的快照发生变化')
          entry.reads.push(readMs)
          entry.serializations.push(serializeMs)
          entry.reusedLists = data.userList.filter(({ list }, j) => list === previous?.userList[j].list).length
          previous = data
        })
      }
    }
    report[includeState ? 'withSourceState' : 'withoutSourceState'] = Object.fromEntries(groups.map(entry => [entry.name, {
      ...entry.total.stats(), read: b0Statistics(entry.reads), serialize: b0Statistics(entry.serializations),
      v8Bytes: entry.reference.byteLength, reusedLists: entry.reusedLists,
    }]))
  }
  return report
}

async function run() {
  assert.equal(init(tmpDir), false)
  const report = { profile: full ? 'full' : 'quick', dbVersion: DB_VERSION, samples, search: {}, ids: {}, writes: {}, sync: {} }
  report.coldStart = await coldStart(sizes.at(-1))
  for (const size of sizes) {
    report.search[size] = { short: await search(size, false), long: await search(size, true) }
    report.writes[size] = { ordinary: await writes(size, 'ordinary'), source: await writes(size, 'source') }
  }
  for (const size of full ? [5000, 10000, 50000] : [5000]) report.ids[size] = await firstIds(size)
  report.legacyMerge = legacyMerge()
  const layouts = full
    ? { '1x50000': [50000], '10x5000': Array(10).fill(5000), '1_large_many_small': [50000, ...Array(5).fill(1000)] }
    : { '1x1000': [1000] }
  for (const [name, layout] of Object.entries(layouts)) report.sync[name] = await sync(layout)
  return report
}

run().finally(close).then(result => parentPort.postMessage(result))
