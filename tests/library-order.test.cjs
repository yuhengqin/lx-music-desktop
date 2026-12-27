const assert = require('node:assert/strict')
const test = require('node:test')
const Database = require('better-sqlite3')
const { moveListItems } = require('@common/utils/listOrder')
const tables = require('@main/worker/dbService/tables').default
const listModule = require.resolve('@main/worker/dbService/modules/list')
let db, lists
require.cache[require.resolve('@main/worker/dbService/db')] = { loaded: true, exports: { getDB: () => db } }
const { getDirectoryRevision, getLibraryRevision, getPlaylistRevision, getLibraryChanges, getPlaylistChanges, getTrackChanges } = require('@main/worker/dbService/libraryRevision')

const song = id => ({ id, name: id, singer: 'artist', source: 'kw', interval: null, meta: { songId: id } })
const songs = (...ids) => ids.map(song)
const user = id => ({ id, name: id, source: null, sourceListId: null, locationUpdateTime: null })
const source = { ...user('source'), source: 'kw', sourceListId: '42' }
const sourceKey = { listId: source.id, source: source.source, sourceListId: source.sourceListId }
const remoteEdit = (addedIds, removedIds = []) => ({ ...sourceKey, addedIds, removedIds })
const read = id => lists.getListMusics(id).map(item => item.id)
const rows = id => db.prepare('SELECT musicInfoId AS id, "order", rowid FROM my_list_music_info_order WHERE listId=? ORDER BY "order", rowid').all(id)
const orders = id => rows(id).map(item => item.order)
const ids = id => rows(id).map(item => item.id)
const sparse = id => assert.deepEqual(orders(id), ids(id).map((_, i) => (i + 1) * 1024))
const reload = () => {
  delete require.cache[listModule]
  lists = require(listModule)
}

test.beforeEach(() => {
  db = new Database(':memory:')
  for (const sql of tables.values()) db.exec(sql)
  reload()
  lists.createUserLists(0, [user('a'), user('b'), source])
})
test.afterEach(() => db.close())

// 只统计排序记录，避免把来源快照、版本监视和歌曲元数据计入排序开销。
const recordOrderWrites = () => {
  const writes = []
  db.function('record_write', (op, id) => { writes.push([op, id]) })
  for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
    const row = op === 'DELETE' ? 'OLD' : 'NEW'
    db.exec(`CREATE TEMP TRIGGER count_${op} AFTER ${op} ON my_list_music_info_order
      BEGIN SELECT record_write('${op}', ${row}.musicInfoId); END`)
  }
  return writes
}

test('整单覆盖、导入、设备备份、来源更新和确认顺序均从 1024 开始', () => {
  const list = songs('x', 'y', 'z')
  lists.listDataOverwrite({
    defaultList: [...list],
    loveList: [...list],
    tempList: [...list],
    userList: [{ ...user('a'), list: [...list] }, { ...source, list: [] }],
  })
  for (const id of ['default', 'love', 'temp', 'a']) sparse(id)
  lists.importListBackup({ lists: [{ ...user('a'), list: [...list].reverse() }, { ...user('b'), list: [...list] }] })
  assert.deepEqual(ids('a'), ['z', 'y', 'x'])
  for (const id of ['a', 'b']) sparse(id)
  const backup = { info: user('remote'), position: 1, created: true }
  lists.applyRemoteListBackup('remote', list, backup)
  sparse('remote')
  lists.applyRemoteListBackup('remote', songs('y', 'z'), backup)
  assert.deepEqual(orders('remote'), [1024, 2048])
  const updated = lists.updateSourceList({ ...sourceKey, musicInfos: list, mode: 'merge' }, 'bottom')
  sparse('source')
  lists.musicsAdd('source', songs('local'), 'top')
  lists.applyRemoteSourceListUpdate(updated, 'bottom', false)
  sparse('source')
  lists.applySourceListOrder({ ...sourceKey, ids: ['y', 'z', 'x'], preserveLocalOrder: true }, 'top')
  assert.deepEqual(ids('source'), ['local', 'y', 'z', 'x'])
  sparse('source')
})

test('置顶、追加仅写新增记录，全部重复不写库且仍核对目标', () => {
  lists.musicOverwrite('a', songs('a', 'b', 'c'))
  const cached = lists.getListMusics('a')
  const writes = recordOrderWrites()
  assert.deepEqual(lists.musicsAddWithResult('a', songs('x', 'y', 'a', 'x'), 'top'), { changed: true })
  assert.equal(lists.musicsAdd('a', songs('c', 'z'), 'bottom'), undefined)
  assert.deepEqual(writes, [['INSERT', 'x'], ['INSERT', 'y'], ['INSERT', 'z']])
  assert.deepEqual(orders('a'), [-1024, 0, 1024, 2048, 3072, 4096])
  assert.equal(lists.getListMusics('a'), cached)
  assert.deepEqual(read('a'), ['x', 'y', 'a', 'b', 'c', 'z'])
  const library = getLibraryRevision()
  const revision = getPlaylistRevision('a')
  const changes = db.prepare('SELECT total_changes()').pluck()
  const before = changes.get()
  assert.deepEqual(lists.musicsAddWithResult('a', songs('a', 'b', 'x'), 'top'), { changed: false })
  assert.deepEqual(lists.musicsAddWithResult('a', [], 'bottom'), { changed: false })
  assert.equal(changes.get(), before)
  assert.equal(getLibraryRevision(), library)
  assert.equal(getPlaylistRevision('a'), revision)
  assert.equal(getPlaylistChanges('a', revision, revision), undefined)
  assert.equal(getLibraryChanges(library, library), undefined)
  assert.equal(lists.getListMusics('a'), cached)
  db.exec("DELETE FROM my_list WHERE id='a'")
  assert.throws(() => lists.musicsAddWithResult('a', songs('x'), 'top'), /no longer exists/)
  assert.throws(() => lists.musicsMove('b', 'a', songs('x'), 'bottom'), /no longer exists/)
})

test('目录改名、调序和位置时间仅推进同步版本，临时歌单仅推进自己的版本', () => {
  const a = getPlaylistRevision('a')
  const b = getPlaylistRevision('b')
  const initial = getLibraryRevision()
  let library = initial
  for (const change of [
    () => lists.updateUserLists([{ ...user('a'), name: 'renamed' }]),
    () => lists.updateUserListsPosition(1, ['a'], 1234),
    () => lists.alignListPositionTimes(1234, [{ id: 'a', index: 1, time: 1235 }]),
  ]) {
    const directory = getDirectoryRevision()
    change()
    assert.notEqual(getDirectoryRevision(), directory)
    const current = getLibraryRevision()
    assert.notEqual(current, library)
    assert.equal(getPlaylistRevision('a'), a)
    assert.equal(getPlaylistRevision('b'), b)
    const delta = getLibraryChanges(library, current).get('a')
    assert.equal(delta.directory, true)
    assert.equal(delta.sourceState, false)
    assert.equal(delta.membershipOrOrder, false)
    assert.equal(delta.trackFields, false)
    library = current
  }
  assert.equal(getLibraryChanges(initial, library), undefined)
  const directory = getDirectoryRevision()
  const temp = getPlaylistRevision('temp')
  lists.musicOverwrite('temp', songs('tmp'))
  const next = getPlaylistRevision('temp')
  assert.notEqual(next, temp)
  assert.equal(getPlaylistChanges('temp', temp, next).membershipOrOrder, true)
  assert.equal(getLibraryRevision(), library)
  assert.equal(getDirectoryRevision(), directory)
  lists.updateUserLists([{ ...user('b'), source: 'kw', sourceListId: '1' }])
  assert.notEqual(getDirectoryRevision(), directory)
  const changed = getPlaylistRevision('b')
  assert.notEqual(changed, b)
  const delta = getPlaylistChanges('b', b, changed)
  assert.equal(delta.sourceState, true)
  assert.equal(delta.directory, false)
  assert.equal(getTrackChanges('b', b, changed), undefined)
})

test('空歌单新建、换 ID、删除使相关歌单版本失效，目录分类不混入歌曲变化', () => {
  for (const [sql, affected] of [
    ["INSERT INTO my_list (id,name,position) VALUES ('x','new',3)", ['x']],
    ["UPDATE my_list SET id='y' WHERE id='x'", ['x', 'y']],
    ["DELETE FROM my_list WHERE id='y'", ['y']],
  ]) {
    const library = getLibraryRevision()
    const directory = getDirectoryRevision()
    const before = affected.map(getPlaylistRevision)
    db.exec(sql)
    assert.notEqual(getDirectoryRevision(), directory)
    const all = getLibraryChanges(library, getLibraryRevision())
    assert.deepEqual([...all.keys()].sort(), affected)
    for (const [i, id] of affected.entries()) {
      const after = getPlaylistRevision(id)
      assert.notEqual(after, before[i])
      const delta = getPlaylistChanges(id, before[i], after)
      assert.equal(delta.directory, true)
      assert.equal(delta.membershipOrOrder, false)
      assert.equal(delta.trackFields, false)
      assert.equal(getTrackChanges(id, before[i], after), undefined)
    }
  }
})

test('首次读取和已建立监视后都拒绝发布未提交版本，回滚不残留分类，清空恢复各自换版', () => {
  const unpublished = () => {
    assert.throws(getDirectoryRevision, /uncommitted/)
    assert.throws(getLibraryRevision, /uncommitted/)
    assert.throws(() => getPlaylistRevision('a'), /uncommitted/)
  }
  assert.throws(db.transaction(() => {
    unpublished()
    throw new Error('rollback')
  }), /rollback/)
  lists.musicOverwrite('a', songs('1', '2'))
  const library = getLibraryRevision()
  const directory = getDirectoryRevision()
  const before = getPlaylistRevision('a')
  assert.throws(db.transaction(() => {
    db.exec(`UPDATE my_list SET name='new', source='kw' WHERE id='a';
      DELETE FROM my_list_music_info_order WHERE listId='a';
      UPDATE my_list_music_info SET name='new' WHERE id='1'`)
    unpublished()
    throw new Error('rollback')
  }), /rollback/)
  assert.equal(getLibraryRevision(), library)
  assert.equal(getDirectoryRevision(), directory)
  assert.equal(getPlaylistRevision('a'), before)
  lists.musicsClear(['a'])
  const empty = getPlaylistRevision('a')
  const cleared = getLibraryRevision()
  assert.notEqual(empty, before)
  assert.notEqual(cleared, library)
  const changes = getPlaylistChanges('a', before, empty)
  assert.equal(changes.directory, false)
  assert.equal(changes.sourceState, false)
  assert.equal(changes.trackFields, false)
  assert.equal(changes.membershipOrOrder, true)
  assert.deepEqual(read('a'), [])
  lists.musicOverwrite('a', songs('1', '2'))
  const restored = getPlaylistRevision('a')
  assert.notEqual(getLibraryRevision(), cleared)
  assert.notEqual(restored, empty)
  assert.notEqual(restored, before)
  assert.equal(getPlaylistChanges('a', empty, restored).membershipOrOrder, true)
  assert.equal(getTrackChanges('a', before, restored), undefined)
  assert.deepEqual(read('a'), ['1', '2'])
})

test('跨单移动和直接更新 listId 都标出原歌单和新歌单，来源状态不会掩盖成员变化', () => {
  lists.updateSourceList({ ...sourceKey, musicInfos: songs('1', '2'), mode: 'merge' }, 'bottom')
  const checkMove = (from, to, move) => {
    const library = getLibraryRevision()
    const before = [getPlaylistRevision(from), getPlaylistRevision(to)]
    move()
    const current = getLibraryRevision()
    assert.notEqual(current, library)
    const all = getLibraryChanges(library, current)
    assert.deepEqual([...all.keys()].sort(), [from, to].sort())
    for (const [i, id] of [from, to].entries()) {
      const after = getPlaylistRevision(id)
      assert.notEqual(after, before[i])
      const changes = getPlaylistChanges(id, before[i], after)
      assert.deepEqual(changes, all.get(id))
      assert.equal(changes.membershipOrOrder, true)
      assert.equal(changes.trackFields, false)
      assert.equal(changes.sourceState, id === 'source')
      assert.equal(getTrackChanges(id, before[i], after), undefined)
    }
  }
  checkMove('source', 'a', () => lists.musicsMove('source', 'a', songs('1'), 'bottom'))
  checkMove('a', 'b', () => db.exec("UPDATE my_list_music_info SET listId='b' WHERE listId='a'"))
  checkMove('a', 'b', () => db.exec("UPDATE my_list_music_info_order SET listId='b' WHERE listId='a'"))
  assert.deepEqual(ids('b'), ['1'])
})

test('冷写与来源意图只需有序 ID，损坏的无关元数据不被读取或覆盖', () => {
  for (const id of ['a', 'b', 'source']) lists.musicOverwrite(id, songs('invalid', '1', '2', '3'))
  db.exec("UPDATE my_list_music_info SET meta='{' WHERE id='invalid'")
  reload()
  assert.equal(lists.getMusicListCacheSize(), 0)
  lists.musicsAdd('a', songs('4', '5'), 'top')
  lists.musicsRemove('a', ['1', '1'])
  lists.musicsPositionUpdate('a', 1, ['3', 'missing', '2', '3'])
  const replace = lists.musicReplace({ listId: 'a', oldId: '5', musicInfo: song('6') })
  assert.equal(replace.position, 3)
  lists.musicsMove('a', 'b', songs('4', '6', '3', '6'), 'top')
  lists.musicsAdd('source', songs('4'), 'top')
  lists.musicsMove('source', 'a', songs('1'), 'bottom')
  lists.musicsRemove('source', ['2'])
  lists.musicReplace({ listId: 'source', oldId: '3', musicInfo: song('5') })
  lists.musicsPositionUpdate('source', 0, ['5'])
  assert.deepEqual(ids('a'), ['2', 'invalid', '1'])
  assert.deepEqual(ids('b'), ['4', '6', 'invalid', '1', '2', '3'])
  assert.deepEqual(ids('source'), ['5', '4', 'invalid'])
  const state = lists.getSourceListSyncState('source')
  assert.deepEqual(state.appliedIds, ids('source'))
  assert.deepEqual(state.localAddedIds, ['4', '5'])
  assert.deepEqual(state.localRemovedIds, ['1', '2', '3'])
  assert.equal(lists.isLegacySourceList('source'), true)
  assert.equal(lists.checkListExistMusic('b', 'invalid'), true)
  assert.deepEqual(lists.getMusicExistListIds('invalid').sort(), ['a', 'b', 'source'])
  assert.equal(lists.getMusicListCacheSize(), 0)
  assert.equal(db.prepare("SELECT COUNT(*) FROM my_list_music_info WHERE meta='{'").pluck().get(), 3)
  lists.musicsClear(['a', 'source'])
  assert.deepEqual(ids('a'), [])
  assert.deepEqual(ids('source'), [])
  assert.equal(lists.getMusicListCacheSize(), 0)
})

test('换源沿用同序号中的原位，前后重复均需要确认且只动关联曲', () => {
  lists.musicOverwrite('a', songs('z', 'a', 'x', 'y'))
  db.exec('UPDATE my_list_music_info_order SET "order"=5')
  reload()
  assert.deepEqual(read('a'), ['z', 'a', 'x', 'y'])
  const before = rows('a')
  const writes = recordOrderWrites()
  const replace = (oldId, id, replaceDuplicate = false) =>
    lists.musicReplace({ listId: 'a', oldId, musicInfo: song(id), replaceDuplicate })
  assert.throws(() => replace('a', 'z'), /changed/)
  assert.throws(() => replace('missing', 'a', true), /changed/)
  assert.deepEqual(writes, [])
  assert.equal(replace('a', 'new').position, 1)
  assert.deepEqual(writes, [['DELETE', 'a'], ['INSERT', 'new']])
  assert.deepEqual(rows('a')[1], { ...before[1], id: 'new' })
  assert.equal(replace('new', 'z', true).position, 0)
  assert.equal(writes.length, 5)
  assert.equal(replace('z', 'y', true).position, 0)
  assert.equal(writes.length, 8)
  assert.deepEqual(read('a'), ['y', 'x'])
  assert.deepEqual(rows('a'), [{ ...before[1], id: 'y' }, before[2]])
  reload()
  assert.deepEqual(read('a'), ['y', 'x'])
})

test('跨单移动在目标去重，保留选中顺序，任一端写失败后成员、来源和缓存回滚', () => {
  lists.musicOverwrite('a', songs('first', '2'))
  lists.updateSourceList({ ...sourceKey, musicInfos: songs('1', '2', '3', '4'), mode: 'merge' }, 'bottom')
  const before = structuredClone(lists.getSourceListData('source'))
  const move = () => lists.musicsMove('source', 'a', songs('3', '2', '1', '3'), 'top')
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON my_list_music_info WHEN OLD.id='2' BEGIN SELECT RAISE(ABORT, 'failed'); END")
  assert.throws(move, /failed/)
  assert.deepEqual(lists.getSourceListData('source'), before)
  assert.deepEqual(read('a'), ['first', '2'])
  assert.deepEqual(ids('a'), ['first', '2'])
  assert.deepEqual(ids('source'), ['1', '2', '3', '4'])
  db.exec('DROP TRIGGER fail')
  const writes = recordOrderWrites()
  assert.deepEqual(move(), [remoteEdit([], ['1', '2', '3'])])
  assert.equal(writes.length, 5)
  assert.deepEqual(read('source'), ['4'])
  assert.deepEqual(read('a'), ['3', '1', 'first', '2'])
  assert.deepEqual(orders('a'), [-1024, 0, 1024, 2048])
  reload()
  assert.deepEqual(lists.getSourceListSyncState('source').localRemovedIds, ['1', '2', '3'])
  assert.deepEqual(read('a'), ['3', '1', 'first', '2'])
})

test('来源歌单仅手动意图改变仍报告已变更，重放和过期来源均不再写入', () => {
  lists.updateSourceList({ ...sourceKey, musicInfos: songs('1', '2'), mode: 'merge' }, 'bottom')
  const directory = getDirectoryRevision()
  const library = getLibraryRevision()
  const edit = remoteEdit(['1'], ['missing'])
  const add = intent => lists.musicsAddWithResult('source', songs('1', 'other'), 'top', intent)
  const writes = recordOrderWrites()
  assert.deepEqual(lists.musicsAdd('source', songs('1'), 'top'), remoteEdit([]))
  assert.deepEqual(add(edit), { changed: true, edit: remoteEdit([]) })
  assert.equal(getDirectoryRevision(), directory)
  const delta = getLibraryChanges(library, getLibraryRevision()).get('source')
  assert.equal(delta.sourceState, true)
  assert.equal(delta.directory, false)
  const state = lists.getSourceListSyncState('source')
  assert.deepEqual(state.localAddedIds, ['1'])
  assert.deepEqual(state.localRemovedIds, ['missing'])
  const changes = db.prepare('SELECT total_changes()').pluck()
  const before = changes.get()
  assert.equal(add(edit).changed, false)
  assert.equal(add({ ...edit, sourceListId: 'past' }).changed, false)
  assert.equal(lists.musicsAddWithResult('a', songs('1'), 'bottom', edit).changed, false)
  assert.equal(changes.get(), before)
  assert.deepEqual(writes, [])
  assert.deepEqual(ids('source'), ['1', '2'])
})

test('来源顺序确认只改快照时，仅延续写前已验证的排序', () => {
  const { hasVerifiedOrder } = require('@main/worker/dbService/libraryRevision')
  for (const missing of [false, true]) {
    lists.updateSourceList({ ...sourceKey, musicInfos: songs('1', '2'), mode: 'overwrite' }, 'bottom')
    if (missing) db.exec("DELETE FROM my_list_music_info_order WHERE listId='source' AND musicInfoId='1'")
    const before = getPlaylistRevision('source')
    const result = lists.applySourceListOrder({ ...sourceKey, ids: ['1', '2'], preserveLocalOrder: true }, 'bottom')
    assert.equal(result.sourceSyncState.preserveLocalOrder, true)
    const after = getPlaylistRevision('source')
    assert.notEqual(after, before)
    assert.equal(hasVerifiedOrder(db, 'source', after), !missing)
  }
})

test('L1 同一连接旧端等长换曲后再置顶原曲，保留两次手动加入及其顺序', t => {
  t.mock.method(Date, 'now', () => 200)
  const initial = {
    source: source.source,
    sourceListId: source.sourceListId,
    updatedAt: 100,
    resetId: 'original',
    remoteIds: ['a', 'b', 'c'],
    appliedIds: ['a', 'b', 'c'],
    localAddedIds: [],
    localRemovedIds: [],
    preserveLocalOrder: false,
  }
  const check = (order, state) => {
    assert.deepEqual(ids('source'), order)
    assert.deepEqual(read('source'), order)
    assert.deepEqual(lists.getSourceListSyncState('source'), state)
  }
  lists.musicOverwrite('source', songs(...initial.appliedIds), initial)
  check(initial.appliedIds, initial)
  getLibraryRevision()
  lists.musicsAdd('source', songs('pin'), 'bottom')
  const warm = { ...initial, appliedIds: ['a', 'b', 'c', 'pin'], localAddedIds: ['pin'] }
  check(warm.appliedIds, warm)
  const version = getPlaylistRevision('source')
  // 旧端只覆盖歌曲，快照中仍有 a。只核对数量或仅对照最终顺序都会漏记加回。
  const changed = ['old', 'b', 'c', 'pin']
  lists.musicOverwrite('source', songs(...changed))
  assert.notEqual(getPlaylistRevision('source'), version)
  check(changed, warm)
  const add = () => lists.musicsAdd('source', songs('a'), 'top')
  db.exec("CREATE TEMP TRIGGER fail_order AFTER INSERT ON my_list_music_info_order BEGIN SELECT RAISE(ABORT, 'failed order'); END")
  assert.throws(add, /failed order/)
  check(changed, warm)
  db.exec('DROP TRIGGER fail_order')
  add()
  const added = { ...initial, appliedIds: ['a', ...changed], localAddedIds: ['a', 'old', 'pin'] }
  check(added.appliedIds, added)
  reload()
  check(added.appliedIds, added)
  lists.updateSourceList({ ...sourceKey, musicInfos: songs('c', 'b', 'n'), mode: 'merge' }, 'bottom')
  const next = { ...added, updatedAt: 200, remoteIds: ['c', 'b', 'n'], appliedIds: ['c', 'b', 'n', 'a', 'old', 'pin'] }
  check(next.appliedIds, next)
})

test('跨越正负大整数的多选移动精确等分间隙，重复或已删除的 ID 跳过', () => {
  const moving = Array.from({ length: 36 }, (_, i) => String(i))
  const min = -(2 ** 50) + 13
  const max = 2 ** 50 - 37
  lists.musicOverwrite('a', songs('left', 'right', ...moving))
  db.prepare('UPDATE my_list_music_info_order SET "order" = ? WHERE musicInfoId = ?').run(min, 'left')
  db.prepare('UPDATE my_list_music_info_order SET "order" = ? WHERE musicInfoId = ?').run(max, 'right')
  reload()
  const writes = recordOrderWrites()
  const reversed = [...moving].reverse()
  lists.musicsPositionUpdate('a', 1, ['missing', ...reversed, '3'])
  assert.equal(writes.length, moving.length)
  assert.deepEqual(ids('a'), ['left', ...reversed, 'right'])
  const expected = moving.map((id, i) => min + Number(BigInt(max - min) * BigInt(i + 1) / BigInt(moving.length + 1)))
  assert.ok(expected.some((value, i) => value !== min + Math.floor((max - min) * (i + 1) / (moving.length + 1))))
  assert.deepEqual(orders('a'), [min, ...expected, max])
})

for (const width of [64, 256, 1024, 'all']) {
  test('旧端连续序号间隙用尽时按需扩展窗口 ' + width, () => {
    const size = 1400
    const position = 700
    const list = Array.from({ length: size }, (_, i) => song(String(i)))
    lists.musicOverwrite('a', list)
    const gap = width === 'all' ? size : position + width / 2
    db.prepare('UPDATE my_list_music_info_order SET "order"=CAST(musicInfoId AS INTEGER) + CASE WHEN CAST(musicInfoId AS INTEGER) >= ? THEN 5000 ELSE 0 END').run(gap)
    reload()
    const writes = recordOrderWrites()
    const last = String(size - 1)
    lists.musicsPositionUpdate('a', position, [last])
    assert.deepEqual(ids('a'), moveListItems(list, position, [last]).map(item => item.id))
    if (width === 'all') {
      sparse('a')
    } else {
      assert.ok(writes.length > width / 2 && writes.length <= width + 1)
      assert.ok(writes.every(([op, id]) => op === 'UPDATE' && (id === last || (Number(id) >= position - width / 2 && Number(id) < gap))))
      assert.equal(new Set(orders('a')).size, size)
    }
  })
}

for (const location of ['top', 'bottom']) {
  test('批量' + (location === 'top' ? '置顶' : '追加') + '超过保护阈值后整单归中', () => {
    lists.musicOverwrite('a', songs('old'))
    db.prepare('UPDATE my_list_music_info_order SET "order"=?').run((location === 'top' ? -1 : 1) * (2 ** 50 - 1024))
    lists.musicsAdd('a', songs('one', 'two'), location)
    sparse('a')
    assert.deepEqual(ids('a'), location === 'top' ? ['one', 'two', 'old'] : ['old', 'one', 'two'])
    assert.deepEqual(read('a'), ids('a'))
  })
}

test('缺行、重复关联、孤立排序和非法序号沿兼容读取顺序修复，事务失败可重试', t => {
  const diagnostic = t.mock.method(console, 'warn', () => {})
  lists.musicOverwrite('a', songs('first', 'second', 'third', 'missing', 'bad'))
  db.exec(`DELETE FROM my_list_music_info_order WHERE musicInfoId IN ('missing', 'second');
    INSERT INTO my_list_music_info_order VALUES ('a', 'third', 0), ('a', 'orphan', 1);
    UPDATE my_list_music_info_order SET "order"='invalid' WHERE musicInfoId='bad';`)
  reload()
  const initial = rows('a')
  assert.deepEqual(read('a'), ['second', 'missing', 'third', 'first', 'bad'])
  assert.deepEqual(rows('a'), initial)
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON my_list_music_info BEGIN SELECT RAISE(ABORT, 'failed'); END")
  assert.throws(() => lists.musicsAdd('a', songs('x'), 'top'), /failed/)
  assert.deepEqual(rows('a'), initial)
  db.exec('DROP TRIGGER fail')
  lists.musicsAdd('a', songs('x'), 'top')
  assert.deepEqual(ids('a'), ['x', 'second', 'missing', 'third', 'first', 'bad'])
  assert.deepEqual(read('a'), ids('a'))
  sparse('a')
  assert.ok(diagnostic.mock.callCount() > 0)
})

test('快照回读不发布排序校验，缺行修复提交后才可再次复用', t => {
  const { hasVerifiedOrder } = require('@main/worker/dbService/libraryRevision')
  const verified = () => hasVerifiedOrder(db, 'a', getPlaylistRevision('a'))
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  t.mock.method(console, 'warn', () => {})
  lists.musicsAdd('a', songs('first', 'second'), 'bottom')
  assert.equal(verified(), true)
  lists.trimMusicLists(null, null)
  db.exec("DELETE FROM my_list_music_info_order WHERE listId='a' AND musicInfoId='second'")
  assert.equal(verified(), false)
  assert.deepEqual(lists.getListDataForSync(true).userList[0].list, songs('second', 'first'))
  assert.equal(verified(), false)
  const check = t.mock.method(helper, 'ensureMusicOrder')
  lists.musicsAdd('a', songs('third'), 'bottom')
  assert.deepEqual(ids('a'), ['second', 'first', 'third'])
  assert.equal(verified(), true)
  lists.musicsAdd('a', songs('fourth'), 'bottom')
  assert.deepEqual(check.mock.calls.map(call => call.arguments[1]), [false, true])
  assert.deepEqual(read('a'), ids('a'))
})

test('普通、内置和临时歌单独立核对歌曲版本，跳版和字段修改不返回旧缓存', () => {
  for (const id of ['a', 'default', 'love', 'temp']) {
    lists.musicOverwrite(id, songs('x', 'y'))
    const cached = lists.getListMusics(id)
    db.prepare('UPDATE my_list_music_info SET name=? WHERE listId=? AND id=?').run('新歌名', id, 'x')
    if (id !== 'temp') {
      const data = lists.getListDataForSync(false)
      const list = id === 'a' ? data.userList[0].list : data[id + 'List']
      assert.equal(list[0].name, '新歌名')
    }
    assert.notEqual(lists.getListMusics(id), cached)
    assert.equal(lists.getListMusics(id)[0].name, '新歌名')
    db.prepare('UPDATE my_list_music_info_order SET "order"=-1 WHERE listId=? AND musicInfoId=?').run(id, 'y')
    getPlaylistRevision(id)
    db.prepare('UPDATE my_list_music_info SET name=? WHERE listId=? AND id=?').run('再次改名', id, 'x')
    assert.deepEqual(read(id), ['y', 'x'])
    assert.equal(lists.getListMusics(id)[1].name, '再次改名')
  }
})

test('重排与 moveListItems 一致，负数、越界、重复选择和整单排序均能重新读取', () => {
  let expected = Array.from({ length: 96 }, (_, i) => song(String(i)))
  lists.musicOverwrite('a', expected)
  let seed = 3901
  const random = max => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
  for (let i = 0; i < 120; i++) {
    const position = random(130) - 15
    const moved = Array.from({ length: random(15) }, () => String(random(112)))
    expected = moveListItems(expected, position, moved)
    lists.musicsPositionUpdate('a', position, moved)
    assert.deepEqual(read('a'), expected.map(item => item.id))
    assert.deepEqual(ids('a'), read('a'))
  }
  const reversed = read('a').reverse()
  lists.musicsPositionUpdate('a', 0, reversed)
  sparse('a')
  reload()
  assert.deepEqual(read('a'), reversed)
})

test('分页请求在数据库执行前核对版本，过期操作不写入两端或改变缓存', () => {
  lists.musicOverwrite('a', songs('1', '2', '3'))
  const revision = getPlaylistRevision('a')
  lists.musicsAdd('a', songs('4'), 'top')
  const before = rows('a')
  const current = getPlaylistRevision('a')
  assert.notEqual(revision, current)
  const writes = recordOrderWrites()
  for (const action of [
    () => lists.musicsPositionUpdate('a', 0, ['2'], revision),
    () => lists.musicsRemove('a', ['2'], undefined, revision),
    () => lists.musicsMove('a', 'b', songs('2'), 'bottom', undefined, revision),
    () => lists.musicReplace({ listId: 'a', oldId: '2', musicInfo: song('5') }, revision),
    () => lists.musicOverwrite('a', songs('5'), undefined, revision),
  ]) assert.throws(action, /PLAYLIST_STALE/)
  assert.deepEqual(writes, [])
  assert.deepEqual(rows('a'), before)
  assert.deepEqual(read('a'), ['4', '1', '2', '3'])
  assert.deepEqual(ids('b'), [])
  assert.equal(getPlaylistRevision('a'), current)
  lists.musicsMove('a', 'b', songs('2'), 'bottom', undefined, current)
  assert.deepEqual(ids('b'), ['2'])
})

test('完整歌单受总条目预算限制，小单仍可命中，快照读取不挤占热缓存', () => {
  const tracks = count => Array.from({ length: count }, (_, index) => song(String(index)))
  lists.musicOverwrite('default', tracks(4100))
  lists.musicOverwrite('love', tracks(4092))
  const first = lists.getListMusics('default')
  const love = lists.getListMusics('love')
  assert.equal(lists.getMusicListCacheSize(), 2)
  lists.musicsAdd('love', songs('new'), 'top')
  assert.equal(lists.getMusicListCacheSize(), 1)
  assert.equal(lists.getListMusics('love'), love)
  const snapshot = lists.getListDataForSync(false)
  assert.deepEqual(snapshot.defaultList, first)
  assert.notEqual(snapshot.defaultList, first)
  assert.equal(snapshot.loveList, love)
  assert.equal(snapshot.loveList[0].id, 'new')
  assert.equal(lists.getListMusics('love'), love)
  lists.musicOverwrite('love', songs('small'))
  const small = lists.getListMusics('love')
  lists.musicOverwrite('default', tracks(8192))
  assert.equal(lists.getMusicListCacheSize(), 1)
  lists.musicsAdd('default', songs('new'), 'bottom')
  assert.equal(lists.getMusicListCacheSize(), 0)
  assert.deepEqual(lists.getListMusics('love'), small)
  const large = lists.getListMusics('default')
  assert.equal(large.at(-1).id, 'new')
  assert.equal(lists.getMusicListCacheSize(), 1)
  assert.notEqual(lists.getListMusics('default'), large)
})

test('超大来源和收藏歌单跨单移动后按需重读，快照、手动意图和落盘顺序一致', () => {
  const large = Array.from({ length: 8200 }, (_, index) => song(String(index)))
  lists.updateSourceList({ ...sourceKey, musicInfos: large, mode: 'merge' }, 'bottom')
  lists.musicOverwrite('love', large.slice(3))
  assert.equal(lists.getMusicListCacheSize(), 0)
  assert.deepEqual(lists.musicsMove('source', 'love', songs('1', '0', '2'), 'top'), [remoteEdit([], ['0', '1', '2'])])
  const snapshot = lists.getListDataForSync(true)
  const original = snapshot.userList.find(list => list.id === 'source')
  assert.deepEqual(original.sourceSyncState.localRemovedIds, ['0', '1', '2'])
  assert.deepEqual(original.sourceSyncState.appliedIds, ids('source'))
  assert.deepEqual(original.list, large.slice(3))
  assert.deepEqual(snapshot.loveList.slice(0, 3), songs('1', '0', '2'))
  assert.deepEqual(snapshot.loveList.map(item => item.id), ids('love'))
  reload()
  assert.deepEqual(lists.getListDataForSync(true), snapshot)
})

const seedLargeList = () => {
  db.exec(`
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<50000)
    INSERT INTO my_list_music_info SELECT 's'||i, 'a', '测试', '', 'kw', NULL, '{}' FROM seq;
    INSERT INTO my_list_music_info_order SELECT listId, id, rowid*1024 FROM my_list_music_info;
  `)
}

test('五万首普通冷歌单的置顶、重复添加、换源和单曲调序保持常数条排序写入', t => {
  seedLargeList()
  const helper = require('@main/worker/dbService/modules/list/dbHelper')
  t.mock.method(helper, 'queryMusicInfoByListId', () => assert.fail('不应读取整张歌单'))
  t.mock.method(helper, 'queryMusicIds', () => assert.fail('普通写入不应向 JS 返回整单 ID'))
  const writes = recordOrderWrites()
  lists.musicsAdd('a', songs('first'), 'top')
  assert.deepEqual(writes, [['INSERT', 'first']])
  assert.deepEqual(lists.musicsAddWithResult('a', songs('s1', 'first'), 'top'), { changed: false })
  assert.equal(writes.length, 1)
  const result = lists.musicReplace({ listId: 'a', oldId: 's25000', musicInfo: song('new'), replaceDuplicate: false })
  assert.equal(result.position, 25000)
  assert.equal(writes.length, 3)
  lists.musicsPositionUpdate('a', 25000, ['s50000'])
  assert.deepEqual(writes.slice(3), [['UPDATE', 's50000']])
  const sample = db.prepare('SELECT musicInfoId FROM my_list_music_info_order WHERE listId=? ORDER BY "order", rowid LIMIT 3 OFFSET 24999').pluck()
  assert.deepEqual(sample.all('a'), ['s24999', 's50000', 'new'])
  assert.equal(lists.getMusicListCacheSize(), 0)
})

test('五万首歌单受控删除和字段更新后追加不重扫，混合更新不掩盖其他歌单缺行', t => {
  seedLargeList()
  const { createInvalidOrderStatement } = require('@main/worker/dbService/modules/list/statements')
  const scans = t.mock.method(createInvalidOrderStatement(), 'get')
  const append = (id, track) => {
    const before = scans.mock.callCount()
    assert.equal(lists.musicsAddWithResult(id, songs(track), 'bottom').changed, true)
    return scans.mock.callCount() - before
  }
  assert.equal(append('a', 'first'), 1)
  lists.musicsRemove('a', ['s1'])
  assert.equal(lists.checkListExistMusic('a', 's1'), false)
  const afterRemove = append('a', 'after-remove')

  lists.musicOverwrite('b', songs('x', 'y', 'z'))
  db.exec("DELETE FROM my_list_music_info_order WHERE listId='b' AND musicInfoId='y'")
  assert.equal(lists.musicsUpdateWithResult([
    { id: 'a', musicInfo: { ...song('s2'), name: '改名' } },
    { id: 'b', musicInfo: { ...song('x'), name: '改名' } },
  ]).changed, true)
  assert.equal(db.prepare("SELECT name FROM my_list_music_info WHERE listId='a' AND id='s2'").pluck().get(), '改名')
  const afterUpdate = append('a', 'after-update')
  assert.deepEqual({ afterRemove, afterUpdate }, { afterRemove: 0, afterUpdate: 0 })
  lists.musicsRemove('b', ['z'])
  t.mock.method(console, 'warn', () => {})
  assert.equal(append('b', 'repaired'), 1)
  assert.deepEqual(ids('b'), ['y', 'x', 'repaired'])
  lists.musicsClear(['b'])
  assert.equal(append('b', 'after-clear'), 0)
})

test('旧端密集来源歌单首次合并保留原序，空操作不制造手动排序意图', () => {
  lists.musicOverwrite('source', songs('local', 'first', 'second'))
  db.exec('UPDATE my_list_music_info_order SET "order"=rowid - 1')
  reload()
  assert.equal(lists.isLegacySourceList('source'), true)
  const before = rows('source')
  lists.musicsPositionUpdate('source', 0, [])
  assert.equal(lists.musicsAddWithResult('source', songs('first'), 'top').changed, false)
  assert.deepEqual(rows('source'), before)
  assert.equal(lists.getSourceListSyncState('source'), undefined)
  lists.musicsRemove('source', ['second'])
  const result = lists.updateSourceList({ ...sourceKey, musicInfos: songs('second', 'first', 'added'), mode: 'merge' }, 'bottom')
  assert.deepEqual(result.sourceSyncState.appliedIds, ['local', 'first', 'added'])
  assert.deepEqual(result.sourceSyncState.localRemovedIds, ['second'])
  assert.equal(lists.isLegacySourceList('source'), false)
  sparse('source')
})
