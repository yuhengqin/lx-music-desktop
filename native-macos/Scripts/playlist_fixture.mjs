import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
