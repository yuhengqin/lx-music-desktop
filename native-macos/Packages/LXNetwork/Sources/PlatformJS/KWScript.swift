// 纯函数沿用旧版 kw 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let kw = #"""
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
  const album = typeof p === 'string' ? JSON.parse(p.replace(/('(?=(,\s*')))|('(?=:))|((?<=([:,]\s*))')|((?<={)')|('(?=}))/g, '"')) : p
  return result({ ...album, name: decodeName(album.name), info: decodeName(album.info), artist: decodeName(album.artist) })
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
"""#
}
