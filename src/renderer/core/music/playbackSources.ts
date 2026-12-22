import { markRaw } from '@common/utils/vueTools'
import { requestMsg } from '@renderer/utils/message'

export interface PlaybackSource {
  song: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  allowSearchFallback?: boolean
  // 同专辑的网易云曲目仅供浏览时，换源可用另一发行，红心仍对应原专辑。
  likeTarget?: LX.Music.MusicInfoOnline
}

type PlayableSource = PlaybackSource & { quality: LX.Quality }

// 只跟随本次播放或稍后播放的对象，不能把搜索分组、临时音质写入用户歌单。
const playbackSources = new WeakMap<LX.Music.MusicInfoOnline, PlaybackSource[]>()
export const withPlaybackSources = (song: LX.Music.MusicInfoOnline, sources?: PlaybackSource[]) => {
  if (sources?.[0]?.song.id !== song.id || !sources[0].quality) return song
  const copy = markRaw({ ...song })
  copy.meta = { ...song.meta, toggleMusicInfo: undefined }
  playbackSources.set(copy, sources)
  return copy
}

export const getPlaybackSources = (song: LX.Music.MusicInfoOnline) => playbackSources.get(song)

export const tryPlaybackSources = async(sources: PlaybackSource[], resolve: (source: PlayableSource) => Promise<string>, onToggleSource?: (song: LX.Music.MusicInfoOnline) => void) => {
  const playable = sources.filter((source): source is PlayableSource => !!source.quality)
  for (const [index, source] of playable.entries()) {
    if (index) onToggleSource?.(source.song)
    try {
      return await resolve(source)
    } catch (err: any) {
      if (index === playable.length - 1 || err.message === requestMsg.tooManyRequests || err.message === requestMsg.cancelRequest) throw err
    }
  }
  throw new Error('Missing playback source')
}
