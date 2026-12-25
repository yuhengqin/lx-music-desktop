declare namespace LX {
  namespace Player {
    interface PlaybackStart {
      musicInfo: LX.Music.MusicInfo
      downloadId?: string
      playedAt: number
    }

    interface RecentPlay extends PlaybackStart {
      sequence: number
    }

    interface ProgressBarOptions {
      progress: number
      mode?: Electron.ProgressBarOptions['mode']
    }

    type StatusButtonActions = 'unCollect'
    | 'collect'
    | 'prev'
    | 'pause'
    | 'play'
    | 'next'
    | 'seek'
    | 'volume'
    | 'mute'

    interface LyricInfo extends LX.Music.LyricInfo {
      rawlrcInfo: LX.Music.LyricInfo
    }

    interface Status {
      status: 'playing' | 'paused' | 'error' | 'stoped'
      buffering?: boolean
      name: string
      singer: string
      albumName: string
      picUrl: string
      progress: number
      duration: number
      playbackRate: number
      lyricLineText: string
      lyricLineAllText: string
      lyric: string
      tlyric: string
      rlyric: string
      lxlyric: string
      collect: boolean
      volume: number
      mute: boolean
    }
  }
}
