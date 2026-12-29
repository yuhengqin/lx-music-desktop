import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { constants, inflate, inflateSync } from 'node:zlib'
import { reference, root, sdk, tables } from './legacy.mjs'

const read = file => readFileSync(join(sdk, file), 'utf8')
const a08 = JSON.parse(readFileSync(join(root, 'golden-fixtures.json')))
const { input, output } = JSON.parse(readFileSync(join(root, 'f01-golden-fixtures.json')))

// 旧代码只来自仓库内固定路径。夹具仅作为值传递，HTTP 入口只返回本地字节。
function part(file, start, end) {
  const source = read(file)
  const from = source.indexOf(start)
  const to = end ? source.indexOf(end, from + start.length) : source.length
  if (from < 0 || to < 0) throw Error('找不到旧版入口 ' + file)
  const code = source.slice(from, to).replace(/^export /gm, '')
  return file.endsWith('.ts') ? stripTypeScriptTypes(code) : code
}
const load = (source, deps = {}) => Function(...Object.keys(deps), source)(...Object.values(deps))
const common = '../../../common/utils/'
// Node 没有 DOMParser。只模拟本组固定文本用到的 HTML 语义，保留数字开头的逐字标签。
class FixtureDOMParser {
  parseFromString(value, type) {
    assert.equal(type, 'text/html')
    const textContent = value.replace(/<\/?(?:em|strong|b)>/gi, '')
      .replace(/&#(x[\da-f]+|\d+);/gi, (_, n) => String.fromCodePoint(Number(n.replace(/^x/i, '0x'))))
      .replaceAll('&amp;', '&')
    return { body: { textContent } }
  }
}
const lyricDecodeName = load(part(common + 'lyricUtils/util.ts', 'const encodeNames') + '\nreturn decodeName')
const utils = load([
  part(common + 'common.ts', 'export const sizeFormate', '/**'),
  part(common + 'common.ts', 'const numFix', '\n'),
  part(common + 'common.ts', 'export const formatPlayTime =', 'export const formatPlayTime2'),
  part('../index.ts', 'export const decodeName'),
  part('utils.js', 'export const formatSingerName'),
  part('utils.js', 'export const toMD5', '\n'),
  'return {sizeFormate, formatPlayTime, decodeName, formatSingerName, toMD5}',
].join('\n'), { crypto, window: { DOMParser: FixtureDOMParser } })
const kw = load([
  part('kw/util.js', 'const handleInflate'),
  part('kw/lyric.js', 'const timeExp', '\nexport default'),
  'const lyrics = ' + read('kw/lyric.js').slice(read('kw/lyric.js').lastIndexOf('\nexport default {')).replace('export default', ''),
  'return {lyrics, decodeLyric, formatSinger, wbdCrypto}',
].join('\n'), {
  ...utils, Buffer, inflate, createCipheriv: crypto.createCipheriv, createDecipheriv: crypto.createDecipheriv,
  Date: { now: () => input.kw.time },
  httpFetch: url => ({
    promise: Promise.resolve({ statusCode: 200, raw: Buffer.from(url.includes('lrcx=1') ? input.kw.raw : input.kw.plain, 'base64') }),
  }),
})
const wbd = kw.wbdCrypto.buildParam(input.kw.data)
const kwOutput = {
  text: await kw.decodeLyric(Buffer.from(input.kw.raw, 'base64'), true),
  lyric: await kw.lyrics.getLyric({ songmid: 1 }).promise,
  plain: await kw.lyrics.getLyric({ songmid: 1 }, false).promise,
  wbd,
  decoded: kw.wbdCrypto.decodeData(wbd.split('&')[0].slice(5)),
}
assert.deepEqual(kwOutput.decoded, input.kw.data)

const decodeKrc = load(part(common + 'lyricUtils/kg.js', 'const enc_key') + '\nreturn decodeKrc', {
  decodeName: lyricDecodeName, inflate, Buffer,
})
const signature = load(part('kg/util.js', 'export const signatureParams', '/**') + '\nreturn signatureParams', utils)
const vendor = { exports: {} }
load(read('kg/vendors/infSign.min.js'), { module: vendor, exports: vendor.exports, navigator: { userAgent: '' } })
let infSign
vendor.exports(input.kg.inf, null, { useH5: true, isCDN: true, callback: res => { infSign = res.signature } })
assert.ok(infSign)
const kgOutput = {
  lyric: await decodeKrc(input.kg.content),
  literal: await decodeKrc(input.kg.literal),
  android: signature(input.kg.params, 'android', input.kg.body),
  web: signature(input.kg.params, 'web', input.kg.body),
  infSign,
}

const baseline = JSON.parse(await reference()(JSON.stringify(a08.input)))
assert.deepEqual(baseline, a08.output)
const qrc = baseline[3]
assert.equal(input.tx.hex, a08.input[3].hex)
assert.equal(Buffer.from(qrc.packed, 'hex').length, 248)
assert.equal(Buffer.byteLength(qrc.xml), 289)
assert.equal(tables.sbox[1][23], 15)
assert.equal(tables.sbox[3][53], 10)
const decoder = part('tx/qrcDecode.js', 'const DES_ENCRYPT')
const decodeQrc = load(decoder + '\nreturn decodeQrc', { Buffer, constants, inflate })
for (const [index, position, value] of [[1, 23, 14], [3, 53, 1]]) {
  let packed
  const changed = load(decoder + '\nsbox[index][position] = value\nreturn decodeQrc', {
    Buffer, constants, index, position, value,
    inflate(data, options, done) { packed = Buffer.from(data); inflate(data, options, done) },
  })
  assert.notEqual(await changed(input.tx.hex), qrc.xml)
  assert.equal(packed.length, 248)
  assert.notDeepEqual(packed, Buffer.from(qrc.packed, 'hex'))
}
const truncated = await decodeQrc(input.tx.truncated)
assert.equal(truncated, qrc.xml)
const partial = input.tx.hex.slice(0, 241 * 2)
const [uneven] = JSON.parse(await reference()(JSON.stringify([{ kind: 'qrc', hex: partial }])))
assert.equal(uneven.packed, qrc.packed.slice(0, 240 * 2) + partial.slice(-2))
assert.equal(uneven.xml, qrc.xml)
for (const bad of ['a', 'zz', '0000000000000000']) assert.equal(await decodeQrc(bad), '')
assert.throws(() => inflateSync(Buffer.from(qrc.packed, 'hex').subarray(0, 240)))
const parseTX = load(part('tx/lyric.js', 'const parseTools', 'export default') + '\nreturn parseTools')
const txOutput = {
  ...qrc,
  combined: parseTX.parse(qrc.xml, await decodeQrc(input.tx.trans), await decodeQrc(input.tx.roma)),
  truncated,
}

const base62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const wy = load(part(common + 'wyCrypto.js', 'const iv') + '\nreturn {weapi, eapi, linuxapi, eapiDecrypt, publicKey}', {
  ...crypto, Buffer,
  randomBytes(n) {
    assert.equal(n, 16)
    return Buffer.from([...input.wy.key].map(c => base62.indexOf(c)))
  },
})
const weapi = wy.weapi(input.wy.data)
const block = Buffer.concat([Buffer.alloc(112), Buffer.from(input.wy.key).reverse()])
const encrypted = crypto.publicEncrypt({ key: wy.publicKey, padding: crypto.constants.RSA_NO_PADDING }, block)
assert.equal(encrypted.length, 128)
assert.deepEqual(Buffer.from(weapi.encSecKey, 'hex'), encrypted)
const eapi = wy.eapi(input.wy.url, input.wy.data)
// 回放旧端实际请求构造和歌词解析，网络调用只取固定正文。
const parseWY = body => {
  const getLyric = load(part('wy/lyric.js', 'const eapiRequest').replace('\ndefault songmid =>', '\nreturn songmid =>'), {
    eapi: wy.eapi,
    httpFetch(url, { form }) {
      assert.equal(url, 'https://interface3.music.163.com/eapi/song/lyric/v1')
      assert.deepEqual(Object.keys(form), ['params'])
      const [path, args] = wy.eapiDecrypt(Buffer.from(form.params, 'hex')).split('-36cd479b6b5-')
      assert.equal(path, '/api/song/lyric/v1')
      assert.deepEqual(JSON.parse(args), { id: 104, cp: false, tv: 0, lv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0 })
      return { promise: Promise.resolve({ body }) }
    },
  })
  return getLyric(104).promise
}
const wyOutput = {
  weapi, eapi, linuxapi: wy.linuxapi(input.wy.data), decrypted: wy.eapiDecrypt(Buffer.from(eapi.params, 'hex')),
  lyric: await parseWY(input.wy.lyric), yrc: await parseWY(input.wy.yrc),
}

const decrypt = load(part('mg/utils/mrc.js', 'const DELTA') + '\nreturn decrypt', { Buffer })
const mg = load(part('mg/lyric.js', 'const mrcTools', '  getText(') + '}\nreturn mrcTools')
const signMG = load(part('mg/musicSearch.js', 'export const createSignature', 'export default') + '\nreturn createSignature', utils)
const plain = decrypt(input.mg.mrc)
const short = '[1000,300]甲(1000,300)\r\n'
assert.equal(decrypt(short), short)
assert.equal(mg.parseLyric(short).lxlyric, '[00:01.000]<0,300>甲')
const mgOutput = { plain, lyric: mg.parseLyric(plain), sign: signMG(input.mg.time, input.mg.query) }

const search = (id, extra) => load('return ' + read(id + '/musicSearch.js').split('\nexport default ')[1], { ...utils, ...extra })
const musicDetail = load('return ' + read('wy/musicDetail.js').split('\nexport default ')[1], utils)
const heartId = load(part(common + 'heartId.ts', 'export const heartId') + '\nreturn heartId')
const toList = load(part('wy/musicSearch.js', 'const toList', 'const cloudRequest') + '\nreturn toList', { musicDetail, heartId })
const rows = input.search
const highlighted = '<em>甲</em>&#38;&#x66f2;'
const kwRow = { ...rows.kw.abslist[0], SONGNAME: highlighted, ARTIST: '甲&#38;乙' }
const kgRow = { ...rows.kg.data.lists[0], OriSongName: highlighted }
const [kwTrack] = search('kw', { formatSinger: kw.formatSinger }).handleResult([kwRow])
assert.equal(kwTrack.name, '甲&曲')
assert.equal(kwTrack.singer, '甲、乙')
assert.equal(search('kg').handleResult([kgRow])[0].name, '甲&曲')
assert.equal(lyricDecodeName(highlighted), highlighted)
assert.equal(musicDetail.getSinger('甲'), '')
const searchOutput = {
  kw: search('kw', { formatSinger: kw.formatSinger }).handleResult(rows.kw.abslist),
  kg: search('kg').handleResult(rows.kg.data.lists),
  tx: baseline[1].list,
  wy: toList(rows.wy.data.resources.map(item => item.baseInfo.simpleSongData)),
  mg: search('mg').filterData(rows.mg.songResultData.resultList),
}
const versions = load(part('versionChars.ts', 'export const matchToleranceSeconds') + '\nreturn {matchToleranceSeconds,versionChars}')
const matcher = load('return ' + read('index.js').split('\nexport default ')[1], { ...versions, sources: {}, supportQuality: {} })
const match = await matcher.findMusic.call({ searchMusic: async() => structuredClone(input.match.candidates) }, input.match.target)
assert.deepEqual(match.map(track => track.songmid), Array.from('123456789'))
const actual = JSON.parse(JSON.stringify({
  kw: kwOutput, kg: kgOutput, tx: txOutput, wy: wyOutput, mg: mgOutput, search: searchOutput, versions, match,
}))
assert.deepEqual(actual, output)
assert.deepEqual(Buffer.from(actual.tx.packed, 'hex'), Buffer.from(output.tx.packed, 'hex'))
assert.deepEqual(Buffer.from(actual.tx.xml), Buffer.from(output.tx.xml))
console.log('五平台旧版 JS 夹具一致，QRC 解密块 248 字节、XML 289 字节，两处标准 S 盒反例均不符，240 和 241 字节截断流可恢复，网易歌词 eapi 与 RSA 128 字节一致，匹配排序 9 级一致。')
