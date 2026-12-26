import { screen } from 'electron'
import { isLinux } from '@common/utils'

export const mouseCheckTools = {
  timer: null as NodeJS.Timeout | null,
  isMouseInWindow: false,

  stop() {
    if (this.timer == null) return
    clearInterval(this.timer)
    this.timer = null
  },

  setMouseInWindow(isInWindow: boolean) {
    this.isMouseInWindow = isInWindow
    if (!isInWindow) this.stop()
  },

  runCheck(getBounds: () => Electron.Rectangle | null, sendMouseLeave: () => void) {
    this.stop()
    if (isLinux || !global.lx.appSetting['desktopLyric.isLock'] || !global.lx.appSetting['desktopLyric.isHoverHide'] || !this.isMouseInWindow) return
    this.timer = setInterval(() => {
      const bounds = getBounds()
      if (!bounds) {
        this.setMouseInWindow(false)
        return
      }
      const point = screen.getCursorScreenPoint()
      if (point.x >= bounds.x && point.x < bounds.x + bounds.width &&
          point.y >= bounds.y && point.y < bounds.y + bounds.height) return
      this.setMouseInWindow(false)
      sendMouseLeave()
    }, 500)
  },
}
