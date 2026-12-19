import type { RawTrack, Song, Privilege } from '@common/types/heartMode'
import { heartId } from '@common/utils/heartId'
import { post, RequestError, type Cookies, type ResponseBody } from './request'

type Item = NonNullable<ResponseBody['data']>[number]

const valid = (id: string, song?: Song, privilege = song?.privilege) =>
  song && heartId(song.id) === id && heartId(privilege?.id) === id &&
  Number.isFinite(privilege?.maxbr) && Number.isFinite(song.dt) && typeof (song.pc?.sn ?? song.name) === 'string'

export const complete = async(items: Item[], cookies: Cookies, signal: AbortSignal) => {
  const order = new Map<string, Item>()
  const details = new Map<string, Song>()
  for (const item of items) {
    const id = heartId(item?.id)
    if (!id || order.has(id)) continue
    order.set(id, item)
    if (item.songInfo && valid(id, item.songInfo)) details.set(id, item.songInfo)
  }
  if (items.length && !order.size) throw new RequestError('invalid')
  const missing = [...order.keys()].filter(id => !details.has(id))
  let failure: RequestError | undefined
  for (let i = 0; i < missing.length; i += 1000) {
    const c = JSON.stringify(missing.slice(i, i + 1000).map(id => ({ id: Number(id) })))
    try {
      const { body } = await post('detail', { c }, cookies, signal)
      if (!Array.isArray(body.songs) || !Array.isArray(body.privileges)) throw new RequestError('invalid')
      const rights = new Map<string | null, Privilege>(body.privileges.map(p => [heartId(p?.id), p]))
      for (const song of body.songs) {
        const id = heartId(song?.id)
        const privilege = rights.get(id)
        if (id && privilege && valid(id, song, privilege)) details.set(id, { ...song, privilege })
      }
    } catch (error) {
      if (!(error instanceof RequestError) || error.reason === 'login' || signal.aborted) throw error
      failure = error
    }
  }
  if (items.length && !details.size) throw failure ?? new RequestError('detail')
  const tracks: RawTrack[] = []
  for (const [id, item] of order) {
    const songInfo = details.get(id)
    if (!songInfo) continue
    tracks.push({ id, songInfo, recommended: item.recommended === true, alg: typeof item.alg === 'string' ? item.alg : undefined })
  }
  return tracks
}

export const recommend = async(playlistId: string, songId: string, cookies: Cookies, signal: AbortSignal) => {
  const { body } = await post('recommend', {
    songId, playlistId, startMusicId: songId, type: 'fromPlayOne', count: 20,
  }, cookies, signal)
  if (!Array.isArray(body.data)) throw new RequestError('invalid')
  return complete(body.data, cookies, signal)
}

export const randomSeed = async(id: string, cookies: Cookies, signal: AbortSignal) => {
  const { body } = await post('seed', { id, n: 100000, s: 8 }, cookies, signal)
  const ids = !Array.isArray(body.playlist) && body.playlist?.trackIds
  if (!Array.isArray(ids)) throw new RequestError('invalid')
  const validIds = ids.filter(item => heartId(item?.id))
  if (!validIds.length) throw new RequestError('noSeed')
  return complete([validIds[Math.floor(Math.random() * validIds.length)]], cookies, signal)
}
