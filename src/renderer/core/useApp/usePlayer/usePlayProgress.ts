import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { formatPlayTime2 } from '@common/utils/common'
import { onTimeupdate, getCurrentTime, getDuration, setCurrentTime, onVisibilityChange } from '@renderer/plugins/player'
import { playProgress, savePlayProgress, setNowPlayTime, setMaxplayTime } from '@renderer/store/player/playProgress'
import { attempts, clearRecoveryTimer, isVirtualPlay, musicInfo, playMusicInfo, playInfo, recovery, scheduleRecovery } from '@renderer/store/player/state'
// import { getList } from '@renderer/store/utils'
import { useI18n } from '@renderer/plugins/i18n'
import { appSetting } from '@renderer/store/setting'
import { setMusicUrl } from '@renderer/core/player'
import { setAllStatus } from '@renderer/store/player/action'
import { updateListMusics } from '@renderer/store/list/action'
import { saveRecentSource } from '@renderer/store/player/recentPlays'

const BUFFERING_HINT_DELAY = 1000
const NO_PROGRESS_CHECK_DELAY = 5000
const STALL_REFRESH_DELAY = 10000
const MAX_FAULT_REFRESHES = 2

export default () => {
  const t = useI18n()
  let restoreAnchor: number | null = null

  const clearBuffering = (clearStatus = false) => {
    recovery.stalledAt = null
    clearRecoveryTimer()
    if (clearStatus) setAllStatus('')
  }

  const hasProgressed = (baseline: number) => getCurrentTime() > baseline

  const applyRestorePlayTime = () => {
    if (recovery.restorePlayTime == null || recovery.paused) return
    const target = recovery.restorePlayTime
    const duration = getDuration()
    const nextTime = Number.isFinite(duration) && duration > 0 && target >= duration
      ? Math.max(0, duration - 0.5)
      : Math.max(0, target)
    recovery.restorePlayTime = null
    restoreAnchor = nextTime
    setCurrentTime(nextTime)
  }

  const startBuffering = () => {
    if (recovery.paused || window.lx.isPlayedStop || recovery.stalledAt != null) return
    const baseline = getCurrentTime()
    recovery.stalledAt = baseline
    const checkProgress = () => {
      const target = recovery.stalledAt
      if (target == null) return false
      if (hasProgressed(target)) {
        clearBuffering(true)
        return true
      }
      return false
    }
    scheduleRecovery(BUFFERING_HINT_DELAY, () => {
      if (checkProgress()) return
      setAllStatus(t('player__buffering'))
      scheduleRecovery(NO_PROGRESS_CHECK_DELAY - BUFFERING_HINT_DELAY, () => {
        if (checkProgress()) return
        scheduleRecovery(STALL_REFRESH_DELAY - NO_PROGRESS_CHECK_DELAY, () => {
          if (checkProgress()) return
          const target = recovery.stalledAt ?? baseline
          if (recovery.refreshes < MAX_FAULT_REFRESHES && playMusicInfo.musicInfo) {
            recovery.restorePlayTime ??= target
            recovery.stalledAt = null
            recovery.refreshes++
            setMusicUrl(playMusicInfo.musicInfo, true)
            setAllStatus(t('player__refresh_url'))
            return
          }
          recovery.stalledAt = null
          window.app_event.playerError(undefined, attempts.current)
        })
      })
    })
  }

  const setProgress = (time: number, maxTime?: number) => {
    if (!musicInfo.id) return
    if (maxTime != null) setMaxplayTime(maxTime)
    recovery.restorePlayTime = time
    if (recovery.stalledAt != null) {
      recovery.stalledAt = time
    }
    setNowPlayTime(time)
    setCurrentTime(time)
  }

  const handleStop = () => {
    clearBuffering()
    recovery.restorePlayTime = null
    restoreAnchor = null
    setNowPlayTime(0)
    setMaxplayTime(0)
  }

  const handleError = () => {
    if (recovery.paused) return
    recovery.restorePlayTime ??= recovery.stalledAt ?? getCurrentTime()
  }

  const handleLoadeddata = () => {
    setMaxplayTime(getDuration())
    applyRestorePlayTime()

    if (playMusicInfo.musicInfo && 'source' in playMusicInfo.musicInfo && !playMusicInfo.musicInfo.interval) {
      if (playMusicInfo.listId) {
        void updateListMusics([{
          id: playMusicInfo.listId,
          musicInfo: {
            ...playMusicInfo.musicInfo,
            interval: formatPlayTime2(playProgress.maxPlayTime),
          },
        }])
      }
    }
  }

  const handleCanplay = () => {
    applyRestorePlayTime()
  }

  const handlePlaying = () => {
    if (recovery.stalledAt != null) {
      clearBuffering(true)
    }
    applyRestorePlayTime()
  }

  const handleWating = () => {
    startBuffering()
  }

  const handleEmpied = () => {
    if (recovery.stalledAt != null) clearBuffering()
  }

  const saveProgress = () => {
    if (isVirtualPlay(playMusicInfo) || !playMusicInfo.listId) return
    savePlayProgress({
      time: playProgress.nowPlayTime,
      maxTime: playProgress.maxPlayTime,
      listId: playMusicInfo.listId,
      index: playInfo.playIndex,
      ...saveRecentSource(playMusicInfo.listId),
    })
  }
  const handleSetPlayInfo = () => {
    clearBuffering()
    recovery.refreshes = 0
    restoreAnchor = null
    if (playProgress.nowPlayTime > 0) {
      recovery.restorePlayTime = playProgress.nowPlayTime
      setCurrentTime(playProgress.nowPlayTime)
    } else {
      recovery.restorePlayTime = null
    }
    saveProgress()
  }

  watch(() => playProgress.nowPlayTime, (newValue, oldValue) => {
    if (Math.abs(newValue - oldValue) > 2) window.app_event.activePlayProgressTransition()
    if (appSetting['player.isSavePlayTime']) saveProgress()
  })
  watch(() => playProgress.maxPlayTime, saveProgress)

  window.app_event.on('stop', handleStop)
  window.app_event.on('error', handleError)
  window.app_event.on('setProgress', setProgress)
  window.app_event.on('playerLoadeddata', handleLoadeddata)
  window.app_event.on('playerCanplay', handleCanplay)
  window.app_event.on('playerPlaying', handlePlaying)
  window.app_event.on('playerWaiting', handleWating)
  window.app_event.on('playerEmptied', handleEmpied)
  window.app_event.on('musicToggled', handleSetPlayInfo)

  const rOnTimeupdate = onTimeupdate(() => {
    const current = getCurrentTime()
    setNowPlayTime(current)
    if (recovery.stalledAt != null && current > recovery.stalledAt) {
      clearBuffering(true)
    }
    if (recovery.refreshes > 0 && restoreAnchor != null && current > restoreAnchor) {
      recovery.refreshes = 0
      restoreAnchor = null
    }
  })

  let currentPlayTime = 0
  const rVisibilityChange = onVisibilityChange(() => {
    if (document.hidden) {
      currentPlayTime = playProgress.nowPlayTime
    } else {
      if (Math.abs(playProgress.nowPlayTime - currentPlayTime) > 2) {
        window.app_event.activePlayProgressTransition()
      }
    }
  })

  onBeforeUnmount(() => {
    clearBuffering()
    rOnTimeupdate()
    rVisibilityChange()
    window.app_event.off('stop', handleStop)
    window.app_event.off('error', handleError)
    window.app_event.off('setProgress', setProgress)
    window.app_event.off('playerLoadeddata', handleLoadeddata)
    window.app_event.off('playerCanplay', handleCanplay)
    window.app_event.off('playerPlaying', handlePlaying)
    window.app_event.off('playerWaiting', handleWating)
    window.app_event.off('playerEmptied', handleEmpied)
    window.app_event.off('musicToggled', handleSetPlayInfo)
  })
}
