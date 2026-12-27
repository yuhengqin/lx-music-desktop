import { updateListMusics } from '@renderer/store/list/action'
import { appSetting } from '@renderer/store/setting'
import { saveLyric } from '@renderer/utils/ipc'
import { startUrlRequest, type UrlExpiryListener } from './urlCache'
import type { MusicUrlCacheKey } from '@common/ipcNames'
import {
  buildLyricInfo,
  getPlayQuality,
  handleGetOnlineLyricInfo,
  handleGetOnlineMusicUrl,
  handleGetOnlinePicUrl,
  getCachedLyricInfo,
} from './utils'

export interface ResolvedMusicUrl extends MusicUrlCacheKey {
  url: string
  expiresAt: number | null
  source: LX.OnlineSource
  quality: LX.Quality
  release: string
}

export const getMusicUrl = async({ musicInfo, signal, onExpiresAt, quality, isRefresh, allowToggleSource = true, onToggleSource = () => {}, onResolved }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  signal?: AbortSignal
  onExpiresAt?: UrlExpiryListener
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
  onResolved?: (result: ResolvedMusicUrl) => void
}): Promise<string> => {
  const cache = await startUrlRequest(isRefresh, signal, Boolean(onResolved))
  const targetQuality = quality ?? getPlayQuality(appSetting['player.playQuality'], musicInfo)
  const cachedUrl = await cache.read(musicInfo, targetQuality)
  if (cachedUrl && !onResolved) {
    onExpiresAt?.(cache.hit?.expiresAt ?? null)
    return cachedUrl
  }
  const result = cachedUrl
    ? { musicInfo, quality: targetQuality, url: cachedUrl, isFromCache: true }
    : await handleGetOnlineMusicUrl({ musicInfo, quality, onToggleSource, allowToggleSource, signal, cache })
  const url = cachedUrl ?? await cache.finish(result, onExpiresAt)
  if (onResolved) {
    const release = await cache.handoffRelease(result)
    if (!release) return url
    // 备用源也可能命中缓存，换源工具只返回字符串，必须使用本次实际命中的有效期。
    const song = result.musicInfo
    const hit = result.isFromCache ? cache.hit : null
    onResolved({
      ...cache.provider,
      url,
      musicId: song.id,
      source: song.source,
      quality: result.quality,
      release,
      expiresAt: hit ? hit.expiresAt : result.expiresAt ?? null,
    })
  }
  return url
}

export const getPicUrl = async({ musicInfo, listId, isRefresh, isCurrent = () => true, allowToggleSource = true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoOnline
  listId?: string | null
  isRefresh: boolean
  isCurrent?: () => boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  if (musicInfo.meta.picUrl && !isRefresh) return musicInfo.meta.picUrl
  return handleGetOnlinePicUrl({ musicInfo, onToggleSource, isRefresh, allowToggleSource }).then(({ url, musicInfo: targetMusicInfo, isFromCache }) => {
    // picRequest = null
    if (listId && isCurrent()) {
      musicInfo.meta.picUrl = url
      void updateListMusics([{ id: listId, musicInfo }])
    }
    // savePic({ musicInfo, url, listId })
    return url
  })
}
export const getLyricInfo = async({ musicInfo, isRefresh, isCurrent = () => true, allowToggleSource = true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoOnline
  isRefresh: boolean
  isCurrent?: () => boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<LX.Player.LyricInfo> => {
  if (!isRefresh) {
    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo) return buildLyricInfo(lyricInfo)
  }

  // lrcRequest = music[musicInfo.source].getLyric(musicInfo)
  return handleGetOnlineLyricInfo({ musicInfo, onToggleSource, isRefresh, allowToggleSource }).then(async({ lyricInfo, musicInfo: targetMusicInfo, isFromCache }) => {
    // lrcRequest = null
    if (!isFromCache && isCurrent()) void saveLyric(targetMusicInfo.id == musicInfo.id ? musicInfo : targetMusicInfo, lyricInfo)

    return buildLyricInfo(lyricInfo)
  })
}
