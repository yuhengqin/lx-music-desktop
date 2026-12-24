import 'node'
// import '@common/types/app_setting'
// import '@common/types/common'
// import '@common/types/user_api'
// import '@common/types/sync'
// import '@common/types/music'
// import '@common/types/list'
// import '@common/types/download_list'
// import '@common/types/player'
import '@common/types/shims_vue'
// import '@common/types/utils'
import '@common/types/theme'
import '@common/types/desktop_lyric'

export interface LxLyricBridge {
  readonly platform: NodeJS.Platform
  getSetting: () => Promise<LX.DesktopLyric.Config>
  updateSetting: (setting: Partial<LX.DesktopLyric.Config>) => Promise<void>
  onSettingChanged: (cb: (setting: Partial<LX.DesktopLyric.Config>) => void) => () => void
  setWindowBounds: (bounds: LX.DesktopLyric.NewBounds) => void
  sendConnectMainWindowEvent: () => void
  readyForMainWindowChannel: () => void
  onMainWindowInited: (cb: () => void) => () => void
  sendMouseEnterLeave: (isEnter: boolean) => void
  onMouseEnterLeave: (cb: (isEnter: boolean) => void) => () => void
  onThemeChange: (cb: (theme: LX.ThemeSetting) => void) => () => void
}

declare global {
  interface Window {
    lxLyric: LxLyricBridge
  }
}
