import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { formatPlayTime2 } from '@common/utils/common'
import { isEmpty, onTimeupdate, getCurrentTime, getDuration, setCurrentTime, onVisibilityChange } from '@renderer/plugins/player'
import { playProgress, savePlayProgress, setNowPlayTime, setMaxplayTime } from '@renderer/store/player/playProgress'
import { attempts, clearRecoveryTimer, isVirtualPlay, musicInfo, playMusicInfo, playInfo, recovery, scheduleRecovery } from '@renderer/store/player/state'
import { useI18n } from '@renderer/plugins/i18n'
import { appSetting } from '@renderer/store/setting'
import { setAllStatus } from '@renderer/store/player/action'
import { updateListMusics } from '@renderer/store/list/action'
import { saveRecentSource } from '@renderer/store/player/recentPlays'

const BUFFERING_HINT_DELAY = 1000
const NO_PROGRESS_CHECK_DELAY = 5000
const STALL_REFRESH_DELAY = 10000

export default () => {
  const t = useI18n()
  let restoreAnchor: number | null = null

  const resetRecovery = () => {
    clearRecoveryTimer()
    recovery.buffering = false
    recovery.stalledAt = null
    recovery.restorePlayTime = null
    recovery.refreshes = 0
    restoreAnchor = null
  }

  const applyRestorePlayTime = () => {
    const target = recovery.restorePlayTime
    if (target == null || recovery.paused) return
    const duration = getDuration()
    const nextTime = Number.isFinite(duration) && duration > 0 && target >= duration
      ? Math.max(0, duration - 0.01)
      : Math.max(0, target)
    if (nextTime > 0 || getCurrentTime() > 0) setCurrentTime(nextTime)
    recovery.restorePlayTime = null
    restoreAnchor = nextTime
    if (recovery.stalledAt != null) recovery.stalledAt = nextTime
    setNowPlayTime(nextTime)
  }

  const checkProgress = (time: number) => {
    if (recovery.stalledAt == null || time <= recovery.stalledAt || recovery.restorePlayTime != null) return false
    recovery.buffering = false
    recovery.stalledAt = null
    recovery.refreshes = 0
    clearRecoveryTimer()
    setAllStatus('')
    if (attempts.played === attempts.current) window.app_event.play()
    return true
  }

  const startBuffering = () => {
    if (recovery.paused || window.lx.isPlayedStop || recovery.stalledAt != null) return
    const attempt = attempts.current
    recovery.stalledAt = getCurrentTime()
    scheduleRecovery(BUFFERING_HINT_DELAY, () => {
      if (checkProgress(getCurrentTime())) return
      setAllStatus(t('player__buffering'))
      scheduleRecovery(NO_PROGRESS_CHECK_DELAY - BUFFERING_HINT_DELAY, () => {
        if (checkProgress(getCurrentTime())) return
        scheduleRecovery(STALL_REFRESH_DELAY - NO_PROGRESS_CHECK_DELAY, () => {
          if (!checkProgress(getCurrentTime())) window.app_event.playerError(undefined, attempt)
        })
      })
    })
  }

  const setProgress = (time: number, maxTime?: number) => {
    if (!musicInfo.id) return
    if (maxTime != null) setMaxplayTime(maxTime)
    if (recovery.stalledAt != null) recovery.stalledAt = time
    if (restoreAnchor != null) restoreAnchor = time
    setNowPlayTime(time)
    if (maxTime != null || isEmpty() || recovery.restorePlayTime != null) recovery.restorePlayTime = time
    else setCurrentTime(time)
  }

  const handleStop = () => {
    resetRecovery()
    setNowPlayTime(0)
    setMaxplayTime(0)
  }

  const handleLoadeddata = () => {
    applyRestorePlayTime()
    const duration = getDuration()
    if (!Number.isFinite(duration) || duration <= 0) return
    setMaxplayTime(duration)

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

  const saveProgress = () => {
    const { musicInfo, listId } = playMusicInfo
    if (isVirtualPlay(playMusicInfo) || !listId || !musicInfo || playInfo.playIndex < 0) return
    savePlayProgress({
      time: playProgress.nowPlayTime,
      maxTime: playProgress.maxPlayTime,
      listId,
      // 最近播放的临时队列保存原曲，下载列表则按下载任务区分。
      musicId: listId === LIST_IDS.TEMP && 'progress' in musicInfo ? musicInfo.metadata.musicInfo.id : musicInfo.id,
      index: playInfo.playIndex,
      ...saveRecentSource(listId),
    })
  }
  const handleSetPlayInfo = () => {
    resetRecovery()
    saveProgress()
  }

  watch(() => playProgress.nowPlayTime, (newValue, oldValue) => {
    if (Math.abs(newValue - oldValue) > 2) window.app_event.activePlayProgressTransition()
    if (appSetting['player.isSavePlayTime']) saveProgress()
  })
  watch([() => playProgress.maxPlayTime, () => playInfo.playIndex], saveProgress)

  window.app_event.on('stop', handleStop)
  window.app_event.on('playerEnded', resetRecovery)
  window.app_event.on('setProgress', setProgress)
  window.app_event.on('playerLoadeddata', handleLoadeddata)
  window.app_event.on('playerCanplay', applyRestorePlayTime)
  window.app_event.on('playerPlaying', applyRestorePlayTime)
  window.app_event.on('playerWaiting', startBuffering)
  window.app_event.on('musicToggled', handleSetPlayInfo)

  const rOnTimeupdate = onTimeupdate(attempt => {
    if (attempt !== attempts.current || recovery.paused || recovery.restorePlayTime != null) return
    const current = getCurrentTime()
    if (recovery.stalledAt != null && !checkProgress(current)) return
    // 刷新后仅收到 playing 仍可能再次卡在原位，实际前进才重置预算。
    if (restoreAnchor != null && current > restoreAnchor) {
      recovery.refreshes = 0
      restoreAnchor = null
    }
    setNowPlayTime(current)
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
    resetRecovery()
    rOnTimeupdate()
    rVisibilityChange()
    window.app_event.off('stop', handleStop)
    window.app_event.off('playerEnded', resetRecovery)
    window.app_event.off('setProgress', setProgress)
    window.app_event.off('playerLoadeddata', handleLoadeddata)
    window.app_event.off('playerCanplay', applyRestorePlayTime)
    window.app_event.off('playerPlaying', applyRestorePlayTime)
    window.app_event.off('playerWaiting', startBuffering)
    window.app_event.off('musicToggled', handleSetPlayInfo)
  })
}
