import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, reference, tables } from './legacy.mjs'

const song = {
  id: 71001, mid: 'S01', title: '测量点', name: '测量点（合成版）', title_extra: '合成版', subtitle: '样本甲',
  album: { mid: 'A01', name: '合成专辑' }, interval: 185,
  singer: [{ name: '甲&amp;乙', mid: 'P01' }, {}, { name: '丙', mid: 'P02' }],
  file: { media_mid: 'M01', size_128mp3: 3194880, size_320mp3: 8388608, size_flac: 20000000, size_hires: 40000000 },
}
const other = {
  id: 71002, mid: 'S02', title: song.title, interval: 0,
  album: { mid: 'A02', name: '空' }, singer: [{ name: '甲', mid: 'P01' }],
  file: { media_mid: 'M02', size_128mp3: 8192, size_320mp3: 0, size_flac: 0, size_hires: 0 },
}
const sparse = { id: 71003, mid: 'S03', title: '缺字段', file: { media_mid: 'M03', size_128mp3: 0 } }
const list = [song, other, sparse, { title: '缺少文件' }, { file: {} }]
const playlist = (songlist, songnum) => ({
  kind: 'playlist', body: { code: 0, subcode: 0, cdlist: [{ songlist, songnum }] },
})
const xml = '<?xml version="1.0" encoding="utf-8"?><QrcInfos><LyricInfo LyricCount="1"><Lyric_1 LyricType="1" LyricContent="' +
  '[ti:合成计时]\r\n[offset:-10]\r\n[1005,600]甲(1000,200)乙(1205,400)\r\n' +
  '[61023,450]字(61023,150)段(61173,300)\n[63456,200]无字标\n[01:04.123]普通行"/></LyricInfo></QrcInfos>'
const bytes = deflateSync(Buffer.from(xml))
const input = [
  { kind: 'sign', text: JSON.stringify({ comm: { ct: '19', uin: '0' }, 'music.search.SearchCgiService': {
    module: 'music.search.SearchCgiService', method: 'DoSearchForQQMusicDesktop',
    param: { query: '测试 / "甲" + 𠮷', page_num: 1, num_per_page: 50, search_type: 0 },
  } }) },
  { kind: 'search', body: { code: 0, 'music.search.SearchCgiService': {
    code: 0, data: { body: { song: { list } }, meta: { sum: '5' } },
  } } },
  playlist([other, song], '2'),
  { kind: 'qrc', hex: tables.encrypt(bytes) },
  { kind: 'sign', text: '{"z":1,"a":"a/b"}' },
  { kind: 'sign', text: '{"a":"a/b","z":1}' },
  { kind: 'search', body: { code: 0, req: { code: 0, data: { meta: { sum: 0 } } } } },
  playlist([other, other], 2),
  playlist([song], 3),
]

const output = JSON.parse(await reference()(JSON.stringify(input)))
assert.notEqual(output[4], output[5])
assert.deepEqual(output[1].list.map(row => row.songmid), ['S01', 'S02', 'S03'])
assert.deepEqual([2, 7, 8].map(i => output[i].snapshotComplete), [true, false, false])
assert.equal(output[3].packed, bytes.toString('hex').padEnd(input[3].hex.length, '0'))
assert.equal(output[3].xml, xml)
assert.equal(output[3].lxlyric, '[offset:-10]\n[00:01.005]<0,200>甲<200,400>乙\n[01:01.023]<0,150>字<150,300>段')
writeFileSync(join(root, 'golden-fixtures.json'), JSON.stringify({ input, output }, null, 2) + '\n')
