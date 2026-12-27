import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { onTimeupdate, getCurrentTime, prepareStandbyResource, releaseStandbyResource, getOutputDeviceId, type PreloadMiss } from '@renderer/plugins/player'
import { playProgress } from '@renderer/store/player/playProgress'
import { session, exiting } from '@renderer/store/heartMode/state'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { musicInfo, tempPlayList } from '@renderer/store/player/state'
import { getNextPlayMusicInfo, registerPreloadConsumer, selectingPreload } from '@renderer/core/player'
import { queueRevision } from '@renderer/core/player/playQueue'
import { getMusicUrl } from '@renderer/core/music'
import type { ResolvedMusicUrl } from '@renderer/core/music/online'
import { appSetting } from '@renderer/store/setting'
import type { account as heartAccount } from '@renderer/store/heartMode/account'
import { getCurrentUrlProvider, musicRelease } from '@renderer/core/music/urlCache'
import { getPlaybackSources } from '@renderer/core/music/playbackSources'
import { getPlayQuality } from '@renderer/core/music/utils'
import type { PreparedClick } from '@renderer/core/player/prepareClick'

type Resource = ResolvedMusicUrl | { url: string, expiresAt: null }
const PRELOAD_WINDOW = 10

interface Preload {
  musicId: string
  toggleId: string
  release: string
  source: string
  quality: LX.Quality | 'local' | 'download'
  provider: ReturnType<typeof getCurrentUrlProvider>
  deviceId: string
  queueRevision: number
  accountKey: string
  accountRevision: number | undefined
  resource: Promise<Resource | null>
  media?: Resource & { ready: boolean }
}

type Music = LX.Player.PlayMusicInfo['musicInfo']
type AccountRef = typeof heartAccount
let account: AccountRef | undefined
let preload: Preload | null = null

const describeMusic = (music: Music) => {
  const original = 'progress' in music ? music.metadata.musicInfo : music
  const toggle = original.meta.toggleMusicInfo
  const target = toggle ?? original
  const sources = target.source === 'local' ? undefined : getPlaybackSources(target)
  const quality: Preload['quality'] = !toggle && 'progress' in music
    ? 'download'
    : target.source === 'local'
      ? 'local'
      : sources?.[0]?.quality ?? getPlayQuality?.(appSetting['player.playQuality'], target) ?? appSetting['player.playQuality']
  // 交接仍按原曲和选定的发行顺序核对，实际命中的备用源和降档音质只属于本次资源。
  const release = JSON.stringify([
    musicRelease(original), toggle && musicRelease(toggle), 'progress' in music && music.metadata.filePath,
    sources?.map(item => [musicRelease(item.song), item.quality, item.allowSearchFallback]),
  ])
  return { musicId: music.id, toggleId: toggle?.id ?? '', source: target.source, quality, release }
}

// 旧播放器接口只探测地址，不参与交接。
let audio: HTMLAudioElement
const initAudio = () => {
  if (audio) return
  audio = new Audio()
  audio.controls = false
  audio.preload = 'auto'
  audio.crossOrigin = 'anonymous'
  audio.muted = true
  audio.volume = 0
  audio.autoplay = false
  audio.addEventListener('playing', () => {
    audio.pause()
  })
}
let activeController: AbortController | null = null
let cancelMedia: (() => void) | null = null

const releaseAudio = () => {
  if (!audio?.src) return
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

type MediaResult = 'ready' | 'failed' | 'cancelled'
const checkMusicUrl = async(url: string, signal: AbortSignal): Promise<MediaResult> => {
  if (signal.aborted) return 'cancelled'
  initAudio()
  return new Promise((resolve) => {
    const finish = (result: MediaResult) => {
      audio.removeEventListener('error', handleErr)
      audio.removeEventListener('canplay', handlePlay)
      signal.removeEventListener('abort', cancel)
      cancelMedia = null
      if (result === 'cancelled') releaseAudio()
      resolve(result)
    }
    const handleErr = () => { finish(audio.error?.code === 1 ? 'cancelled' : 'failed') }
    const handlePlay = () => { finish('ready') }
    const cancel = () => { finish('cancelled') }
    cancelMedia = cancel
    signal.addEventListener('abort', cancel, { once: true })
    audio.addEventListener('error', handleErr)
    audio.addEventListener('canplay', handlePlay)
    audio.src = url
  })
}

const preloadMusicInfo = {
  isLoading: false,
  preProgress: 0,
  info: null as LX.Player.PlayMusicInfo | null,
}
let generation = 0
let lastMiss: PreloadMiss = 'not_triggered'

// 正式播放接管后，预载的监听器不再持有媒体或取址的取消权。
const detachPreload = () => {
  generation++
  preload = null
  activeController = null
  lastMiss = 'not_triggered'
  preloadMusicInfo.preProgress = 0
  preloadMusicInfo.info = null
  preloadMusicInfo.isLoading = false
}

const resetPreloadInfo = () => {
  const controller = activeController
  detachPreload()
  releaseStandbyResource?.()
  controller?.abort()
  cancelMedia?.()
  cancelMedia = null
  releaseAudio()
}

const mismatch = (snapshot: Preload, music: Music, entry?: Resource | null): PreloadMiss | undefined => {
  if (snapshot.deviceId !== (getOutputDeviceId?.() ?? '')) return 'device_changed'
  const target = describeMusic(music)
  if (snapshot.musicId !== target.musicId || snapshot.toggleId !== target.toggleId || snapshot.release !== target.release ||
    snapshot.source !== target.source || snapshot.quality !== target.quality || snapshot.provider !== getCurrentUrlProvider() ||
    snapshot.accountKey !== (account?.value?.resumeKey ?? '') || snapshot.accountRevision !== account?.value?.revision) return 'candidate_changed'
  if (entry && entry.expiresAt !== null && (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= Date.now())) return 'expiring'
}

export const consumeReadyPreload = (music: Music, manual = false, onMiss?: (reason: PreloadMiss) => void): { url: string } | { prepared: PreparedClick } | null => {
  const snapshot = preload
  const miss = (reason: PreloadMiss) => {
    resetPreloadInfo()
    onMiss?.(reason)
    return null
  }
  if (!snapshot) return miss(activeController ? 'queued' : lastMiss)
  if (snapshot.queueRevision !== queueRevision.value) return miss('candidate_changed')
  const media = snapshot.media
  const reason = mismatch(snapshot, music, media)
  if (reason) return miss(reason)
  if (media) {
    if (!media.ready && !manual) return miss('queued')
    detachPreload()
    return { url: media.url }
  }

  // 正式切歌同步接管尚未完成的取址。旧预载不再创建媒体，选曲后的队列换版也不能取消新播放。
  const controller = activeController
  if (!controller) return miss('media_failed')
  detachPreload()
  return {
    prepared: {
      cancel: () => { controller.abort() },
      async consume(current, valid, _onToggleSource, onExpiresAt) {
        let entry
        try {
          entry = await snapshot.resource
        } catch (error) {
          if (valid()) onMiss?.(mismatch(snapshot, current) ?? 'media_failed')
          throw error
        }
        if (!valid()) return null
        const reason = mismatch(snapshot, current, entry)
        if (reason || !entry) {
          onMiss?.(reason ?? 'media_failed')
          return null
        }
        onExpiresAt?.(entry.expiresAt)
        return entry.url
      },
    },
  }
}

const preloadNextMusicUrl = async(curTime: number) => {
  if (preloadMusicInfo.isLoading || curTime - preloadMusicInfo.preProgress < 3) return
  const controller = new AbortController()
  activeController = controller
  const { signal } = controller
  const token = generation
  const isCurrent = () => token === generation && !signal.aborted
  preloadMusicInfo.isLoading = true
  try {
    const info = await getNextPlayMusicInfo()
    if (!isCurrent()) return
    if (!info) {
      lastMiss = 'candidate_changed'
      return
    }
    preloadMusicInfo.info = info
    const queueRev = queueRevision.value
    const provider = getCurrentUrlProvider()
    const accountKey = account?.value?.resumeKey ?? ''
    const targetMusicInfo = info.musicInfo
    const target = describeMusic(targetMusicInfo)
    const toggle = ('progress' in targetMusicInfo ? targetMusicInfo.metadata.musicInfo : targetMusicInfo).meta.toggleMusicInfo
    const resolve = async(isRefresh: boolean): Promise<Resource | null> => {
      const song = toggle ?? targetMusicInfo
      const online = 'progress' in song || song.source === 'local' ? undefined : song
      const first = online && getPlaybackSources(online)?.[0]
      let selected = first && !first.allowSearchFallback ? first.song : online
      let entry: ResolvedMusicUrl | undefined
      const url = await getMusicUrl({
        musicInfo: song,
        signal,
        isRefresh,
        allowToggleSource: !toggle,
        onToggleSource(next) { selected = next },
        onResolved(result) { entry = result },
      })
      if (signal.aborted || !url) return null
      // 本地文件和旧播放器的地址探测不需要在线缓存。无法核对来源的网络地址留给正式取址。
      if (!entry) {
        if (!prepareStandbyResource || !/^https?:/i.test(url)) return { url, expiresAt: null }
        return null
      }
      if (!selected || entry.url !== url || entry.musicId !== selected.id || entry.source !== selected.source ||
        entry.release !== musicRelease(selected) || !entry.quality || entry.providerId !== provider.providerId ||
        entry.providerRevision !== provider.providerRevision) return null
      return entry
    }
    for (const isRefresh of [false, true]) {
      const snapshot: Preload = {
        ...target,
        provider,
        queueRevision: queueRev,
        accountKey,
        accountRevision: account?.value?.revision,
        deviceId: getOutputDeviceId?.() ?? '',
        resource: resolve(isRefresh),
      }
      preload = snapshot
      const entry = await snapshot.resource
      if (!isCurrent()) return
      const reason = mismatch(snapshot, targetMusicInfo, entry)
      if (reason || !entry) {
        lastMiss = reason ?? 'media_failed'
        return
      }
      if (!prepareStandbyResource) {
        if (await checkMusicUrl(entry.url, signal) !== 'failed' || !isCurrent()) return
        continue
      }
      snapshot.media = { ...entry, ready: false }
      const { status, deviceId } = await prepareStandbyResource(entry.url, signal, entry.expiresAt)
      if (!isCurrent()) return
      if (status === 'cancelled') {
        lastMiss = mismatch(snapshot, targetMusicInfo, entry) ?? 'media_failed'
        return
      }
      if (status === 'failed') continue
      snapshot.deviceId = deviceId
      snapshot.media.ready = true
      return
    }
    releaseAudio()
    lastMiss = 'media_failed'
  } catch {
    if (isCurrent()) {
      const reason = preload && preloadMusicInfo.info && mismatch(preload, preloadMusicInfo.info.musicInfo)
      lastMiss = reason ?? 'media_failed'
    }
  } finally {
    if (isCurrent()) {
      if (!preload?.media?.ready) preload = null
      preloadMusicInfo.isLoading = false
      activeController = null
    }
  }
}

export default (currentAccount: AccountRef) => {
  account = currentAccount
  const invalidate = (reason: PreloadMiss) => {
    if (!preload && !activeController && !preloadMusicInfo.info) return
    resetPreloadInfo()
    lastMiss = reason
  }
  const deviceChanged = () => { invalidate('device_changed') }
  const candidateChanged = () => { invalidate('candidate_changed') }
  registerPreloadConsumer?.(consumeReadyPreload, candidateChanged)

  const updatePreloadWindow = (time: number, duration = playProgress.maxPlayTime) => {
    const remaining = duration - time
    if (duration <= PRELOAD_WINDOW || remaining >= PRELOAD_WINDOW) {
      // 只重武装被取消的任务。失败后保留 info，避免每次 timeupdate 都重新取址。
      if (preload ?? activeController ?? audio?.src) resetPreloadInfo()
      return false
    }
    return remaining < PRELOAD_WINDOW
  }
  const setProgress = (time: number, duration?: number) => {
    if (!musicInfo.id) return
    updatePreloadWindow(time, duration)
    preloadMusicInfo.preProgress = time
  }

  const resetSelection = () => {
    if (!selectingPreload) resetPreloadInfo()
  }

  watch([
    queueRevision, () => appSetting['player.togglePlayMethod'], session, exiting,
    () => appSetting['player.playQuality'], () => appSetting['common.apiSource'],
    () => session.value?.history, () => session.value?.historyIndex, () => dislikeInfo.rules,
    () => account?.value?.resumeKey, () => account?.value?.revision,
  ], candidateChanged, { flush: 'sync' })
  watch(() => appSetting['player.mediaDeviceId'], deviceChanged, { flush: 'sync' })
  watch([() => session.value?.queue, () => tempPlayList[0], () => tempPlayList.length], () => {
    if (!selectingPreload) candidateChanged()
  }, { flush: 'sync' })

  window.app_event.on('setProgress', setProgress)
  window.app_event.on('musicToggled', resetSelection)
  window.app_event.on('stop', resetPreloadInfo)
  window.app_event.on('playerDeviceChanged', deviceChanged)

  const rOnTimeupdate = onTimeupdate(() => {
    const time = getCurrentTime()
    if (updatePreloadWindow(time) && !preloadMusicInfo.info) {
      void preloadNextMusicUrl(time)
    }
  })


  onBeforeUnmount(() => {
    resetPreloadInfo()
    rOnTimeupdate()
    window.app_event.off('setProgress', setProgress)
    registerPreloadConsumer?.()
    window.app_event.off('musicToggled', resetSelection)
    window.app_event.off('stop', resetPreloadInfo)
    window.app_event.off('playerDeviceChanged', deviceChanged)
  })
}
