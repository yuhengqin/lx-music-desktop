import { startUrlRequest, type UrlExpiryListener } from './urlCache'
import { checkCancelled } from './cancellation'
import { encodePath } from '@common/utils/common'
import { updateListMusics } from '@renderer/store/list/action'
import { getLyricEdited, saveLyric } from '@renderer/utils/ipc'
import { getLocalFilePath } from '@renderer/utils/music'

import {
  buildLyricInfo,
  getCachedLyricInfo,
  getOnlineOtherSourceLyricByLocal,
  getOnlineOtherSourceLyricInfo,
  getOnlineOtherSourceMusicUrl,
  getOnlineOtherSourceMusicUrlByLocal,
  getOnlineOtherSourcePicByLocal,
  getOnlineOtherSourcePicUrl,
  getOtherSource,
  hasTimedLyric,
} from './utils'


const getOtherSourceByLocal = async<T>(musicInfo: LX.Music.MusicInfoLocal, handler: (infos: LX.Music.MusicInfoOnline[]) => Promise<T>, signal?: AbortSignal) => {
  let result: LX.Music.MusicInfoOnline[] = []
  result = await getOtherSource(musicInfo, false, undefined, signal)
  if (result.length) try { return await handler(result) } catch (err) { checkCancelled(signal, err) }
  if (musicInfo.name.includes('-')) {
    const [name, singer] = musicInfo.name.split('-').map(val => val.trim())
    result = await getOtherSource({
      ...musicInfo,
      name,
      singer,
    }, true, undefined, signal)
    if (result.length) try { return await handler(result) } catch (err) { checkCancelled(signal, err) }
    result = await getOtherSource({
      ...musicInfo,
      name: singer,
      singer: name,
    }, true, undefined, signal)
    if (result.length) try { return await handler(result) } catch (err) { checkCancelled(signal, err) }
  }
  let fileName = musicInfo.meta.filePath.split(/\/|\\/).at(-1)
  if (fileName) {
    fileName = fileName.substring(0, fileName.lastIndexOf('.'))
    if (fileName != musicInfo.name) {
      if (fileName.includes('-')) {
        const [name, singer] = fileName.split('-').map(val => val.trim())
        result = await getOtherSource({
          ...musicInfo,
          name,
          singer,
        }, true, undefined, signal)
        if (result.length) try { return await handler(result) } catch (err) { checkCancelled(signal, err) }
        result = await getOtherSource({
          ...musicInfo,
          name: singer,
          singer: name,
        }, true, undefined, signal)
      } else {
        result = await getOtherSource({
          ...musicInfo,
          name: fileName,
          singer: '',
        }, true, undefined, signal)
      }
      if (result.length) try { return await handler(result) } catch (err) { checkCancelled(signal, err) }
    }
  }

  throw new Error('source not found')
}

export const getMusicUrl = async({ musicInfo, signal, onExpiresAt, isRefresh, allowToggleSource = true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoLocal
  signal?: AbortSignal
  onExpiresAt?: UrlExpiryListener
  isRefresh: boolean
  allowToggleSource?: boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  checkCancelled(signal)
  if (!isRefresh) {
    const path = await getLocalFilePath(musicInfo)
    checkCancelled(signal)
    if (path) return encodePath(path)
  }

  const cache = await startUrlRequest(isRefresh, signal)
  try {
    const result = await getOnlineOtherSourceMusicUrlByLocal(musicInfo, cache, signal)
    return await cache.finish(result, onExpiresAt)
  } catch (err) {
    checkCancelled(signal, err)
  }

  if (!allowToggleSource) throw new Error('failed')

  onToggleSource()
  return getOtherSourceByLocal(musicInfo, async(otherSource) => {
    const result = await getOnlineOtherSourceMusicUrl({ musicInfos: [...otherSource], onToggleSource, signal, cache })
    return cache.finish(result, onExpiresAt)
  }, signal)
}

export const getPicUrl = async({ musicInfo, listId, isRefresh, isCurrent = () => true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoLocal
  listId?: string | null
  isRefresh: boolean
  isCurrent?: () => boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<string> => {
  if (!isRefresh) {
    const pic = await window.lx.worker.main.getMusicFilePic(musicInfo.meta.filePath)
    if (pic) return pic

    if (musicInfo.meta.picUrl) return musicInfo.meta.picUrl
  }

  try {
    return await getOnlineOtherSourcePicByLocal(musicInfo).then(({ url }) => {
      return url
    })
  } catch {}

  onToggleSource()
  return getOtherSourceByLocal(musicInfo, async(otherSource) => {
    return getOnlineOtherSourcePicUrl({ musicInfos: [...otherSource], onToggleSource, isRefresh }).then(({ url, musicInfo: targetMusicInfo, isFromCache }) => {
      if (listId && isCurrent()) {
        musicInfo.meta.picUrl = url
        void updateListMusics([{ id: listId, musicInfo }])
      }

      return url
    })
  })
}

export const getLyricInfo = async({ musicInfo, isRefresh, isCurrent = () => true, onToggleSource = () => {} }: {
  musicInfo: LX.Music.MusicInfoLocal
  isRefresh: boolean
  isCurrent?: () => boolean
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<LX.Player.LyricInfo> => {
  if (!isRefresh) {
    const fileLyricInfo = await window.lx.worker.main.getMusicFileLyric(musicInfo.meta.filePath)
    if (fileLyricInfo && hasTimedLyric(fileLyricInfo)) {
      // 旧版已写入的编辑无法区分来源，保留本地编辑，以当前文件的时间歌词为原词。
      const edited = await getLyricEdited(musicInfo)
      return buildLyricInfo(edited.lyric ? { ...edited, rawlrcInfo: fileLyricInfo } : fileLyricInfo)
    }

    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo?.lyric) return buildLyricInfo(lyricInfo)
  }

  try {
    // eslint-disable-next-line @typescript-eslint/promise-function-async
    return await getOnlineOtherSourceLyricByLocal(musicInfo, isRefresh).then(({ lyricInfo, isFromCache }) => {
      if (!isFromCache && isCurrent()) void saveLyric(musicInfo, lyricInfo)
      return buildLyricInfo(lyricInfo)
    })
  } catch {}

  onToggleSource()
  return getOtherSourceByLocal(musicInfo, async(otherSource) => {
    return getOnlineOtherSourceLyricInfo({ musicInfos: [...otherSource], onToggleSource, isRefresh }).then(async({ lyricInfo, musicInfo: targetMusicInfo, isFromCache }) => {
      if (isCurrent()) {
        void saveLyric(musicInfo, lyricInfo)
        if (!isFromCache) void saveLyric(targetMusicInfo, lyricInfo)
      }

      return buildLyricInfo(lyricInfo)
    })
  })
}
