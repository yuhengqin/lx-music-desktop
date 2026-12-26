const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const Database = require('better-sqlite3')
const { parseBackup } = require('@common/utils/backup')
const { accountSourceListEdits } = require('@common/utils/listSync')
const dbService = require('@main/worker/dbService/db')
const { getSupportedDBVersion } = require('@main/worker/dbService/migrate')
const { fixture, legacyWriter, payloadWriter, candidateRows, checkCandidate, builtins } = require('./library-v8-fixture.cjs')

const remote = '来自平台-42'
const shared = {
  id: 'kg_1',
  name: '相同曲目',
  singer: 'Artist',
  source: 'kg',
  interval: null,
  meta: JSON.stringify({
    songId: 1,
    albumName: '专辑',
    albumAudioId: '001',
    hash: 'version-1',
    picUrl: null,
    qualitys: [{ type: '128k', size: null, hash: 'h' }],
    _qualitys: { '128k': { size: null, hash: 'h' } },
    extra: { extension: [false, '', null, 0] },
  }),
}
const local = {
  id: 'local_file',
  name: '本地',
  singer: '',
  source: 'local',
  interval: '02:45',
  meta: JSON.stringify({ songId: '/合成/A.flac', filePath: '/合成/A.flac', albumName: '', ext: 'flac' }),
}
const alternate = {
  id: 'tx_2',
  name: '另一曲目',
  singer: '歌手',
  source: 'tx',
  interval: '03:15',
  meta: JSON.stringify({ songId: '2', strMediaMid: 'mid', albumName: '', qualitys: [], _qualitys: {} }),
}
const swapped = { ...shared, meta: JSON.stringify({ ...JSON.parse(shared.meta), toggleMusicInfo: { ...alternate, meta: JSON.parse(alternate.meta) } }) }

function populate(db) {
  const source = {
    source: 'kg',
    sourceListId: '42',
    remoteIds: [local.id, shared.id, alternate.id, 'removed'],
    appliedIds: [local.id, shared.id, alternate.id],
    localAddedIds: [],
    localRemovedIds: ['removed'],
    preserveLocalOrder: true,
    updatedAt: 123,
    resetId: 'snapshot-1',
  }
  db.prepare('INSERT INTO my_list VALUES (?, ?, ?, ?, ?, ?)').run(remote, '来源歌单', 'kg', '42', 11, 1700000000000)
  db.exec("INSERT INTO my_list VALUES ('empty', '空歌单', NULL, NULL, -2, NULL)")
  db.prepare('INSERT INTO my_list_source_sync VALUES (?, ?, ?, ?)').run(remote, 'kg', '42', JSON.stringify(source))
  const add = legacyWriter(db)
  for (const listId of ['default', remote]) {
    add({ ...alternate, listId, rank: 102400 })
    add({ ...local, listId, rank: -47 })
    add({ ...shared, listId, rank: 0 })
  }
  add({ ...shared, listId: 'love', rank: 1 })
  add({ ...swapped, listId: 'temp', rank: 1 })
  const snapshot = JSON.stringify({ ...shared, meta: JSON.parse(shared.meta) })
  db.prepare("INSERT INTO recent_play(musicId,playedAt,musicInfo,downloadId) VALUES (?,123,?,'d1')").run(shared.id, snapshot)
  db.prepare("INSERT INTO download_list VALUES ('d1',0,'pause','暂停',12,34,NULL,'128k','mp3','A.mp3','/合成/A.mp3',?,7)").run(snapshot)
  db.exec(`INSERT INTO lyric VALUES ('kg_1','kg','raw','合成歌词');
    INSERT INTO music_url VALUES ('kg_1','mock:old');
    INSERT INTO music_url_cache VALUES ('kg_1','kg','128k','provider','r1','mock:cache',1,5,2,3);
    INSERT INTO dislike_list VALUES ('name','示例',NULL);`)
  db.prepare("INSERT INTO music_info_other_source VALUES ('kg_1', 'tx_2', 'tx', '另一曲目','歌手',?,1)").run(alternate.meta)
}

// 每次重新加载旧版列表读入口，不允许上一连接的内存缓存掩盖回退文件中的错误。
function readLegacy(t, db) {
  const stub = t.mock.method(dbService, 'getDB', () => db)
  const id = require.resolve('@main/worker/dbService/modules/list')
  delete require.cache[id]
  try {
    const lists = require(id)
    const modern = lists.getListDataForSync(true)
    const legacy = lists.getListDataForSync(false)
    const data = [{ id: 'default', list: modern.defaultList }, { id: 'love', list: modern.loveList }, ...modern.userList]
    const backup = parseBackup(JSON.parse(JSON.stringify({ type: 'playList_v2', data })), 'lists').lists
    return { modern: JSON.stringify(modern), legacy: JSON.stringify(legacy), temp: lists.getListMusics('temp'), backup }
  } finally {
    stub.mock.restore()
  }
}

function member(db, listId, id) {
  return db.prepare('SELECT payloadId, rank FROM playlist_tracks WHERE listId=? AND musicId=?').get(listId, id)
}

// 在同一事务读取提交时的位置。只改这一条引用，成功后才清理最后一个引用已移除的记录。
function edit(db, listId, oldId, song, confirmed = false) {
  db.transaction(() => {
    const list = db.prepare('SELECT * FROM my_list WHERE id=?').get(listId)
    if (!list && !builtins.includes(listId)) throw new Error('歌单已删除')
    const old = member(db, listId, oldId)
    const duplicate = oldId !== song.id && member(db, listId, song.id)
    if (!old || (duplicate && !confirmed)) throw new Error('曲目已变更或尚未确认替换')
    const payloadId = payloadWriter(db)(song)
    if (duplicate) db.prepare('DELETE FROM playlist_tracks WHERE listId=? AND musicId=?').run(listId, song.id)
    db.prepare('UPDATE playlist_tracks SET musicId=?, payloadId=? WHERE listId=? AND musicId=?').run(song.id, payloadId, listId, oldId)
    if (list?.source && oldId !== song.id) {
      const current = JSON.parse(db.prepare('SELECT state FROM my_list_source_sync WHERE listId=?').pluck().get(listId))
      const ids = db.prepare('SELECT musicId FROM playlist_tracks WHERE listId=? ORDER BY rank').pluck().all(listId)
      const next = accountSourceListEdits(current, ids, 'bottom')
      if (duplicate) next.localAddedIds = [...new Set([...next.localAddedIds, song.id])].sort()
      db.prepare('UPDATE my_list_source_sync SET state=? WHERE listId=?').run(JSON.stringify(next), listId)
    }
    db.prepare(`DELETE FROM track_payloads WHERE payloadId IN (?, ?)
      AND NOT EXISTS (SELECT 1 FROM playlist_tracks WHERE payloadId=track_payloads.payloadId)`).run(old.payloadId, duplicate ? duplicate.payloadId : null)
    checkCandidate(db)
  })()
}

for (const withoutRowid of [false, true]) {
  const layout = withoutRowid ? 'WITHOUT ROWID' : 'rowid'
  test(layout + ' 隔离迁移包含 WAL，旧格式往返保留顺序、临时列表、来源、独立数据与两种同步快照', async t => {
    const f = fixture(t)
    populate(f.original)
    assert.ok(fs.statSync(f.original.name + '-wal').size > 32)
    const original = f.original.serialize()
    const before = readLegacy(t, f.original)
    assert.deepEqual(JSON.parse(before.modern).defaultList.map(row => row.id), [local.id, shared.id, alternate.id])
    assert.equal(JSON.parse(before.legacy).userList[1].sourceSyncState, undefined)
    assert.equal(before.backup[3].sourceSyncState.resetId, 'snapshot-1')
    const copy = await f.backup()
    const { db } = await f.migrate(copy, withoutRowid)
    assert.throws(() => getSupportedDBVersion(db), { name: 'DatabaseVersionTooHighError' })
    assert.equal(db.prepare('SELECT count(*) FROM playlist_tracks').pluck().get(), 8)
    assert.equal(db.prepare('SELECT count(*) FROM track_payloads').pluck().get(), 4)
    assert.deepEqual(db.prepare(candidateRows).all().filter(r => r.listId === 'default').map(r => r.rank), [-47, 0, 102400])
    assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name GLOB 'my_list_music_info*'").pluck().get(), 0)
    const { db: restored } = await f.restore(db)
    assert.deepEqual(readLegacy(t, restored), before)
    assert.equal(restored.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('playlist_tracks','track_payloads')").pluck().get(), 0)
    assert.deepEqual(f.original.serialize(), original)
  })
}

test('同 ID 不同内容全部独立，哈希命中仍逐字段核实，原始 JSON 不改写', async t => {
  const f = fixture(t)
  const add = legacyWriter(f.original)
  const meta = JSON.parse(shared.meta)
  const variants = [
    {}, { name: '另一歌名' }, { singer: '' }, { source: 'wy' }, { interval: '' }, { interval: '03:00' },
    swapped, { meta: JSON.stringify({ ...meta, picUrl: undefined }) }, { meta: JSON.stringify({ ...meta, qualitys: [] }) },
    { meta: JSON.stringify({ ...meta, albumName: '另一专辑' }) }, { meta: JSON.stringify({ ...meta, songId: '1' }) },
    { meta: JSON.stringify({ songId: 1 }) }, { meta: ' { "songId": 1 }' }, { id: 'other-id' },
  ]
  for (const [rank, changes] of variants.entries()) {
    const listId = 'variant-' + rank
    f.original.prepare("INSERT INTO my_list VALUES (?, '变体', NULL, NULL, ?, NULL)").run(listId, rank)
    add({ ...shared, ...changes, listId, rank })
  }
  add({ ...shared, listId: 'love', rank: 5 })
  const { db } = await f.migrate(await f.backup())
  assert.equal(db.prepare('SELECT count(*) FROM track_payloads').pluck().get(), variants.length)
  const base = member(db, 'love', shared.id).payloadId
  assert.equal(base, member(db, 'variant-0', shared.id).payloadId)
  // 仅在回滚的事务内构造同一哈希桶的两个候选，错误地只取首行就会复用 base。
  const second = member(db, 'variant-1', shared.id).payloadId
  assert.throws(db.transaction(() => {
    db.prepare('UPDATE track_payloads SET contentHash=(SELECT contentHash FROM track_payloads WHERE payloadId=?) WHERE payloadId=?').run(second, base)
    assert.equal(payloadWriter(db)({ ...shared, ...variants[1] }), second)
    throw new Error('撤销碰撞夹具')
  }), /撤销碰撞夹具/)
  await f.restore(db)
})

test('写时复制复用已有内容，回收孤立数据，确认换源后从最新候选库回退', async t => {
  const f = fixture(t)
  populate(f.original)
  const original = f.original.serialize()
  const { db } = await f.migrate(await f.backup(), true)
  const base = member(db, 'love', shared.id).payloadId
  const swappedId = member(db, 'temp', shared.id).payloadId
  const count = () => db.prepare('SELECT count(*) FROM track_payloads').pluck().get()
  edit(db, 'default', shared.id, { ...shared, name: '独有版本' })
  assert.equal(count(), 5)
  assert.equal(member(db, 'love', shared.id).payloadId, base)
  assert.notEqual(member(db, 'default', shared.id).payloadId, base)
  edit(db, 'default', shared.id, swapped)
  assert.equal(member(db, 'default', shared.id).payloadId, swappedId)
  assert.equal(count(), 4)
  assert.throws(() => edit(db, 'absent', shared.id, swapped), /歌单已删除/)
  assert.throws(() => edit(db, remote, 'missing', alternate), /曲目已变更/)
  assert.throws(() => edit(db, remote, alternate.id, shared), /尚未确认/)
  db.prepare('UPDATE playlist_tracks SET rank=99 WHERE listId=? AND musicId=?').run(remote, alternate.id)
  const before = db.serialize()
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON my_list_source_sync
    BEGIN SELECT RAISE(ABORT, '中断写入'); END`)
  assert.throws(() => edit(db, remote, alternate.id, { ...shared, name: '待撤销' }, true), /中断写入/)
  db.exec('DROP TRIGGER interrupt')
  assert.deepEqual(db.serialize(), before)
  edit(db, remote, alternate.id, shared, true)
  assert.deepEqual(member(db, remote, shared.id), { rank: 99, payloadId: base })
  assert.equal(member(db, remote, alternate.id), undefined)
  const { db: restored } = await f.restore(db)
  const latest = readLegacy(t, restored)
  const { defaultList, loveList, userList } = JSON.parse(latest.modern)
  assert.equal(defaultList[1].meta.toggleMusicInfo.id, alternate.id)
  assert.deepEqual(loveList[0].meta, JSON.parse(shared.meta))
  assert.deepEqual(userList[1].list.map(song => song.id), [local.id, shared.id])
  assert.deepEqual(userList[1].sourceSyncState.localAddedIds, [shared.id])
  assert.deepEqual(userList[1].sourceSyncState.localRemovedIds, ['removed', alternate.id])
  assert.deepEqual(f.original.serialize(), original)
})

test('外键拒绝悬空引用，另行阻止有引用但歌曲 ID 不匹配的回退', async t => {
  const f = fixture(t)
  populate(f.original)
  const { db } = await f.migrate(await f.backup())
  assert.throws(() => db.exec('DELETE FROM track_payloads'), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
  assert.throws(() => db.exec('UPDATE playlist_tracks SET payloadId=-1'), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
  db.exec("UPDATE playlist_tracks SET musicId='other' WHERE listId='love'")
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  await assert.rejects(f.restore(db), /歌曲 ID 不符/)
  assert.equal(fs.existsSync(path.join(f.dir, 'restored.db')), false)
})

test('写入候选版本时中断，原库和备份仍可独立读取，没有可误用的候选文件', async t => {
  const f = fixture(t)
  populate(f.original)
  f.original.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF field_value ON db_info
    WHEN NEW.field_value='8' BEGIN SELECT RAISE(ABORT, '迁移中断'); END`)
  const before = readLegacy(t, f.original)
  const copy = await f.backup()
  await assert.rejects(f.migrate(copy), /迁移中断/)
  assert.equal(fs.existsSync(path.join(f.dir, 'candidate.db')), false)
  assert.deepEqual(readLegacy(t, copy), before)
  assert.deepEqual(readLegacy(t, f.original), before)
})

test('备份即使结构完整也必须与原库逐项一致', async t => {
  const f = fixture(t)
  populate(f.original)
  const backup = Database.prototype.backup
  t.mock.method(Database.prototype, 'backup', async function(file) {
    await backup.call(this, file)
    const damaged = new Database(file, { fileMustExist: true })
    try {
      damaged.pragma('foreign_keys = ON')
      assert.equal(damaged.pragma('foreign_keys', { simple: true }), 1)
      damaged.exec('DELETE FROM recent_play')
    } finally {
      damaged.close()
    }
  })
  await assert.rejects(f.backup(), /recent_play/)
  assert.equal(f.original.prepare('SELECT count(*) FROM recent_play').pluck().get(), 1)
  assert.equal(fs.existsSync(path.join(f.dir, 'candidate.db')), false)
})

for (const [reason, statement, detail] of [
  ['缺失排序', "DELETE FROM my_list_music_info_order WHERE listId='love'"],
  ['孤立排序', "INSERT INTO my_list_music_info_order VALUES ('love','ghost',77)"],
  ['重复关联', "INSERT INTO my_list_music_info_order VALUES ('love','kg_1',77)"],
  ['位置冲突', "UPDATE my_list_music_info_order SET \"order\"=0 WHERE listId='default'"],
  ['无效位置', "UPDATE my_list_music_info_order SET \"order\"=0.5 WHERE listId='love'", '小数'],
  ['无效位置', "UPDATE my_list_music_info_order SET \"order\"=9007199254740992 WHERE listId='love'", '超出安全整数'],
  ['歌单不存在', "DELETE FROM my_list WHERE source='kg'"],
  ['用户歌单占用内置 ID', "UPDATE my_list SET id='love' WHERE id='empty'"],
  ['来源状态不匹配', "UPDATE my_list_source_sync SET sourceListId='different'"],
  ['元数据损坏', "UPDATE my_list_music_info SET meta='{' WHERE listId='temp'", '截断 JSON'],
  ['元数据损坏', "UPDATE my_list_music_info SET meta='null' WHERE listId='temp'", '非对象'],
  ['元数据损坏', "UPDATE my_list_music_info SET meta='{}' WHERE listId='temp'", '缺失歌曲标识'],
  ['演练空间不足', null],
  ['备份中断', null],
]) {
  test('停止迁移并保留原库 ' + reason + (detail ? ' ' + detail : ''), async t => {
    const f = fixture(t)
    populate(f.original)
    if (statement) f.original.exec(statement)
    if (reason === '演练空间不足') t.mock.method(fs, 'statfsSync', () => ({ bavail: 0, bsize: 4096 }))
    if (reason === '备份中断') t.mock.method(Database.prototype, 'backup', async() => { throw new Error(reason) })
    const before = f.original.serialize()
    await assert.rejects(async() => f.migrate(await f.backup()), new RegExp(reason))
    assert.equal(fs.existsSync(path.join(f.dir, 'candidate.db')), false)
    assert.deepEqual(f.original.serialize(), before)
    assert.equal(f.original.pragma('integrity_check', { simple: true }), 'ok')
    assert.equal(f.original.prepare('SELECT count(*) FROM my_list_music_info').pluck().get(), 8)
  })
}
