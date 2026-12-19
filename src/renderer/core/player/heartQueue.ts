import type { HeartError } from '../../../common/types/heartMode'

export interface Track {
  id: string
  musicInfo: LX.Music.MusicInfoOnline | LX.Download.ListItem
  recommended?: boolean
  alg?: string
}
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

export const createQueue = (seed: Track, tracks: Track[], original: Original, played: boolean, owner = 0) => ({
  owner,
  original,
  seed,
  status: 'active' as 'active' | 'exhausted',
  queue: tracks,
  seen: new Set([seed.id, ...tracks.map(t => t.id)]),
  history: played ? [seed] : [],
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

export const upcoming = (s: Session, allowed: Allowed = allowAll) =>
  [...s.history.slice((s.pending?.historyIndex ?? s.historyIndex) + 1), ...s.queue].filter(allowed)

export const peekNext = (s: Session, allowed: Allowed = allowAll) => upcoming(s, allowed)[0]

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

export const previous = (s: Session, interrupted: boolean): Selection | null => {
  const historyIndex = interrupted || s.pending ? s.historyIndex : s.historyIndex - 1
  return historyIndex < 0 ? null : { track: s.history[historyIndex], historyIndex }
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

type Fetch = (id: string, seen: ReadonlySet<string>) => Promise<{ tracks: Track[], error?: HeartError }>

export const refill = async(s: Session, fetch: Fetch, replace = false) => {
  if (s.loading && (!replace || s.replacing)) return s.loading
  if (!replace && (s.status === 'exhausted' || s.queue.length >= 10)) return
  const request = ++s.request
  s.replacing = replace
  s.error = null
  const load = async() => {
    const last = s.history.slice(0, s.historyIndex + 1).reverse().find(t => t.id !== s.seed.id)
    for (const id of last ? [s.seed.id, last.id] : [s.seed.id]) {
      const result = await fetch(id, s.seen)
      if (s.request !== request) return
      const fresh = result.tracks.filter(t => !s.seen.has(t.id))
      if (fresh.length) {
        for (const track of fresh) s.seen.add(track.id)
        s.queue = replace ? fresh : [...s.queue, ...fresh]
        s.error = null
        s.status = 'active'
        return
      }
      s.error = result.error ?? 'noNew'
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
