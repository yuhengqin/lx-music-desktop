import { isLinux } from '@common/utils'
import { getBounds, isExistWindow, alwaysOnTopTools, setBounds, setIgnoreMouseEvents, setSkipTaskbar } from './main'
import { sendConfigChange, sendMouseLeave } from './rendererEvent'
import { buildLyricConfig, getLyricWindowBounds, initWindowSize, watchConfigKeys } from './utils'
import { mouseCheckTools } from './mouseCheckTools'

export const setLrcConfig = (keys: Array<keyof LX.AppSetting>, setting: Partial<LX.AppSetting>) => {
  if (!isExistWindow() || !watchConfigKeys.some(key => keys.includes(key))) return

  // keys 已由主进程筛选为实际变更项，旧窗口上次应用的值不代表当前窗口的状态。
  const config = global.lx.appSetting
  sendConfigChange(buildLyricConfig(setting))
  if (keys.includes('desktopLyric.isLock') || keys.includes('desktopLyric.isHoverHide')) {
    setIgnoreMouseEvents(config['desktopLyric.isLock'], { forward: !isLinux && config['desktopLyric.isHoverHide'] })
    mouseCheckTools.runCheck(getBounds, sendMouseLeave)
  }
  if (keys.includes('desktopLyric.isAlwaysOnTop') || keys.includes('desktopLyric.isAlwaysOnTopLoop')) {
    alwaysOnTopTools.setAlwaysOnTop(config['desktopLyric.isAlwaysOnTop'] && config['desktopLyric.isAlwaysOnTopLoop'])
  }
  if (keys.includes('desktopLyric.isShowTaskbar')) setSkipTaskbar(!config['desktopLyric.isShowTaskbar'])
  if (keys.includes('desktopLyric.isLockScreen') && config['desktopLyric.isLockScreen']) {
    setBounds(getLyricWindowBounds(getBounds()!, {
      x: 0,
      y: 0,
      w: config['desktopLyric.width'],
      h: config['desktopLyric.height'],
    }))
  }
  if (keys.includes('desktopLyric.x') && setting['desktopLyric.x'] == null) {
    setBounds(initWindowSize(
      config['desktopLyric.x'],
      config['desktopLyric.y'],
      config['desktopLyric.width'],
      config['desktopLyric.height'],
    ))
  }
}
