import { getCurrentUrlProvider, musicRelease, startUrlRequest, type UrlExpiryListener } from '../music/urlCache'
import { getMusicUrl } from '../music'
import { getPlaybackSources, tryPlaybackSources, type PlaybackSource } from '../music/playbackSources'
import { getOnlineOtherSourceMusicUrl, getOtherSource, getPlayQuality, handleGetOnlineMusicUrl } from '../music/utils'
import { account } from '@renderer/store/heartMode/account'
import { appSetting } from '@renderer/store/setting'
import { requestMsg } from '@renderer/utils/message'
import { tracePlay } from '@renderer/plugins/player'

type Song = LX.Music.MusicInfoOnline

// 只试首选发行，不提前换源、写 URL、操作媒体或推进队列。
export const prepareOnlineClick = (song: Song, done: Promise<void>, selected?: PlaybackSource) => {
  const trace = tracePlay?.('prepareStart')
  const controller = new AbortController()
  const { signal } = controller
  const provider = getCurrentUrlProvider()
  const { revision, resumeKey } = account.value
  // 组内播放实际使用选定发行。试听列表的同 ID 旧记录可能已补过封面或时长。
  if (selected) song = selected.song
  const quality = selected?.quality ?? getPlayQuality(appSetting['player.playQuality'], song)
  const expected = musicRelease(song)
  const currentContext = () => !signal.aborted && provider === getCurrentUrlProvider() &&
    account.value.revision === revision && account.value.resumeKey === resumeKey
  let claimed = false
  const cancel = () => { controller.abort() }
  void done.then(() => {
    if (!claimed) cancel()
  })
  const failed = (error: unknown, cache?: Awaited<ReturnType<typeof startUrlRequest>>) => {
    if (trace) tracePlay('prepareError', 0, signal.aborted ? 'cancelled' : 'failed', trace)
    return { error, cache }
  }
  const prepare = async() => {
    if (trace) tracePlay('urlStart', 0, 'prepared', trace)
    const cache = await startUrlRequest(false, signal, true)
    if (!currentContext()) return null
    await cache.read(song, quality)
    const hit = cache.hit
    if (hit) return { cache, result: { musicInfo: song, quality, url: hit.url, expiresAt: hit.expiresAt ?? undefined, isFromCache: true } }
    // 清缓存会使在途读取返回空，不能再用已失效的快照发起首源请求。
    if (!currentContext()) return null
    try {
      const result = await handleGetOnlineMusicUrl({ musicInfo: song, quality, cache, signal, allowToggleSource: false, onToggleSource() {} })
      return { cache, result }
    } catch (error) {
      return failed(error, cache)
    }
  }
  const prepared = prepare().catch((error: unknown) => failed(error))
  return {
    cancel,
    async consume(music: LX.Player.PlayMusicInfo['musicInfo'], valid: () => boolean, onToggleSource?: (song?: Song) => void, onExpiresAt?: UrlExpiryListener) {
      claimed = true
      const sources = !('progress' in music) && music.source !== 'local' ? getPlaybackSources(music) : undefined
      const matches = () => {
        if (!currentContext() || !valid() || 'progress' in music || music.source === 'local' ||
          music.id !== song.id || music.meta.toggleMusicInfo) return false
        const first = sources?.[0]
        if (selected) return first?.quality === quality && musicRelease(first.song) === expected
        return musicRelease(music) === expected && getPlayQuality(appSetting['player.playQuality'], music) === quality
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
        if (value.cache && (await value.cache.unchangedRelease(song, quality) !== expected || !matches())) return null
        // 试听写入确认后才能换源。聚合发行的首选已失败，直接按原顺序尝试剩余来源。
        if (sources && !sources[0].allowSearchFallback) {
          const url = await tryPlaybackSources(sources, async source => {
            if (source === sources[0]) throw value.error
            return getMusicUrl({ onExpiresAt, musicInfo: source.song, quality: source.quality, signal, allowToggleSource: false })
          }, onToggleSource)
          return matches() ? url : null
        }
        // 无分组点播的首源已经失败。仅在确认选曲后按正式路径查找其他平台，初始化或读缓存失败不跳过首源。
        if (!sources && value.cache && !('progress' in music) && music.source !== 'local') {
          onToggleSource?.()
          const others = await getOtherSource(music, false, undefined, signal)
          if (!matches()) return null
          if (!others.length) throw value.error
          value.cache.confirmSelection()
          const result = await getOnlineOtherSourceMusicUrl({
            cache: value.cache, signal, musicInfos: [...others], retryedSource: [music.source], onToggleSource: onToggleSource ?? (() => {}),
          })
          if (!matches()) return null
          const url = await value.cache.finish(result, onExpiresAt)
          return matches() ? url : null
        }
        return null
      }
      const { cache, result } = value
      const expired = () => result.expiresAt != null && result.expiresAt <= Date.now()
      if (result.quality !== quality || expired() || musicRelease(result.musicInfo) !== expected) {
        if (trace) tracePlay('prepareMiss', 0, undefined, trace)
        return null
      }
      const url = result.isFromCache ? result.url : await cache.finish(result)
      const release = await cache.handoffRelease(result)
      const usable = matches() && !expired() && release === expected
      if (trace) tracePlay(usable ? 'prepareHit' : 'prepareMiss', 0, undefined, trace)
      if (usable) onExpiresAt?.(result.expiresAt ?? null)
      return usable ? url : null
    },
  }
}

export type PreparedClick = ReturnType<typeof prepareOnlineClick>
