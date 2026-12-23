import { systemPreferences } from 'electron'

declare const __non_webpack_require__: NodeRequire

interface MacTitlebar {
  measure: (windowNumber: number) => number
  setTitleVisible: (windowNumber: number, visible: boolean) => void
}

const getTitlebar = (): MacTitlebar => __non_webpack_require__('./mac-titlebar.node')

// macOS 的 window:<id>:<来源> 中，id 对应 AppKit 的 windowNumber。
const windowNumber = (win: Electron.BrowserWindow) => Number(win.getMediaSourceId().split(':')[1])

export const getMacTitlebarInset = (win: Electron.BrowserWindow, id = windowNumber(win)) =>
  getTitlebar().measure(id) / win.webContents.getZoomFactor()

export const watchMacTitlebar = (win: Electron.BrowserWindow, onChange: (topInset: number) => void) => {
  // 保留无边框窗口。使用 hidden 样式时 Electron 在切歌改标题后会把原生按钮移出全屏标题栏。
  const titlebar = getTitlebar()
  const id = windowNumber(win)
  win.setWindowButtonVisibility(true)
  titlebar.setTitleVisible(id, true)
  let lastInset: number | undefined
  const update = () => {
    const inset = getMacTitlebarInset(win, id)
    if (inset === lastInset) return
    lastInset = inset
    onChange(inset)
  }

  // AppKit 完成本轮窗口布局后再取值，合并同一帧内的移动、缩放和显隐通知。
  let pending: NodeJS.Immediate | undefined
  const schedule = () => {
    pending ??= setImmediate(() => {
      pending = undefined
      if (!win.isDestroyed() && win.isFullScreen()) update()
    })
  }
  const subscriptions = [
    'NSWindowDidMoveNotification',
    'NSWindowDidResizeNotification',
    'NSWindowDidChangeOcclusionStateNotification',
  ].map(event => systemPreferences.subscribeLocalNotification(event, schedule))

  const stop = () => {
    win.off('leave-full-screen', stop)
    win.off('closed', stop)
    clearImmediate(pending)
    for (const subscription of subscriptions) systemPreferences.unsubscribeLocalNotification(subscription)
    if (!win.isDestroyed()) {
      titlebar.setTitleVisible(id, false)
      win.setWindowButtonVisibility(false)
    }
  }
  win.once('leave-full-screen', stop)
  win.once('closed', stop)
  update()
  schedule()
}
