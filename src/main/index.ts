import { app } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import './utils/logInit'
import '@common/error'
import {
  initGlobalData,
  initAppSetting,
  initSingleInstanceHandle,
  applyElectronEnvParams,
  setUserDataPath,
  registerDeeplink,
  listenerAppEvent,
} from './app'
import { isLinux, log } from '@common/utils'
import registerModules from '@main/modules'
import { showWindow as showMainWindow } from '@main/modules/winMain'

const init = async() => {
  await app.whenReady()
  // https://github.com/electron/electron/issues/16809
  if (isLinux && !global.lx.inited) await delay(300)
  await initAppSetting()
  if (process.env.NODE_ENV !== 'production') {
    try {
      const { installVueDevTools } = await import('./vueDevTools')
      await installVueDevTools()
    } catch (err) {
      console.error('[Vue DevTools] Installation failed:', err)
    }
  }
  registerModules()
  global.lx.event_app.app_inited()
}

// 协议唤起和激活可能早于 ready。合并到本次启动，窗口关闭后仍可再次启动。
let starting = false
let showWhenReady = false
const startApp = (show = false) => {
  if (starting) {
    showWhenReady ||= show
    return
  }
  starting = true
  showWhenReady = show
  void init().catch(err => { log.error('应用初始化失败', err) }).finally(() => { starting = false })
}

initGlobalData()
if (global.envParams.cmdParams.hidden) {
  // 显示请求只用于本次隐藏启动。就绪前已显示过的窗口无需再次唤起。
  global.lx.event_app.on('main_window_show', () => { showWhenReady = false })
  global.lx.event_app.on('main_window_ready_to_show', () => {
    if (showWhenReady) showMainWindow()
  })
}
initSingleInstanceHandle(startApp)
applyElectronEnvParams()
setUserDataPath()
registerDeeplink(startApp)
listenerAppEvent(startApp)
startApp()
