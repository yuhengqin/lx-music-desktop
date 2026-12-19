import {
  onBeforeUnmount,
  watch,
} from '@common/utils/vueTools'
import { pause } from '@renderer/core/player/action'
import { dialog } from '@renderer/plugins/Dialog'
import { setMediaDeviceId } from '@renderer/plugins/player'
import { isPlay } from '@renderer/store/player/state'
import { appSetting, saveMediaDeviceId } from '@renderer/store/setting'

const getDevices = async() => {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices.filter(({ kind }) => kind == 'audiooutput')
}

let isShowingTipAlert = false

export default () => {
  let prevDeviceLabel: string | null = null
  let prevDeviceId: string | null = null
  let selection = 0

  const getMediaDevice = async(deviceId: string) => {
    const devices = await getDevices()
    let device = devices.find(device => device.deviceId === deviceId)
    if (!device) {
      deviceId = 'default'
      device = devices.find(device => device.deviceId === deviceId)
    }

    if (!device && !devices.length && !isShowingTipAlert) {
      isShowingTipAlert = true
      void dialog({
        message: window.i18n.t('media_device__empty_device_tip'),
        confirmButtonText: window.i18n.t('ok'),
      }).finally(() => {
        isShowingTipAlert = false
      })
    }
    return device ? { label: device.label, deviceId: device.deviceId } : { label: '', deviceId: '' }
  }
  const handleDeviceChange = (label: string) => {
    // console.log(device)
    // console.log(appSetting['player.isMediaDeviceRemovedStopPlay'], isPlay.value, label, prevDeviceLabel)
    if (label != prevDeviceLabel) {
      window.app_event.playerDeviceChanged()

      if (appSetting['player.isMediaDeviceRemovedStopPlay'] && isPlay.value) {
        window.lx.isPlayedStop = true
        pause()
      }
    }
  }

  const saveSelection = (request: number, id: string) => {
    if (request !== selection) return
    prevDeviceId = id
    saveMediaDeviceId(id)
  }
  const selectDevice = async(requestedId: string, devicesChanged = false) => {
    const request = ++selection
    const device = await getMediaDevice(requestedId)
    if (request !== selection) return
    if (devicesChanged) handleDeviceChange(device.label)
    prevDeviceLabel = device.label
    if (device.deviceId === prevDeviceId && requestedId === prevDeviceId) return

    // 枚举设备和切换音频输出都可能晚于下一次选择完成。
    prevDeviceId = null
    let id = device.deviceId
    try {
      await setMediaDeviceId(id)
    } catch (err) {
      if (request !== selection) return
      console.warn(err)
      if (id === 'default') return
      id = 'default'
      try {
        await setMediaDeviceId(id)
      } catch (fallbackError) {
        console.warn(fallbackError)
        return
      }
    }
    saveSelection(request, id)
  }

  watch(() => appSetting['player.mediaDeviceId'], (id) => {
    void selectDevice(id)
  }, { immediate: true })

  const handleMediaListChange = () => { void selectDevice(appSetting['player.mediaDeviceId'], true) }
  navigator.mediaDevices.addEventListener('devicechange', handleMediaListChange)

  onBeforeUnmount(() => {
    selection++
    navigator.mediaDevices.removeEventListener('devicechange', handleMediaListChange)
  })
}
