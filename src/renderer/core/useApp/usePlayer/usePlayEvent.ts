import { onBeforeUnmount } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { attempts, clearRecoveryTimer, musicInfo, playMusicInfo, recovery, scheduleRecovery } from '@renderer/store/player/state'
import { setStop, isEmpty } from '@renderer/plugins/player'
import { playNext, setMusicUrl } from '@renderer/core/player'
import { setAllStatus } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'

const LOADING_TIMEOUT = 25000
const FINAL_AUTO_SKIP_DELAY = 5000
const MAX_FAULT_REFRESHES = 2

export default () => {
  const t = useI18n()

  const startLoadingTimeout = () => {
    if (recovery.stalledAt != null) return
    scheduleRecovery(LOADING_TIMEOUT, () => {
      if (window.lx.isPlayedStop || recovery.paused) {
        setAllStatus('')
        return
      }
      if (recovery.refreshes < MAX_FAULT_REFRESHES && playMusicInfo.musicInfo) {
        recovery.refreshes++
        setMusicUrl(playMusicInfo.musicInfo, true)
        setAllStatus(t('player__refresh_url'))
        return
      }
      window.app_event.playerError(undefined, attempts.current)
    })
  }

  const addDelayNextTimeout = (attempt: number) => {
    scheduleRecovery(FINAL_AUTO_SKIP_DELAY, () => {
      if (attempt !== attempts.current || recovery.paused) return
      if (window.lx.isPlayedStop) {
        setAllStatus('')
        return
      }
      void playNext(true, { errorAttempt: attempt })
    })
  }

  const handleLoadstart = () => {
    if (window.lx.isPlayedStop || recovery.paused) return
    if (appSetting['player.autoSkipOnError']) startLoadingTimeout()
    if (recovery.stalledAt == null) setAllStatus(t('player__loading'))
  }

  const handleLoadeddata = () => {
    if (recovery.paused) return
    setAllStatus(t('player__loading'))
  }

  const handlePlaying = () => {
    if (recovery.paused) return
    clearRecoveryTimer()
    setAllStatus('')
  }

  const handleEmpied = () => {
    if (recovery.stalledAt == null) clearRecoveryTimer()
  }

  const handleError = (errCode?: number, attempt?: number) => {
    if (attempt !== attempts.current) return
    if (!musicInfo.id || recovery.paused) return
    recovery.stalledAt = null
    clearRecoveryTimer()
    if (window.lx.isPlayedStop) return
    if (!isEmpty()) setStop()
    if (playMusicInfo.musicInfo && errCode !== 1 && recovery.refreshes < MAX_FAULT_REFRESHES) {
      recovery.refreshes++
      setMusicUrl(playMusicInfo.musicInfo, true)
      setAllStatus(t('player__refresh_url'))
      return
    }

    setAllStatus(t('player__error'))
    if (appSetting['player.autoSkipOnError']) {
      addDelayNextTimeout(attempt)
    }
  }

  const handleSetPlayInfo = () => {
    clearRecoveryTimer()
  }

  window.app_event.on('playerLoadstart', handleLoadstart)
  window.app_event.on('playerLoadeddata', handleLoadeddata)
  window.app_event.on('playerPlaying', handlePlaying)
  window.app_event.on('playerEmptied', handleEmpied)
  window.app_event.on('playerError', handleError)
  window.app_event.on('musicToggled', handleSetPlayInfo)

  onBeforeUnmount(() => {
    clearRecoveryTimer()
    window.app_event.off('playerLoadstart', handleLoadstart)
    window.app_event.off('playerLoadeddata', handleLoadeddata)
    window.app_event.off('playerPlaying', handlePlaying)
    window.app_event.off('playerEmptied', handleEmpied)
    window.app_event.off('playerError', handleError)
    window.app_event.off('musicToggled', handleSetPlayInfo)
  })
}
