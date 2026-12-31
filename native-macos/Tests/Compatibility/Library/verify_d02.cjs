// 由 Scripts/test.sh D02 构建真实 Release 库。所有数据库仅位于本进程创建的临时目录。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const Database = require('better-sqlite3')
const { b0List } = require('../../../../tests/library-perf-fixture.cjs')
const manifest = require('../../Fixtures/manifest.json')
require('../../../../tests/heart-mode/register.cjs')
const { DB_VERSION, default: tables } = require('@main/worker/dbService/tables')

const native = resolve(__dirname, '../../..')
const product = join(native, '.build/d02/release')
const lists = ['aa', 'bb', 'cc', 'dd']
const listModule = require.resolve('@main/worker/dbService/modules/list')
let db
require.cache[require.resolve('@main/worker/dbService/db')] = { loaded: true, exports: { getDB: () => db } }

function reopen(file) {
  if (db.open) db.close()
  db = new Database(file, { fileMustExist: true })
  delete require.cache[listModule]
  return require(listModule)
}

function seedDatabase(file) {
  assert.equal(DB_VERSION, '7')
  db = new Database(file)
  for (const sql of tables.values()) db.exec(sql)
  db.prepare("INSERT INTO db_info(field_name,field_value) VALUES('version',?)").run(DB_VERSION)
  const list = require(listModule)
  const source = i => i === 3 ? {} : { source: 'kw', sourceListId: String(10 + i) }
  list.createUserLists(0, lists.map((id, i) => ({ id, name: id, locationUpdateTime: null, ...source(i) })))
  const special = ['é', 'e\u0301', '42', '42.0', '013', 'a.b', 'ａ', '中文_7']
  const ids = Array.from({ length: 127 }, (_, i) => special[i] ?? 'kw_' + i)
  for (const [index, listId] of lists.entries()) {
    const musicInfos = ids.filter((_, i) => i % 4 === index || (i + index) % 7 === 2).map(id => ({
      id, name: listId + '-' + id, singer: 'a-' + listId, source: 'kw', interval: '03:00',
      meta: { songId: id, albumId: listId, qualitys: [], _qualitys: {} },
    }))
    if (index === 3) list.musicOverwrite(listId, musicInfos)
    else list.updateSourceList({ listId, ...source(index), musicInfos, mode: 'merge' }, 'bottom')
  }
  const big = b0List(50000)
  const hash = createHash('sha256').update(JSON.stringify(big) + '\n').digest('hex')
  assert.equal(hash, manifest.sha256['library/50000.json'])
  list.createUserLists(0, [{ id: 'big', name: '五万首', locationUpdateTime: null }])
  list.musicsAdd('big', big.list, 'bottom')
  db.close()
  const actual = reopen(file).getListMusics('big').map(song => song.id)
  assert.deepEqual(actual, big.list.map(song => song.id))
  db.close()
  return actual
}

function snapshot(list) {
  return lists.map(id => ({
    id, rows: list.getListMusics(id).map(song => [song.id, song.name, song.singer, song.interval]),
    state: list.getSourceListSyncState(id),
  }))
}

function reference(file) {
  let seed = 2126907
  function next(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  const moves = [], expected = []
  let list = reopen(file)
  let duplicate = 0, overlap = 0
  for (let i = 0; i < 176; i++) {
    const from = lists[next(4)]
    let to = lists[next(4)]
    if (i % 13 !== 0) while (to === from) to = lists[next(4)]
    const src = list.getListMusics(from)
    const present = new Set(list.getListMusics(to).map(song => song.id))
    const count = src.length && i % 29 !== 0 ? next(11) + 1 : 0
    const selected = Array.from({ length: count }, () => src[next(src.length)])
    const side = next(2) ? 'top' : 'bottom'
    const ids = selected.map(song => song.id)
    if (new Set(ids).size !== count) duplicate++
    if (from !== to && ids.some(id => present.has(id))) overlap++
    moves.push({ from, to, side, ids })
    const { changed } = list.musicsMoveWithResult(from, to, selected, side)
    if ((i + 1) % 11 === 0) list = reopen(file)
    expected.push({ changed, lists: snapshot(list) })
  }
  db.close()
  assert.equal(moves.filter(move => move.side === 'top').length, 99)
  assert.equal(expected.filter(step => step.changed).length, 155)
  assert.equal(duplicate, 80)
  assert.equal(overlap, 39)
  return { moves, expected }
}

function state(value) {
  if (!value) return null
  // 历史省略值与显式默认值语义相同。其他字段（含更新时间）逐项对照。
  return { ...value, preserveLocalOrder: value.preserveLocalOrder ?? false, hasRemoteSnapshot: value.hasRemoteSnapshot ?? true }
}

function verify(directory) {
  const binary = join(directory, 'D02Reference')
  execFileSync('swiftc', ['-parse-as-library', '-swift-version', '6', '-warnings-as-errors', '-O',
    '-target', 'arm64-apple-macos14.0', '-I', product, '-I', join(native, 'Packages/LXAudio/Guard/include'),
    '-L', product, join(__dirname, 'D02Reference.swift'), '-lLXInterface', '-lsqlite3', '-lz', '-o', binary],
    { stdio: 'inherit' })
  const legacy = join(directory, 'old.db')
  const copy = join(directory, 'native.db')
  const ids = seedDatabase(legacy)
  fs.copyFileSync(legacy, copy, fs.constants.COPYFILE_EXCL)
  const { moves, expected } = reference(legacy)
  for (const [key, value] of Object.entries({ moves, ids })) {
    fs.writeFileSync(join(directory, key + '.json'), JSON.stringify(value), { flag: 'wx' })
  }
  execFileSync(binary, [], { cwd: directory, stdio: 'inherit', timeout: 120000 })
  const steps = JSON.parse(fs.readFileSync(join(directory, 'native.json'), 'utf8'))
  assert.equal(steps.length, moves.length)
  for (const [i, step] of steps.entries()) {
    assert.equal(step.changed, expected[i].changed, '变更标记不符，第 ' + (i + 1) + ' 步')
    assert.equal(step.lists.length, lists.length)
    for (const [j, actual] of step.lists.entries()) {
      const wanted = expected[i].lists[j]
      const where = '第 ' + (i + 1) + ' 步，歌单 ' + wanted.id
      assert.equal(actual.id, wanted.id, where)
      assert.deepEqual(actual.rows, wanted.rows, where + '，成员或顺序不符')
      assert.deepEqual(state(actual.state && JSON.parse(actual.state)), state(wanted.state), where + '，来源快照不符')
    }
  }
  const readBack = snapshot(reopen(copy))
  const normalize = list => ({ ...list, state: state(list.state) })
  assert.deepEqual(readBack.map(normalize), expected.at(-1).lists.map(normalize))
  console.log('D02 种子 2126907，176 次移动、704 组对照、16 次冷重开与旧端回读通过')
}

const directory = fs.mkdtempSync(join(tmpdir(), 'lx-d02-'))
try {
  verify(directory)
} finally {
  if (db?.open) db.close()
  fs.rmSync(directory, { recursive: true, force: true })
}
