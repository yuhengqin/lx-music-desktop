// 纯函数沿用旧版 kw 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let kw = #"""
const onlineSource = 'kw'
if (op === 'boards') {
  return result([
    ["93","飙升榜"],
    ["17","新歌榜"],
    ["16","热歌榜"],
    ["158","抖音热歌榜"],
    ["292","铃声榜"],
    ["284","热评榜"],
    ["290","ACG新歌榜"],
    ["286","台湾KKBOX榜"],
    ["279","冬日暖心榜"],
    ["281","巴士随身听榜"],
    ["255","KTV点唱榜"],
    ["280","家务进行曲榜"],
    ["282","熬夜修仙榜"],
    ["283","枕边轻音乐榜"],
    ["278","古风音乐榜"],
    ["264","Vlog音乐榜"],
    ["242","电音榜"],
    ["187","流行趋势榜"],
    ["204","现场音乐榜"],
    ["186","ACG神曲榜"],
    ["185","最强翻唱榜"],
    ["26","经典怀旧榜"],
    ["104","华语榜"],
    ["182","粤语榜"],
    ["22","欧美榜"],
    ["184","韩语榜"],
    ["183","日语榜"],
    ["145","会员畅听榜"],
    ["153","网红新歌榜"],
    ["64","影视金曲榜"],
    ["176","DJ嗨歌榜"],
    ["106","真声音"],
    ["12","Billboard榜"],
    ["49","iTunes音乐榜"],
    ["180","beatport电音榜"],
    ["13","英国UK榜"],
    ["164","百大DJ榜"],
    ["246","YouTube音乐排行榜"],
    ["265","韩国Genie榜"],
    ["14","韩国M-net榜"],
    ["8","香港电台榜"],
    ["15","日本公信榜"],
    ["151","腾讯音乐人原创榜"]
  ].map(([bangid, name]) => ({id: onlineSource + '__' + bangid, bangid, name, source: onlineSource})))
}
const formatSinger = value => decodeName(value).replace(/&/g, '、')
if (op === 'tracks') {
  const bitrates = { 4000: 'flac24bit', 2000: 'flac', 320: '320k', 128: '128k' }
  return result(p.map(item => {
    if (!item.N_MINFO) throw Error('缺少字段 N_MINFO')
    const types = []
    for (const info of item.N_MINFO.split(';')) {
      const match = /level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/.exec(info)
      if (match && bitrates[match[2]]) types.push({ type: bitrates[match[2]], size: match[4] })
    }
    return {
      name: decodeName(item.SONGNAME), singer: formatSinger(item.ARTIST),
      albumName: decodeName(item.ALBUM), albumId: item.ALBUMID, interval: formatPlayTime(parseInt(item.DURATION)),
      versionHints: [item.SUBTITLE, item.ALIAS], types: types.reverse()
    }
  }))
}
if (op === 'info') {
  return result(p.map(item => ({
    name: decodeName(item.name), singer: formatSinger(item.artist), img: item.pic,
    albumName: decodeName(item.album), albumId: item.albumid ?? item.albumId, interval: formatPlayTime(item.duration)
  })))
}
if (op === 'album') {
  const raw = typeof p === 'string' ? p.replace(/('(?=(,\s*')))|('(?=:))|((?<=([:,]\s*))')|((?<={)')|('(?=}))/g, '"') : json
  const album = typeof p === 'string' ? JSON.parse(raw) : p
  // 原始编号和曲目由宿主按 JSON 原文读取，只有展示字段使用 JS 解码。
  const display = result({ name: decodeName(album.name), info: decodeName(album.info), artist: decodeName(album.artist) })
  return '{"raw":' + raw + ',"display":' + display + '}'
}
if (op === 'wbdEncode' || op === 'wbdDecode') {
  const key = hex([112, 87, 39, 61, 199, 250, 41, 191, 57, 68, 45, 114, 221, 94, 140, 228])
  if (op === 'wbdDecode') return result(JSON.parse(text(aesDecrypt(unbase64(decodeURIComponent(p)), key))))
  const appId = 'y67sprxhhpws'
  const data = base64(aesEncrypt(utf8(result(p.data)), key))
  const sign = md5(appId + data + p.time).toUpperCase()
  return result('data=' + encodeURIComponent(data) + '&time=' + p.time + '&appId=' + appId + '&sign=' + sign)
}
const lrcTools = {
  rxps: {
    wordLine: /^(\[\d{1,2}:.*\d{1,4}])\s*(\S+(?:\s+\S+)*)?\s*/,
    tagLine: /\[(ver|ti|ar|al|offset|by|kuwo):\s*(\S+(?:\s+\S+)*)\s*]/,
    wordTimeAll: /<(-?\d+),(-?\d+)(?:,-?\d+)?>/g,
    wordTime: /<(-?\d+),(-?\d+)(?:,-?\d+)?>/,
  },
  offset: 1,
  offset2: 1,
  isOK: false,
  lines: [],
  tags: [],
  getWordInfo(str, str2, prevWord) {
    const offset = parseInt(str)
    const offset2 = parseInt(str2)
    let startTime = Math.trunc(Math.abs((offset + offset2) / (this.offset * 2)))
    let endTime = Math.trunc(Math.abs((offset - offset2) / (this.offset2 * 2)) + startTime)
    if (prevWord) {
      if (startTime < prevWord.endTime) {
        prevWord.endTime = startTime
        if (prevWord.startTime > prevWord.endTime) {
          prevWord.startTime = prevWord.endTime
        }

        prevWord.newTimeStr = `<${prevWord.startTime},${Math.trunc(prevWord.endTime - prevWord.startTime)}>`
      }
    }
    return {
      startTime,
      endTime,
      timeStr: `<${startTime},${Math.trunc(endTime - startTime)}>`,
    }
  },
  parseLine(line) {
    if (line.length < 6) return
    let result = this.rxps.wordLine.exec(line)
    if (result) {
      const time = result[1]
      let words = result[2]
      if (words == null) {
        words = ''
      }
      const wordTimes = words.match(this.rxps.wordTimeAll)
      if (!wordTimes) return
      let preTimeInfo
      for (const timeStr of wordTimes) {
        const result = this.rxps.wordTime.exec(timeStr)
        const wordInfo = this.getWordInfo(result[1], result[2], preTimeInfo)
        words = words.replace(timeStr, wordInfo.timeStr)
        if (preTimeInfo?.newTimeStr) words = words.replace(preTimeInfo.timeStr, preTimeInfo.newTimeStr)
        preTimeInfo = wordInfo
      }
      this.lines.push(time + words)
      return
    }
    result = this.rxps.tagLine.exec(line)
    if (!result) return
    if (result[1] == 'kuwo') {
      let content = result[2]
      if (content != null && content.includes('][')) {
        content = content.substring(0, content.indexOf(']['))
      }
      const valueOf = parseInt(content, 8)
      this.offset = Math.trunc(valueOf / 10)
      this.offset2 = Math.trunc(valueOf % 10)
      if (this.offset == 0 || Number.isNaN(this.offset) || this.offset2 == 0 || Number.isNaN(this.offset2)) {
        this.isOK = false
      }
    } else {
      this.tags.push(line)
    }
  },
  parse(lrc) {
    const lines = lrc.split(/\r\n|\r|\n/)
    const tools = Object.create(this)
    tools.isOK = true
    tools.offset = 1
    tools.offset2 = 1
    tools.lines = []
    tools.tags = []

    for (const line of lines) {
      if (!tools.isOK) throw new Error('无效的逐字时间')
      tools.parseLine(line)
    }
    if (!tools.lines.length) return ''
    let lrcs = tools.lines.join('\n')
    if (tools.tags.length) lrcs = `${tools.tags.join('\n')}\n${lrcs}`
    return lrcs
  },
}
const timeExp = /^\[([\d:.]*)\]{1}/g
const existTimeExp = /\[\d{1,2}:.*\d{1,4}]/
const lyricxTag = /^<-?\d+,-?\d+>/
const lyricTools = {
  sortLrcArr(arr) {
    const lrcSet = new Set()
    let lrc = []
    let lrcT = []

    let isLyricx = false
    for (const item of arr) {
      if (lrcSet.has(item.time)) {
        if (lrc.length < 2) continue
        const tItem = lrc.pop()
        tItem.time = lrc[lrc.length - 1].time
        lrcT.push(tItem)
        lrc.push(item)
      } else {
        lrc.push(item)
        lrcSet.add(item.time)
      }
      if (!isLyricx && lyricxTag.test(item.text)) isLyricx = true
    }

    if (!isLyricx && lrcT.length > lrc.length * 0.3 && lrc.length - lrcT.length > 6) {
      throw new Error('无效的翻译时间')
    }

    return {
      lrc,
      lrcT,
    }
  },
  transformLrc(tags, lrclist) {
    return `${tags.join('\n')}\n${lrclist ? lrclist.map(l => `[${l.time}]${l.text}\n`).join('') : '暂无歌词'}`
  },
  parseLrc(lrc) {
    const lines = lrc.split(/\r\n|\r|\n/)
    let tags = []
    let lrcArr = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim()
      let result = timeExp.exec(line)
      if (result) {
        const text = line.replace(timeExp, '').trim()
        let time = RegExp.$1
        if (/\.\d\d$/.test(time)) time += '0'
        lrcArr.push({
          time,
          text,
        })
      } else if (lrcTools.rxps.tagLine.test(line)) {
        tags.push(line)
      }
    }
    const lrcInfo = this.sortLrcArr(lrcArr)
    return {
      lyric: decodeName(this.transformLrc(tags, lrcInfo.lrc)),
      tlyric: lrcInfo.lrcT.length ? decodeName(this.transformLrc(tags, lrcInfo.lrcT)) : '',
    }
  },
}
if (op === 'decodeLyric') {
  const raw = unbase64(p.raw)
  const end = raw.indexOf('0d0a0d0a')
  if (end < 20 || end % 2 || text(raw.slice(0, 20)).toLowerCase() !== 'tp=content') throw Error('无效的酷我歌词头')
  const data = inflate(raw.slice(end + 8))
  const lrc = p.lyricx ? text(xor(unbase64(data), bytes(utf8('yeelion')))) : data
  const info = lyricTools.parseLrc(lrc)
  if (info.tlyric) info.tlyric = info.tlyric.replace(lrcTools.rxps.wordTimeAll, '')
  try { info.lxlyric = lrcTools.parse(info.lyric) } catch { info.lxlyric = '' }
  info.lyric = info.lyric.replace(lrcTools.rxps.wordTimeAll, '')
  if (!existTimeExp.test(info.lyric)) throw Error('无效的酷我歌词时间')
  return lyricResult(info)
}
if (op === 'boardTracks' || op === 'listTracks') {
  const quality = {'128': '128k', '320': '320k', '2000': 'flac', '4000': 'flac24bit'}
  return result(p.map(item => {
    const board = op === 'boardTracks'
    let types = []
    if (item.formats != null && !board && item.N_MINFO == null) {
      const formats = item.formats.split('|')
      types = ['MP3128', 'MP3H', 'ALFLAC', 'HIRFLAC'].flatMap((f,i) =>
        formats.includes(f) ? [{type: ['128k', '320k', 'flac', 'flac24bit'][i]}] : [])
    } else if (item.audios) {
      types = item.audios.flatMap(a => quality[a.bitrate] ? [{type: quality[a.bitrate], size: a.size?.toUpperCase()}] : []).reverse()
    } else {
      const seen = new Set()
      for (const part of (board ? item.n_minfo : item.N_MINFO)?.split(';') ?? []) {
        const m = /level:\w+,bitrate:(\d+),format:\w+,size:([\w.]+)/.exec(part)
        if (!m || !quality[m[1]] || (board && seen.has(m[1]))) continue
        seen.add(m[1])
        types.push({type: quality[m[1]], size: board ? m[2].toUpperCase() : m[2]})
      }
      const order = ['128k','320k','flac','flac24bit']
      if (board) types.sort((a,b) => order.indexOf(a.type) - order.indexOf(b.type))
      else types.reverse()
    }
    return {name: decodeName(item.name), singer: item.artists ? formatSingerName(item.artists) : formatSinger(item.artist),
      albumName: decodeName(item.album), interval: formatPlayTime(parseInt(item.duration)), img: item.albumPic ?? item.pic, types}
  }))
}
if (op === 'tags') {
  const tag = (i, group) => onlineTag(onlineId(i.id) + '-' + onlineId(i.digest), i.name, group?.id, group?.name)
  return result({ tags: p.tags.flatMap(g => g.data.map(i => tag(i,g))), hotTag: p.hot.map(i => tag(i)) })
}
if (op === 'summaries' || op === 'sections') {
  const rows = op === 'sections' ? p.flatMap(g => g.list.filter(i => ['songlist','list','album'].includes(i.type))) : p
  return result(rows.map(i => onlineSummary('digest-' + onlineId(i.digest) + '__' + onlineId(i.id),
    i.name, i.img, i.uname, i.desc, i.listencnt, i.total)))
}
if (op === 'comments') {
  const map = i => onlineComment(i.id, i.msg, i.u_name, i.u_pic, i.time, i.like_num,
    (i.child_comments ?? []).map(map), i.time == null ? null : Number(i.time) * 1000, i)
  return result(p.map(i => map(i.mpic ? {...i, mpic: decodeURIComponent(i.mpic)} : i)))
}
"""#
}
