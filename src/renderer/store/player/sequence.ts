import { LIST_IDS } from '@common/constants'
import { shallowRef } from '@common/utils/vueTools'
import { hasDislike } from '@renderer/core/dislikeList'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { allMusicList } from '@renderer/store/list/state'
import { isStalePlaylistError, queryPlaylist } from '@renderer/store/list/playlistQuery'
import { getList } from './action'

type Music = LX.Player.PlayMusicInfo['musicInfo']
export type Located = Pick<LX.Playlist.Success<'track'>, 'index' | 'revision' | 'track' | 'total'>

export const playlistRemoved = (error: unknown) => error instanceof Error && error.message.includes('PLAYLIST_NOT_FOUND')

export const specialList = (id: string) => id === LIST_IDS.TEMP || id === LIST_IDS.DOWNLOAD

// 定位下标和按 ID 读取各允许一次换版重试。
const retryStale = async<T>(valid: () => boolean, read: (retry: boolean) => Promise<T>) => {
  try {
    return await read(false)
  } catch (error) {
    if (!isStalePlaylistError(error)) throw error
    if (valid()) return read(true)
  }
}

export const locateTrack = async(listId: string, target: number | string, valid: () => boolean, clamp = false): Promise<Located | undefined> => {
  let id: string
  let revision: string | undefined
  if (typeof target === 'number') {
    if (!Number.isSafeInteger(target) || target < 0) return
    // 越界回查末行前歌单可能增长或缩短，换版后从原下标重新定位。
    const page = await retryStale(valid, async() => {
      const result = await queryPlaylist({ type: 'page', listId, offset: target, limit: 1 })
      if (!clamp || !result.total || target < result.total || !valid()) return result
      return queryPlaylist({ type: 'page', listId, offset: result.total - 1, limit: 1, revision: result.revision })
    })
    if (!valid() || !page?.rows.length) return
    id = page.rows[0].id
    revision = page.revision
  } else id = target
  // 已经选中 ID，重排后也不能播放占据原下标的另一首。
  return retryStale(valid, async retry => queryPlaylist({ type: 'track', listId, id, revision: retry ? undefined : revision }))
}

const createSource = (listId: string | null) => ({
  listId,
  revision: undefined as string | undefined,
  rules: dislikeInfo?.rules,
  total: 0,
  ids: [] as string[],
  positions: new Map<string, number>(),
  blocked: new Set<string>(),
  local: undefined as Music[] | undefined,
  hot: new Map<string, Music>(),
  ready: !listId,
  loading: undefined as Promise<void> | undefined,
})
type Source = ReturnType<typeof createSource>
export const sequence = shallowRef(createSource(null))

const indexIds = (source: Source, ids: string[]) => {
  source.ids = ids
  for (let i = 0; i < ids.length; i++) source.positions.set(ids[i], i)
  source.ready = true
  return source
}

// TEMP 的下载映射和 DOWNLOAD 的任务状态属于本窗口，沿用已确认的队列快照。
// 兼容已加载的普通数组入口；旧缓存被淘汰后改走按 ID 查询。
const fromList = (listId: string, list: Music[]) => {
  const source = createSource(listId)
  source.local = list
  return indexIds(source, list.map(song => {
    if ('progress' in song ? !song.isComplate : source.rules && hasDislike(song)) source.blocked.add(song.id)
    return song.id
  }))
}

export const resetSequence = (listId: string | null, located?: Located) => {
  if (listId && !located) {
    sequence.value = fromList(listId, getList(listId))
    return
  }
  const source = createSource(listId)
  if (located) {
    source.revision = located.revision
    source.total = located.total
    if (located.track) {
      source.hot.set(located.track.id, located.track)
      source.positions.set(located.track.id, located.index)
    }
  }
  sequence.value = source
}

export const invalidateSequence = () => {
  const { listId, local } = sequence.value
  if (!listId) return
  if (local && (specialList(listId) || !allMusicList || allMusicList.has(listId))) resetSequence(listId)
  else sequence.value = createSource(listId)
}

const loadIds = async(source: Source, listId: string) => {
  try {
    const { rules } = source
    const result = await queryPlaylist({ type: 'ids', listId, rules })
    if (source !== sequence.value || rules !== dislikeInfo.rules) return
    const next = createSource(listId)
    next.revision = result.revision
    if (source.revision === result.revision) next.hot = source.hot
    next.blocked = new Set(result.blockedIds)
    sequence.value = indexIds(next, result.ids)
  } catch (error) {
    if (!playlistRemoved(error)) throw error
    if (sequence.value === source) sequence.value = indexIds(createSource(listId), [])
  } finally {
    source.loading = undefined
  }
}

// 复杂队列、屏蔽和随机模式共享整轮 ID，普通大歌单按需读取相邻歌曲。
export const ensureSequence = () => {
  const { listId, local, rules } = sequence.value
  if (!listId) return
  if (rules !== dislikeInfo.rules || (local && !specialList(listId) && local !== getList(listId))) invalidateSequence()
  const source = sequence.value
  if (!source.ready) return source.loading ??= loadIds(source, listId)
}

export const cachedTrack = (id: string) => {
  const { local, positions, hot } = sequence.value
  return local ? local[positions.get(id) ?? -1] : hot.get(id)
}

export const readTrack = async(id: string): Promise<Music | undefined> => {
  const source = sequence.value
  const cached = cachedTrack(id)
  if (cached || !source.listId || !source.revision || !source.positions.has(id)) return cached
  const { track } = await queryPlaylist({ type: 'track', listId: source.listId, revision: source.revision, id })
  if (sequence.value !== source || !track || track.id !== id) return
  if (source.hot.size >= 4) source.hot.delete(source.hot.keys().next().value!)
  source.hot.set(id, track)
  return track
}

// 以已定位曲目的版本为准。预览与切歌共用小窗口，换版后由调用方重新选曲。
export const readAdjacent = async(anchor: string, index: number) => {
  const source = sequence.value
  const { listId, revision, positions, hot } = source
  if (!listId || !revision) return
  for (const [id, position] of positions) {
    if (position === index && hot.has(id)) return hot.get(id)
  }
  const page = await queryPlaylist({ type: 'page', listId, revision, offset: index, limit: 1 })
  if (source !== sequence.value) return
  const id = page.rows[0]?.id
  if (!id) throw new Error('PLAYLIST_STALE')
  const { track } = await queryPlaylist({ type: 'track', listId, revision, id })
  if (source !== sequence.value) return
  if (!track) throw new Error('PLAYLIST_STALE')
  if (hot.size >= 4) {
    const oldest = [...hot.keys()].find(key => key !== anchor)!
    hot.delete(oldest)
    positions.delete(oldest)
  }
  positions.set(id, index)
  hot.set(id, track)
  return track
}
