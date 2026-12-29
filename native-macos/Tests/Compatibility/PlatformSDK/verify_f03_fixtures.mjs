import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { sdk, root } from './legacy.mjs'

const fixture = JSON.parse(readFileSync(join(root, 'f03-golden-fixtures.json'), 'utf8'))
const read = name => readFileSync(join(sdk, name), 'utf8')
function part(file, start, end) {
  const raw = read(file)
  const a = raw.indexOf(start)
  const b = end ? raw.indexOf(end, a + start.length) : raw.length
  assert.ok(a >= 0 && b > a, '旧版函数入口变动 ' + file)
  const code = raw.slice(a, b).replace(/^export /gm, '')
  return file.endsWith('.ts') ? stripTypeScriptTypes(code) : code
}
// 只加载仓库内的旧实现。夹具从参数传递，所有请求均消费固定队列。
const run = (source, deps = {}) => Function(...Object.keys(deps), source)(...Object.values(deps))
const moduleOf = (file, deps) => run(read(file).replace(/^import .*$/gm, '').replace(/^export default /m, 'return '), deps)
const common = '../../../common/utils/common.ts'
const tools = run([
  part(common, 'export const sizeFormate', 'export const formatPlayTime2'),
  part('../index.ts', 'export const formatPlayCount', 'export const dateFormat2'),
  part('utils.js', 'export const formatSingerName'),
  part('utils.js', 'export const playlistPlayCount', 'const ipMap'),
  part('utils.js', 'export const toMD5', '\n'),
  part('kw/util.js', 'const handleInflate'),
  part('mg/musicInfo.js', 'export const filterMusicInfoList', 'export const getMusicInfo'),
  part('tx/utils/index.js', 'export const isCompleteSnapshot', 'export const signRequest'),
  part('kg/util.js', 'export const signatureParams', '/**'),
  'return {formatPlayTime, sizeFormate, formatSingerName, formatSinger, formatPlayCount, dateFormat, wbdCrypto,',
  '  filterMusicInfoList, filterMusicInfoListV5, playlistPlayCount, isCompleteSnapshot, signatureParams}',
].join('\n'), { crypto, createCipheriv: crypto.createCipheriv, createDecipheriv: crypto.createDecipheriv,
  decodeName: value => String(value ?? '').replaceAll('&amp;', '&') })
const { mergeSourceList } = run(part('../../../common/utils/listSync.ts', 'export const mergeMusicLists', 'interface SourceReplica') +
  '\nreturn {mergeSourceList}')
const output = {}
const normalize = v => JSON.parse(JSON.stringify(v))
const text = v => v == null ? undefined : String(v)
function track(i) {
  return { source: i.source, songmid: String(i.songmid), songId: text(i.songId), name: i.name, singer: i.singer,
    albumId: text(i.albumId), albumName: i.albumName, albumAudioId: text(i.albumAudioId), hash: i.hash,
    copyrightId: i.copyrightId, strMediaMid: i.strMediaMid, albumMid: i.albumMid, img: i.img ?? undefined,
    interval: i.interval, types: i.types }
}
function comment(i) {
  return { id: String(i.id), text: i.text, userName: i.userName, avatar: i.avatar ?? undefined,
    time: text(i.time) || undefined, likedCount: i.likedCount ?? undefined,
    images: i.images ?? [], location: i.location || undefined, replies: (i.reply ?? []).map(comment) }
}
const tag = (i, group) => ({id: String(i.id), name: i.name, parentId: text(i.parent_id),
  parentName: i.parent_name ?? group, source: i.source})
const summary = (i, id, source, total) => ({id, source, name: i.name, img: i.img, author: i.author,
  desc: i.desc || undefined, playCountText: text(i.play_count), total})
for (const source of ['kw', 'kg', 'tx', 'wy', 'mg']) {
  const input = fixture.input[source]
  const queue = []
  const enqueue = (...items) => {
    assert.equal(queue.length, 0, '尚有未消费的固定响应')
    queue.push(...structuredClone(items))
  }
  const httpFetch = () => {
    assert.ok(queue.length, '出现未提供夹具的请求')
    return {promise: Promise.resolve({statusCode: 200, body: queue.shift(), headers: {}})}
  }
  const deps = {...tools, httpFetch, decodeName: value => String(value ?? '').replaceAll('&amp;', '&'),
    dateFormat2: String, weapi: v => v, eapiRequest: httpFetch}
  const wy = moduleOf('wy/musicDetail.js', deps)
  deps.getTrackDetails = ids => wy.getList(ids)
  const board = moduleOf(source + '/leaderboard.js', deps)
  const lists = moduleOf(source + '/songList.js', deps)
  const comments = moduleOf(source + '/comment.js', deps)
  const directory = (await board.getBoards()).list.map(b => ({...b, source}))
  board.limit = board.listDetailLimit = 1
  enqueue(...input.board)
  const first = await board.getList(input.bangid, 1)
  const entries = [...first.list]
  if (source === 'kw' || source === 'kg') entries.push(...(await board.getList(input.bangid, 2)).list)
  assert.equal(entries.length, first.total)
  enqueue(...input.tags)
  const { tags, hotTag } = await lists.getTags()
  lists.limit_list = 1
  enqueue(...input.lists)
  const page = await lists.getList(input.sort, input.tag, 2)
  lists.limit_song = 1
  enqueue(...input.detail)
  const detail = await lists.getListDetail(input.id, 1)
  const songs = [...detail.list]
  if (source === 'mg') queue.push(structuredClone(input.detail[1]))
  if (source === 'kw' || source === 'mg') songs.push(...(await lists.getListDetail(input.id, 2)).list)
  assert.equal(songs.length, detail.total)
  const music = {songmid:'1', songId:'1', hash:'h1'}
  enqueue(...input.hot)
  const hot = await comments.getHotComment(music, 1, 1)
  enqueue(...input.latest)
  const latest = await comments.getComment(music, 1, 1, {pagination:{}})
  assert.equal(queue.length, 0)
  output[source] = {
    directory, board: entries.map(track), sorts: lists.sortList.map(i => ({id:String(i.id), name:i.name, tid:String(i.id)})),
    tags: {tags: tags.flatMap(g => g.list.map(i => tag(i,g.name))), hotTag: hotTag.map(i => tag(i))},
    lists: page.list.map(i => summary(i, String(i.id), source, i.total)), total: page.total,
    info: summary(detail.info, input.id, source, detail.total), tracks: songs.map(track),
    hot: hot.comments.map(comment), latest: latest.comments.map(comment),
  }
}
const snapshots = []
for (const example of fixture.merges) {
  const songs = ids => ids.map(id => ({id: 'kw_' + id}))
  const merged = mergeSourceList(songs(example.local), songs(example.remote), snapshots[example.base],
    example.mode ?? 'merge', example.location ?? 'bottom')
  assert.deepEqual(merged.musicInfos.map(i => i.id), merged.snapshot.appliedIds)
  snapshots.push(merged.snapshot)
}
output.snapshots = snapshots
assert.deepEqual(normalize(output), fixture.output)
console.log('五平台榜单目录、歌曲、排序、分类、歌单、热评、最新与楼层回复一致，来源合并 ' + snapshots.length + ' 组一致。')
