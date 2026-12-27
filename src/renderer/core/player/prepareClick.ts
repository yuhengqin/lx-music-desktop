import { getCurrentUrlProvider, startUrlRequest } from '../music/urlCache'
import { getMusicUrl } from '../music'
import { getPlaybackSources, tryPlaybackSources, type PlaybackSource } from '../music/playbackSources'
import { getPlayQuality, handleGetOnlineMusicUrl } from '../music/utils'
import { account } from '@renderer/store/heartMode/account'
import { appSetting } from '@renderer/store/setting'
import { requestMsg } from '@renderer/utils/message'
import { tracePlay } from '@renderer/plugins/player'

type Song = LX.Music.MusicInfoOnline
const identity = (song: Song) => JSON.stringify([song.id, song.source, song.name, song.singer, song.interval, song.meta])

// 只试首选发行，不提前换源、写 URL、操作媒体或推进队列。命中已有缓存时由正式路径复核有效期。
export const prepareOnlineClick = (song: Song, done: Promise<void>, selected?: PlaybackSource) => {
  const trace = tracePlay?.('prepareStart')
  const controller = new AbortController()
  const { signal } = controller
  const provider = getCurrentUrlProvider()
  const owner = account.value.revision
  // 组内播放实际使用选定发行。试听列表的同 ID 旧记录可能已补过封面或时长。
  if (selected) song = selected.song
  const quality = selected?.quality ?? getPlayQuality(appSetting['player.playQuality'], song)
  const expected = identity(song)
  let claimed = false
  const cancel = () => { controller.abort() }
  void done.then(() => {
    if (!claimed) cancel()
  })
  const prepare = async() => {
    if (trace) tracePlay('urlStart', 0, 'prepared', trace)
    const cache = await startUrlRequest(false, signal)
    if (await cache.read(song, quality)) return null
    const result = await handleGetOnlineMusicUrl({ musicInfo: song, quality, cache, signal, allowToggleSource: false, onToggleSource() {} })
    return { cache, result }
  }
  const prepared = prepare().catch((error: unknown) => {
    if (trace) tracePlay('prepareError', 0, signal.aborted ? 'cancelled' : 'failed', trace)
    return { error }
  })
  return {
    cancel,
    async consume(music: LX.Player.PlayMusicInfo['musicInfo'], valid: () => boolean, onToggleSource?: () => void) {
      claimed = true
      const sources = !('progress' in music) && music.source !== 'local' ? getPlaybackSources(music) : undefined
      const matches = () => {
        if (signal.aborted || !valid() || provider !== getCurrentUrlProvider() || account.value.revision !== owner ||
          'progress' in music || music.source === 'local' || music.id !== song.id) return false
        const first = sources?.[0]
        if (selected) return first?.quality === quality && identity(first.song) === expected
        return identity(music) === expected && getPlayQuality(appSetting['player.playQuality'], music) === quality
      }
      if (!matches()) {
        if (trace) tracePlay('prepareMiss', 0, 'cancelled', trace)
        return null
      }
      const value = await prepared
      if (!value || !matches()) {
        if (trace) tracePlay('prepareMiss', 0, undefined, trace)
        return null
      }
      if ('error' in value) {
        if (value.error instanceof Error && (value.error.message === requestMsg.tooManyRequests || value.error.message === requestMsg.cancelRequest)) throw value.error
        // 试听写入确认后才能换源。聚合发行的首选已失败，直接按原顺序尝试剩余来源。
        if (sources && !sources[0].allowSearchFallback) {
          return tryPlaybackSources(sources, async source => {
            if (source === sources[0]) throw value.error
            return getMusicUrl({ musicInfo: source.song, quality: source.quality, signal, allowToggleSource: false })
          }, onToggleSource)
        }
        return null
      }
      const { cache, result } = value
      const expired = () => result.expiresAt != null && result.expiresAt <= Date.now()
      if (result.quality !== quality || expired() || identity(result.musicInfo) !== expected) {
        if (trace) tracePlay('prepareMiss', 0, undefined, trace)
        return null
      }
      const url = await cache.finish(result)
      const usable = matches() && !expired()
      if (trace) tracePlay(usable ? 'prepareHit' : 'prepareMiss', 0, undefined, trace)
      return usable ? url : null
    },
  }
}

export type PreparedClick = ReturnType<typeof prepareOnlineClick>
