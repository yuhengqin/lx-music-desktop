export type HeartError = 'network' | 'http' | 'business' | 'invalid' | 'login' | 'liked' | 'empty' | 'filtered' | 'detail' | 'cancel' | 'storage' | 'noSeed' | 'noNew'
export interface Account {
  nickname: string | null
  avatarUrl?: string
  ready: boolean
  persistent: boolean
  revision: number
  resumeKey?: string
  clearPending?: boolean
}
export interface Song {
  id: number | string
  name?: string
  alia?: string[]
  ar?: Array<{ name: string }>
  al?: { id: number, name: string, picUrl: string }
  dt: number
  pc?: { sn: string, ar: string, alb: string }
  privilege?: Privilege
}
export interface Privilege {
  id: number | string
  maxbr: number
  maxBrLevel?: string
}
export interface RawTrack {
  id: string
  recommended?: boolean
  alg?: string
  songInfo: Song
}
export interface LikesSnapshot {
  owner: string
  likedIds: string[]
  tracks?: RawTrack[]
}
export type Command =
  | { op: 'status' | 'refresh' | 'logout' | 'create' | 'poll' | 'cancel' | 'cachedLikes' }
  | { op: 'seed', cursor?: number }
  | { op: 'recommend', id: string, lastAttempt?: boolean }
  | { op: 'likes', revision: number, details: boolean }
  | { op: 'setLike', revision: number, id: string, like: boolean }
export interface Reply {
  account: Account
  cachedLikes?: LikesSnapshot
  error?: HeartError
  qr?: string
  code?: 800 | 801 | 802 | 803
  tracks?: RawTrack[]
  likedIds?: string[]
  cursor?: number
  retried?: boolean
}
