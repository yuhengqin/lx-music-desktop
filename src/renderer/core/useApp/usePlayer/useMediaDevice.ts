import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { pause } from '@renderer/core/player/action'
import { dialog } from '@renderer/plugins/Dialog'
import { getActiveMediaDeviceId, initMediaDevice, needsOutputRepair, setMediaDeviceId, setPause } from '@renderer/plugins/player'
import { appSetting, saveMediaDeviceId } from '@renderer/store/setting'

let isShowingTipAlert = false
export const notifyOutputFailure = () => {
  if (isShowingTipAlert) return
  isShowingTipAlert = true
  void dialog({
    message: window.i18n.t('media_device__output_failed'),
    confirmButtonText: window.i18n.t('ok'),
  }).finally(() => {
    isShowingTipAlert = false
  })
}

export const resetOutputForLegacyAudio = async() => {
  try {
    await setMediaDeviceId('default')
  } catch {
    notifyOutputFailure()
    return false
  }
  if (getActiveMediaDeviceId() !== 'default') return false
  saveMediaDeviceId('default')
  return true
}

const pauseImmediately = () => {
  // 先立即静音，再由播放动作取消待处理的加载和重试。
  setPause(true)
  pause()
}

export default () => {
  let prevDeviceLabel: string | null = null
  let prevDeviceId: string | null = null
  let selection = 0
  const dispose = initMediaDevice(appSetting['player.mediaDeviceId'], () => {
    pauseImmediately()
    notifyOutputFailure()
  })

  // 内部回写只同步选择框，不能再次发起手动切换。
  let syncedId: string | undefined
  const syncSelection = (id: string) => {
    if (appSetting['player.mediaDeviceId'] === id) return
    syncedId = id
    appSetting['player.mediaDeviceId'] = id
  }

  const saveSelection = (request: number, device: MediaDeviceInfo) => {
    if (request !== selection) return
    prevDeviceLabel = device.label
    prevDeviceId = device.deviceId
    syncSelection(device.deviceId)
    saveMediaDeviceId(device.deviceId)
  }

  const selectDevice = async(requestedId: string, devicesChanged = false, manual = false) => {
    const request = ++selection
    let devices: MediaDeviceInfo[] = []
    try {
      devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audiooutput')
      if (request !== selection) return
      let device = devices.find(device => device.deviceId === requestedId)
      if (devicesChanged && device?.label !== prevDeviceLabel) {
        if (appSetting['player.isMediaDeviceRemovedStopPlay']) {
          window.lx.isPlayedStop = true
          pauseImmediately()
        } else {
          device ??= devices.find(device => device.deviceId === 'default') ?? devices[0]
        }
        window.app_event.playerDeviceChanged()
        if (!device && appSetting['player.isMediaDeviceRemovedStopPlay']) {
          notifyOutputFailure()
          return
        }
      }
      if (!device) throw new Error('Audio output device unavailable')
      if (!manual && device.deviceId === prevDeviceId) {
        // 首次枚举只补齐系统默认设备名称，避免在已经起播的元素上重新设置输出。
        if (prevDeviceLabel === null && !needsOutputRepair()) {
          prevDeviceLabel = device.label
          return
        }
        if (device.label === prevDeviceLabel && !needsOutputRepair(device.deviceId)) return
      }
      await setMediaDeviceId(device.deviceId)
      saveSelection(request, device)
    } catch (err) {
      if (request !== selection) return
      console.warn(err)
      if (manual && prevDeviceId) {
        syncSelection(prevDeviceId)
        if (devices.some(device => device.deviceId === prevDeviceId)) {
          try {
            await setMediaDeviceId(prevDeviceId)
            if (request === selection) notifyOutputFailure()
            return
          } catch (restoreError) {
            if (request !== selection) return
            console.warn(restoreError)
          }
        }
      }
      pauseImmediately()
      notifyOutputFailure()
    }
  }

  const handleMediaListChange = () => { void selectDevice(appSetting['player.mediaDeviceId'], true) }
  // 系统默认输出已由播放器继承。只浏览时不启动 Chromium 的设备服务。
  let deferred = appSetting['player.mediaDeviceId'] === 'default' && !appSetting['player.isMediaDeviceRemovedStopPlay']
  const startListening = () => {
    // AppEvent 在原数组上分发，当前轮结束后再移除，避免漏掉后面的首播监听器。
    if (deferred) queueMicrotask(() => { window.app_event.off('playbackStarted', onFirstPlay) })
    deferred = false
    navigator.mediaDevices.addEventListener('devicechange', handleMediaListChange)
  }
  const onFirstPlay = () => {
    if (!deferred) return
    startListening()
    void selectDevice(appSetting['player.mediaDeviceId'])
  }
  if (deferred) {
    prevDeviceId = 'default'
    window.app_event.on('playbackStarted', onFirstPlay)
    watch(() => appSetting['player.isMediaDeviceRemovedStopPlay'], enabled => {
      if (enabled) onFirstPlay()
    })
  } else startListening()

  watch(() => appSetting['player.mediaDeviceId'], (id, oldId) => {
    const synced = id === syncedId
    syncedId = undefined
    if (synced) return
    if (deferred) startListening()
    void selectDevice(id, false, oldId !== undefined)
  }, { immediate: !deferred })

  onBeforeUnmount(() => {
    selection++
    dispose()
    if (deferred) window.app_event.off('playbackStarted', onFirstPlay)
    else navigator.mediaDevices.removeEventListener('devicechange', handleMediaListChange)
  })
}
