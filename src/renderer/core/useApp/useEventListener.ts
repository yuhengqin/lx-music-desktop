import { getFontSizeWithScreen } from '@renderer/utils'
import {
  minWindow,
  onBeforeQuitFlush,
  sendBeforeQuitFlushDone,
  onFocus,
  onSettingChanged,
  onThemeChange,
  openDevTools,
  quitApp,
  setFullScreen,
  showHideWindowToggle,
} from '@renderer/utils/ipc'
import {
  isFullscreen,
  themeId,
  themeShouldUseDarkColors,
} from '@renderer/store'
import {
  appSetting,
  isShowAnimation,
  mergeSetting,
} from '@renderer/store/setting'

import {
  onBeforeUnmount,
  watch,
} from '@common/utils/vueTools'
// import { isLinux, isProd } from '@common/utils'
import { openUrl } from '@common/utils/electron'
import { HOTKEY_COMMON } from '@common/hotKey'
import { applyTheme, getThemes } from '@renderer/store/utils'
import { clearDownKeys } from '@renderer/event'
import { isShowPlayerDetail, isShowPlayComment } from '@renderer/store/player/state'
import { setShowPlayerDetail, setShowPlayComment } from '@renderer/store/player/action'
import { flushPlayProgress } from '@renderer/store/player/playProgress'
import { flushHeartProgress, heartProgress } from '@renderer/core/player/heartResume'
import { closeLastPopup } from '@renderer/utils/compositions/usePopupEscape'

const handle_key_down = ({ event, type, key }: LX.KeyDownEevent) => {
  // console.log(key)
  if (key != 'escape' || !event || event.repeat || type == 'up' || event.isComposing || window.lx.isEditingHotKey || (event.target as HTMLElement)?.classList.contains('ignore-esc') || event.lx_handled) return
  if ((event.target as HTMLElement).tagName != 'INPUT') {
    if (isShowPlayerDetail.value) {
      if (event.defaultPrevented) return
      event.lx_handled = true
      event.preventDefault()
      const modal = [...document.querySelectorAll('#root > [data-lx-modal]')].at(-1)
      if (modal) {
        // 只触发弹窗自己的关闭操作，不替用户确认未完成的选择。
        modal.querySelector<HTMLButtonElement>('[data-lx-dismiss]')?.click()
        return
      }
      if (closeLastPopup()) return
      if (isShowPlayComment.value) setShowPlayComment(false)
      else setShowPlayerDetail(false)
    } else if (isFullscreen.value) {
      event.lx_handled = true
      setFullScreen(false)
    }
    return
  }
  (event.target as HTMLInputElement).value = ''
  ;(event.target as HTMLInputElement).blur()
  event.lx_handled = true
}

const handleBodyClick = (event: MouseEvent) => {
  if ((event?.target as HTMLElement)?.tagName != 'A') return
  if ((event?.target as HTMLAnchorElement).host == window.location.host) return
  event.preventDefault()
  if (/^https?:\/\//.test((event?.target as HTMLAnchorElement).href)) void openUrl((event?.target as HTMLAnchorElement).href)
}
const handle_open_devtools = () => {
  openDevTools()
}
const handle_fullscreen = (event: LX.KeyDownEevent) => {
  let fullscreen = !isFullscreen.value
  if (typeof event == 'boolean') {
    fullscreen = event
  } else if (event.event?.repeat) return
  setFullScreen(fullscreen)
}
const handle_selection = (event: LX.KeyDownEevent) => {
  event.event?.preventDefault()
}

export default () => {
  watch(isFullscreen, val => {
    if (val) {
      document.documentElement.classList.remove(window.dt ? 'disableTransparent' : 'transparent')
      document.documentElement.classList.add('fullscreen')
      document.documentElement.style.fontSize = `${getFontSizeWithScreen(window.screen.width)}px`
    } else {
      document.documentElement.classList.remove('fullscreen')
      document.documentElement.classList.add(window.dt ? 'disableTransparent' : 'transparent')
      document.documentElement.style.fontSize = `${appSetting['common.fontSize']}px`
    }
  }, {
    immediate: true,
  })

  watch(isShowAnimation, val => {
    if (val) {
      if (document.documentElement.classList.contains('disableAnimation')) {
        document.documentElement.classList.remove('disableAnimation')
      }
    } else {
      if (!document.documentElement.classList.contains('disableAnimation')) {
        document.documentElement.classList.add('disableAnimation')
      }
    }
  }, {
    immediate: true,
  })

  const removeQuitFlush = onBeforeQuitFlush(async token => {
    let ok = true
    // 等待普通进度或临时队列时仍可能进入心动模式或切歌，确认前核对心动快照。
    for (;;) {
      const heart = heartProgress.value
      if (!await flushPlayProgress(flushHeartProgress())) ok = false
      if (heart === heartProgress.value) break
    }
    sendBeforeQuitFlushDone({ token, ok })
  })

  const rSetConfig = onSettingChanged(({ params: setting }) => {
    // console.log(config)
    mergeSetting(setting)
    window.app_event.configUpdate(setting)
  })

  const rFocus = onFocus(() => {
    clearDownKeys()
  })

  const rThemeChange = onThemeChange(({ params: setting }) => {
    // console.log(setting)
    if (themeShouldUseDarkColors.value == setting.shouldUseDarkColors) {
      if (themeId.value == setting.theme.id) return
      themeId.value = setting.theme.id
    } else {
      themeShouldUseDarkColors.value = setting.shouldUseDarkColors
      if (themeId.value != 'auto') return
    }
    getThemes(({ dataPath }) => {
      applyTheme('auto', appSetting['theme.lightId'], appSetting['theme.darkId'], dataPath)
    })
  })

  window.key_event.on(HOTKEY_COMMON.min.action, minWindow)
  window.key_event.on(HOTKEY_COMMON.hide_toggle.action, showHideWindowToggle)
  window.key_event.on(HOTKEY_COMMON.close.action, quitApp)

  window.app_event.on('keyDown', handle_key_down)
  window.key_event.on('key_mod+f12_down', handle_open_devtools)
  window.key_event.on('key_f11_down', handle_fullscreen)
  window.key_event.on('key_mod+a_down', handle_selection)
  document.body.addEventListener('click', handleBodyClick, true)

  onBeforeUnmount(() => {
    window.key_event.off(HOTKEY_COMMON.min.action, minWindow)
    window.key_event.off(HOTKEY_COMMON.hide_toggle.action, showHideWindowToggle)
    window.key_event.off(HOTKEY_COMMON.close.action, quitApp)

    window.app_event.off('keyDown', handle_key_down)
    window.key_event.off('key_mod+f12_down', handle_open_devtools)
    window.key_event.off('key_f11_down', handle_fullscreen)
    window.key_event.off('key_mod+a_down', handle_selection)
    document.body.removeEventListener('click', handleBodyClick)
    removeQuitFlush()
    rSetConfig()
    rFocus()
    rThemeChange()
  })
}
