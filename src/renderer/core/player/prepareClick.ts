import { getCurrentUrlProvider, startUrlRequest } from '../music/urlCache'
import { getPlayQuality, handleGetOnlineMusicUrl } from '../music/utils'
import { account } from '@renderer/store/heartMode/account'
import { appSetting } from '@renderer/store/setting'
import { requestMsg } from '@renderer/utils/message'

type Song = LX.Music.MusicInfoOnline
const identity = (song: Song) => JSON.stringify([song.id, song.source, song.name, song.singer, song.interval, song.meta])

// 只试首选发行，不提前换源、写 URL、操作媒体或推进队列。命中已有缓存时由正式路径复核有效期。
export const prepareOnlineClick = (song: Song, done: Promise<void>) => {
  const controller = new AbortController()
  const { signal } = controller
  const provider = getCurrentUrlProvider()
  const owner = account.value.revision
  const quality = getPlayQuality(appSetting['player.playQuality'], song)
  const expected = identity(song)
  let claimed = false
  const cancel = () => { controller.abort() }
  void done.then(() => {
    if (!claimed) cancel()
  })
  const prepare = async() => {
    const cache = await startUrlRequest(false, signal)
    if (await cache.read(song, quality)) return null
    const result = await handleGetOnlineMusicUrl({ musicInfo: song, quality, cache, signal, allowToggleSource: false, onToggleSource() {} })
    return { cache, result }
  }
  const prepared = prepare().catch((error: unknown) => ({ error }))
  return {
    cancel,
    async consume(music: LX.Player.PlayMusicInfo['musicInfo'], valid: () => boolean) {
      claimed = true
      const matches = () => !signal.aborted && valid() && provider === getCurrentUrlProvider() && account.value.revision === owner &&
        !('progress' in music) && music.source !== 'local' && identity(music) === expected &&
        getPlayQuality(appSetting['player.playQuality'], music) === quality
      if (!matches()) return null
      const value = await prepared
      if (!value || !matches()) return null
      if ('error' in value) {
        // 限流沿用播放器重试预算，其余失败由正式取源路径处理（包括备用音源）。
        if (value.error instanceof Error && value.error.message === requestMsg.tooManyRequests) throw value.error
        return null
      }
      const { cache, result } = value
      const expired = () => result.expiresAt != null && result.expiresAt <= Date.now()
      if (result.quality !== quality || expired() || identity(result.musicInfo) !== expected) return null
      const url = await cache.finish(result)
      return matches() && !expired() ? url : null
    },
  }
}

export type PreparedClick = ReturnType<typeof prepareOnlineClick>
