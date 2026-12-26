export type Song = LX.Music.MusicInfo

export interface SongPages {
  readonly listId: string
  readonly revision?: string
  readonly total: number
  readonly active: boolean
  readonly loading: boolean
  readonly failed: boolean
  get: (index: number) => LX.Music.MusicInfoBase | undefined
  range: (start: number, end: number) => void
  check: () => Promise<boolean>
  ids: () => Promise<string[]>
  tracks: (ids: string[]) => Promise<Song[]>
  fail: (error: unknown) => void
}

export interface SongRowState {
  current: boolean
  playable: boolean
  downloadable: boolean
  badge?: string
  sourceLabel?: string
  likeTarget?: Song
  muted?: boolean
}

export interface SongActions {
  play: (index: number) => void
  playMany?: (songs: Song[], start: Song) => void
  playLater: (songs: Song[]) => void
  removeRecent?: (songs: Song[]) => void
}

export interface ListManagement {
  listId: string
  sort: (songs: Array<Pick<Song, 'id' | 'name'>>, ids?: string[]) => void
  replace: (song: Song) => void
  remove: (ids: string[]) => Promise<void>
}

export interface LikeControl {
  visible: boolean
  disabled: boolean
  label: string
  activate: () => void
}

export interface MenuRequest {
  origin: 'more' | 'context'
  x: number
  y: number
}

export interface RowSlot {
  item: Song
  index: number
}

export interface ExpandedSlot extends RowSlot {
  height: number
  download: (songs: Song[]) => void
}
