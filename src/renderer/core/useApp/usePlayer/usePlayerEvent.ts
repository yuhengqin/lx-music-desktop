import { onBeforeUnmount } from '@common/utils/vueTools'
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
  getErrorCode,
} from '@renderer/plugins/player'
import { attempts } from '@renderer/store/player/state'
import { onHeartPlaying } from '@renderer/core/player/heartMode'

export default () => {
  let ended = -1
  const rOnPlaying = onPlaying(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    ended = -1
    attempts.played = attempt
    onHeartPlaying(attempt)
    window.app_event.playerPlaying(attempt)
    if (attempt === attempts.current) window.app_event.play()
  })
  const rOnPause = onPause(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    window.app_event.playerPause()
    window.app_event.pause()
  })
  const rOnEnded = onEnded(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    if (ended === attempt) return
    ended = attempt
    window.app_event.playerEnded(attempt)
    // window.app_event.pause()
  })
  const rOnError = onError(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    const errorCode = getErrorCode()
    window.app_event.error(errorCode)
    if (attempt === attempts.current) window.app_event.playerError(errorCode, attempt)
  })
  const rOnLoadeddata = onLoadeddata(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    window.app_event.playerLoadeddata()
  })
  const rOnLoadstart = onLoadstart(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    window.app_event.playerLoadstart()
  })
  const rOnCanplay = onCanplay(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    window.app_event.playerCanplay()
  })
  const rOnEmptied = onEmptied(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    window.app_event.playerEmptied()
    // window.app_event.stop()
  })
  const rOnWaiting = onWaiting(attempt => {
    if (attempt !== attempts.current || attempt !== activeResourceAttemptId) return
    window.app_event.pause()
    window.app_event.playerWaiting()
  })


  onBeforeUnmount(() => {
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
