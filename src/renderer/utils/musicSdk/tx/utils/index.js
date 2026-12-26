
import { httpFetch } from '../../platformRequest'
import { zzcSign } from './crypto'

// QQ 歌单和榜单按整份返回。旧响应可能没有独立总数，有声明时须与实际明细一致。
export const isCompleteSnapshot = (songs, ...counts) => counts.every(count => {
  if (count == null) return true
  if (typeof count === 'string' && /^\d+$/.test(count.trim())) count = Number(count)
  return count === songs.length
})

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
