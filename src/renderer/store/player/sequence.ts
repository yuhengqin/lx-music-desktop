import { LIST_IDS } from '@common/constants'
import { shallowRef } from '@common/utils/vueTools'
import { hasDislike } from '@renderer/core/dislikeList'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { allMusicList } from '@renderer/store/list/state'
import { isStalePlaylistError, queryPlaylist } from '@renderer/store/list/playlistQuery'
import { getList } from './action'

type Music = LX.Player.PlayMusicInfo['musicInfo']
export type Located = Pick<LX.Playlist.Success<'track'>, 'index' | 'revision' | 'track' | 'total' | 'anchor'>
interface CachedCandidate {
  request: LX.Playlist.CandidateQuery
  queueRevision: number
  result: LX.Playlist.Success<'candidate'>
}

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
      const result = await queryPlaylist({ type: 'page', listId, offset: target, limit: 1 }, true)
      if (!clamp || !result.total || target < result.total || !valid()) return result
      return queryPlaylist({ type: 'page', listId, offset: result.total - 1, limit: 1, revision: result.revision }, true)
    })
    if (!valid() || !page?.rows.length) return
    id = page.rows[0].id
    revision = page.revision
  } else id = target
  // 已经选中 ID，重排后也不能播放占据原下标的另一首。
  return retryStale(valid, async retry => queryPlaylist({ type: 'track', listId, id, revision: retry ? undefined : revision }, true))
}

const createSource = (listId: string | null) => ({
  listId,
  revision: undefined as string | undefined,
  rules: dislikeInfo?.rules,
  total: 0,
  anchor: undefined as LX.Playlist.PlaybackAnchor | undefined,
  removedIndex: undefined as number | undefined,
  ids: [] as string[],
  positions: new Map<string, number>(),
  blocked: new Set<string>(),
  local: undefined as Music[] | undefined,
  hot: new Map<string, Music>(),
  candidates: [] as CachedCandidate[],
  ready: !listId,
  loading: undefined as Promise<void> | undefined,
})
type Source = ReturnType<typeof createSource>
export const sequence = shallowRef(createSource(null))

const indexIds = (source: Source, ids: string[]) => {
  source.ids = ids
  source.total = ids.length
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
    source.anchor = located.anchor
    if (located.track) {
      source.hot.set(located.track.id, located.track)
      source.positions.set(located.track.id, located.index)
    }
  }
  sequence.value = source
}

export const invalidateSequence = (reason: 'rules' | 'playlist' = 'rules') => {
  const source = sequence.value
  const { listId, local } = source
  if (!listId) return
  if (reason === 'rules' && !source.ready && source.rules !== dislikeInfo.rules) {
    // 屏蔽只改变候选。保留定位结果，隔离仍在按旧规则展开的队列读取。
    sequence.value = { ...source, rules: dislikeInfo.rules, candidates: [], loading: undefined }
  } else if (local && (specialList(listId) || !allMusicList || allMusicList.has(listId))) resetSequence(listId)
  else sequence.value = { ...createSource(listId), anchor: source.anchor }
}

const loadIds = async(source: Source, listId: string) => {
  try {
    const { rules } = source
    const result = await queryPlaylist({ type: 'ids', listId, rules, ...(source.anchor && { anchor: source.anchor }) })
    if (source !== sequence.value || rules !== dislikeInfo.rules) return
    const next = createSource(listId)
    next.revision = result.revision
    next.anchor = source.anchor
    next.removedIndex = result.removedIndex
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

// 复杂队列和随机模式共享整轮 ID，未展开的顺序歌单按需读取候选。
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

export const readTrack = async(id: string, verify = false): Promise<Music | undefined> => {
  const source = sequence.value
  // 正式选曲一律按版本读库，不能把预览缓存当作当前成员证明。
  const cached = verify && !source.local ? undefined : cachedTrack(id)
  if (cached || !source.listId || !source.revision || !source.positions.has(id)) return cached
  const { track } = await queryPlaylist({ type: 'track', listId: source.listId, revision: source.revision, id }, verify)
  if (sequence.value !== source || !track || track.id !== id) return
  if (!source.hot.has(id) && source.hot.size >= 4) source.hot.delete(source.hot.keys().next().value!)
  source.hot.set(id, track)
  return track
}

// 同一锚点只可能有两个方向、两种回绕条件。换锚点或队列版本后不再保留旧结果。
export const readCandidate = async(request: LX.Playlist.CandidateQuery, queueRevision: number, valid: () => boolean, verify: boolean) => {
  const source = sequence.value
  const { anchorId, direction, wrap, rules, revision } = request
  const matches = (entry: CachedCandidate) => entry.queueRevision === queueRevision &&
    entry.request.revision === revision && entry.request.anchorId === anchorId && entry.request.rules === rules
  const cached = source.candidates.find(entry => matches(entry) && entry.request.direction === direction && entry.request.wrap === wrap)
  if (cached) {
    // 预览可复用，正式切歌时通知可能尚未送达。命中、到尾和停播都要核对提交版本。
    if (verify) await queryPlaylist({ type: 'summary', listId: request.listId, revision }, true)
    return cached.result
  }
  const result = await queryPlaylist(request, verify)
  if (source !== sequence.value || !valid()) return
  if (result.status === 'anchor_missing') throw new Error('PLAYLIST_STALE')
  if (result.status === 'found') {
    const { track, index } = result
    const { hot, positions } = source
    if (!hot.has(track.id) && hot.size >= 4) {
      const oldest = [...hot.keys()].find(key => key !== anchorId)!
      hot.delete(oldest)
      positions.delete(oldest)
    }
    positions.set(track.id, index)
    hot.set(track.id, track)
  }
  // 并发预览可能共享同一个 IPC 应答。
  source.candidates = source.candidates.filter(entry => matches(entry) && (entry.request.direction !== direction || entry.request.wrap !== wrap))
  source.candidates.push({ request, queueRevision, result })
  return result
}
