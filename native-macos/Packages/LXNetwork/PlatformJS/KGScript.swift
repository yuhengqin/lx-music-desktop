// 纯函数沿用旧版 kg 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let kg = #"""
const onlineSource = 'kg'
if (op === 'boards') {
  return result([
    ["8888","TOP500"],
    ["6666","飙升榜"],
    ["59703","蜂鸟流行音乐榜"],
    ["52144","抖音热歌榜"],
    ["52767","快手热歌榜"],
    ["24971","DJ热歌榜"],
    ["23784","网络红歌榜"],
    ["44412","说唱先锋榜"],
    ["31308","内地榜"],
    ["33160","电音榜"],
    ["31313","香港地区榜"],
    ["51341","民谣榜"],
    ["54848","台湾地区榜"],
    ["31310","欧美榜"],
    ["33162","ACG新歌榜"],
    ["31311","韩国榜"],
    ["31312","日本榜"],
    ["49225","80后热歌榜"],
    ["49223","90后热歌榜"],
    ["49224","00后热歌榜"],
    ["33165","粤语金曲榜"],
    ["33166","欧美金曲榜"],
    ["33163","影视金曲榜"],
    ["51340","伤感榜"],
    ["35811","会员专享榜"],
    ["37361","雷达榜"],
    ["21101","分享榜"],
    ["46910","综艺新歌榜"],
    ["30972","酷狗音乐人原创榜"],
    ["60170","闽南语榜"],
    ["65234","儿歌榜"],
    ["4681","美国BillBoard榜"],
    ["25028","Beatport电子舞曲榜"],
    ["4680","英国单曲榜"],
    ["38623","韩国Melon音乐榜"],
    ["42807","joox本地热歌榜"],
    ["36107","小语种热歌榜"],
    ["4673","日本公信榜"],
    ["46868","日本SPACE SHOWER榜"],
    ["42808","KKBOX风云榜"],
    ["60171","越南语榜"],
    ["60172","泰语榜"],
    ["59895","R&B榜"],
    ["59896","摇滚榜"],
    ["59897","爵士榜"],
    ["59898","乡村音乐榜"],
    ["59900","纯音乐榜"],
    ["59899","古典榜"],
    ["22603","5sing音乐榜"],
    ["21335","繁星音乐榜"],
    ["33161","古风新歌榜"]
  ].map(([bangid, name]) => ({id: onlineSource + '__' + bangid, bangid, name, source: onlineSource})))
}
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
if (op === 'tracks' || op === 'info' || op === 'listTracks') {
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
if (op === 'boardTracks') {
  return result(p.map(i => {
    const sizes = [i.filesize, i['320filesize'], i.sqfilesize, i.filesize_high]
    const hashes = [i.hash, i['320hash'], i.sqhash, i.hash_high]
    const types = ['128k','320k','flac','flac24bit'].flatMap((type,n) =>
      sizes[n] > 0 ? [{type, size: sizeFormate(sizes[n]), hash: hashes[n]}] : [])
    return {singer: formatSingerName(i.authors, 'author_name'), name: decodeName(i.songname),
      albumName: decodeName(i.remark), interval: formatPlayTime(i.duration), hash: i.hash, types}
  }))
}
if (op === 'tags') {
  return result({tags: Object.values(p.tagids).flatMap(g => g.data.map(i => onlineTag(i.id, i.name, i.parent_id, i.pname))),
    hotTag: p.hotTag.status == 1 ? Object.values(p.hotTag.data).map(i => onlineTag(i.special_id, i.special_name)) : []})
}
if (op === 'summaries') return result(p.map(i => onlineSummary('id_' + onlineId(i.specialid), i.specialname,
  i.img || i.imgurl, i.nickname, i.intro, i.play_count ?? i.total_play_count, i.songcount,
  onlineDate(i.publish_time || i.publishtime), i.total_play_count)))
if (op === 'specialHTML') {
  const entries = /global\.data\s*=\s*(\[[^\n]*?\])\s*;/.exec(p)
  if (!entries) throw Error('缺少字段 global.data')
  const meta = /\bglobal\s*=\s*(\{[\s\S]*?\})\s*(?:;|(?=global\.|<\/script>|$))/.exec(p)?.[1] ?? ''
  const name = /\bname["']?\s*:\s*"([^"]+)"/.exec(meta || p)?.[1]
  const img = /\bpic["']?\s*:\s*"([^"]+)"/.exec(meta || p)?.[1]
  // 只读歌单元数据和独立的全局字段赋值，不能将歌曲条目中的数量当成整单总数。
  let songcount
  const fields = meta + '\n' + (p.match(/\bglobal\.\w+\s*=\s*[^;{\[\n]+;/g) ?? []).join('\n')
  for (const m of fields.matchAll(/(?:[,{]\s*["']?|\bglobal\.)(?:song_?(?:count|num)|total(?:_?song_?(?:count|num)|_?count)?|count)["']?\s*[:=]\s*([^,};\n]*)/gi)) {
    const value = m[1].trim().replace(/^(['"])(.*)\1$/, '$2')
    const count = onlineNumber(value)
    if (count == null || (songcount != null && songcount !== count)) throw Error('无效的酷狗歌单总数')
    songcount = count
  }
  const desc = /id="specailIntroduceWrap">([\s\S]*?)<\/div>/.exec(p)?.[1]
  return result({name, img, desc: decodeName(desc), songcount, list: JSON.parse(entries[1])})
}
if (op === 'shareHTML') {
  const data = /var\s+phpParam\s*=\s*(\{[^\n]*?\})\s*;/.exec(p)
  if (!data) throw Error('缺少字段 phpParam')
  return result(JSON.parse(data[1]))
}
if (op === 'pcHTML') {
  const data = /var\s+dataFromSmarty\s*=\s*(\[[^\n]*?\])\s*(?:;|$|<)/.exec(p)
  if (!data) throw Error('缺少字段 dataFromSmarty')
  return result(JSON.parse(data[1]))
}
if (op === 'shareId') {
  const id = /"global_collection_id"\s*:\s*"(\w+)"/.exec(p)?.[1]
  const gcid = /"encode_(?:gic|src_gid)"\s*:\s*"(\w+)"/.exec(p)?.[1]
  return result({id, gcid})
}
if (op === 'comments') {
  return result(p.map(i => {
    let content = i.content ?? ''
    for (const at of i.atlist ?? []) content = content.replaceAll('[at=' + at.id + ']', '@' + at.name + ' ')
    const row = onlineComment(i.id, decodeName(content), i.user_name, i.user_pic, i.addtime, i.like?.likenum, [], undefined, i)
    return i.pcontent ? onlineComment(i.id, decodeName(i.pcontent), i.puser, null, null, null, [row]) : row
  }))
}
"""#
}
