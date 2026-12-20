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

export const getLikes = async(id: string, owner: number, cookies: Cookies, signal: AbortSignal, details: boolean) => {
  const { body: { playlist, privileges } } = await post('seed', { id, n: details ? 100000 : 0, s: 8 }, cookies, signal)
  if (!playlist || Array.isArray(playlist)) throw new RequestError('invalid')
  if ((playlist.id != null && heartId(playlist.id) !== id) ||
      (playlist.creator?.userId != null && heartId(playlist.creator.userId) !== String(owner)) ||
      (playlist.specialType != null && playlist.specialType !== 5)) throw new RequestError('liked')
  const ids = playlist.trackIds
  if (!Array.isArray(ids)) throw new RequestError('invalid')
  const distinct = new Set<string>()
  for (const item of ids) {
    const songId = heartId(item?.id)
    if (songId) distinct.add(songId)
  }
  if (ids.length && !distinct.size) throw new RequestError('invalid')
  const likedIds = [...distinct]
  if (!details) return { likedIds }

  // trackIds 保留云端顺序。详情可能被截断，权限与歌曲也可能不同序。
  const songs = new Map(playlist.tracks?.map(song => [heartId(song?.id), song]))
  const rights = new Map(privileges?.map(p => [heartId(p?.id), p]))
  const tracks = await complete(likedIds.map(id => {
    const song = songs.get(id)
    return { id: Number(id), songInfo: song && { ...song, privilege: rights.get(id) ?? song.privilege } }
  }), cookies, signal)
  return { likedIds, tracks }
}

export const randomSeed = async(id: string, owner: number, cookies: Cookies, signal: AbortSignal, pool?: number[]) => {
  const remaining = pool ?? (await getLikes(id, owner, cookies, signal, false)).likedIds.map(Number)
  if (!remaining.length) throw new RequestError('noSeed')
  // 首批只取少量详情。整批不可用时再扩大批量，每次抽取都从候选中移除该 ID。
  const count = Math.min(remaining.length, pool ? 1000 : 50)
  const items = Array.from({ length: count }, () => {
    const index = Math.floor(Math.random() * remaining.length)
    const id = remaining[index]
    remaining[index] = remaining[remaining.length - 1]
    remaining.pop()
    return { id }
  })
  const tracks = await complete(items, cookies, signal).catch(err => {
    if (remaining.length && err instanceof RequestError && err.reason === 'detail') return []
    throw err
  })
  return { tracks, remaining }
}
