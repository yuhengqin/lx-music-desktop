import { heartId } from '@common/utils/heartId'
import { toNewMusicInfo } from '@common/utils/tools'
import { markRaw, ref, toRaw } from '@common/utils/vueTools'
import { getPlaybackSources } from '@renderer/core/music/playbackSources'
import { compatibleCredits, getReleaseIdentity, type VersionInfo } from '@renderer/store/search/music/groups'
import musicSdk from '@renderer/utils/musicSdk'
import { matchToleranceSeconds } from '@renderer/utils/musicSdk/versionChars'
import { loadMapping, mappingKey, saveMapping } from './likeMatchCache'

type Song = LX.Music.MusicInfoOnline
const maxConcurrent = 4

interface Recording {
  song: Song
  key: string
  credits: ReadonlyMap<string, string>
  seconds: number
  versionHints: string[]
  theme?: string
  subtitleInTitle: boolean
}
interface Lookup {
  query: Recording
  match?: Song
  liked?: ReturnType<typeof indexLikedSongs>
}
const cache = new Map<string, { expires: number, list: Recording[] }>()
const queryKey = (song: Song) => JSON.stringify([song.name, song.singer])
const cachedResults = (song: Song) => {
  const key = queryKey(song)
  const result = cache.get(key)
  if (result && result.expires > Date.now()) return result.list
  cache.delete(key)
}

// 只跟随本次搜索的对象，保留被转换过程丢弃的版本限制，不向收藏或播放源写入推测的 ID。
const pageLookups = new WeakMap<Song, Lookup | null>()
const recording = (song: Song, info?: VersionInfo | null): Recording | undefined => {
  if (info === null) return
  const time = /^(\d+):([0-5]\d)$/.exec(song.interval ?? '')
  if (!time) return
  const seconds = Number(time[1]) * 60 + Number(time[2])
  const release = getReleaseIdentity(song, info)
  if (!release || !Number.isSafeInteger(seconds) || seconds <= 0) return
  const hints = song.source === 'wy' ? info?.versionHints ?? [] : []
  if (!Array.isArray(hints) || !hints.every(value => typeof value === 'string')) return
  return { song, ...release, seconds, versionHints: hints }
}

// 红心歌单只覆盖曲库的一部分，不能从中选一个时长接近的版本代替精确版本。
export const indexLikedSongs = (details?: ReadonlyMap<Song, string[]>) => {
  const byKey = new Map<string, Recording[]>()
  const byId = new Map<string, Recording | undefined>()
  for (const [song, versionHints] of details ?? []) {
    const id = heartId(song.meta.songId)
    if (song.source !== 'wy' || !id) continue
    const item = recording(song, { versionHints })
    byId.set(id, item)
    if (!item) continue
    const bucket = byKey.get(item.key)
    if (bucket) bucket.push(item)
    else byKey.set(item.key, [item])
  }
  return { byKey, byId }
}

// 精确时长优先。同一优先级有多个网易云 ID 时，不能凭搜索排序替用户决定写入哪一首。
const choose = (query: Recording, candidates: Recording[]): Recording | null | undefined => {
  const nearby = candidates.filter(item => {
    if (item.key !== query.key) return false
    const delta = Math.abs(query.seconds - item.seconds)
    // 移动说明需要两端互证。同名歌曲则允许一方省略媒体类型，如「网剧」。
    const a = query.theme
    const b = item.theme
    if (query.subtitleInTitle || item.subtitleInTitle) return a === b && delta <= 2
    if (delta > matchToleranceSeconds) return false
    return !a || !b || a === b || (a.startsWith('《') && b.endsWith(a)) || (b.startsWith('《') && a.endsWith(b))
  })
  const matches = nearby.filter(item => compatibleCredits([query, item]))
  // 已知候选的署名全部冲突时，不再用缺少署名的缓存或换源记录重新关联。
  if (nearby.length && !matches.length) return null
  const exact = matches.filter(item => item.seconds === query.seconds)
  const best = exact.length ? exact : matches
  if (new Set(best.map(item => heartId(item.song.meta.songId))).size > 1) return null
  return best[0]
}

export const indexLikeMatches = (songs: LX.Music.MusicInfo[], versions: ReadonlyMap<string, VersionInfo | null>) => {
  const candidates: Recording[] = []
  for (const song of songs) {
    if (song.source !== 'wy') continue
    const item = recording(song, versions.get(song.id))
    if (item) candidates.push(item)
  }
  for (const song of songs) {
    if (song.source === 'wy' || song.source === 'local') continue
    const query = recording(song, versions.get(song.id))
    const match = query && choose(query, candidates)
    pageLookups.set(song, query && match !== null ? { query, match: match?.song } : null)
  }
}

const cacheKey = (item: Recording) => {
  const release = item.theme != null || item.subtitleInTitle ? JSON.stringify([item.key, item.theme, item.subtitleInTitle]) : item.key
  return mappingKey(item.song, release, item.seconds, item.credits)
}

const exactLiked = (query: Recording, liked?: Lookup['liked']) => {
  const exact = liked?.byKey.get(query.key)?.filter(item => item.seconds === query.seconds && compatibleCredits([query, item]))
  return exact && choose(query, exact)
}

const consistent = (query: Recording, candidate: Recording, liked?: Lookup['liked']) => {
  const local = exactLiked(query, liked)
  if (local === null || (local && local.song.id !== candidate.song.id)) return false
  const id = heartId(candidate.song.meta.songId)!
  if (!liked?.byId.has(id)) return true
  const detail = liked.byId.get(id)
  return !!detail && !!choose(query, [detail]) && compatibleCredits([candidate, detail])
}

// 搜索候选与红心详情相互校验。即使搜索只返回一个 ID，也不能覆盖已知的异版或歧义。
const verifiedMatch = (query: Recording, candidates: Recording[], liked?: Lookup['liked']) => {
  const match = choose(query, candidates)
  return match && consistent(query, match, liked) ? match : undefined
}

export const likeLookup = (song: LX.Music.MusicInfo, liked?: Lookup['liked']): Song | Lookup | undefined => {
  if (song.source === 'local') return
  if (song.source === 'wy') return song
  const sources = getPlaybackSources(toRaw(song))
  const grouped = sources?.find(item => item.song.source === 'wy')
  if (grouped) return grouped.likeTarget ?? grouped.song
  const original = toRaw(sources?.[0]?.song ?? song)
  const page = pageLookups.get(original)
  if (page === null) return
  if (page?.match) return page.match
  const query = page?.query ?? recording(song)
  if (!query) return
  const alternate = song.meta.toggleMusicInfo
  if (alternate?.source === 'wy') {
    const candidate = recording(alternate)
    if (candidate && verifiedMatch(query, [candidate], liked)) return alternate
  }
  const saved = cachedResults(query.song)
  if (saved) return verifiedMatch(query, saved, liked)?.song
  const local = exactLiked(query, liked)
  if (local === null) return
  const cached = loadMapping(cacheKey(query))
  if (cached) {
    const item = recording(cached.song, cached)
    if (item && verifiedMatch(query, [item], liked)) return item.song
    // 有新的冲突证据时重新查完整候选，不能只采信已喜欢的版本。
  } else if (local) return local.song
  return { query, liked }
}

const requests = new Map<string, Promise<Recording[] | undefined>>()

// 首屏可连续启动 12 次，持续滚动时每 250 毫秒恢复一个名额。等待者醒来后重新检查离屏、缓存与合并。
const burst = 12
const interval = 250
let nextSlot = 0
let refill: Promise<void> | undefined
export const likeSearchPaused = ref(false)
let resumeAt = 0

const pauseSearch = (delay: number) => {
  resumeAt = Math.max(resumeAt, Date.now() + delay)
  if (likeSearchPaused.value) return
  likeSearchPaused.value = true
  const resume = () => {
    const remaining = resumeAt - Date.now()
    if (remaining > 0) setTimeout(resume, Math.min(remaining, 2_147_483_647))
    else likeSearchPaused.value = false
  }
  resume()
}

// 保留全部候选，避免搜索排序靠前的异版遮住同专辑版本。
const search = async(song: Song, key: string) => {
  const result = await musicSdk.wy.musicSearch.searchForLike((song.name.trim() + ' ' + song.singer).trim())
  if (!result) return
  if ('retryAfterMs' in result) {
    pauseSearch(result.retryAfterMs)
    return
  }
  if (!Array.isArray(result.list)) return
  const list: Recording[] = []
  for (const raw of result.list) {
    if (raw?.source !== 'wy' || !heartId(raw.songmid) || !raw._types) continue
    const candidate = markRaw(toNewMusicInfo(raw))
    if (candidate.source !== 'wy') continue
    const item = recording(candidate, raw)
    if (item) list.push(item)
  }
  if (cache.size >= 100) cache.delete(cache.keys().next().value!)
  cache.set(key, { expires: Date.now() + 5 * 60_000, list })
  return list
}

export const findLikeMatch = async({ query, liked }: Lookup, signal: AbortSignal) => {
  const { song } = query
  const key = queryKey(song)
  // 多处显示同一首歌只查一次。等待名额的行离开视口后不再启动请求。
  while (!signal.aborted) {
    const saved = cachedResults(song)
    if (saved) return verifiedMatch(query, saved, liked)?.song
    let task = requests.get(key)
    if (!task) {
      if (likeSearchPaused.value) return 'failed' as const
      if (requests.size >= maxConcurrent) {
        await Promise.race(requests.values())
        continue
      }
      const now = Date.now()
      const wait = nextSlot - (burst - 1) * interval - now
      if (wait > 0) {
        refill ??= new Promise<void>(resolve => setTimeout(resolve, wait)).finally(() => { refill = undefined })
        await refill
        continue
      }
      nextSlot = Math.max(nextSlot, now) + interval
      task = search(song, key).finally(() => requests.delete(key))
      requests.set(key, task)
    }
    const list = await task
    if (signal.aborted) return
    if (!list) return 'failed' as const
    const verified = verifiedMatch(query, list, liked)
    saveMapping(cacheKey(query), verified?.song, verified?.versionHints)
    return verified?.song
  }
}
