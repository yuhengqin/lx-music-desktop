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
        return common + "\n" + code + "\nthrow Error('未知平台操作')\n})"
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
"""#
}
