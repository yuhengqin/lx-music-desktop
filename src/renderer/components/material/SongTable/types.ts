export type Song = LX.Music.MusicInfo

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
  sort: (songs: Song[]) => void
  replace: (song: Song) => void
  remove: (songs: Song[]) => Promise<void>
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
  like: LikeControl | null
}

export interface RowSlot {
  item: Song
  index: number
}

export interface ExpandedSlot extends RowSlot {
  height: number
  download: (songs: Song[]) => void
}
