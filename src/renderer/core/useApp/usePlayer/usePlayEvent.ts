import { onBeforeUnmount } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { attempts, clearRecoveryTimer, MAX_FAULT_REFRESHES, playMusicInfo, recovery, scheduleRecovery } from '@renderer/store/player/state'
import { getCurrentTime, setStop, isEmpty } from '@renderer/plugins/player'
import { playNext, setMusicUrl } from '@renderer/core/player'
import { setAllStatus } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'

const LOADING_TIMEOUT = 25000
const FINAL_AUTO_SKIP_DELAY = 5000

export default () => {
  const t = useI18n()

  const handleLoadstart = () => {
    if (window.lx.isPlayedStop || recovery.paused || recovery.stalledAt != null) return
    const attempt = attempts.current
    if (appSetting['player.autoSkipOnError']) {
      scheduleRecovery(LOADING_TIMEOUT, () => {
        window.app_event.playerError(undefined, attempt)
      })
    }
    setAllStatus(t('player__loading'))
  }

  const handleLoadeddata = () => {
    if (recovery.stalledAt == null) setAllStatus(t('player__loading'))
  }

  const handlePlaying = () => {
    recovery.buffering = false
    recovery.stalledAt = null
    clearRecoveryTimer()
    setAllStatus('')
  }

  const handleError = (errCode?: number, attempt?: number) => {
    if (attempt !== attempts.current || recovery.paused || window.lx.isPlayedStop || !playMusicInfo.musicInfo) return
    clearRecoveryTimer()
    // MEDIA_ERR_ABORTED 沿用原来的处理，不重试主动中止的资源。
    if (errCode !== 1 && recovery.refreshes < MAX_FAULT_REFRESHES) {
      recovery.refreshes++
      setMusicUrl(playMusicInfo.musicInfo, true)
      setAllStatus(t('player__refresh_url'))
      return
    }

    recovery.restorePlayTime ??= recovery.stalledAt ?? getCurrentTime()
    if (recovery.buffering) {
      recovery.buffering = false
      // 最后一次失败后，系统播放控件也须从“可暂停”切换为“可重试”。
      window.app_event.error(errCode)
    }
    recovery.stalledAt = null
    if (!isEmpty()) setStop()
    setAllStatus(t('player__error'))
    if (appSetting['player.autoSkipOnError']) {
      scheduleRecovery(FINAL_AUTO_SKIP_DELAY, () => {
        if (appSetting['player.autoSkipOnError']) void playNext(true, { errorAttempt: attempt })
      })
    }
  }

  window.app_event.on('playerLoadstart', handleLoadstart)
  window.app_event.on('playerLoadeddata', handleLoadeddata)
  window.app_event.on('playerPlaying', handlePlaying)
  window.app_event.on('playerError', handleError)

  onBeforeUnmount(() => {
    clearRecoveryTimer()
    window.app_event.off('playerLoadstart', handleLoadstart)
    window.app_event.off('playerLoadeddata', handleLoadeddata)
    window.app_event.off('playerPlaying', handlePlaying)
    window.app_event.off('playerError', handleError)
  })
}
