// if (targetSong.key) { // 如果是已下载的歌曲
//   const filePath = path.join(appSetting['download.savePath'], targetSong.metadata.fileName)
//   // console.log(filePath)

import type { UrlExpiryListener } from './urlCache'
import { checkCancelled } from './cancellation'
import { getPlaybackSources, tryPlaybackSources } from './playbackSources'
import {
  getMusicUrl as getOnlineMusicUrl,
  getPicUrl as getOnlinePicUrl,
  getLyricInfo as getOnlineLyricInfo,
  type ResolvedMusicUrl,
} from './online'
import {
  getMusicUrl as getDownloadMusicUrl,
  getPicUrl as getDownloadPicUrl,
  getLyricInfo as getDownloadLyricInfo,
} from './download'
import {
  getMusicUrl as getLocalMusicUrl,
  getPicUrl as getLocalPicUrl,
  getLyricInfo as getLocalLyricInfo,
} from './local'


export const getMusicUrl = async({
  musicInfo,
  signal,
  quality,
  isRefresh = false,
  onToggleSource,
  allowToggleSource,
  onResolved,
  onExpiresAt,
}: {
  musicInfo: LX.Music.MusicInfo | LX.Download.ListItem
  signal?: AbortSignal
  onExpiresAt?: UrlExpiryListener
  isRefresh?: boolean
  quality?: LX.Quality
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
  allowToggleSource?: boolean
  onResolved?: (result: ResolvedMusicUrl) => void
}): Promise<string> => {
  if ('progress' in musicInfo) {
    return getDownloadMusicUrl({ onExpiresAt, musicInfo, isRefresh, onToggleSource, allowToggleSource, signal })
  } else if (musicInfo.source == 'local') {
    return getLocalMusicUrl({ onExpiresAt, musicInfo, isRefresh, onToggleSource, allowToggleSource, signal })
  } else {
    const sources = quality == null && getPlaybackSources(musicInfo)
    if (sources && !sources[0].allowSearchFallback) {
      // 仅在已确认同一录音的来源间切换，避免再次模糊搜索到其他版本。
      return tryPlaybackSources(allowToggleSource === false ? sources.slice(0, 1) : sources, async({ song, quality }) =>
        getOnlineMusicUrl({ onExpiresAt, musicInfo: song, quality, isRefresh, allowToggleSource: false, signal, onResolved }), song => {
        checkCancelled(signal)
        onToggleSource?.(song)
      })
    }
    return getOnlineMusicUrl({ onExpiresAt, musicInfo, isRefresh, quality, onToggleSource, allowToggleSource, signal, onResolved })
  }
}

export const getPicPath = async({
  musicInfo,
  isRefresh = false,
  ...options
}: {
  musicInfo: LX.Music.MusicInfo | LX.Download.ListItem
  listId?: string | null
  isRefresh?: boolean
  isCurrent?: () => boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  if ('progress' in musicInfo) {
    return getDownloadPicUrl({ musicInfo, isRefresh, ...options })
  } else if (musicInfo.source == 'local') {
    return getLocalPicUrl({ musicInfo, isRefresh, ...options })
  } else {
    return getOnlinePicUrl({ musicInfo, isRefresh, ...options })
  }
}

export const getLyricInfo = async({
  musicInfo,
  isRefresh = false,
  ...options
}: {
  musicInfo: LX.Music.MusicInfo | LX.Download.ListItem
  isRefresh?: boolean
  isCurrent?: () => boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<LX.Player.LyricInfo> => {
  if ('progress' in musicInfo) {
    return getDownloadLyricInfo({ musicInfo, isRefresh, ...options })
  } else if (musicInfo.source == 'local') {
    return getLocalLyricInfo({ musicInfo, isRefresh, ...options })
  } else {
    return getOnlineLyricInfo({ musicInfo, isRefresh, ...options })
  }
}
