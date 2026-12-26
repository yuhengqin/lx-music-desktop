import { APP_EVENT_NAMES } from '@common/constants'
import initRendererEvent, { sendMainWindowInitedEvent } from './rendererEvent'
import { isFullScreen } from '../winMain/main'
import { setLrcConfig } from './config'
import { HOTKEY_DESKTOP_LYRIC } from '@common/hotKey'
import { closeWindow, createWindow, isExistWindow } from './main'

const syncWindow = (fullscreen: boolean, reconnect = false) => {
  const config = global.lx.appSetting
  if (!config['desktopLyric.enable'] || (fullscreen && config['desktopLyric.fullscreenHide'])) {
    closeWindow()
  } else if (!isExistWindow()) {
    createWindow()
  } else if (reconnect) sendMainWindowInitedEvent()
}

export default () => {
  initRendererEvent()

  global.lx.event_app.on('main_window_inited', () => {
    syncWindow(isFullScreen(), true)
  })
  global.lx.event_app.on('updated_config', (keys, setting) => {
    setLrcConfig(keys, setting)
    if (keys.includes('desktopLyric.enable') || keys.includes('desktopLyric.fullscreenHide')) syncWindow(isFullScreen())
  })
  global.lx.event_app.on('main_window_close', closeWindow)
  global.lx.event_app.on('main_window_fullscreen', (fullscreen) => {
    if (global.lx.appSetting['desktopLyric.fullscreenHide']) syncWindow(fullscreen)
  })

  global.lx.event_app.on('hot_key_down', ({ type, key }) => {
    let info = global.lx.hotKey.config.global.keys[key]
    if (!info || info.type != APP_EVENT_NAMES.winLyricName) return
    let newSetting: Partial<LX.AppSetting> = {}
    let settingKey: keyof LX.AppSetting
    switch (info.action) {
      case HOTKEY_DESKTOP_LYRIC.toggle_visible.action:
        settingKey = 'desktopLyric.enable'
        break
      case HOTKEY_DESKTOP_LYRIC.toggle_lock.action:
        settingKey = 'desktopLyric.isLock'
        break
      case HOTKEY_DESKTOP_LYRIC.toggle_always_top.action:
        settingKey = 'desktopLyric.isAlwaysOnTop'
        break
      default: return
    }
    newSetting[settingKey] = !global.lx.appSetting[settingKey]

    global.lx.event_app.update_config(newSetting)
  })
}
export * from './main'
export * from './rendererEvent'

// export {
//   EVENT_NAMES,
// }
