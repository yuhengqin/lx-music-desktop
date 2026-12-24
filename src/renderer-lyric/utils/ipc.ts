type Listener<T> = (event: { params: T }) => void

export const {
  getSetting, updateSetting, setWindowBounds, sendConnectMainWindowEvent,
  readyForMainWindowChannel, onMainWindowInited, sendMouseEnterLeave,
} = window.lxLyric

export const onSettingChanged = (listener: Listener<Partial<LX.DesktopLyric.Config>>) => {
  return window.lxLyric.onSettingChanged(params => { listener({ params }) })
}
export const onMouseEnterLeave = (listener: Listener<boolean>) => {
  return window.lxLyric.onMouseEnterLeave(params => { listener({ params }) })
}
export const onThemeChange = (listener: Listener<LX.ThemeSetting>) => {
  return window.lxLyric.onThemeChange(params => { listener({ params }) })
}

let previousResizable: boolean | null = null
export const setWindowResizeable = (resizable: boolean) => {
  if (previousResizable === resizable) return
  previousResizable = resizable
  // https://github.com/electron/electron/issues/48352
  // rendererSend<boolean>(WIN_LYRIC_RENDERER_EVENT_NAME.set_win_resizeable, resizable)
}
