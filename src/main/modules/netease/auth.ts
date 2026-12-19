import { toDataURL } from 'qrcode'
import { heartId } from '@common/utils/heartId'
import { post, RequestError, type Cookies } from './request'

export const qrUrl = (key: string) => 'https://music.163.com/login?codekey=' + encodeURIComponent(key)
export const createCode = async(signal: AbortSignal) => {
  const { body: { unikey } } = await post('create', { type: 3 }, {}, signal)
  if (!unikey || typeof unikey !== 'string') throw new RequestError('invalid')
  return { key: unikey, qr: await toDataURL(qrUrl(unikey), { width: 216 }) }
}

export const verify = async(cookies: Cookies, signal: AbortSignal) => {
  const { body: { profile } } = await post('account', {}, cookies, signal)
  if (profile === null) throw new RequestError('login')
  const id = heartId(profile?.userId)
  if (!id || typeof profile?.nickname !== 'string') throw new RequestError('invalid')
  return { userId: Number(id), nickname: profile.nickname }
}

export const findLiked = async(uid: number, cookies: Cookies, signal: AbortSignal) => {
  const limit = 100
  for (let offset = 0; ; offset += limit) {
    const { body } = await post('lists', { uid, offset, limit, includeVideo: true }, cookies, signal)
    if (!Array.isArray(body.playlist)) throw new RequestError('invalid')
    const entry = body.playlist.find(item => item?.specialType === 5 && heartId(item.creator?.userId) === String(uid) && heartId(item.id))
    if (entry) return heartId(entry.id)!
    if (!body.more || !body.playlist.length) throw new RequestError('liked')
  }
}
