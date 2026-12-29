// 纯函数沿用旧版 mg 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let mg = #"""
const onlineSource = 'mg'
if (op === 'boards') {
  return result([
    ["27553319","新歌榜"],
    ["27186466","热歌榜"],
    ["27553408","原创榜"],
    ["75959118","音乐风向榜"],
    ["76557036","彩铃分贝榜"],
    ["76557745","会员臻爱榜"],
    ["23189800","港台榜"],
    ["23189399","内地榜"],
    ["19190036","欧美榜"],
    ["83176390","国风金曲榜"]
  ].map(([bangid, name]) => ({id: onlineSource + '__' + bangid, bangid, name, source: onlineSource})))
}
const createSignature = (time, str) => {
  const deviceId = '963B7AA0D21511ED807EE5846EC87D20'
  const signatureMd5 = '6cdc72a439cef99a3418d2a78aa28c73'
  const sign = md5(`${str}${signatureMd5}yyapp2d16148780a1dcc7408e06336b98cfd50${deviceId}${time}`)
  return { sign, deviceId }
}
if (op === 'createSignature') return result(createSignature(BigInt(p.time).toString(), p.query))
if (op === 'tracks' || op === 'info' || op === 'listTracks' || op === 'boardTracks') {
  const names = { PQ: '128k', HQ: '320k', SQ: 'flac', ZQ: 'flac24bit', ZQ24: 'flac24bit' }
  return result(p.map(item => {
    const types = [], recordingBytes = {lossless: []}
    for (const format of item.audioFormats ?? item.newRateFormats ?? []) {
      const type = names[format.formatType]
      if (!type) continue
      const size = format.asize ?? format.isize ?? format.size ?? format.androidSize
      types.push({ type, size: sizeFormate(size) })
      if (type === '320k') recordingBytes.hq = size
      if (type.startsWith('flac')) recordingBytes.lossless.push(size)
    }
    let img = item.img3 || item.img2 || item.img1 || item.albumImgs?.[0]?.img
    if (op !== 'listTracks' && op !== 'boardTracks' && img && img.startsWith('/')) img = 'http://d.musicapp.migu.cn' + img
    return {
      name: item.name ?? item.songName, singer: formatSingerName(item.singerList ?? item.artists), img,
      albumName: item.album, types, recordingBytes, versionHints: [item.subName, item.version, item.songName, item.songDescs],
      interval: item.length?.match(/(\d\d:\d\d)$/)?.[1] ?? formatPlayTime(item.duration),
      mrcUrl: item.mrcurl ?? item.mrcUrl, lrcUrl: item.lrcUrl, trcUrl: item.trcUrl
    }
  }))
}
const DELTA = 2654435769n
const MIN_LENGTH = 32
const keyArr = [
  27303562373562475n,
  18014862372307051n,
  22799692160172081n,
  34058940340699235n,
  30962724186095721n,
  27303523720101991n,
  27303523720101998n,
  31244139033526382n,
  28992395054481524n,
]

const teaDecrypt = (data, key) => {
  const length = data.length
  const lengthBitint = BigInt(length)
  if (length >= 1) {
    let j2 = data[0]
    let j3 = toLong((6n + (52n / lengthBitint)) * DELTA)
    while (true) {
      let j4 = j3
      if (j4 == 0n) break
      let j5 = toLong(3n & toLong(j4 >> 2n))
      let j6 = lengthBitint
      while (true) {
        j6--
        if (j6 > 0n) {
          let j7 = data[(j6 - 1n)]
          let i = j6
          j2 = toLong(data[i] - (toLong(toLong(j2 ^ j4) + toLong(j7 ^ key[toLong(toLong(3n & j6) ^ j5)])) ^ toLong(toLong(toLong(j7 >> 5n) ^ toLong(j2 << 2n)) + toLong(toLong(j2 >> 3n) ^ toLong(j7 << 4n)))))
          data[i] = j2
        } else break
      }
      let j8 = data[lengthBitint - 1n]
      j2 = toLong(data[0n] - toLong(toLong(toLong(key[toLong(toLong(j6 & 3n) ^ j5)] ^ j8) + toLong(j2 ^ j4)) ^ toLong(toLong(toLong(j8 >> 5n) ^ toLong(j2 << 2n)) + toLong(toLong(j2 >> 3n) ^ toLong(j8 << 4n)))))
      data[0] = j2
      j3 = toLong(j4 - DELTA)
    }
  }
  return data
}
const longArrToString = data => data.map(n => String.fromCharCode(
  ...[0n, 16n, 32n, 48n].map(shift => Number((n >> shift) & 65535n))
)).join('')
const toBigintArray = (data) => {
  const length = Math.floor(data.length / 16)
  const jArr = Array(length)
  for (let i = 0; i < length; i++) {
    jArr[i] = toLong(data.substring(i * 16, (i * 16) + 16))
  }
  return jArr
}

const MAX = 9223372036854775807n
const MIN = -9223372036854775808n
const toLong = str => {
  const num = typeof str == 'string' ? BigInt('0x' + str) : str
  if (num > MAX) return toLong(num - (1n << 64n))
  else if (num < MIN) return toLong(num + (1n << 64n))
  return num
}

const decrypt = (data) => {
  return (data == null || data.length < MIN_LENGTH)
    ? data
    : longArrToString(teaDecrypt(toBigintArray(data), keyArr))
}
const mrcTools = {
  rxps: {
    lineTime: /^\s*\[(\d+),\d+\]/,
    wordTime: /\(\d+,\d+\)/,
    wordTimeAll: /(\(\d+,\d+\))/g,
  },
  parseLyric(str) {
    str = str.replace(/\r/g, '')
    const lines = str.split('\n')
    const lxlrcLines = []
    const lrcLines = []

    for (const line of lines) {
      if (line.length < 6) continue
      let result = this.rxps.lineTime.exec(line)
      if (!result) continue

      const startTime = parseInt(result[1])
      let time = startTime
      let ms = (time % 1000).toString().padStart(3, '0')
      time /= 1000
      let m = parseInt(time / 60).toString().padStart(2, '0')
      time %= 60
      let s = parseInt(time).toString().padStart(2, '0')
      time = `${m}:${s}.${ms}`

      let words = line.replace(this.rxps.lineTime, '')

      lrcLines.push(`[${time}]${words.replace(this.rxps.wordTimeAll, '')}`)

      let times = words.match(this.rxps.wordTimeAll)
      if (!times) continue
      times = times.map(time => {
        const result = /\((\d+),(\d+)\)/.exec(time)
        return `<${Math.trunc(parseInt(result[1]) - startTime)},${result[2]}>`
      })
      const wordArr = words.split(this.rxps.wordTime)
      const newWords = times.map((time, index) => `${time}${wordArr[index]}`).join('')
      lxlrcLines.push(`[${time}]${newWords}`)
    }
    return {
      lyric: lrcLines.join('\n'),
      lxlyric: lxlrcLines.join('\n'),
    }
  },
}
if (op === 'decodeMrc') {
  if (typeof p !== 'string') throw Error('无效的 MRC 数据')
  const data = p.length < MIN_LENGTH ? p : p.trim()
  if (data.length >= MIN_LENGTH && (data.length % 16 || /[^0-9a-f]/i.test(data))) throw Error('无效的 MRC 数据')
  const plain = decrypt(data)
  return lyricResult({plain, ...mrcTools.parseLyric(plain)})
}
if (op === 'tags') {
  const group = (g, parent) => g.content.map(({texts: [name, id]}) => onlineTag(id, name, undefined, parent))
  return result({tags: p.slice(1).flatMap(g => group(g, g.header.title)), hotTag: group(p[0])})
}
if (op === 'summaries') {
  if (!p.contents) return result(p.contentItemList[1].itemList.map(i =>
    onlineSummary(i.logEvent.contentId, i.title, i.imageUrl, '', '', undefined, undefined, undefined, i.barList?.[0]?.title)))
  const seen = new Set(), list = []
  function visit(rows) {
    for (const i of rows) {
      if (i.contents) visit(i.contents)
      else if (i.resType == '2021' && !seen.has(i.resId)) {
        seen.add(i.resId)
        list.push(onlineSummary(i.resId, i.txt, i.img, '', i.txt2))
      }
    }
  }
  visit(p.contents)
  return result(list)
}
if (op === 'comments') {
  const map = i => onlineComment(i.commentId ?? i.replyId, i.commentInfo ?? i.replyInfo,
    i.user?.nickName, i.user?.middleIcon || i.user?.bigIcon || i.user?.smallIcon, i.commentTime ?? i.replyTime,
    i.opNumItem?.thumbNum, (i.replyComments ?? []).map(map), undefined, i)
  return result(p.map(map))
}
"""#
}
