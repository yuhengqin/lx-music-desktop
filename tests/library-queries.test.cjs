const assert = require('node:assert/strict')
const test = require('node:test')
const { setImmediate: nextTurn } = require('node:timers/promises')
const Database = require('better-sqlite3')
const tables = require('@main/worker/dbService/tables').default
const { searchListMusic } = require('@renderer/worker/main/list')
const dislike = require('@renderer/store/dislikeList/action')

let db
let trace
require.cache[require.resolve('@main/worker/dbService/db')] = { loaded: true, exports: { getDB: () => db } }
const { queryPlaylist } = require('@main/worker/dbService/modules/playlistQueries')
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
  assert.deepEqual(await query('track', { id: 'a' }), { type: 'track', revision: result.revision, track: kw, index: 2, total: 4 })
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
