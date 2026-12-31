import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export const searchWord = index => '曲目 ' + index
function searchLibrary(input) {
  for (const [index, row] of input.list.entries()) {
    row.name = searchWord(index) + ' (Acoustic Session 2025 · 海边的夏夜与清晨)'
    row.singer = '歌手 ' + index % 100
    row.meta.albumName = '来自北方的风与一场漫长的夏日旅行'
  }
  return input
}

// C02 在被测进程外用旧端的建表语句准备 v7 样本，播放器的原型分片仍单独生成。
export function preparePlaylistDatabase(root, dest) {
  const require = createRequire(import.meta.url)
  const { DatabaseSync } = require('node:sqlite')
  const { default: tables, DB_VERSION } = require('../../src/main/worker/dbService/tables.ts')
  assert.equal(DB_VERSION, '7')
  const input = name => JSON.parse(readFileSync(join(root, 'library', name + '.json')))
  const lists = [input(0), input(1000), input(10000), searchLibrary(input(50000)), ...input('releases')]
  assert.deepEqual(lists.map(item => item.list.length), [0, 1000, 10000, 50000, 12, 12])
  const directory = join(dest, 'library')
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'c02.db')
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  const db = new DatabaseSync(file)
  try {
    db.exec('BEGIN')
    for (const sql of tables.values()) db.exec(sql)
    db.prepare("INSERT INTO db_info(field_name, field_value) VALUES ('version', ?)").run(DB_VERSION)
    const playlist = db.prepare('INSERT INTO my_list(id, name, position) VALUES (?, ?, ?)')
    const member = db.prepare('INSERT INTO my_list_music_info(id, listId, name, singer, source, interval, meta) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const order = db.prepare('INSERT INTO my_list_music_info_order(listId, musicInfoId, "order") VALUES (?, ?, ?)')
    for (const [index, { name, list }] of lists.entries()) {
      // 四档样本原始歌单 ID 相同，给每一档分配独立的本地键。歌曲 ID 和发行保持原值。
      const id = 'c02-' + index
      playlist.run(id, name, index)
      for (const [i, row] of list.entries()) {
        member.run(row.id, id, row.name, row.singer, row.source, row.interval, JSON.stringify(row.meta))
        order.run(id, row.id, (i + 1) * 1024)
      }
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// 与 Electron 的 seed 一样，只在隔离样本准备阶段写入。冷进程按需读取分片，不预热视图或查询。
export function preparePlaylist(root, dest, { benchmark = true } = {}) {
  const dir = join(dest, 'library')
  mkdirSync(dir, { recursive: true })
  const write = (name, data) => {
    writeFileSync(join(dir, name), data, { flag: 'wx' })
    return createHash('sha256').update(data).digest('base64')
  }
  for (const file of ['0.json', '1000.json', '10000.json', 'releases.json']) {
    copyFileSync(join(root, 'library', file), join(dir, file))
  }
  const input = JSON.parse(readFileSync(join(root, 'library/50000.json')))
  const { id, list } = benchmark ? searchLibrary(input) : input
  assert.equal(list.length, 50000)
  assert.equal(new Set(list.map(row => row.id)).size, list.length)
  assert(list.every(row => typeof row.id === 'string' && row.id && row.order == null && row.rowid == null))
  const pages = []
  for (let offset = 0; offset < list.length; offset += 200) {
    const rows = list.slice(offset, offset + 200)
    pages.push(write('page-' + pages.length + '.json', JSON.stringify(rows)))
  }
  const search = list.map(row => [row.name, row.singer, row.meta.albumName ?? ''].join('\n').toLowerCase().normalize('NFC'))
  assert(search.every(s => !s.includes('\0')))
  const fields = write('search.utf8', search.join('\0') + '\0')
  const ids = write('ids.json', JSON.stringify(list.map(row => row.id)))
  return write('50000.json', JSON.stringify({ format: 'lx-fixture-pages-1', id, ids, count: list.length, pages, fields }))
}
