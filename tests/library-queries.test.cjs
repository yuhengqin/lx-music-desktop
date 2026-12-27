const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: nextTurn } = require('node:timers/promises')
const Database = require('better-sqlite3')
const tables = require('@main/worker/dbService/tables').default
const { searchListMusic } = require('@renderer/worker/main/list')
const { indexSearchItem, searchItems } = require('@common/utils/playlistSearch')
const dislike = require('@renderer/store/dislikeList/action')

let db
let trace
require.cache[require.resolve('@main/worker/dbService/db')] = { loaded: true, exports: { getDB: () => db } }
const { queryPlaylist, cancelPlaylistPrepare, trimPlaylistIndexes } = require('@main/worker/dbService/modules/playlistQueries')
const { PlaylistOrder } = require('@main/worker/dbService/modules/query/playlistOrder')
const { createMusicInfoQueryStatement } = require('@main/worker/dbService/modules/list/statements')
const { getLibraryRevision, getPlaylistRevision, getLibraryChanges, getPlaylistChanges, getTrackChanges } = require('@main/worker/dbService/libraryRevision')

const open = () => {
  db = new Database(':memory:', { verbose: sql => trace?.push(sql) })
  for (const sql of tables.values()) db.exec(sql)
  db.exec("INSERT INTO my_list (id, name, position) VALUES ('list', '合成测试', 0)")
}

test.beforeEach(open)
test.afterEach(() => {
  trace = undefined
  db.close()
})

const song = (id, name = id, singer = '歌手', albumName = '专辑') => ({
  id,
  name,
  singer,
  interval: null,
  source: 'kw',
  meta: { songId: id, albumName, albumId: 42, qualitys: [], _qualitys: {}, picUrl: 'cover' },
})
function insert(listId, tracks, orders) {
  const info = db.prepare('INSERT INTO my_list_music_info VALUES (@id,@listId,@name,@singer,@source,@interval,@meta)')
  const order = db.prepare('INSERT INTO my_list_music_info_order VALUES (?,?,?)')
  db.transaction(() => {
    for (const [i, track] of tracks.entries()) {
      info.run({ ...track, listId, meta: JSON.stringify(track.meta) })
      if (orders?.[i] !== null) order.run(listId, track.id, orders?.[i] ?? i)
    }
  })()
}
const ids = rows => rows.map(row => row.id)
const full = () => createMusicInfoQueryStatement().all({ listId: 'list' })
const query = (type, params) => queryPlaylist({ listId: 'list', type, ...params })
const page = (offset, limit, cursor, revision) => query('page', { offset, limit, cursor, revision })
const search = (text, offset = 0, limit = 100) => query('search', { text, offset, limit })
const sample = size => Array.from({ length: size }, (_, i) => song('track-' + i))
const candidate = (anchorId, params) => query('candidate', { anchorId, direction: 'next', wrap: false, ...params })

// 只替换模块加载时的外部依赖，保留实际的 IPC 入口、播放顺序计算和数据库查询。
const loadWith = (id, stubs) => {
  const saved = new Map([id, ...Object.keys(stubs)].map(name => {
    const key = require.resolve(name)
    return [key, require.cache[key]]
  }))
  try {
    for (const [name, exports] of Object.entries(stubs)) require.cache[require.resolve(name)] = { loaded: true, exports }
    delete require.cache[require.resolve(id)]
    return require(id)
  } finally {
    for (const [key, entry] of saved) {
      if (entry) require.cache[key] = entry
      else delete require.cache[key]
    }
  }
}

test('区分内置空歌单、已删除歌单、无效查询与越界空页', async() => {
  for (const listId of ['default', 'love', 'temp', 'list']) {
    const { revision, total } = await query('summary', { listId })
    assert.equal(total, 0)
    assert.ok(revision)
    assert.deepEqual(await query('ids', { listId }), { type: 'ids', revision, ids: [], blockedIds: [] })
  }
  const empty = await page(20, 1)
  assert.equal(empty.offset, 20)
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.next, undefined)
  for (const value of [
    null, {}, { type: 'unknown' }, { type: 'summary', listId: '' }, { type: 'ids', rules: 1 },
    { type: 'track', id: '' }, { type: 'index', id: 1 }, { type: 'tracks', ids: [] },
    { type: 'tracks', ids: Array(1) }, { type: 'tracks', ids: Array(501).fill('a') },
    { type: 'page', offset: -1, limit: 10 }, { type: 'page', offset: 1.1, limit: 1 },
    { type: 'page', offset: 0, limit: 0 }, { type: 'page', offset: 0, limit: 501 },
    { type: 'search', offset: 0, limit: 1, text: null }, { type: 'summary', revision: '' },
    { type: 'page', cursor: null, offset: 1, limit: 1 }, { type: 'page', offset: Infinity, limit: 10 },
  ]) await assert.rejects(queryPlaylist(value && { listId: 'list', ...value }), /PLAYLIST_INVALID_QUERY/)
  db.exec("DELETE FROM my_list WHERE id='list'")
  await assert.rejects(query('summary'), /PLAYLIST_NOT_FOUND/)
  await assert.rejects(query('tracks', { ids: ['a'] }), /PLAYLIST_NOT_FOUND/)
})

test('同 ID 的完整歌曲按歌单隔离，批量返回保持顺序、重复和缺失，摘要只含展示与身份字段', async() => {
  const kw = song('a')
  const wy = { ...song('wy'), source: 'wy' }
  const kg = { ...song('kg'), source: 'kg', meta: { songId: 7, albumAudioId: 'audio', hash: 'h', toggleMusicInfo: wy } }
  const mg = { ...song('mg'), source: 'mg', meta: { songId: 9, copyrightId: 'copyright' } }
  const local = { ...song('local'), source: 'local', meta: { songId: '/local', filePath: '/local', ext: 'flac' } }
  insert('list', [kw, kg, mg, local], [1, 0, -2, 42])
  insert('love', [song('a', '另一首')])
  const result = await page(0, 500)
  assert.equal(result.total, 4)
  assert.deepEqual(ids(result.rows), ['mg', 'kg', 'a', 'local'])
  assert.equal(result.rows[0].copyrightId, 'copyright')
  assert.equal(result.rows[1].albumAudioId, 'audio')
  assert.equal(result.rows[1].songId, 7)
  assert.deepEqual(result.rows[1].toggleMusicInfo, wy)
  assert.deepEqual(result.rows[2], {
    id: 'a', name: 'a', singer: '歌手', interval: null, source: 'kw', albumId: 42, albumName: '专辑', songId: 'a',
  })
  assert.equal(result.rows[3].albumName, '')
  assert.ok(!('filePath' in result.rows[3]))
  assert.deepEqual(await query('track', { id: 'a' }), {
    type: 'track', revision: result.revision, track: kw, index: 2, total: 4,
    anchor: { id: 'a', listId: 'list', order: 1, rowid: 1, orderRevision: result.revision },
  })
  assert.equal((await query('track', { listId: 'love', id: 'a' })).track.name, '另一首')
  assert.deepEqual((await query('tracks', { ids: ['local', 'none', 'kg', 'local'] })).tracks, [local, null, kg, local])
  assert.deepEqual(await query('track', { id: 'none' }), { type: 'track', revision: result.revision, track: null, index: -1, total: 4 })
  assert.equal((await query('index', { id: 'none' })).index, -1)
})

test('首屏保留负位置，复合游标跨同序号，按 ID 和随机范围定位与完整读取一致', async() => {
  insert('list', [song('z'), song('a'), song('b'), song('c'), song('d')], [0, 0, 0, -1024, 1])
  const expected = ids(full())
  assert.deepEqual(expected, ['c', 'z', 'a', 'b', 'd'])
  const first = await page(0, 2)
  assert.equal(first.next.offset, 2)
  assert.equal(first.next.order, 0)
  assert.equal(first.next.listId, 'list')
  assert.equal(first.next.revision, first.revision)
  const second = await page(2, 1, first.next)
  const last = await page(3, 3, second.next)
  assert.equal(last.next, undefined)
  assert.deepEqual(ids([...first.rows, ...second.rows, ...last.rows]), expected)
  assert.deepEqual(ids((await page(4, 1)).rows), ['d'])
  for (const changed of [{ listId: 'love' }, { offset: 3 }, { rowid: 1.1 }, { order: -1 }, { rowid: first.next.rowid + 1 }]) {
    await assert.rejects(page(2, 1, { ...first.next, ...changed }), /PLAYLIST_INVALID/)
  }
  for (const withIds of [false, true]) {
    if (withIds) {
      const result = await query('ids')
      assert.deepEqual(result.ids, expected)
      result.ids.reverse()
      assert.deepEqual((await query('ids')).ids, expected)
    }
    for (const [index, id] of expected.entries()) {
      assert.equal((await query('index', { id })).index, index)
      assert.equal((await query('track', { id })).index, index)
    }
  }
})

test('旧本地歌曲用文件路径恢复身份，不改写原始元数据', async() => {
  const local = { ...song('old-local', '旧本地歌'), source: 'local', meta: { filePath: '/旧文件.mp3' } }
  insert('list', [local])
  assert.equal((await page(0, 1)).rows[0].songId, local.meta.filePath)
  assert.equal((await search('旧本地')).rows[0].songId, local.meta.filePath)
  assert.equal((await query('track', { id: local.id })).track.meta.songId, local.meta.filePath)
  assert.deepEqual(JSON.parse(full()[0].meta), local.meta)
})

test('同版本只校验一次，倾斜歌单在统计前后按两列索引翻页，深跳转只定位排序键', async() => {
  insert('list', sample(3000))
  for (let i = 0; i < 30; i++) insert('small' + i, [song('x')])
  for (const analyze of [false, true]) {
    if (analyze) db.exec("PRAGMA optimize; ANALYZE; UPDATE my_list_music_info SET name='分析后' WHERE listId='list' AND id='track-0'")
    trace = []
    const first = await page(0, 100)
    const second = await page(100, 100, first.next)
    const far = await page(2850, 100)
    assert.equal(first.rows[0].id, 'track-0')
    assert.equal(second.rows[0].id, 'track-100')
    assert.equal(far.rows.at(-1).id, 'track-2949')
    const reads = trace
    trace = undefined
    assert.equal(reads.filter(sql => sql.includes('EXCEPT')).length, 1)
    const pages = reads.filter(sql => sql.includes('CROSS JOIN'))
    assert.equal(pages.length, 3)
    assert.doesNotMatch(pages[0], /rowid\) >/)
    assert.match(pages[1], /\(o\."order", o\.rowid\) >/)
    assert.equal(reads.filter(sql => sql.includes('OFFSET')).length, 1)
    assert.doesNotMatch(reads.find(sql => sql.includes('OFFSET')), /meta/)
    for (const [i, sql] of pages.entries()) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(item => item.detail).join('\n')
      assert.match(plan, /idx_playlist_order_range/)
      if (i) assert.match(plan, /order>\?/)
      assert.doesNotMatch(plan, /TEMP B-TREE|SCAN m\b/)
    }
  }
})

test('缺行和重复或孤立排序相互抵消时仍走兼容读取，旧顺序去重，不改原表', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  insert('list', sample(5), [3, 1, null, 4, null])
  db.exec('INSERT INTO my_list_music_info_order VALUES (\'list\',\'track-0\',2),(\'list\',\'orphan\',0)')
  const expected = [...new Set(ids(full()))]
  const raw = () => db.prepare('SELECT rowid, * FROM my_list_music_info_order ORDER BY rowid').all()
  const before = raw()
  assert.deepEqual(expected, ['track-2', 'track-4', 'track-1', 'track-0', 'track-3'])
  const first = await page(0, 1)
  assert.equal(first.next, undefined)
  const second = await page(1, 2)
  const last = await page(3, 2, second.next)
  assert.deepEqual(ids([...first.rows, ...second.rows, ...last.rows]), expected)
  assert.deepEqual((await query('ids')).ids, expected)
  assert.deepEqual(ids((await search('track')).rows), expected)
  assert.equal((await query('track', { id: 'track-4' })).index, 1)
  assert.equal((await query('index', { id: 'orphan' })).index, -1)
  assert.equal(warning.mock.callCount(), 1)
  assert.deepEqual(raw(), before)
})

test('无效位置和超出安全整数的排序、rowid 不生成有损游标', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  insert('list', sample(3))
  for (const value of ['x', 2.5, 9007199254740993n]) {
    db.prepare('UPDATE my_list_music_info_order SET "order"=? WHERE musicInfoId=?').run(value, 'track-0')
    assert.deepEqual((await query('ids')).ids, ids(full()))
  }
  db.exec('UPDATE my_list_music_info_order SET "order"=0, rowid=9007199254740993 WHERE musicInfoId=\'track-0\'')
  assert.equal((await page(0, 1)).next, undefined)
  assert.equal(warning.mock.callCount(), 4)
})

test('换版后拒绝旧游标和旧请求，回滚和其他歌单的写入不影响此版本，重开后不复用旧索引', async() => {
  insert('list', [song('old'), song('b')])
  const first = await page(0, 1)
  const oldLibrary = getLibraryRevision()
  await query('ids')
  await search('old')
  db.exec("BEGIN; DELETE FROM my_list_music_info WHERE listId='list'; ROLLBACK")
  insert('love', [song('x')])
  assert.equal((await query('summary')).revision, first.revision)
  db.exec('UPDATE my_list_music_info_order SET "order"=-1 WHERE musicInfoId=\'b\'')
  await assert.rejects(page(1, 1, first.next), /PLAYLIST_STALE/)
  await assert.rejects(query('tracks', { ids: ['old'], revision: first.revision }), /PLAYLIST_STALE/)
  const revised = await query('ids')
  assert.deepEqual(revised.ids, ['b', 'old'])
  assert.deepEqual((await search('old')).indices, [1])
  db.close()
  open()
  insert('list', [song('new')])
  await assert.rejects(page(1, 1, first.next), /PLAYLIST_STALE/)
  await assert.rejects(query('summary', { revision: revised.revision }), /PLAYLIST_STALE/)
  const reopened = getPlaylistRevision('list')
  db.exec("UPDATE my_list_music_info SET name='new title' WHERE id='new'")
  const after = getPlaylistRevision('list')
  assert.deepEqual(getTrackChanges('list', reopened, after), { updated: 'new' })
  assert.equal(getLibraryChanges(oldLibrary, getLibraryRevision()), undefined)
  assert.equal(getPlaylistChanges('list', first.revision, after), undefined)
  assert.equal(getTrackChanges('list', first.revision, after), undefined)
  assert.equal(getTrackChanges('list', reopened, revised.revision), undefined)
  assert.deepEqual((await query('ids')).ids, ['new'])
  assert.equal((await search('old')).total, 0)
})

test('非目标歌曲的损坏 meta 不妨碍首屏、定位或屏蔽，读取目标时明确报错', async() => {
  insert('list', [song('good'), song('bad')])
  db.exec("UPDATE my_list_music_info SET meta='{' WHERE id='bad'")
  assert.deepEqual(ids((await page(0, 1)).rows), ['good'])
  assert.equal((await query('index', { id: 'bad' })).index, 1)
  assert.deepEqual((await query('ids', { rules: 'bad' })).blockedIds, ['bad'])
  assert.equal((await query('track', { id: 'good' })).index, 0)
  for (const action of [
    () => query('tracks', { ids: ['good', 'bad'] }), () => query('track', { id: 'bad' }),
    () => search('bad'), () => page(1, 1),
  ]) await assert.rejects(action(), /PLAYLIST_INVALID_META: bad/)
  for (const meta of [{}, { songId: 2, albumName: [] }, { songId: false }]) {
    db.prepare("UPDATE my_list_music_info SET meta=? WHERE id='bad'").run(JSON.stringify(meta))
    await assert.rejects(search('good'), /PLAYLIST_INVALID_META: bad/)
    await assert.rejects(page(1, 1), /PLAYLIST_INVALID_META: bad/)
  }
  db.exec('UPDATE my_list_music_info SET meta=\'{"songId":1}\' WHERE id=\'bad\'')
  assert.deepEqual(ids((await search('bad')).rows), ['bad'])
})

test('屏蔽结果与渲染端的歌名、歌手、组合和转义规则一致，按规则与歌曲版本失效', async() => {
  const tracks = [song('1', ' A@B '), song('2', 'A', ' B '), song('3', 'C', 's'), song('4', 'no', 'no')]
  insert('list', tracks)
  for (const rules of ['a#b\na@b\n@S', ' @ \n A ', '@no', '', undefined]) {
    dislike.overwirteDislikeInfo(rules ?? '')
    const expected = ids(tracks.filter(dislike.hasDislike))
    assert.deepEqual((await query('ids', { rules })).blockedIds, expected)
  }
  const rules = 'no'
  const original = await query('ids', { rules })
  original.blockedIds.length = 0
  trace = []
  assert.deepEqual((await query('ids', { rules })).blockedIds, ['4'])
  assert.ok(!trace.some(sql => sql.includes('my_list_music_info')))
  db.exec("UPDATE my_list_music_info SET name='new' WHERE id='4'")
  assert.deepEqual((await query('ids', { rules })).blockedIds, [])
})

test('候选只走一次 list_query，主进程和 Worker 都拒绝非法参数，渲染端拒绝不一致的响应', async t => {
  const { PLAYER_EVENT_NAME } = require('@common/ipcNames')
  const handlers = new Map()
  loadWith('@main/modules/commonRenderers/list/rendererEvent', {
    '@common/mainIpc': { mainHandle: (id, listener) => handlers.set(id, listener) },
  }).default()
  const invoke = t.mock.fn((id, params) => handlers.get(id)({ params: structuredClone(params) }))
  const renderer = loadWith('@renderer/store/list/playlistQuery', { '@common/rendererIpc': { rendererInvoke: invoke } })
  const service = t.mock.fn(queryPlaylist)
  const previous = global.lx
  global.lx = { worker: { dbService: { queryPlaylist: service } } }
  t.after(() => { global.lx = previous })
  const request = { type: 'candidate', listId: 'list', anchorId: 'a', direction: 'next', wrap: false, rules: 'b' }
  const handle = handlers.get(PLAYER_EVENT_NAME.list_query)
  for (const params of [
    null, {}, ...[
      { type: 'other' }, { listId: '' }, { listId: 1 }, { listId: undefined }, { revision: null }, { revision: '' },
      { anchorId: undefined }, { anchorId: '' }, { anchorId: 0 }, { anchorId: 'a\0b' }, { direction: 'previous' },
      { direction: undefined }, { direction: 1 }, { wrap: undefined }, { wrap: 0 }, { wrap: 'false' }, { rules: null }, { rules: [] },
    ].map(fields => ({ ...request, ...fields })),
  ]) {
    await assert.rejects(handle({ params }), /PLAYLIST_INVALID_QUERY/)
    await assert.rejects(queryPlaylist(params), /PLAYLIST_INVALID_QUERY/)
  }
  assert.equal(service.mock.callCount(), 0)
  insert('list', [song('a'), song('b'), song('c')])
  const revision = getPlaylistRevision('list')
  const response = { type: 'candidate', revision, status: 'found', track: song('c'), index: 2, total: 3 }
  assert.deepEqual(await renderer.queryPlaylist({ ...request, revision }), response)
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments), [[PLAYER_EVENT_NAME.list_query, { ...request, revision }]])
  assert.equal(service.mock.callCount(), 1)
  for (const invalid of [{ status: 'unknown', track: null, index: -1 }, { track: null }, { index: 3 }, { status: 'end' }]) {
    service.mock.mockImplementationOnce(async() => ({ ...response, ...invalid }))
    await assert.rejects(renderer.queryPlaylist(request), /Invalid playlist response/)
  }
})

test('空单、单曲、被删除的锚点与旧版本分别返回明确状态或错误', async() => {
  const empty = (status, total) => ({ type: 'candidate', revision: getPlaylistRevision('list'), status, track: null, index: -1, total })
  assert.deepEqual(await candidate('a'), empty('all_blocked', 0))
  insert('list', [song('a')])
  const revision = getPlaylistRevision('list')
  for (const direction of ['next', 'prev']) {
    assert.deepEqual(await candidate('a', { direction }), empty('end', 1))
    assert.deepEqual(await candidate('a', { direction, wrap: true, rules: '无命中' }),
      { type: 'candidate', revision, status: 'found', track: song('a'), index: 0, total: 1 })
    for (const wrap of [false, true]) {
      assert.deepEqual(await candidate('a', { direction, wrap, rules: 'a' }), empty('all_blocked', 1))
    }
  }
  db.exec("DELETE FROM my_list_music_info WHERE id='a'; DELETE FROM my_list_music_info_order WHERE musicInfoId='a'")
  insert('list', [song('b')])
  await assert.rejects(candidate('a', { revision }), /PLAYLIST_STALE/)
  assert.deepEqual(await candidate('a', { wrap: true, rules: 'b' }), empty('anchor_missing', 1))
  db.exec("DELETE FROM my_list WHERE id='list'")
  await assert.rejects(candidate('b'), /PLAYLIST_NOT_FOUND/)
})

test('逐个锚点和屏蔽组合对照完整顺序与 ordinaryCandidate，冷查与已缓存的整单结果一致', async() => {
  const sequence = {}
  const { resetQueue, ordinaryCandidate } = loadWith('@renderer/core/player/playQueue', {
    '@renderer/core/dislikeList': dislike,
    '@renderer/store/player/action': {},
    '@renderer/store/player/state': { playInfo: { playerListId: 'list' }, playMusicInfo: {}, tempPlayList: [] },
    '@renderer/store/player/sequence': { sequence, resetSequence() {} },
    '@renderer/store/setting': { appSetting: { 'player.togglePlayMethod': 'list' } },
    '@renderer/utils/index': {},
  })
  insert('list', [song('z', ' A@B '), song('a', 'A', ' B '), song('b', 'C', ' s '), song('c', 'D')], [0, 0, 0, -1])
  const tracks = full().map(row => ({ ...row, meta: JSON.parse(row.meta) }))
  const revision = getPlaylistRevision('list')
  const filters = ['a#b', 'a@b', '@S', 'd']
  for (let mask = 0; mask < 1 << filters.length; mask++) {
    const rules = filters.filter((_, i) => mask & (1 << i)).join('\n') || '无命中'
    const normalized = dislike.overwirteDislikeInfo(rules)
    const blocked = new Set(ids(tracks.filter(dislike.hasDislike)))
    const available = tracks.filter(track => !blocked.has(track.id))
    trimPlaylistIndexes(null, null)
    for (const cached of [false, true]) {
      if (cached) assert.deepEqual((await query('ids', { rules })).blockedIds, [...blocked])
      for (const [index, anchor] of tracks.entries()) {
        sequence.value = { rules: normalized, ids: ids(tracks), positions: new Map(tracks.map((row, i) => [row.id, i])), blocked }
        resetQueue(anchor, { index })
        for (const direction of ['next', 'prev']) {
          const next = direction === 'next'
          const adjacent = next ? available.find(item => tracks.indexOf(item) > index) : available.findLast(item => tracks.indexOf(item) < index)
          for (const wrap of [false, true]) {
            const track = adjacent ?? (wrap && available.length ? available.at(next ? 0 : -1) : null)
            const status = track ? 'found' : available.length ? 'end' : 'all_blocked'
            if (next || wrap) {
              // ordinaryCandidate 的上一首固定回绕，只有按顺序自动播放下一首才不回绕。
              const ordinary = ordinaryCandidate(next, !wrap)
              assert.equal(ordinary.id, track?.id)
              assert.equal(!!ordinary.stop, status === 'all_blocked')
              assert.equal(!!ordinary.end, next && !adjacent && available.length > 0)
            }
            assert.deepEqual(await candidate(anchor.id, { direction, wrap, rules, revision }), {
              type: 'candidate', revision, status, track, index: tracks.indexOf(track), total: tracks.length,
            }, JSON.stringify({ mask, cached, anchor: anchor.id, direction, wrap }))
          }
        }
      }
    }
  }
})

test('同序号时双向跨批按 rowid 续读，只为命中的歌曲读完整字段', async() => {
  const tracks = sample(201)
  tracks[20].singer = tracks[178].singer = '其他'
  insert('list', tracks, tracks.map(() => 42))
  db.exec('ANALYZE')
  for (const [direction, index] of [['next', 178], ['prev', 20]]) {
    trace = []
    const result = await candidate('track-100', { direction, rules: '@歌手' })
    assert.deepEqual(result.track, tracks[index])
    assert.equal(result.index, index)
    const batches = trace.filter(sql => sql.includes('CROSS JOIN'))
    assert.equal(batches.length, 2)
    for (const sql of batches) {
      assert.doesNotMatch(sql, /meta|interval|source/)
      if (direction === 'prev') {
        assert.match(sql, /\(o\."order", o\.rowid\) </)
        assert.match(sql, /ORDER BY o\."order" DESC, o\.rowid DESC/)
      } else assert.match(sql, /\(o\."order", o\.rowid\) >/)
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(item => item.detail).join('\n')
      assert.match(plan, /idx_playlist_order_range/)
      assert.doesNotMatch(plan, /TEMP B-TREE|SCAN m\b/)
    }
    assert.equal(trace.filter(sql => sql.includes('m.meta')).length, 1)
  }
})

test('不回绕且目标方向无候选时，仅锚点也被屏蔽才检查另一侧，找到即停', async() => {
  const tracks = sample(1200)
  tracks[0].singer = tracks[1198].singer = '其他'
  insert('list', tracks)
  for (const [rules, limits, status] of [
    ['@歌手', [1], 'end'], ['@歌手\ntrack-1198', [1, 256], 'end'], ['@歌手\n@其他', [1, 256, 512, 430], 'all_blocked'],
  ]) {
    trace = []
    const result = await candidate('track-1198', { rules })
    assert.equal(result.status, status)
    assert.deepEqual(trace.filter(sql => sql.includes('CROSS JOIN')).map(sql => Number(sql.match(/LIMIT (\d+)/)[1])), limits)
    assert.ok(!trace.some(sql => sql.includes('m.meta')))
  }
})

test('连续屏蔽 9999 首时分批放大后回退，复用同规则整单缓存，换规则和换版重新判断', async t => {
  const tracks = sample(10000)
  tracks[0].singer = '其他'
  insert('list', tracks)
  const batches = t.mock.method(PlaylistOrder.prototype, 'readCandidates')
  const read = t.mock.method(PlaylistOrder.prototype, 'read')
  const rules = '@歌手'
  const result = await candidate('track-0', { wrap: true, rules })
  assert.deepEqual(result.track, tracks[0])
  assert.equal(result.index, 0)
  assert.deepEqual(batches.mock.calls.map(call => call.arguments[2]), [64, 256, 512, 512, 512, 512])
  assert.equal(read.mock.callCount(), Math.ceil(tracks.length / 512))
  assert.ok(read.mock.calls.every(call => call.arguments[0] === 'dislike'))
  trace = []
  assert.equal((await candidate('track-0', { rules })).status, 'end')
  assert.deepEqual(await candidate('track-9999', { rules, direction: 'prev' }), result)
  assert.equal((await query('ids', { rules })).blockedIds.length, 9999)
  assert.ok(!trace.some(sql => sql.includes('CROSS JOIN')))
  assert.equal(batches.mock.callCount(), 6)
  assert.equal(read.mock.callCount(), Math.ceil(tracks.length / 512))
  assert.equal((await candidate('track-0', { rules: '无命中' })).index, 1)
  db.exec("UPDATE my_list_music_info SET singer='其他' WHERE id='track-1'")
  assert.equal((await candidate('track-0', { rules })).index, 1)
})

test('缺失排序的旧库走完整顺序，锚点没有排序行也能定位', async t => {
  t.mock.method(console, 'warn', () => {})
  const batches = t.mock.method(PlaylistOrder.prototype, 'readCandidates')
  insert('list', [song('a'), song('b'), song('c'), song('d')], [1, null, 1, 0])
  assert.deepEqual(ids(full()), ['b', 'd', 'a', 'c'])
  const result = await candidate('b', { rules: 'd' })
  assert.deepEqual(result.track, song('a'))
  assert.equal(result.index, 2)
  assert.equal((await candidate('b', { direction: 'prev', wrap: true, rules: 'd' })).index, 3)
  assert.equal((await candidate('a', { rules: '@歌手' })).status, 'all_blocked')
  assert.equal(batches.mock.callCount(), 0)
})

test('按需扫描和密集回退都允许批次间提交，换版后拒绝旧结果', async t => {
  insert('list', sample(4000))
  const batches = t.mock.method(PlaylistOrder.prototype, 'readCandidates')
  const read = t.mock.method(PlaylistOrder.prototype, 'read')
  const request = { rules: '@歌手', direction: 'prev' }
  const pending = candidate('track-3999', request)
  await nextTurn()
  assert.equal(batches.mock.callCount(), 2)
  db.exec("UPDATE my_list_music_info SET singer='其他' WHERE id='track-3998'")
  await assert.rejects(pending, /PLAYLIST_STALE/)
  assert.equal((await candidate('track-3999', request)).index, 3998)
  const fallback = candidate('track-0', { rules: '@歌手' })
  for (let i = 0; i < 10 && !read.mock.callCount(); i++) await nextTurn()
  assert.equal(read.mock.callCount(), 1)
  db.exec("UPDATE my_list_music_info SET singer='其他' WHERE id='track-1'")
  await assert.rejects(fallback, /PLAYLIST_STALE/)
  assert.equal((await candidate('track-0', { rules: '@歌手' })).index, 1)
})

test('只解析最终候选的 meta，损坏数据和数据库查询失败都向上抛错', async() => {
  insert('list', [song('a'), song('bad'), song('c')])
  for (const raw of ['{', '{}', '{"songId":false}']) {
    db.prepare("UPDATE my_list_music_info SET meta=? WHERE id='bad'").run(raw)
    assert.deepEqual((await candidate('a', { rules: 'bad' })).track, song('c'))
    await assert.rejects(candidate('a'), /PLAYLIST_INVALID_META: bad/)
    await query('ids', { rules: 'c' })
    await assert.rejects(candidate('a', { rules: 'c' }), /PLAYLIST_INVALID_META: bad/)
    await assert.rejects(candidate('bad', { rules: 'a\nc', wrap: true }), /PLAYLIST_INVALID_META: bad/)
  }
  db.exec('DROP TABLE my_list_music_info')
  await assert.rejects(candidate('a', { rules: 'c' }), /no such table/)
})

test('搜索保留四级匹配顺序、原位置和范围，拼接文本相同但字段边界变化时重建', async() => {
  const tracks = [
    song('album', '歌曲', '', 'ABC'), song('cross', 'a', 'b', 'c'),
    song('singer', '歌曲', 'abc', 'abc'), song('live', 'Abc', 'abc', '现场'),
    song('fuzzy', 'A.b.c'), song('studio', 'Abc', '', '录音室'), song('symbol', 'a.+[b]'),
  ]
  insert('list', tracks)
  for (const text of ['abc', '.+[', '未命中', '']) {
    const expected = searchListMusic(tracks, text)
    const result = await search(text, 1, 3)
    assert.equal(result.total, expected.length)
    assert.deepEqual(ids(result.rows), ids(expected.slice(1, 4)))
    assert.deepEqual(result.indices, expected.slice(1, 4).map(item => tracks.indexOf(item)))
  }
  db.exec("UPDATE my_list_music_info SET name='ab', singer='' WHERE id='cross'")
  assert.equal((await search('ab')).rows[0].id, 'cross')
  db.exec('UPDATE my_list_music_info SET meta=\'{"songId":"cross","albumName":"new"}\' WHERE id=\'cross\'')
  assert.deepEqual((await search('new')).indices, [1])
})

const verifySearchAndBlocked = async() => {
  const tracks = full().map(row => ({ ...row, meta: JSON.parse(row.meta) }))
  const matches = searchListMusic(tracks, 'skip')
  const result = await search('skip')
  assert.deepEqual(ids(result.rows), ids(matches))
  assert.deepEqual(result.indices, matches.map(row => tracks.indexOf(row)))
  const sequence = await query('ids', { rules: 'skip' })
  assert.deepEqual(sequence.ids, ids(tracks))
  assert.deepEqual(sequence.blockedIds, ids(tracks.filter(row => row.name === 'skip')))
}

test('最终歌曲数相同时区分单曲改写、同 ID 删后重加、重排加改写、来源状态加目录改名', async() => {
  insert('list', [song('a'), song('b')])
  db.exec("UPDATE my_list SET source='kw', sourceListId='42' WHERE id='list'")
  await verifySearchAndBlocked()
  const check = async(sql, expected, singleTrackId = null) => {
    const library = getLibraryRevision()
    const first = await page(0, 1)
    db.transaction(() => db.exec(sql))()
    const after = getPlaylistRevision('list')
    const current = getLibraryRevision()
    assert.notEqual(current, library)
    assert.notEqual(after, first.revision)
    const changes = getPlaylistChanges('list', first.revision, after)
    assert.deepEqual(getLibraryChanges(library, current).get('list'), changes)
    for (const key of ['directory', 'sourceState', 'membershipOrOrder', 'trackFields']) {
      assert.equal(changes[key], expected.includes(key), key)
    }
    assert.equal(changes.singleTrackId, singleTrackId)
    assert.deepEqual(getTrackChanges('list', first.revision, after), singleTrackId ? { updated: singleTrackId } : undefined)
    assert.equal((await query('summary')).total, 2)
    await assert.rejects(page(1, 1, first.next), /PLAYLIST_STALE/)
    await verifySearchAndBlocked()
  }
  await check("UPDATE my_list_music_info SET name='skip' WHERE id='a'", ['trackFields'], 'a')
  await check(`
    DELETE FROM my_list_music_info WHERE id='a';
    INSERT INTO my_list_music_info VALUES ('a','list','new','s','kw',NULL,'{"songId":"a"}');
  `, ['membershipOrOrder'])
  await check(`
    UPDATE my_list_music_info SET name='skip' WHERE id='b';
    UPDATE my_list_music_info_order SET "order"=-1 WHERE musicInfoId='b';
  `, ['membershipOrOrder', 'trackFields'])
  await check(`
    INSERT INTO my_list_source_sync VALUES ('list','kw','42','{}');
    UPDATE my_list SET name='新歌单' WHERE id='list';
  `, ['sourceState', 'directory'])
  await check(`
    UPDATE my_list SET sourceListId='43' WHERE id='list';
    UPDATE my_list_music_info SET name='skip' WHERE id='a';
  `, ['sourceState', 'trackFields'])
  await check(`
    UPDATE my_list SET name='再改名', source='wy' WHERE id='list';
    UPDATE my_list_music_info_order SET "order"=1 WHERE musicInfoId='b';
    UPDATE my_list_music_info SET name='changed' WHERE id='b';
  `, ['directory', 'sourceState', 'membershipOrOrder', 'trackFields'])
})

test('连续提交即使同 ID 也不能推断单曲改写，多曲、跳版与换 ID 均重新核对', async() => {
  insert('list', [song('a'), song('b')])
  await verifySearchAndBlocked()
  const before = getPlaylistRevision('list')
  const rename = db.prepare("UPDATE my_list_music_info SET name=? WHERE id='a'")
  db.transaction(() => rename.run('first'))()
  db.transaction(() => rename.run('skip'))()
  const merged = getPlaylistRevision('list')
  assert.equal(getTrackChanges('list', before, merged), undefined)
  assert.equal(getPlaylistChanges('list', before, merged).singleTrackId, null)
  assert.equal(getPlaylistChanges('list', before, merged).trackFields, true)
  await verifySearchAndBlocked()

  db.exec("UPDATE my_list_music_info SET name='other'")
  const multiple = getPlaylistRevision('list')
  assert.equal(getTrackChanges('list', merged, multiple), undefined)
  assert.equal(getPlaylistChanges('list', merged, multiple).singleTrackId, null)
  await verifySearchAndBlocked()
  rename.run('skip')
  const single = getPlaylistRevision('list')
  assert.deepEqual(getTrackChanges('list', multiple, single), { updated: 'a' })
  assert.equal(getTrackChanges('list', merged, single), undefined)
  assert.equal(getPlaylistChanges('list', merged, single), undefined)
  assert.equal(getTrackChanges('list', multiple, merged), undefined)
  await verifySearchAndBlocked()

  db.exec("UPDATE my_list_music_info SET id='new', name='renamed' WHERE id='a'")
  const replaced = getPlaylistRevision('list')
  const changes = getPlaylistChanges('list', single, replaced)
  assert.equal(changes.membershipOrOrder, true)
  assert.equal(changes.trackFields, false)
  assert.equal(getTrackChanges('list', single, replaced), undefined)
  db.exec("UPDATE my_list_music_info_order SET musicInfoId='new' WHERE musicInfoId='a'")
  await verifySearchAndBlocked()
})

test('新增歌曲只标记成员，单独插入、删除和排序均不提供单曲改写提示', async() => {
  insert('list', [song('a')])
  await verifySearchAndBlocked()
  for (const sql of [
    `INSERT INTO my_list_music_info VALUES ('new','list','skip','s','kw',NULL,'{"songId":"new"}')`,
    "INSERT INTO my_list_music_info_order VALUES ('list','new',1)",
    `UPDATE my_list_music_info_order SET "order"=-1 WHERE musicInfoId='new'`,
    "DELETE FROM my_list_music_info_order WHERE musicInfoId='new'",
    "DELETE FROM my_list_music_info WHERE id='new'",
  ]) {
    const before = getPlaylistRevision('list')
    db.exec(sql)
    const after = getPlaylistRevision('list')
    const changes = getPlaylistChanges('list', before, after)
    assert.equal(changes.membershipOrOrder, true)
    assert.equal(changes.trackFields, false)
    assert.equal(changes.singleTrackId, null)
    assert.equal(getTrackChanges('list', before, after), undefined)
  }
  await verifySearchAndBlocked()
})

test('单曲增改只读一条搜索记录，重排和删除只读 ID，批量写入或跳版后完整核对', async() => {
  insert('list', [song('a', 'skip'), song('b'), song('c')])
  const check = async(expected, kind) => {
    trace = []
    const result = await search('skip')
    assert.deepEqual(ids(result.rows), expected)
    const fields = trace.filter(sql => sql.includes('json_extract'))
    assert.equal(fields.length, kind === 'none' ? 0 : 1)
    if (kind === 'one') assert.match(fields[0], /AND m.id=/)
    if (kind === 'full') assert.match(fields[0], /CROSS JOIN/)
    trace = []
    const sequence = await query('ids', { rules: 'skip' })
    assert.deepEqual(sequence.blockedIds, expected)
    assert.equal(trace.some(sql => sql.includes('CROSS JOIN') && sql.includes('m.singer')), kind === 'full')
    trace = undefined
  }
  await check(['a'], 'full')
  db.exec("UPDATE my_list_music_info SET name='skip' WHERE id='b'")
  await check(['a', 'b'], 'one')
  db.exec('UPDATE my_list_music_info_order SET "order"=-1 WHERE musicInfoId=\'b\'')
  await check(['b', 'a'], 'none')
  insert('list', [song('d', 'skip')], [3])
  await check(['b', 'a', 'd'], 'one')
  db.exec("DELETE FROM my_list_music_info WHERE id='a'; DELETE FROM my_list_music_info_order WHERE musicInfoId='a'")
  await check(['b', 'd'], 'none')
  db.exec("UPDATE my_list_music_info SET name='other' WHERE id IN ('b','d')")
  await check([], 'full')
  db.exec("UPDATE my_list_music_info SET name='skip' WHERE id='b'")
  await query('summary')
  db.exec("UPDATE my_list_music_info SET name='skip' WHERE id='c'")
  await check(['b', 'c'], 'full')
  db.exec("BEGIN; UPDATE my_list_music_info SET name='other'; ROLLBACK")
  await check(['b', 'c'], 'none')
  db.exec(`BEGIN;
    UPDATE my_list SET source='kw', sourceListId='42' WHERE id='list';
    INSERT INTO my_list_source_sync VALUES ('list','kw','42','{}');
    COMMIT`)
  await check(['b', 'c'], 'none')
  // 虽然总数只增加一首，旧 ID 对应的歌曲也被替换，不能只读取新增 ID。
  db.exec(`BEGIN;
    DELETE FROM my_list_music_info WHERE id='b';
    INSERT INTO my_list_music_info VALUES ('b','list','other','s','kw',NULL,'{"songId":"b"}'),
      ('e','list','skip','s','kw',NULL,'{"songId":"e"}');
    INSERT INTO my_list_music_info_order VALUES ('list','e',4);
    COMMIT`)
  await check(['c', 'e'], 'full')
})

test('冷搜并发共享建索引，重复范围不重扫，写入可在分片间提交并中止旧查询', async() => {
  insert('list', sample(2100))
  trace = []
  const [first, next, other] = await Promise.all([search('track', 0, 3), search('track', 3, 2), search('歌手')])
  assert.equal(first.total, 2100)
  assert.deepEqual(next.indices, [3, 4])
  assert.equal(other.total, first.total)
  const fields = () => trace.filter(sql => sql.includes('json_extract')).length
  const scans = fields()
  assert.equal(scans, Math.ceil(2100 / 512))
  await search('歌手', 100, 1)
  assert.equal(fields(), scans)
  db.exec("UPDATE my_list_music_info SET name='changed' WHERE id='track-2000'")
  const pending = search('changed')
  const sequence = query('ids', { rules: 'changed' })
  await nextTurn()
  assert.ok(fields() > scans && fields() < scans * 2)
  db.exec("UPDATE my_list_music_info SET name='fresh' WHERE id='track-2000'")
  await Promise.all([assert.rejects(pending, /PLAYLIST_STALE/), assert.rejects(sequence, /PLAYLIST_STALE/)])
  assert.deepEqual((await search('fresh')).indices, [2000])
  assert.deepEqual((await query('ids', { rules: 'fresh' })).blockedIds, ['track-2000'])
})

test('字段边界跨越、大小写转换长度变化与上下文相关的小写形式仍按原字段匹配', async() => {
  insert('list', [
    song('cross', 'a', 'b', 'c'), song('album', 'ab', 'c', 'abc'), song('singer', 'ab', 'cabc', ''),
    song('name', 'abc', '', ''), song('sigma', 'ΟΣ', 'A', ''), song('longer', 'İ', 'abc', ''),
  ])
  assert.deepEqual(ids((await search('abc')).rows), ['name', 'singer', 'longer', 'album', 'cross'])
  assert.deepEqual(ids((await search('ος')).rows), ['sigma'])
  assert.deepEqual(ids((await search('οσa')).rows), ['sigma'])
  assert.deepEqual(ids((await search('i\u0307')).rows), ['longer'])
})

test('超出搜索索引预算时只保留命中位置，翻页不再全量读取字段', async() => {
  const title = '长标题' + 'x'.repeat(30000)
  insert('list', Array.from({ length: 300 }, (_, i) => song(String(i), title)))
  const first = await search('长标题', 0, 1)
  assert.equal(first.total, 300)
  trace = []
  const next = await search('长标题', 1, 1)
  assert.deepEqual(next.indices, [1])
  assert.ok(!trace.some(sql => sql.includes('json_extract')))
  await search('其他')
  assert.ok(trace.some(sql => sql.includes('json_extract')))
})

test('搜索框预热与首个关键词共用分块索引，换词不再读取长标题，跨块换序保持原文', async() => {
  const name = 'Acoustic ' + '长标题'.repeat(500)
  insert('list', Array.from({ length: 2500 }, (_, i) => song(String(i), name + i)))
  trace = []
  const [ready, result] = await Promise.all([query('prepareSearch'), search('acoustic')])
  assert.equal(ready.indexed, 2500)
  assert.equal(result.total, 2500)
  assert.equal(trace.filter(sql => sql.includes('json_extract')).length, 5)
  trace = []
  assert.equal((await search('标题2499')).rows[0].id, '2499')
  db.exec('UPDATE my_list_music_info_order SET "order"=-1 WHERE musicInfoId=\'2499\'')
  assert.equal((await search('acoustic')).rows[0].id, '2499')
  assert.ok(!trace.some(sql => sql.includes('json_extract')))
})

const prewarm = (speculativeToken, listId = 'list') => ({
  type: 'prepareSearch', listId, revision: getPlaylistRevision(listId), speculativeToken,
})
const fieldReads = () => trace.filter(sql => sql.includes('json_extract')).length

test('S2 撤销最后一个推测调用方才停在当前块，不发布半成品，正式查询从头重试', async() => {
  insert('list', sample(2100))
  const a = prewarm('a')
  const b = prewarm('b')
  trace = []
  const pending = [queryPlaylist(a), queryPlaylist(b)]
  cancelPlaylistPrepare(a)
  cancelPlaylistPrepare({ ...b, revision: 'old' })
  await nextTurn()
  const before = fieldReads()
  assert.ok(before > 1 && before < 5)
  cancelPlaylistPrepare(b)
  await Promise.all(pending.map(task => assert.rejects(task, /PLAYLIST_PREPARE_CANCELLED/)))
  assert.equal(fieldReads(), before)
  trace = []
  assert.deepEqual((await search('track-2099')).indices, [2099])
  assert.equal(fieldReads(), 5)
})

test('S2 连续撤销 20 张歌单的在途预热，下一轮不再读取任何旧块', async() => {
  const tracks = sample(1025)
  const lists = Array.from({ length: 20 }, (_, i) => 'large-' + i)
  for (const [i, id] of lists.entries()) {
    db.prepare('INSERT INTO my_list (id, name, position) VALUES (?,?,?)').run(id, id, i + 1)
    insert(id, tracks)
  }
  trace = []
  const cancelled = lists.map(id => {
    const request = prewarm(id, id)
    const task = queryPlaylist(request)
    cancelPlaylistPrepare(request)
    return assert.rejects(task, /PLAYLIST_PREPARE_CANCELLED/)
  })
  assert.equal(fieldReads(), lists.length)
  await Promise.all(cancelled)
  await nextTurn()
  assert.equal(fieldReads(), lists.length)
  assert.equal((await query('prepareSearch', { listId: lists.at(-1) })).indexed, tracks.length)
  assert.equal(fieldReads(), lists.length + 3)
})

for (const type of ['search', 'prepareSearch']) {
  test('S2 ' + type + ' 经渲染去重和主进程接管推测构建，随后撤销令牌不影响正式请求', async t => {
    const { PLAYER_EVENT_NAME } = require('@common/ipcNames')
    const handlers = new Map()
    loadWith('@main/modules/commonRenderers/list/rendererEvent', {
      '@common/mainIpc': { mainHandle: (id, listener) => handlers.set(id, listener) },
    }).default()
    const invoke = (id, params) => handlers.get(id)({ params: structuredClone(params) })
    const renderer = loadWith('@renderer/store/list/playlistQuery', { '@common/rendererIpc': { rendererInvoke: invoke } })
    const service = { queryPlaylist: t.mock.fn(queryPlaylist), cancelPlaylistPrepare: t.mock.fn(cancelPlaylistPrepare) }
    const previous = global.lx
    global.lx = { worker: { dbService: service } }
    t.after(() => { global.lx = previous })
    insert('list', sample(2100))
    const { listId, revision } = prewarm('a')
    const controller = new AbortController()
    trace = []
    const prepare = renderer.prewarmPlaylistSearch({ listId, revision }, controller.signal)
    await nextTurn()
    assert.ok(fieldReads() > 0 && fieldReads() < 5)
    // 顺序对象即使被淘汰，同一连接、歌单和版本也只能有一个构建。
    trimPlaylistIndexes(null, listId)
    const request = { listId, revision, type, ...(type === 'search' && { text: 'track-2099', offset: 0, limit: 1 }) }
    const formal = renderer.queryPlaylist(request)
    const duplicate = renderer.queryPlaylist(request)
    controller.abort()
    const [ready, result, same] = await Promise.all([prepare, formal, duplicate])
    assert.equal(ready.indexed, 2100)
    assert.deepEqual(same, result)
    if (type === 'search') assert.deepEqual(result.indices, [2099])
    else assert.equal(result.indexed, 2100)
    assert.equal(service.queryPlaylist.mock.callCount(), 2)
    const { speculativeToken } = service.queryPlaylist.mock.calls[0].arguments[0]
    assert.ok(speculativeToken)
    assert.deepEqual(service.cancelPlaylistPrepare.mock.calls.map(c => c.arguments[0]), [{ listId, revision, speculativeToken }])
    assert.equal(fieldReads(), 5)

    for (const params of [prewarm(''), { ...prewarm('bad'), revision: undefined }, { ...prewarm('bad'), speculativeToken: 1 }]) {
      await assert.rejects(invoke(PLAYER_EVENT_NAME.list_query, params), /PLAYLIST_INVALID_QUERY/)
      await assert.rejects(invoke(PLAYER_EVENT_NAME.list_cancel_prepare, params), /PLAYLIST_INVALID_QUERY/)
      await assert.rejects(queryPlaylist(params), /PLAYLIST_INVALID_QUERY/)
    }
    assert.equal(service.queryPlaylist.mock.callCount(), 2)
    assert.equal(service.cancelPlaylistPrepare.mock.callCount(), 1)
  })
}

test('S2 换版复用旧字段时可在整理旧块期间取消，候选查询可插队且不读取整单 ID', async t => {
  insert('list', sample(2100))
  await query('prepareSearch')
  db.exec("UPDATE my_list_music_info SET name='fresh' WHERE id='track-2099'")
  const read = t.mock.method(PlaylistOrder.prototype, 'read')
  const request = prewarm('update')
  const pending = queryPlaylist(request)
  const next = await candidate('track-0', { rules: 'track-1' })
  assert.equal(next.track.id, 'track-2')
  cancelPlaylistPrepare(request)
  await assert.rejects(pending, /PLAYLIST_PREPARE_CANCELLED/)
  assert.equal(read.mock.callCount(), 0)
  assert.deepEqual((await search('fresh')).indices, [2099])
})

test('S2 预热出错或构建中换版均移除旧任务，迟到的取消不影响新版本', async t => {
  insert('list', sample(1200))
  const read = PlaylistOrder.prototype.read
  let fail = true
  t.mock.method(PlaylistOrder.prototype, 'read', function(kind, offset, ...args) {
    if (fail && kind === 'search' && offset === 512) {
      fail = false
      throw new Error('index read failed')
    }
    return read.call(this, kind, offset, ...args)
  })
  await assert.rejects(queryPlaylist(prewarm('failure')), /index read failed/)
  assert.deepEqual((await search('track-1199')).indices, [1199])
  trimPlaylistIndexes(null, null)
  const old = prewarm('token')
  const pending = queryPlaylist(old)
  db.exec("UPDATE my_list_music_info SET name='changed' WHERE id='track-1199'")
  const current = queryPlaylist(prewarm('token'))
  cancelPlaylistPrepare(old)
  await assert.rejects(pending, /PLAYLIST_STALE/)
  assert.equal((await current).indexed, 1200)
  assert.deepEqual((await search('changed')).indices, [1199])
})

test('受控新增后按提交版本复用排序校验，之后外部换版仍完整核对', async() => {
  const lists = require('@main/worker/dbService/modules/list')
  insert('list', sample(6))
  await page(0, 1)
  lists.musicsAdd('list', [song('added')], 'top')
  trace = []
  assert.equal((await query('track', { id: 'added' })).index, 0)
  assert.ok(!trace.some(sql => sql.includes('EXCEPT')))
  db.exec('UPDATE my_list_music_info_order SET "order"=-9999 WHERE musicInfoId=\'track-2\'')
  assert.equal((await page(0, 1)).rows[0].id, 'track-2')
  assert.ok(trace.some(sql => sql.includes('EXCEPT')))
})

test('后台释放非活动的搜索和顺序索引，再次查询可按原版本重建', async() => {
  const { trimPlaylistIndexes } = require('@main/worker/dbService/modules/playlistQueries')
  insert('list', sample(1100))
  const first = await search('track')
  await query('ids')
  trimPlaylistIndexes('list', 'list')
  trace = []
  await search('track-6')
  await query('ids')
  assert.ok(!trace.some(sql => sql.includes('json_extract') || sql.includes('EXCEPT')))
  trimPlaylistIndexes('list', null)
  trace = []
  assert.deepEqual(await search('track'), first)
  await query('ids')
  assert.ok(trace.some(sql => sql.includes('json_extract')))
  assert.ok(!trace.some(sql => sql.includes('EXCEPT')))
  trimPlaylistIndexes(null, null)
  trace = []
  assert.deepEqual(await search('track'), first)
  assert.ok(trace.some(sql => sql.includes('json_extract')))
  assert.ok(trace.some(sql => sql.includes('EXCEPT')))
})

test('跨块换词只展开候选行，保留原始下标、Unicode 字段和模糊匹配', async t => {
  const { SearchBlock } = require('@main/worker/dbService/modules/query/searchBlock')
  const tracks = Array.from({ length: 1030 }, (_, i) => song(String(i), '普通曲目', '', ''))
  tracks[510] = song('left', '海', '', '')
  tracks[511] = song('right', '风', '', '')
  tracks[512] = song('fuzzy', '海上', '风', '')
  tracks[1024] = song('exact', '海风', '', '')
  tracks[1029] = song('sigma', 'ΟΣ', 'A', '')
  insert('list', tracks)
  await query('prepareSearch')
  const expand = t.mock.method(SearchBlock.prototype, 'at')
  const result = await search('海风')
  assert.deepEqual(result.indices, [1024, 512])
  assert.deepEqual(ids(result.rows), ['exact', 'fuzzy'])
  assert.deepEqual(expand.mock.calls.map(call => call.arguments[0]), [512, 1024, 1029])
  assert.deepEqual((await search('ος')).indices, [1029])
  assert.deepEqual((await search('οσa')).indices, [1029])
  assert.deepEqual((await search('普通', 510, 3)).indices, [513, 514, 515])
})

// 每次从数据库完整顺序重新生成对照，逐页检查同分项、四级排序及歌曲原下标。
async function checkSearchPages(...texts) {
  const items = full().map(({ id, name, singer, meta }, i) =>
    indexSearchItem({ id, name, singer, albumName: JSON.parse(meta).albumName ?? '' }, i))
  for (const text of texts) {
    const expected = searchItems(items, text)
    const revision = getPlaylistRevision('list')
    const matches = []
    for (let offset = 0; offset < Math.max(1, expected.length); offset += 137) {
      const result = await search(text, offset, 137)
      assert.equal(result.revision, revision)
      assert.equal(result.total, expected.length)
      matches.push(...result.rows.map(({ id }, i) => ({ id, index: result.indices[i] })))
    }
    assert.deepEqual(matches, expected, text)
  }
}

const observeSearchBlocks = t => {
  const blocks = require('@main/worker/dbService/modules/query/searchBlock')
  const scan = t.mock.method(blocks.SearchBlock.prototype, 'search')
  const build = t.mock.method(blocks, 'SearchBlock')
  return async count => {
    build.mock.resetCalls()
    scan.mock.resetCalls()
    await checkSearchPages('abc')
    assert.equal(build.mock.callCount(), count)
    return scan.mock.calls.map(call => call.this)
  }
}

const mixedTracks = () => Array.from({ length: 1030 }, (_, i) => {
  const fields = ['歌曲', '歌手', '专辑']
  if (i % 5 < 3) fields[i % 5] += 'AbC'
  else if (i % 5 === 3) fields[0] = 'a-b-c'
  return song('track-' + i, ...fields)
})

test('S3 来源和封面不重建，511–513 首的单曲修改只替换所属块，字段边界和 Unicode 与完整匹配一致', async t => {
  const tracks = mixedTracks()
  tracks[511] = song('track-511', 'ΟΣ', 'A', 'bc')
  tracks[512] = song('track-512', 'İ', 'abc', '专辑')
  insert('list', tracks)
  const inspect = observeSearchBlocks(t)
  let blocks = await inspect(3)
  const change = async(sql, replaced, reads = 1) => {
    const before = getPlaylistRevision('list')
    db.exec(sql)
    trace = []
    const next = await inspect(replaced == null ? 0 : 1)
    assert.notEqual(getPlaylistRevision('list'), before)
    assert.equal(fieldReads(), reads)
    assert.ok(!trace.some(sql => sql.includes('o.musicInfoId AS id')))
    trace = undefined
    assert.equal(next.length, blocks.length)
    for (const [i, block] of blocks.entries()) assert.equal(next[i] === block, i !== replaced)
    blocks = next
  }
  await change("INSERT INTO my_list_source_sync VALUES ('list','kw','42','{}')", null, 0)
  await change("UPDATE my_list_music_info SET meta=json_set(meta,'$.picUrl','new') WHERE id='track-511'", null)
  await checkSearchPages('ος', 'οσa', 'i\u0307', '歌', '')
  await change("UPDATE my_list_music_info SET name='a-b-c' WHERE id='track-510'", 0)
  await change("UPDATE my_list_music_info SET singer='abc' WHERE id='track-511'", 0)
  await change("UPDATE my_list_music_info SET meta=json_set(meta,'$.albumName','abc') WHERE id='track-512'", 1)
  // 拼接原文没变，但歌名末尾的 Σ 小写形式和匹配级别都变了。
  await change("UPDATE my_list_music_info SET name='ΟΣabc', singer='' WHERE id='track-511'", 0)
  await checkSearchPages('ος', 'οσa', 'i\u0307', '歌', '')
})

test('S3 尾加、连续置顶和首部删除复用已核对的块，短首块之后的定位、跨块换序和中间删除仍正确', async t => {
  insert('list', mixedTracks())
  const inspect = observeSearchBlocks(t)
  const base = await inspect(3)
  insert('list', [song('tail', 'abc')], [1030])
  const appended = await inspect(1)
  assert.equal(appended[0], base[0])
  assert.equal(appended[1], base[1])
  assert.notEqual(appended[2], base[2])
  for (const i of [1, 2]) {
    insert('list', [song('head-' + i, 'a-b-c')], [-i])
    const next = await inspect(1)
    assert.equal(next[0].ids.length, i)
    for (const [b, block] of appended.entries()) assert.equal(next[b + 1], block)
    assert.equal((await query('prepareSearch')).indexed, 1031 + i)
  }
  db.exec("UPDATE my_list_music_info SET name='ΟΣ' WHERE id='track-512'")
  const changed = await inspect(1)
  assert.equal(changed[1], appended[0])
  assert.notEqual(changed[2], appended[1])
  assert.equal(changed[3], appended[2])
  const remove = id => db.transaction(() => {
    db.prepare('DELETE FROM my_list_music_info WHERE id=?').run(id)
    db.prepare('DELETE FROM my_list_music_info_order WHERE musicInfoId=?').run(id)
  })()
  remove('head-2')
  const removed = await inspect(1)
  for (const b of [1, 2, 3]) assert.equal(removed[b], changed[b])
  await checkSearchPages('ος', '歌', '')
  db.exec('UPDATE my_list_music_info_order SET "order"=-5 WHERE musicInfoId=\'track-1027\'')
  await checkSearchPages('abc', 'ος', '')
  remove('track-511')
  await checkSearchPages('abc', 'ος', '')
})

test('S3 同事务封面加重排或删除、未发布的多次改写和跳版不能套用单曲提示', async t => {
  insert('list', mixedTracks())
  const inspect = observeSearchBlocks(t)
  await inspect(3)
  for (const sql of [
    'UPDATE my_list_music_info_order SET "order"=-1 WHERE musicInfoId=\'track-1025\'',
    "DELETE FROM my_list_music_info WHERE id='track-0'; DELETE FROM my_list_music_info_order WHERE musicInfoId='track-0'",
  ]) {
    db.transaction(() => {
      db.exec("UPDATE my_list_music_info SET meta=json_set(meta,'$.picUrl','other') WHERE id='track-512'")
      db.exec(sql)
    })()
    await inspect(3)
    await checkSearchPages('')
  }
  db.exec("UPDATE my_list_music_info SET name='abc' WHERE id='track-513'")
  db.exec("UPDATE my_list_music_info SET name='新歌' WHERE id='track-1025'")
  await inspect(3)
  db.exec("UPDATE my_list_music_info SET name='abc' WHERE id='track-514'")
  await query('summary')
  db.exec("UPDATE my_list_music_info SET name='abc' WHERE id='track-519'")
  await inspect(3)
  await checkSearchPages('新歌', '')
})

test('S3 中间增删只重建未通过核对的后缀，短首块后的完整前缀不重复读取', async t => {
  insert('list', mixedTracks())
  const inspect = observeSearchBlocks(t)
  await inspect(3)
  insert('list', [song('head', 'abc')], [-1])
  const before = await inspect(1)
  const read = t.mock.method(PlaylistOrder.prototype, 'read')
  db.exec("DELETE FROM my_list_music_info WHERE id='track-1028'; DELETE FROM my_list_music_info_order WHERE musicInfoId='track-1028'")
  const removed = await inspect(1)
  assert.equal(read.mock.calls.filter(({ arguments: [kind, offset] }) => kind === 'id' && offset === 513).length, 1)
  for (const b of [0, 1, 2]) assert.equal(removed[b], before[b])
  insert('list', [song('middle', 'abc')], [700])
  const inserted = await inspect(2)
  for (const b of [0, 1]) assert.equal(inserted[b], before[b])
  await checkSearchPages('歌', '')
})

test('S3 首部核对中发生写入，旧搜索和旧分页不能覆盖新版本', async() => {
  insert('list', mixedTracks())
  const first = await search('abc')
  insert('list', [song('head', 'abc')], [-1])
  const revision = getPlaylistRevision('list')
  const pending = search('abc', 137)
  await nextTurn()
  db.exec("UPDATE my_list_music_info SET name='最新' WHERE id='track-511'")
  const current = search('最新')
  await assert.rejects(pending, /PLAYLIST_STALE/)
  assert.deepEqual((await current).indices, [512])
  for (const version of [first.revision, revision]) {
    await assert.rejects(query('search', { revision: version, text: 'abc', offset: 137, limit: 137 }), /PLAYLIST_STALE/)
  }
  await checkSearchPages('abc', '')
})

test('S3 单曲快速换版后返回前再次写入，旧预热不能声称就绪', async() => {
  insert('list', sample(513))
  await query('prepareSearch')
  db.exec("UPDATE my_list_music_info SET name='第一次' WHERE id='track-512'")
  const pending = query('prepareSearch')
  db.exec("UPDATE my_list_music_info SET name='第二次' WHERE id='track-512'")
  await assert.rejects(pending, /PLAYLIST_STALE/)
  await checkSearchPages('第一次', '第二次')
})

test('S3 短首块后单曲变长超出预算，缺块继续读尾部，字段缩短后恢复完整索引', async() => {
  const name = '长'.repeat(8120)
  insert('list', Array.from({ length: 1024 }, (_, i) => song('track-' + i, name)))
  assert.equal((await query('prepareSearch')).indexed, 1024)
  insert('list', [song('head')], [-1])
  assert.equal((await query('prepareSearch')).indexed, 1025)
  db.exec("UPDATE my_list_music_info SET name='X' WHERE id='track-512'")
  assert.equal((await query('prepareSearch')).indexed, 513)
  assert.deepEqual((await search('X')).indices, [513])
  assert.deepEqual((await search('长', 1022)).indices, [1024])
  db.exec("UPDATE my_list_music_info SET name='新' WHERE id='track-512'")
  assert.equal((await query('prepareSearch')).indexed, 1025)
  assert.deepEqual((await search('新')).indices, [513])
})

test('续播分界按排序值和 rowid 计算，重排后旧分界失效', async() => {
  const tracks = sample(504)
  insert('list', tracks, tracks.map(() => 1))
  const { anchor } = await candidate('track-2')
  assert.equal(anchor.id, 'track-3')
  const lists = require('@main/worker/dbService/modules/list')
  lists.musicsRemove('list', ['track-1', 'track-3', 'track-4'])
  const result = await query('ids', { anchor })
  assert.equal(result.removedIndex, 2)
  assert.equal(result.ids[result.removedIndex], 'track-5')
  await assert.rejects(query('ids', { anchor: { ...anchor, listId: 'love' } }), /PLAYLIST_INVALID_QUERY/)
  db.exec('UPDATE my_list_music_info_order SET "order" = 8 WHERE musicInfoId = \'track-0\'')
  assert.equal((await query('ids', { anchor })).removedIndex, undefined)
})

test('首尾增补保留删除分界，整单覆盖和排序归中不能复用旧分界', async() => {
  const lists = require('@main/worker/dbService/modules/list')
  lists.musicOverwrite('list', sample(503))
  const { anchor, revision } = await query('track', { id: 'track-2' })
  lists.musicsRemove('list', ['track-0', 'track-2'])
  lists.musicsAdd('list', [song('tail')], 'bottom')
  lists.musicsAdd('list', [song('head')], 'top')
  const extended = await query('ids', { anchor })
  assert.notEqual(extended.revision, revision)
  assert.equal(extended.ids[extended.removedIndex], 'track-3')
  lists.musicOverwrite('list', sample(2))
  assert.equal((await query('ids', { anchor })).removedIndex, undefined)
  db.prepare('UPDATE my_list_music_info_order SET "order" = ? WHERE musicInfoId = ?')
    .run(2 ** 50, 'track-1')
  const prior = await query('track', { id: 'track-0' })
  lists.musicsRemove('list', ['track-0'])
  lists.musicsAdd('list', [song('end')], 'bottom')
  assert.equal((await query('ids', { anchor: prior.anchor })).removedIndex, undefined)
})
