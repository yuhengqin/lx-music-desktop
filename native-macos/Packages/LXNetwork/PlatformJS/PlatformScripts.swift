import Foundation
import LXNetwork

enum PlatformScripts {
    static func source(for platform: PlatformID) -> String {
        let code: String
        switch platform {
        case .kw: code = kw
        case .kg: code = kg
        case .tx: code = tx
        case .wy: code = wy
        case .mg: code = mg
        }
        return common + "\n" + code + "\n" + #"""
        if (op === 'summary') {
          const desc = onlineSource === 'tx' ? decodeName(p.desc).replace(/<br>/g, '\n') : p.desc
          return result(onlineSummary(p.id, p.name, p.img, p.author, desc, p.count, p.total))
        }
        throw Error('未知平台操作')
        })
        """#
    }

    // 可信代码只接收局部闭包。请求数据始终从参数解码，不拼接进源码。
    private static let common = #"""
(function (primitive, op, json) {
'use strict'
const p = JSON.parse(json)
const result = JSON.stringify
function host(name, value, key = '', iv = '') {
  const output = primitive(name, value, key, iv)
  if (output == null) throw Error('无效的宿主输入')
  return output
}
const md5 = text => host('md5', text)
const utf8 = text => host('utf8', text)
const text = hex => host('text', hex)
const base64 = hex => host('base64', hex)
const unbase64 = data => host('unbase64', data.replace(/\s/g, ''))
const hexTable = Array.from({length: 256}, (_, n) => n.toString(16).padStart(2, '0'))
function hex(bytes) {
  let data = ''
  for (const byte of bytes) data += hexTable[byte]
  return data
}
function bytes(data) {
  if (typeof data !== 'string' || data.length % 2 || /[^a-fA-F0-9]/.test(data)) throw Error('无效的十六进制')
  const buffer = new Uint8Array(data.length / 2)
  for (let i = 0; i < data.length; i += 2) buffer[i / 2] = parseInt(data.slice(i, i + 2), 16)
  return buffer
}
function xor(data, key) {
  const buffer = bytes(data)
  for (let i = 0; i < buffer.length; i++) buffer[i] ^= key[i % key.length]
  return hex(buffer)
}
const aesEncrypt = (data, key, iv = '') => host('aesEncrypt', data, key, iv)
const aesDecrypt = (data, key, iv = '') => host('aesDecrypt', data, key, iv)
const inflate = (data, mode = '') => host('zlibInflate', data, mode)
const encodeNames = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#039;': "'" }
// 酷狗歌词沿用公共歌词工具的有限映射，不解析标签或任意数字实体。
const decodeLyricName = (str = '') => str.replace(/(?:&amp;|&lt;|&gt;|&quot;|&apos;|&#039;|&nbsp;)/g, s => encodeNames[s])
// 渲染端取 HTML 的 textContent。先去除标记再解码，保留转义的尖括号与逐字时间标签。
function decodeName(str) {
  if (!str) return ''
  return String(str)
    .replace(/<!--[\s\S]*?-->|<\/?[a-zA-Z][\w:-]*(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/g, '')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#(?:[xX][0-9a-fA-F]+|\d+));/g, entity => {
      if (entity === '&nbsp;') return '\u00a0'
      if (entity[1] !== '#') return encodeNames[entity]
      const code = entity[2].toLowerCase() === 'x' ? parseInt(entity.slice(3, -1), 16) : parseInt(entity.slice(2, -1), 10)
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code) : '\ufffd'
    })
}
const formatSingerName = (singers, key = 'name') => decodeName(Array.isArray(singers)
  ? singers.map(item => item?.[key]).filter(Boolean).join('、') : String(singers ?? ''))
function formatPlayTime(time) {
  if (time == null || !Number.isFinite(+time)) return null
  const m = Math.trunc(time / 60), s = Math.trunc(time % 60)
  return !m && !s ? '--/--' : String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
}
function sizeFormate(size) {
  if (!size) return '0 B'
  const n = Math.floor(Math.log(size) / Math.log(1024))
  return (size / 1024 ** n).toFixed(2) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][n]
}
function lyricResult(info) {
  if (!info.lyric?.trim()) throw Error('无效的歌词内容')
  return result({ tlyric: '', rlyric: '', lxlyric: '', ...info })
}

// 在线内容只向宿主交付展示字段。必填标识缺失时不能生成 "undefined" 或被舍入的数字键。
function onlineId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string' && value.trim()) return value
  throw Error('缺少字段 id')
}
function onlineNumber(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function onlineDate(value, withTime = false) {
  if (!value) return undefined
  if (typeof value === 'string' && !value.includes('T')) value = value.split('.')[0].replace(/-/g, '/')
  const date = new Date(value)
  if (isNaN(date)) return undefined
  const pad = n => String(n).padStart(2, '0')
  const day = [date.getFullYear(), pad(date.getMonth()+1), pad(date.getDate())].join('-')
  return withTime ? day + ' ' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':') : day
}
function onlineTag(id, name, parentId, parentName) {
  return { id: onlineId(id), name: onlineId(name), parentId: parentId == null ? undefined : onlineId(parentId),
    parentName, source: onlineSource }
}
function onlineSummary(id, name, img, author, desc, count, total, time, display) {
  const playCount = onlineNumber(count)
  const playCountText = display || (playCount == null ? undefined : playCount > 100000000
    ? Math.trunc(playCount / 10000000) / 10 + '亿'
    : playCount > 10000 ? Math.trunc(playCount / 1000) / 10 + '万' : String(playCount))
  return { id: onlineId(id), name: onlineId(name), source: onlineSource, img, author, desc, playCount,
    playCountText: playCountText == null ? undefined : String(playCountText), total: onlineNumber(total), time }
}
function onlineComment(id, text, userName, avatar, time, liked, replies = [], ms = time, raw = {}) {
  let timeStr
  if (ms != null && ms !== '') {
    if (typeof ms === 'string') ms = /^\d+$/.test(ms) ? Number(ms) : Date.parse(ms.replace(' ', 'T'))
    const age = Math.trunc((Date.now() - ms) / 1000)
    timeStr = age < 60 ? age + ' 秒前' : age < 3600 ? Math.trunc(age/60) + ' 分钟前'
      : age < 86400 ? Math.trunc(age/3600) + ' 小时前' : onlineDate(ms, true)
  }
  const images = Array.isArray(raw.images) ? raw.images.map(i => typeof i === 'string' ? i : i?.url) : []
  if (raw.Pic || raw.mpic) images.push(raw.Pic || raw.mpic)
  const location = raw.ipLocation?.location || raw.Location || raw.location
  return { id: onlineId(id), text: text ?? '', userName: userName ?? '', avatar,
    time: time == null ? undefined : String(time), timeStr, likedCount: onlineNumber(liked), replies,
    images: images.filter(url => typeof url === 'string' && url.length), location: typeof location === 'string' && location || undefined }
}
"""#
}
