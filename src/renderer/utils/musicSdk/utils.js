import crypto from 'crypto'
import dns from 'dns'
import { decodeName, formatPlayCount } from '@renderer/utils'

export const toMD5 = str => crypto.createHash('md5').update(str).digest('hex')

// 只在总数明确为零或请求超出末页时允许平台省略列表。先检查原始页，避免误判过滤后的空结果。
export const readSearchPage = (items, count, page, limit) => {
  const total = typeof count === 'string' && /^\d+$/.test(count.trim()) ? Number(count) : count
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('搜索结果总数无效')
  const expected = (page - 1) * limit < total
  if (items == null && !expected) return { items: [], total }
  if (!Array.isArray(items) || (expected && !items.length)) throw new Error('搜索结果列表缺失')
  return { items, total }
}

// 排序使用原始次数，展示才换算成万、亿。未知播放量不显示为零。
export const playlistPlayCount = raw => {
  const playCount = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
  if (!Number.isSafeInteger(playCount) || playCount < 0) return {}
  return { playCount, play_count: formatPlayCount(playCount) }
}


const ipMap = new Map()
export const getHostIp = hostname => {
  const result = ipMap.get(hostname)
  if (typeof result === 'object') return result
  if (result === true) return
  ipMap.set(hostname, true)
  // console.log(hostname)
  dns.lookup(hostname, {
    // family: 4,
    all: false,
  }, (err, address, family) => {
    if (err) return console.log(err)
    // console.log(address, family)
    ipMap.set(hostname, { address, family })
  })
}

export const dnsLookup = (hostname, options, callback) => {
  const result = getHostIp(hostname)
  if (result) return callback(null, result.address, result.family)

  dns.lookup(hostname, options, callback)
}


/**
 * 格式化歌手
 * @param singers 歌手数组
 * @param nameKey 歌手名键值
 * @param join 歌手分割字符
 */
export const formatSingerName = (singers, nameKey = 'name', join = '、') => {
  if (Array.isArray(singers)) {
    const singer = []
    singers.forEach(item => {
      let name = item[nameKey]
      if (!name) return
      singer.push(name)
    })
    return decodeName(singer.join(join))
  }
  return decodeName(String(singers ?? ''))
}
