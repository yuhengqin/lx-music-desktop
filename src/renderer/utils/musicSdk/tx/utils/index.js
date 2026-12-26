
import { httpFetch } from '../../platformRequest'
import { zzcSign } from './crypto'

// QQ 歌单和榜单按整份返回。每条明细须能生成唯一的本地歌曲 ID，旧响应可缺省总数。
export const isCompleteSnapshot = (songs, ...counts) => {
  const mids = new Set()
  for (const { mid } of songs) {
    if (typeof mid !== 'string' || !mid.trim() || mids.has(mid)) return false
    mids.add(mid)
  }
  return counts.every(count => {
    if (count == null) return true
    if (typeof count === 'string' && /^\d+$/.test(count.trim())) count = Number(count)
    return count === songs.length
  })
}

export const signRequest = async(data, options) => {
  // console.log(data)
  const sign = await zzcSign(JSON.stringify(data))
  // console.log('sign', sign)
  return httpFetch(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${sign}`, {
    signal: options?.signal,
    method: 'post',
    headers: {
      'User-Agent': 'QQMusic 14090508(android 12)',
    },
    body: data,
  }).promise
}
