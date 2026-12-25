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
const startApp = () => {
  if (starting) return
  starting = true
  void init().catch(err => { log.error('应用初始化失败', err) }).finally(() => { starting = false })
}

initGlobalData()
initSingleInstanceHandle(startApp)
applyElectronEnvParams()
setUserDataPath()
registerDeeplink(startApp)
listenerAppEvent(startApp)
startApp()
