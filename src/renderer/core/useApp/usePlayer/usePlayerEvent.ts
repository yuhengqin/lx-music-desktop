import { onBeforeUnmount, toRaw } from '@common/utils/vueTools'
import {
  activeResourceAttemptId,
  onPlaying,
  onPause,
  onEnded,
  onError,
  onLoadeddata,
  onLoadstart,
  onCanplay,
  onEmptied,
  onWaiting,
  getCurrentTime,
  getErrorCode,
  setPause,
  tracePlay,
} from '@renderer/plugins/player'
import { attempts, playMusicInfo, recovery } from '@renderer/store/player/state'
import { onHeartPlaying } from '@renderer/core/player/heartMode'

export default () => {
  let ended = -1
  // 换源重试会改变资源编号，暂停、缓冲恢复会再次收到 playing。换曲、停止或播完才重置。
  let started = false
  const reset = () => { started = false }
  window.app_event.on('musicToggled', reset)
  window.app_event.on('stop', reset)
  const isCurrent = (attempt: number) => attempt === attempts.current && attempt === activeResourceAttemptId
  const rOnPlaying = onPlaying(attempt => {
    if (!isCurrent(attempt)) return
    if (recovery.paused) {
      setPause()
      return
    }
    ended = -1
    attempts.played = attempt
    const music = playMusicInfo.musicInfo
    if (!started && music) {
      started = true
      const trace = tracePlay?.('playbackStarted', attempt)
      window.app_event.playbackStarted({
        musicInfo: toRaw('progress' in music ? music.metadata.musicInfo : music),
        downloadId: 'progress' in music ? music.id : undefined,
        playedAt: Date.now(),
      })
      if (trace) {
        const deadline = performance.now() + 8000
        const checkClock = () => {
          if (trace !== window.__lxPlayTrace || !isCurrent(attempt) || recovery.paused) return
          if (getCurrentTime() > 0) {
            tracePlay('clockAdvance', attempt, undefined, trace)
            tracePlay('outcome', attempt, 'success', trace)
          } else if (performance.now() < deadline) setTimeout(checkClock, 5)
          else tracePlay('outcome', attempt, 'timeout', trace)
        }
        checkClock()
      }
    }
    onHeartPlaying(attempt)
    window.app_event.playerPlaying(attempt)
    if (attempt === attempts.current) window.app_event.play()
  })
  const rOnPause = onPause(attempt => {
    if (!isCurrent(attempt)) return
    window.app_event.playerPause()
    window.app_event.pause()
  })
  const rOnEnded = onEnded(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    if (ended === attempt) return
    ended = attempt
    tracePlay?.('ended', attempt)
    reset()
    window.app_event.playerEnded(attempt)
    // window.app_event.pause()
  })
  const rOnError = onError(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    const errorCode = getErrorCode()
    const trace = tracePlay?.('mediaError', attempt)
    window.app_event.error(errorCode)
    if (attempt === attempts.current) window.app_event.playerError(errorCode, attempt)
    if (trace && attempt === attempts.current) tracePlay('outcome', attempt, 'failed', trace)
  })
  const rOnLoadeddata = onLoadeddata(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    window.app_event.playerLoadeddata()
  })
  const rOnLoadstart = onLoadstart(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    tracePlay?.('loadstart', attempt)
    window.app_event.playerLoadstart()
  })
  const rOnCanplay = onCanplay(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    tracePlay?.('canplay', attempt)
    window.app_event.playerCanplay()
  })
  const rOnEmptied = onEmptied(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    window.app_event.playerEmptied()
    // window.app_event.stop()
  })
  const rOnWaiting = onWaiting(attempt => {
    if (!isCurrent(attempt) || recovery.paused) return
    tracePlay?.('waiting', attempt)
    recovery.buffering = true
    window.app_event.pause()
    window.app_event.playerWaiting()
  })


  onBeforeUnmount(() => {
    window.app_event.off('musicToggled', reset)
    window.app_event.off('stop', reset)
    rOnPlaying()
    rOnPause()
    rOnEnded()
    rOnError()
    rOnLoadeddata()
    rOnLoadstart()
    rOnCanplay()
    rOnEmptied()
    rOnWaiting()
  })
}
