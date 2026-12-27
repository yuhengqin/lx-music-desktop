import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { onTimeupdate, getCurrentTime, prepareStandbyResource, releaseStandbyResource, getOutputDeviceId } from '@renderer/plugins/player'
import { playProgress } from '@renderer/store/player/playProgress'
import { session, exiting } from '@renderer/store/heartMode/state'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { musicInfo, tempPlayList } from '@renderer/store/player/state'
import { getNextPlayMusicInfo, registerPreloadConsumer, selectingPreload } from '@renderer/core/player'
import { queueRevision } from '@renderer/core/player/playQueue'
import { getMusicUrl } from '@renderer/core/music'
import { appSetting } from '@renderer/store/setting'
import type { account as heartAccount } from '@renderer/store/heartMode/account'
import { getCurrentUrlProvider } from '@renderer/core/music/urlCache'
import { getPlaybackSources } from '@renderer/core/music/playbackSources'
import { getPlayQuality } from '@renderer/core/music/utils'
import type { PreparedClick } from '@renderer/core/player/prepareClick'
import { getMusicUrlCache } from '@renderer/utils/ipc'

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
  resource: Promise<{ url: string, expiresAt: number | null } | null>
  media?: { url: string, expiresAt: number | null, ready: boolean }
}

type Music = LX.Player.PlayMusicInfo['musicInfo']
type AccountRef = typeof heartAccount
let account: AccountRef | undefined
let preload: Preload | null = null

const describeMusic = (music: Music) => {
  const original = 'progress' in music ? music.metadata.musicInfo : music
  const toggle = original.meta.toggleMusicInfo
  const target = toggle ?? original
  const quality: Preload['quality'] = !toggle && 'progress' in music
    ? 'download'
    : target.source === 'local'
      ? 'local'
      : getPlaybackSources(target)?.[0]?.quality ?? getPlayQuality?.(appSetting['player.playQuality'], target) ?? appSetting['player.playQuality']
  const meta = target.meta
  const release = JSON.stringify([
    target.id, meta.songId, meta.albumName,
    'albumId' in meta && meta.albumId, 'copyrightId' in meta && meta.copyrightId, 'albumAudioId' in meta && meta.albumAudioId,
    'filePath' in meta && meta.filePath, 'progress' in music && music.metadata.filePath,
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
const resetPreloadInfo = () => {
  generation++
  preload = null
  releaseStandbyResource?.()
  activeController?.abort()
  activeController = null
  cancelMedia?.()
  cancelMedia = null
  releaseAudio()
  preloadMusicInfo.preProgress = 0
  preloadMusicInfo.info = null
  preloadMusicInfo.isLoading = false
}

const matches = (snapshot: Preload, music: Music) => {
  const target = describeMusic(music)
  return snapshot.musicId === target.musicId && snapshot.toggleId === target.toggleId && snapshot.release === target.release &&
    snapshot.source === target.source && snapshot.quality === target.quality && snapshot.provider === getCurrentUrlProvider() &&
    snapshot.accountKey === (account?.value?.resumeKey ?? '') && snapshot.accountRevision === account?.value?.revision &&
    snapshot.deviceId === getOutputDeviceId()
}

export const consumeReadyPreload = (music: Music, manual = false): { url: string } | { prepared: PreparedClick } | null => {
  const snapshot = preload
  if (!snapshot || snapshot.queueRevision !== queueRevision.value || !matches(snapshot, music)) {
    resetPreloadInfo()
    return null
  }
  const media = snapshot.media
  preload = null
  if (media && (media.ready || manual) && (media.expiresAt == null || media.expiresAt > Date.now())) return { url: media.url }
  const controller = activeController
  if (media != null || !controller) {
    resetPreloadInfo()
    return null
  }

  // 正式切歌同步接管尚未完成的取址。旧预载不再创建媒体，选曲后的队列换版也不能取消新播放。
  generation++
  activeController = null
  return {
    prepared: {
      cancel: () => { controller.abort() },
      async consume(current, valid) {
        const entry = await snapshot.resource
        if (!entry || !valid() || !matches(snapshot, current) || (entry.expiresAt != null && entry.expiresAt <= Date.now())) return null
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
    if (!isCurrent() || !info) return
    preloadMusicInfo.info = info
    const queueRev = queueRevision.value
    const provider = getCurrentUrlProvider()
    const accountKey = account?.value?.resumeKey ?? ''
    const targetMusicInfo = info.musicInfo
    const target = describeMusic(targetMusicInfo)
    const toggle = ('progress' in targetMusicInfo ? targetMusicInfo.metadata.musicInfo : targetMusicInfo).meta.toggleMusicInfo
    const resolve = async(isRefresh: boolean) => {
      const url = toggle
        ? await getMusicUrl({ musicInfo: toggle, signal, isRefresh, allowToggleSource: false })
        : await getMusicUrl({ musicInfo: info.musicInfo, signal, isRefresh })
      if (signal.aborted || !url) return null
      if (!prepareStandbyResource || !/^https?:/i.test(url)) return { url, expiresAt: null }
      const entry = await getMusicUrlCache({
        ...provider, musicId: target.toggleId || target.musicId, source: target.source, quality: target.quality,
      })
      return entry?.url === url ? { url, expiresAt: entry.expiresAt } : null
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
      if (!isCurrent() || !entry) return
      if (!prepareStandbyResource) {
        if (await checkMusicUrl(entry.url, signal) !== 'failed' || !isCurrent()) return
        continue
      }
      snapshot.media = { ...entry, ready: false }
      const { status, deviceId } = await prepareStandbyResource(entry.url, signal)
      if (!isCurrent() || status === 'cancelled') return
      if (status === 'failed') continue
      snapshot.deviceId = deviceId
      snapshot.media.ready = true
      return
    }
  } catch (err) {
    if (isCurrent()) console.warn('Preload failed', err)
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
  registerPreloadConsumer?.(consumeReadyPreload, () => {
    if (preload ?? activeController) resetPreloadInfo()
  })
  const setProgress = (time: number) => {
    if (!musicInfo.id) return
    preloadMusicInfo.preProgress = time
  }

  const resetSelection = () => {
    if (!selectingPreload) resetPreloadInfo()
  }

  watch([
    queueRevision, () => appSetting['player.togglePlayMethod'], session, exiting,
    () => appSetting['player.playQuality'], () => appSetting['player.mediaDeviceId'], () => appSetting['common.apiSource'],
    () => session.value?.history, () => session.value?.historyIndex, () => dislikeInfo.rules,
    () => account?.value?.resumeKey, () => account?.value?.revision,
  ], resetPreloadInfo, { flush: 'sync' })
  watch([() => session.value?.queue, () => tempPlayList[0], () => tempPlayList.length], resetSelection, { flush: 'sync' })

  window.app_event.on('setProgress', setProgress)
  window.app_event.on('musicToggled', resetSelection)
  window.app_event.on('stop', resetPreloadInfo)
  window.app_event.on('playerDeviceChanged', resetPreloadInfo)

  const rOnTimeupdate = onTimeupdate(() => {
    const time = getCurrentTime()
    const duration = playProgress.maxPlayTime
    if (duration > 10 && duration - time < 10 && !preloadMusicInfo.info) {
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
    window.app_event.off('playerDeviceChanged', resetPreloadInfo)
  })
}
