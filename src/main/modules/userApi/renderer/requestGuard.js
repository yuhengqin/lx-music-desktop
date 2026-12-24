export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const MAX_REQUEST_TIMEOUT_MS = 60_000

const isBlockedIPv4 = (first, second) => {
  return first == 0 || first == 10 || first == 127 || first >= 224 ||
    (first == 100 && second >= 64 && second <= 127) ||
    (first == 169 && second == 254) ||
    (first == 172 && second >= 16 && second <= 31) ||
    (first == 192 && second == 168)
}

const isBlockedIPv6 = (host) => {
  // URL 已将内嵌 IPv4 转成十六进制，展开压缩段后再判断前缀。
  const [left, right] = host.split('::')
  const head = left ? left.split(':') : []
  const tail = right ? right.split(':') : []
  const words = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail].map(word => parseInt(word, 16))
  const first = words[0]
  if ((first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 || (first & 0xff00) == 0xff00) return true
  if (!words.slice(0, 5).every(word => word == 0)) return false
  // 兼容地址和映射地址共用 IPv4 规则，包含 :: 和 ::1。
  return (words[5] == 0 || words[5] == 0xffff) && isBlockedIPv4(words[6] >> 8, words[6] & 0xff)
}

export const validateUserApiUrl = (rawUrl) => {
  if (typeof rawUrl != 'string' || !rawUrl.length || rawUrl.length > 4096) return { ok: false, reason: 'Invalid request URL' }
  let url
  let host
  try {
    url = new URL(rawUrl)
    if (url.protocol != 'http:' && url.protocol != 'https:') return { ok: false, reason: 'Unsupported URL protocol' }
    host = url.hostname.toLowerCase().replace(/\.+$/, '')
    // 多个尾点会阻止 URL 自动规范化数字地址。
    if (host != url.hostname) host = new URL('http://' + host).hostname
  } catch {
    return { ok: false, reason: 'Invalid request URL' }
  }
  if (host == 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    (host.startsWith('[') && isBlockedIPv6(host.slice(1, -1))) ||
    (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isBlockedIPv4(...host.split('.').map(Number)))) {
    return { ok: false, reason: 'Local or reserved address is not allowed' }
  }
  return { ok: true, url }
}

export const normalizeRequestTimeout = timeout => typeof timeout == 'number' && Number.isFinite(timeout) && timeout > 0
  ? Math.min(Math.floor(timeout), MAX_REQUEST_TIMEOUT_MS)
  : MAX_REQUEST_TIMEOUT_MS

export const isValidUpdateAlertUrl = rawUrl => typeof rawUrl == 'string' && rawUrl.length <= 1024 && validateUserApiUrl(rawUrl).ok

export const createResponseSizeGuard = (maxBytes = MAX_RESPONSE_BYTES) => {
  let received = 0
  const check = bytes => bytes > maxBytes ? { ok: false, error: new Error('Response body size exceeded limit') } : { ok: true }
  return {
    checkContentLength(headers) {
      return check(Number(headers?.['content-length'] ?? headers?.['Content-Length']))
    },
    addChunk(chunk) {
      received += Buffer.byteLength(chunk)
      return check(received)
    },
  }
}
