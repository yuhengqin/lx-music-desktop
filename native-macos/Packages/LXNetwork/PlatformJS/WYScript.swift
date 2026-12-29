// 纯函数沿用旧版 wy 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let wy = #"""
if (op === 'weapi') {
  const base62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const key = p.secretKey == null
    ? bytes(host('randomBytes', '16')).map(n => base62.charCodeAt(n % 62))
    : bytes(utf8(p.secretKey))
  if (key.length !== 16) throw Error('无效的网易临时密钥长度')
  const iv = utf8('0102030405060708')
  const first = base64(aesEncrypt(utf8(result(p.data)), utf8('0CoJUm6Qyw8W8jud'), iv))
  const params = base64(aesEncrypt(utf8(first), hex(key), iv))
  return result({params, encSecKey: host('rsaPublicEncryptNoPadding', hex(key.reverse()))})
}
if (op === 'linuxapi') {
  return result({eparams: aesEncrypt(utf8(result(p)), utf8('rFgB&h#%2?^eDg:Q')).toUpperCase()})
}
if (op === 'eapi') {
  const data = typeof p.data === 'object' ? result(p.data) : p.data
  const digest = md5('nobody' + p.url + 'use' + data + 'md5forencrypt')
  return result({params: aesEncrypt(utf8([p.url, data, digest].join('-36cd479b6b5-')), utf8('e82ckenh8dichen8')).toUpperCase()})
}
if (op === 'eapiDecrypt') return result(text(aesDecrypt(p, utf8('e82ckenh8dichen8'))))
if (op === 'tracks' || op === 'info') {
  return result(p.map(item => {
    const types = []
    const add = (type, field) => types.push({ type, size: field ? sizeFormate(field.size) : null })
    const privilege = item.privilege
    if (privilege?.maxBrLevel === 'hires') add('flac24bit', item.hr)
    switch (privilege?.maxbr) {
      case 999000: add('flac', item.sq)
      case 320000: add('320k', item.h)
      case 192000: case 128000: add('128k', item.l)
    }
    return {
      name: item.pc ? item.pc.sn : item.name, albumName: item.pc ? item.pc.alb : item.al?.name,
      singer: item.pc ? item.pc.ar : (Array.isArray(item.ar) ? item.ar : [])
        .map(s => s?.name).filter(n => typeof n === 'string').join('、'),
      img: item.al?.picUrl, interval: formatPlayTime(item.dt / 1000), types: types.reverse(), versionHints: item.alia,
      recordingBytes: item.pc ? undefined : {hq: item.h?.size, lossless: [item.sq?.size, item.hr?.size]}
    }
  }))
}
const parseTools = {
  rxps: {
    info: /^{"/,
    lineTime: /^\[(\d+),\d+\]/,
    wordTime: /\(\d+,\d+,\d+\)/,
    wordTimeAll: /(\(\d+,\d+,\d+\))/g,
    timeMs2: /\[\d+:\d+\.\d{2}]/,
    timeMs3: /\[\d+:\d+\.\d{3}]/,
  },
  msFormat(timeMs, pad3 = true) {
    if (Number.isNaN(timeMs)) return ''
    let ms = (timeMs % 1000).toString().padStart(pad3 ? 3 : 2, '0')
    if (!pad3 && ms.length > 2) ms = ms.slice(0, 2)
    timeMs /= 1000
    let m = parseInt(timeMs / 60).toString().padStart(2, '0')
    timeMs %= 60
    let s = parseInt(timeMs).toString().padStart(2, '0')
    return `[${m}:${s}.${ms}]`
  },
  parseLyric(lines) {
    const lxlrcLines = []
    const lrcLines = []

    for (let line of lines) {
      line = line.trim()
      let result = this.rxps.lineTime.exec(line)
      if (!result) {
        if (line.startsWith('[offset')) {
          lxlrcLines.push(line)
          lrcLines.push(line)
        }
        continue
      }

      const startMsTime = parseInt(result[1])
      const startTimeStr = this.msFormat(startMsTime)
      if (!startTimeStr) continue

      let words = line.replace(this.rxps.lineTime, '')

      lrcLines.push(`${startTimeStr}${words.replace(this.rxps.wordTimeAll, '')}`)

      let times = words.match(this.rxps.wordTimeAll)
      if (!times) continue
      times = times.map(time => {
        const result = /\((\d+),(\d+),\d+\)/.exec(time)
        return `<${Math.trunc(Math.max(parseInt(result[1]) - startMsTime, 0))},${result[2]}>`
      })
      const wordArr = words.split(this.rxps.wordTime)
      wordArr.shift()
      const newWords = times.map((time, index) => `${time}${wordArr[index]}`).join('')
      lxlrcLines.push(`${startTimeStr}${newWords}`)
    }
    return {
      lyric: lrcLines.join('\n'),
      lxlyric: lxlrcLines.join('\n'),
    }
  },
  parseHeaderInfo(str) {
    str = str.trim()
    str = str.replace(/\r/g, '')
    if (!str) return null
    const isPad3 = this.rxps.timeMs3.test(str) || !this.rxps.timeMs2.test(str)
    const lines = str.split('\n')
    return lines.map(line => {
      if (!this.rxps.info.test(line)) return line
      try {
        const info = JSON.parse(line)
        const timeTag = this.msFormat(info.t, isPad3)
        return timeTag ? `${timeTag}${info.c.map(t => t.tx).join('')}` : ''
      } catch {
        return ''
      }
    })
  },
  getIntv(interval) {
    if (!interval) return 0
    if (!interval.includes('.')) interval += '.0'
    let arr = interval.split(/:|\./)
    while (arr.length < 3) arr.unshift('0')
    const [m, s, ms] = arr
    return parseInt(m) * 3600000 + parseInt(s) * 1000 + parseInt(ms)
  },
  fixTimeTag(lrc, targetlrc) {
    let lrcLines = lrc.split('\n')
    const targetlrcLines = targetlrc.split('\n')
    const timeRxp = /^\[([\d:.]+)\]/
    let temp = []
    let newLrc = []
    targetlrcLines.forEach((line) => {
      const result = timeRxp.exec(line)
      if (!result) return
      const words = line.replace(timeRxp, '')
      if (!words.trim()) return
      const t1 = this.getIntv(result[1])

      while (lrcLines.length) {
        const lrcLine = lrcLines.shift()
        const lrcLineResult = timeRxp.exec(lrcLine)
        if (!lrcLineResult) continue
        const t2 = this.getIntv(lrcLineResult[1])
        if (Math.abs(t1 - t2) < 100) {
          const lrc = line.replace(timeRxp, lrcLineResult[0]).trim()
          if (!lrc) continue
          newLrc.push(lrc)
          break
        }
        temp.push(lrcLine)
      }
      lrcLines = [...temp, ...lrcLines]
      temp = []
    })
    return newLrc.join('\n')
  },
  parse(ylrc, ytlrc, yrlrc, lrc, tlrc, rlrc) {
    const info = {
      lyric: '',
      tlyric: '',
      rlyric: '',
      lxlyric: '',
    }
    if (ylrc) {
      let lines = this.parseHeaderInfo(ylrc)
      if (lines) {
        const result = this.parseLyric(lines)
        if (ytlrc) {
          const lines = this.parseHeaderInfo(ytlrc)
          if (lines) {
            info.tlyric = this.fixTimeTag(result.lyric, lines.join('\n'))
          }
        }
        if (yrlrc) {
          const lines = this.parseHeaderInfo(yrlrc)
          if (lines) {
            info.rlyric = this.fixTimeTag(result.lyric, lines.join('\n'))
          }
        }

        const timeRxp = /^\[[\d:.]+\]/
        const headers = lines.filter(l => timeRxp.test(l)).join('\n')
        info.lyric = `${headers}\n${result.lyric}`
        info.lxlyric = result.lxlyric
        return info
      }
    }
    if (lrc) {
      const lines = this.parseHeaderInfo(lrc)
      if (lines) info.lyric = lines.join('\n')
    }
    if (tlrc) {
      const lines = this.parseHeaderInfo(tlrc)
      if (lines) info.tlyric = lines.join('\n')
    }
    if (rlrc) {
      const lines = this.parseHeaderInfo(rlrc)
      if (lines) info.rlyric = lines.join('\n')
    }

    return info
  },
}

const fixTimeLabel = (lrc, tlrc, romalrc) => {
  if (lrc) {
    let newLrc = lrc.replace(/\[(\d{2}:\d{2}):(\d{2})]/g, '[$1.$2]')
    let newTlrc = tlrc?.replace(/\[(\d{2}:\d{2}):(\d{2})]/g, '[$1.$2]') ?? tlrc
    if (newLrc != lrc || newTlrc != tlrc) {
      lrc = newLrc
      tlrc = newTlrc
      if (romalrc) romalrc = romalrc.replace(/\[(\d{2}:\d{2}):(\d{2,3})]/g, '[$1.$2]').replace(/\[(\d{2}:\d{2}\.\d{2})0]/g, '[$1]')
    }
  }

  return { lrc, tlrc, romalrc }
}


if (op === 'parseLyric') {
  const fixed = fixTimeLabel(p.lrc?.lyric, p.tlyric?.lyric, p.romalrc?.lyric)
  const info = parseTools.parse(p.yrc?.lyric, p.ytlrc?.lyric, p.yromalrc?.lyric, fixed.lrc, fixed.tlrc, fixed.romalrc)
  return lyricResult(info)
}
"""#
}
