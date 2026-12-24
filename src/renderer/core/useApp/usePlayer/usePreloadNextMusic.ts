import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { onTimeupdate, getCurrentTime } from '@renderer/plugins/player'
import { playProgress } from '@renderer/store/player/playProgress'
import { session, exiting } from '@renderer/store/heartMode/state'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { musicInfo, tempPlayList } from '@renderer/store/player/state'
import { getNextPlayMusicInfo } from '@renderer/core/player'
import { queueRevision } from '@renderer/core/player/playQueue'
import { getMusicUrl } from '@renderer/core/music'
import { appSetting } from '@renderer/store/setting'

let audio: HTMLAudioElement
const initAudio = () => {
  if (audio) return
  audio = new Audio()
  audio.controls = false
  audio.preload = 'auto'
  audio.crossOrigin = 'anonymous'
  audio.muted = true
  audio.volume = 0
  audio.autoplay = true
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
  activeController?.abort()
  activeController = null
  cancelMedia?.()
  cancelMedia = null
  releaseAudio()
  preloadMusicInfo.preProgress = 0
  preloadMusicInfo.info = null
  preloadMusicInfo.isLoading = false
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
    const url = await getMusicUrl({ musicInfo: info.musicInfo, signal })
    if (!isCurrent() || !url) return
    const result = await checkMusicUrl(url, signal)
    if (!isCurrent() || result !== 'failed') return
    const refreshed = await getMusicUrl({ musicInfo: info.musicInfo, isRefresh: true, signal })
    if (isCurrent() && refreshed) await checkMusicUrl(refreshed, signal)
  } catch (err) {
    if (isCurrent()) console.warn('Preload failed', err)
  } finally {
    if (isCurrent()) {
      preloadMusicInfo.isLoading = false
      activeController = null
    }
  }
}

export default () => {
  const setProgress = (time: number) => {
    if (!musicInfo.id) return
    preloadMusicInfo.preProgress = time
  }

  const handleSetPlayInfo = () => {
    resetPreloadInfo()
  }

  watch([
    queueRevision, () => appSetting['player.togglePlayMethod'], session, exiting,
    () => session.value?.queue, () => session.value?.history, () => session.value?.historyIndex,
    () => dislikeInfo.rules, () => tempPlayList[0], () => tempPlayList.length,
  ], () => {
    resetPreloadInfo()
  }, { flush: 'sync' })

  window.app_event.on('setProgress', setProgress)
  window.app_event.on('musicToggled', handleSetPlayInfo)
  window.app_event.on('stop', handleSetPlayInfo)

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
    window.app_event.off('musicToggled', handleSetPlayInfo)
    window.app_event.off('stop', handleSetPlayInfo)
  })
}
