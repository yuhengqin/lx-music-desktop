// 同一个序号总能还原同一首合成歌曲，便于重开数据库后逐行核对。
const seed = 20261226

function track(index, variant = false) {
  const value = Math.imul(index ^ seed, 2654435761) >>> 0
  const source = ['kw', 'wy', 'kg', 'tx', 'mg', 'local'][index % 6]
  const songId = String(index)
  const albumName = (variant ? '另一发行 ' : 'Album ') + (value % 500)
  const filePath = '/synthetic/' + index + '.flac'
  const available = index % 11 !== 0
  const quality = { size: null }
  if (source === 'kg') quality.hash = 'hash-' + index
  const meta = source === 'local'
    ? { songId: filePath, albumName, filePath, ext: 'flac' }
    : {
        songId,
        albumName,
        qualitys: available ? [{ type: '128k', ...quality }] : [],
        _qualitys: available ? { '128k': quality } : {},
      }
  if (source === 'kg') Object.assign(meta, { hash: quality.hash, albumAudioId: songId })
  if (source === 'mg') meta.copyrightId = songId
  if (source === 'tx') meta.strMediaMid = songId
  return {
    id: source + '_' + songId,
    name: (value % 3 ? 'Track ' : '星辰大海 ') + index,
    singer: '歌手 Artist ' + (value % 120),
    source,
    interval: index % 13 ? '03:30' : null,
    // 历史记录可能只有 songId，没有专辑和音质字段。
    meta: index % 102 === 0 ? { songId } : meta,
  }
}

function fixture(full) {
  let offset = 0
  const lists = []
  const add = (count, shared = 0) => {
    const start = offset
    const id = 'perf_' + lists.length
    lists.push({
      id,
      size: count + shared,
      tracks: () => Array.from({ length: count + shared }, (_, i) =>
        i < shared ? track(i, i % 2 === 1) : track(start + i - shared)),
    })
    offset += count
  }
  for (const size of full ? [50000, 10000, 1000, 100] : [1000, 100]) add(size)
  // 额外 20 张歌单各复用大单头部的 100 首，其中一半具有不同元数据。
  if (full) {
    for (let i = 0; i < 19; i++) add(2000, 100)
    add(900, 100)
  } else add(100, 100)
  add(0)
  return { seed, lists, unique: offset, links: lists.reduce((n, list) => n + list.size, 0) }
}

// 独立 SQL 对照，旧库与候选库均使用相同字段、顺序和游标。不代表渲染端已接入分页。
function queries(db, list) {
  const { createMusicInfoQueryStatement } = require('@main/worker/dbService/modules/list/statements')
  const listId = list.id
  const select = `SELECT o."order", o.rowid, m.id, m.name, m.singer, m.source, m.interval, m.meta
    FROM my_list_music_info_order AS o
    JOIN my_list_music_info AS m ON m.listId = o.listId AND m.id = o.musicInfoId
    WHERE o.listId = @listId`
  const order = ' ORDER BY o."order", o.rowid'
  const offset = Math.floor(list.size * 0.8)
  const cursor = db.prepare(`SELECT o."order", o.rowid FROM my_list_music_info_order o
    WHERE o.listId = ? ${order} LIMIT 1 OFFSET ?`).get(listId, offset - 1)
  const params = { listId, offset, ...cursor, limit: 100 }
  const statements = {
    full: createMusicInfoQueryStatement(),
    first100: db.prepare(select + order + ' LIMIT @limit'),
    cursor100: db.prepare(select + ' AND (o."order", o.rowid) > (@order, @rowid)' + order + ' LIMIT @limit'),
    offset100: db.prepare(select + order + ' LIMIT @limit OFFSET @offset'),
    orderedIds: db.prepare('SELECT o.musicInfoId FROM my_list_music_info_order AS o WHERE o.listId = @listId' + order).pluck(),
  }
  return {
    offset,
    read: Object.fromEntries(Object.entries(statements).map(([name, stmt]) => [name, () => stmt.all(params)])),
    plans: () => Object.fromEntries(Object.entries(statements).map(([name, stmt]) => [
      name, db.prepare('EXPLAIN QUERY PLAN ' + stmt.source).all(params).map(row => row.detail),
    ])),
  }
}

module.exports = { fixture, queries, track }
