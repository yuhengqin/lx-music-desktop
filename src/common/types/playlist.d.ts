declare namespace LX.Playlist {
  interface Reset {
    ids: string[]
    requestId?: string
    // 整库恢复只发目录，临时播放的本地交接仍需完整快照。
    directory?: LX.List.UserListInfo[]
    tempList?: LX.Music.MusicInfo[]
  }

  interface Summary {
    id: string
    name: string
    singer: string
    albumName: string
    source: LX.Source
    interval: string | null
    songId: string | number
    albumId?: string | number
    copyrightId?: string
    albumAudioId?: string
    toggleMusicInfo?: LX.Music.MusicInfoOnline | null
  }

  interface Cursor {
    order: number
    rowid: number
    offset: number
    listId: string
    revision: string
  }

  interface Request {
    listId: string
    revision?: string
  }

  type Query = Request & (
    | { type: 'summary' }
    | { type: 'prepareSearch' }
    | { type: 'page', offset: number, limit: number, cursor?: Cursor }
    | { type: 'ids', rules?: string }
    | { type: 'candidate', anchorId: string, direction: 'next' | 'prev', wrap: boolean, rules?: string }
    | { type: 'track', id: string }
    | { type: 'tracks', ids: string[] }
    | { type: 'index', id: string }
    | { type: 'search', text: string, offset: number, limit: number }
  )

  type CandidateQuery = Extract<Query, { type: 'candidate' }>

  interface Page {
    offset: number
    total: number
    rows: Summary[]
    next?: Cursor
  }

  interface Responses {
    summary: { total: number }
    prepareSearch: { indexed: number }
    page: Page
    ids: { ids: string[], blockedIds: string[] }
    candidate:
      | { status: 'found', track: LX.Music.MusicInfo, index: number, total: number }
      | { status: 'end' | 'all_blocked' | 'anchor_missing', track: null, index: -1, total: number }
    track: { track: LX.Music.MusicInfo | null, index: number, total: number }
    tracks: { tracks: Array<LX.Music.MusicInfo | null> }
    index: { index: number }
    search: Page & { indices: number[] }
  }

  type Result = { [K in keyof Responses]: { type: K, revision: string } & Responses[K] }[keyof Responses]
  type Success<K extends keyof Responses> = Extract<Result, { type: K }>
}
