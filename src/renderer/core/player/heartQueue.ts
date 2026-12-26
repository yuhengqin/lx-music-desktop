import type { HeartError } from '../../../common/types/heartMode'

export interface Track {
  // 跨平台启动时保留的原曲没有网易云 ID，只用于回退和续播。
  id: string | null
  musicInfo: LX.Music.MusicInfo | LX.Download.ListItem
  replay?: boolean
  recommended?: boolean
  alg?: string
}
export type NeteaseTrack = Track & { id: string }
export interface Original {
  listId: string | null
  musicId: string | null
  index: number
  playMethod: LX.AppSetting['player.togglePlayMethod']
}
export interface Selection {
  track: Track
  historyIndex?: number
  isSeed?: boolean
}

export const createQueue = (seed: Track, tracks: Track[], original: Original, played: Track | null, owner = 0) => ({
  owner,
  original,
  seed,
  status: 'active' as 'active' | 'exhausted',
  queue: tracks,
  seen: new Set([seed, ...tracks].map(t => t.id).filter(id => id !== null)),
  history: played ? [played] : [],
  historyIndex: played ? 0 : -1,
  pending: null as (Selection & { attempt: number }) | null,
  lastCommitted: -1,
  lastFailed: -1,
  failures: 0,
  error: null as HeartError | null,
  loading: null as Promise<void> | null,
  replacing: false,
  request: 0,
})
export type Session = ReturnType<typeof createQueue>
type Allowed = (t: Track) => boolean
const allowAll = () => true

export const remaining = (s: Session, allowed: Allowed) => s.queue.filter(t => !t.replay && allowed(t)).length

const forwardHistory = (s: Session) => s.history.slice((s.pending?.historyIndex ?? s.historyIndex) + 1)

export const upcoming = (s: Session, allowed: Allowed = allowAll) =>
  [...forwardHistory(s), ...s.queue].filter(allowed)

export const peekNext = (s: Session, allowed: Allowed = allowAll) =>
  forwardHistory(s).find(allowed) ?? s.queue.find(allowed)

export const moveHeart = (s: Session, track: Track, before?: Track) => {
  // 与前进历史交错时，把那部分历史转为待回放项。它们不参与新推荐计数，换批也保留。
  const cursor = s.pending?.historyIndex ?? s.historyIndex
  const forward = forwardHistory(s)
  let queue = s.queue
  if (forward.includes(track) || (before && forward.includes(before))) {
    s.history = s.history.slice(0, cursor + 1)
    s.historyIndex = Math.min(s.historyIndex, cursor)
    queue = [...forward, ...queue]
  }
  const ordered = queue.filter(t => t !== track)
  ordered.splice(before ? ordered.indexOf(before) : ordered.length, 0, track)
  s.queue = ordered.map(t => forward.includes(t) ? { ...t, replay: true } : t)
}

export const consumeNext = (s: Session, allowed: Allowed = allowAll, target?: Track): Selection | null => {
  const track = target ?? peekNext(s, allowed)
  if (!track || !allowed(track)) return null
  const historyIndex = s.history.indexOf(track)
  if (historyIndex !== -1) return { track, historyIndex }
  const index = s.queue.indexOf(track)
  if (index === -1) return null
  s.queue = s.queue.slice(index + 1)
  return { track }
}

export const previous = (s: Session, interrupted: boolean, allowed: Allowed = allowAll): Selection | null => {
  // 回放历史时沿待播位置继续后退。插播和未成功起播的新候选都应先回到上次成功播放的歌。
  const start = interrupted || (s.pending && s.pending.historyIndex == null)
    ? s.historyIndex
    : (s.pending?.historyIndex ?? s.historyIndex) - 1
  for (let historyIndex = start; historyIndex >= 0; historyIndex--) {
    const track = s.history[historyIndex]
    if (allowed(track)) return { track, historyIndex }
  }
  return null
}

export const commitPlaying = (s: Session, attempt: number) => {
  if (s.pending?.attempt !== attempt || s.lastCommitted === attempt) return
  const { track, historyIndex } = s.pending
  if (historyIndex == null) {
    s.history = [...s.history, track]
    s.historyIndex = s.history.length - 1
  } else s.historyIndex = historyIndex
  s.pending = null
  s.lastCommitted = attempt
}

export const failed = (s: Session, attempt: number) => {
  if (s.lastFailed === attempt) return false
  s.lastFailed = attempt
  return ++s.failures < 3
}

export const cancelRefill = (s: Session) => {
  s.request++
  s.loading = null
  s.replacing = false
}

type Fetch = (id: string, seen: ReadonlySet<string>, lastAttempt: boolean) => Promise<{ tracks: NeteaseTrack[], error?: HeartError, retried?: boolean }>

export const refill = async(s: Session, fetch: Fetch, replace = false, allowed: Allowed = allowAll) => {
  if (s.loading && (!replace || s.replacing)) return s.loading
  if (!replace && (s.status === 'exhausted' || remaining(s, allowed) >= 10)) return
  const request = ++s.request
  s.replacing = replace
  s.error = null
  const load = async() => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const seed = attempt === 0 ? s.seed : s.history.slice(0, s.historyIndex + 1).reverse().find(t => t.id && t.id !== s.seed.id && allowed(t))
      if (!seed?.id) break
      const result = await fetch(seed.id, s.seen, attempt === 1)
      if (s.request !== request) return
      const fresh = result.tracks.filter(t => !s.seen.has(t.id) && allowed(t))
      if (fresh.length) {
        for (const track of fresh) s.seen.add(track.id)
        s.queue = [...(replace ? s.queue.filter(t => t.replay) : s.queue), ...fresh]
        s.error = null
        s.status = 'active'
        return
      }
      s.error = result.error ?? 'noNew'
      // 主进程重新识别红心歌单后重试推荐，也占用本轮第二次请求。
      if (result.retried) break
      if (result.error && !['empty', 'filtered', 'noNew'].includes(result.error)) break
    }
    s.status = 'exhausted'
  }
  s.loading = load().finally(() => {
    if (s.request === request) {
      s.loading = null
      s.replacing = false
    }
  })
  return s.loading
}
