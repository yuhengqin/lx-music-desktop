// 纯函数沿用旧版 kg 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let kg = #"""
const webKey = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
if (op === 'signatureParams') {
  const key = p.platform === 'web' ? webKey : 'OIlwieks28dk2k092lksi2UIkp'
  return result(md5(key + p.params.split('&').sort().join('') + p.body + key))
}
// 只保留 infSign 的 H5 签名分支，不引入厂商脚本的客户端调用、页面和导航对象。
if (op === 'infSign') {
  const params = { srcappid: '2919', clientver: '20000' }
  if (!p.isCDN) Object.assign(params, {clienttime: p.time, mid: p.time, uuid: p.time, dfid: '-'})
  const values = { ...params, ...p.params }
  const fields = Object.keys(values).sort().map(key => key + '=' + values[key])
  if (p.body) fields.push(typeof p.body === 'object' ? result(p.body) : p.body)
  return result(md5(webKey + fields.join('') + webKey))
}
if (op === 'tracks' || op === 'info') {
  return result(p.map(item => {
    const raw = item.audio_info
    const sizes = raw ? [raw.filesize, raw.filesize_320, raw.filesize_flac, raw.filesize_high]
      : [item.FileSize, item.HQFileSize, item.SQFileSize, item.ResFileSize]
    const hashes = raw ? [raw.hash, raw.hash_320, raw.hash_flac, raw.hash_high]
      : [item.FileHash, item.HQFileHash, item.SQFileHash, item.ResFileHash]
    const types = ['128k', '320k', 'flac', 'flac24bit'].flatMap((type, i) =>
      Number(sizes[i]) > 0 ? [{type, size: sizeFormate(+sizes[i]), hash: hashes[i]}] : [])
    if (raw) return {
      singer: decodeName(item.author_name), name: decodeName(item.songname), types, hash: raw.hash,
      albumName: decodeName(item.album_info?.album_name), interval: formatPlayTime(parseInt(raw.timelength) / 1000)
    }
    return {
      singer: decodeName(formatSingerName(item.Singers)), name: decodeName((item.OriSongName ?? '') + (item.Suffix ? ' ' + item.Suffix : '')),
      albumName: decodeName(item.AlbumName), hash: item.FileHash, interval: formatPlayTime(item.Duration), types,
      versionHints: [item.SongName, item.Subtitle, item.Auxiliary, item.OriOtherName, item.OtherName],
      recordingBytes: { hq: sizes[1], lossless: sizes.slice(2) }
    }
  }))
}
const headExp = /^.*\[id:\$\w+\]\n/

const parseLyric = str => {
  str = str.replace(/\r/g, '')
  if (headExp.test(str)) str = str.replace(headExp, '')
  let trans = str.match(/\[language:([\w=\\/+]+)\]/)
  let lyric
  let rlyric
  let tlyric
  if (trans) {
    str = str.replace(/\[language:[\w=\\/+]+\]\n/, '')
    let json = JSON.parse(text(unbase64(trans[1])))
    for (const item of json.content) {
      switch (item.type) {
        case 0:
          rlyric = item.lyricContent
          break
        case 1:
          tlyric = item.lyricContent
          break
      }
    }
  }
  let i = 0
  let lxlyric = str.replace(/\[((\d+),\d+)\].*/g, str => {
    let result = str.match(/\[((\d+),\d+)\].*/)
    let time = parseInt(result[2])
    let ms = (time % 1000).toString().padStart(3, '0')
    time /= 1000
    let m = parseInt(time / 60).toString().padStart(2, '0')
    time %= 60
    let s = parseInt(time).toString().padStart(2, '0')
    time = `${m}:${s}.${ms}`
    if (rlyric) rlyric[i] = `[${time}]${rlyric[i]?.join('') ?? ''}`
    if (tlyric) tlyric[i] = `[${time}]${tlyric[i]?.join('') ?? ''}`
    i++
    return str.replace(result[1], time)
  })
  rlyric = rlyric ? rlyric.join('\n') : ''
  tlyric = tlyric ? tlyric.join('\n') : ''
  lxlyric = lxlyric.replace(/<(\d+,\d+),\d+>/g, '<$1>')
  lxlyric = decodeLyricName(lxlyric)
  lyric = lxlyric.replace(/<\d+,\d+>/g, '')
  rlyric = decodeLyricName(rlyric)
  tlyric = decodeLyricName(tlyric)
  return {
    lyric,
    tlyric,
    rlyric,
    lxlyric,
  }
}
if (op === 'decodeKrc') {
  const raw = unbase64(p)
  if (!raw.startsWith('6b726331')) throw Error('无效的 KRC 头')
  const key = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69]
  return lyricResult(parseLyric(inflate(xor(raw.slice(8), key))))
}
"""#
}
