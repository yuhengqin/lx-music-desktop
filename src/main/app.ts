import path from 'node:path'
import { existsSync, mkdirSync, renameSync } from 'fs'
import { app, ipcMain, shell, screen, nativeTheme, dialog } from 'electron'
import { flushAllStores } from './utils/store'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { URL_SCHEME_RXP } from '@common/constants'
import { getProxy, getTheme, initHotKey, initSetting, parseEnvParams } from './utils'
import { navigationUrlWhiteList } from '@common/config'
import defaultSetting from '@common/defaultSetting'
import { getWebContents, isExistWindow as isExistMainWindow, showWindow as showMainWindow } from './modules/winMain'
import { createAppEvent, createDislikeEvent, createListEvent } from '@main/event'
import { isMac, log } from '@common/utils'
import createWorkers from './worker'
import { migrateDBData } from './utils/migrate'
import { openDirInExplorer } from '@common/utils/electron'
import { setProxyByHost } from '@common/utils/request'

export const initGlobalData = () => {
  const envParams = parseEnvParams()
  // envParams.cmdParams.dt = !!envParams.cmdParams.dt

  global.envParams = {
    cmdParams: envParams.cmdParams,
    deeplink: envParams.deeplink,
  }
  global.lx = {
    inited: false,
    isSkipTrayQuit: false,
    // mainWindowClosed: true,
    event_app: createAppEvent(),
    event_list: createListEvent(),
    event_dislike: createDislikeEvent(),
    appSetting: defaultSetting,
    worker: createWorkers(),
    hotKey: {
      enable: true,
      config: {
        local: {
          enable: false,
          keys: {},
        },
        global: {
          enable: false,
          keys: {},
        },
      },
      state: new Map(),
    },
    theme: {
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
      theme: {
        id: '',
        name: '',
        isDark: false,
        colors: {},
      },
    },
    player_status: {
      status: 'stoped',
      name: '',
      singer: '',
      albumName: '',
      picUrl: '',
      progress: 0,
      duration: 0,
      playbackRate: 1,
      lyricLineText: '',
      lyricLineAllText: '',
      lyric: '',
      tlyric: '',
      rlyric: '',
      lxlyric: '',
      collect: false,
      volume: 0,
      mute: false,
    },
  }

  global.staticPath =
    process.env.NODE_ENV !== 'production'
      ? webpackStaticPath
      : path.join(__dirname, 'static')
}

export const initSingleInstanceHandle = (startApp: (show: boolean) => void) => {
  // 单例应用程序
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    process.exit(0)
  }

  app.on('second-instance', (event, argv, cwd) => {
    const { deeplink, cmdParams } = parseEnvParams(argv)
    if (deeplink) global.envParams.deeplink = deeplink
    const show = !deeplink && cmdParams.hidden !== true
    if (!isExistMainWindow()) startApp(show)
    else if (deeplink) global.lx.event_app.deeplink(deeplink)
    else if (show) showMainWindow()
  })
}

export const applyElectronEnvParams = () => {
  // Is disable hardware acceleration
  if (global.envParams.cmdParams.dha) app.disableHardwareAcceleration()
  if (global.envParams.cmdParams.dhmkh) app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling')

  // fix linux transparent fail. https://github.com/electron/electron/issues/25153#issuecomment-843688494
  if (process.platform == 'linux') app.commandLine.appendSwitch('use-gl', 'desktop')

  // https://github.com/electron/electron/issues/22691
  app.commandLine.appendSwitch('wm-window-animations-disabled')

  // 仅在 Linux 兼容场景保留禁用 GPU 沙盒；macOS/Windows 默认启用（支持显式命令行覆写）。
  if (process.platform == 'linux') app.commandLine.appendSwitch('disable-gpu-sandbox')

  // proxy
  if (global.envParams.cmdParams['proxy-server']) {
    app.commandLine.appendSwitch('proxy-server', global.envParams.cmdParams['proxy-server'])
    app.commandLine.appendSwitch('proxy-bypass-list', global.envParams.cmdParams['proxy-bypass-list'] ?? '<local>')
  }
}

export const setUserDataPath = () => {
  // windows平台下如果应用目录下存在 portable 文件夹则将数据存在此文件下
  if (process.platform == 'win32') {
    const portablePath = path.join(path.dirname(app.getPath('exe')), '/portable')
    if (existsSync(portablePath)) {
      app.setPath('appData', portablePath)
      const appDataPath = path.join(portablePath, '/userData')
      if (!existsSync(appDataPath)) mkdirSync(appDataPath)
      app.setPath('userData', appDataPath)
    }
  }

  const userDataPath = app.getPath('userData')
  global.lxOldDataPath = userDataPath
  global.lxDataPath = path.join(userDataPath, 'LxDatas')
  if (!existsSync(global.lxDataPath)) mkdirSync(global.lxDataPath)
}

export const registerDeeplink = (startApp: () => void) => {
  if (process.env.NODE_ENV !== 'production' && process.platform === 'win32') {
    // Set the path of electron.exe and your app.
    // These two additional parameters are only available on windows.
    // console.log(process.execPath, process.argv)
    app.setAsDefaultProtocolClient('lxmusic', process.execPath, process.argv.slice(1))
  } else {
    app.setAsDefaultProtocolClient('lxmusic')
  }

  // deep link
  app.on('open-url', (event, url) => {
    if (!URL_SCHEME_RXP.test(url)) return
    event.preventDefault()
    global.envParams.deeplink = url
    if (isExistMainWindow()) global.lx.event_app.deeplink(url)
    else startApp()
  })
}

export const listenerAppEvent = (startApp: (show: boolean) => void) => {
  app.on('web-contents-created', (event, contents) => {
    contents.on('will-navigate', (event, navigationUrl) => {
      if (process.env.NODE_ENV !== 'production') {
        console.log('navigation to url:', navigationUrl.length > 130 ? navigationUrl.substring(0, 130) + '...' : navigationUrl)
        return
      }
      if (!navigationUrlWhiteList.some(url => url.test(navigationUrl))) {
        event.preventDefault()
        return
      }
      console.log('navigation to url:', navigationUrl)
    })
    contents.setWindowOpenHandler(({ url }) => {
      if (!/^devtools/.test(url) && /^https?:\/\//.test(url)) {
        void shell.openExternal(url)
      }
      console.log(url)
      return { action: 'deny' }
    })
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      // Strip away preload scripts if unused or verify their location is legitimate
      delete webPreferences.preload
      // delete webPreferences.preloadURL

      // Disable Node.js integration
      webPreferences.nodeIntegration = false

      // Verify URL being loaded
      if (!navigationUrlWhiteList.some(url => url.test(params.src))) {
        event.preventDefault()
      }
    })

    // disable create dictionary
    // https://github.com/lyswhut/lx-music-desktop/issues/773
    contents.session.setSpellCheckerDictionaryDownloadURL('http://0.0.0.0')
  })

  app.on('activate', () => {
    if (isExistMainWindow()) {
      showMainWindow()
    } else {
      startApp(true)
    }
  })

  app.on('before-quit', event => {
    if (quitFlushCompleted) return
    event.preventDefault()
    quitApp()
  })
  app.on('window-all-closed', () => {
    if (isMac) return

    app.quit()
  })

  const initScreenParams = () => {
    global.envParams.workAreaSize = screen.getPrimaryDisplay().workAreaSize
  }
  app.on('ready', () => {
    screen.on('display-metrics-changed', initScreenParams)
    initScreenParams()
  })

  nativeTheme.addListener('updated', () => {
    const shouldUseDarkColors = nativeTheme.shouldUseDarkColors
    if (shouldUseDarkColors == global.lx.theme.shouldUseDarkColors) return
    global.lx.theme.shouldUseDarkColors = shouldUseDarkColors
    global.lx?.event_app.system_theme_change(shouldUseDarkColors)
  })

  const setProxy = () => {
    const proxy = getProxy()
    if (proxy) {
      setProxyByHost(proxy.host, proxy.port ? String(proxy.port) : undefined)
    } else setProxyByHost()
  }
  global.lx.event_app.on('updated_config', (keys, setting) => {
    if (keys.includes('network.proxy.enable') || (global.lx.appSetting['network.proxy.enable'] && keys.some(k => k.includes('network.proxy.')))) {
      setProxy()
    }

    if (keys.includes('player.volume')) {
      global.lx.event_app.player_status({ volume: Math.trunc(setting['player.volume']! * 100) })
    }
    if (keys.includes('player.isMute')) {
      global.lx.event_app.player_status({ mute: setting['player.isMute'] })
    }
  })
  global.lx.event_app.on('app_inited', () => {
    setProxy()
    global.lx.event_app.player_status({ volume: Math.trunc(global.lx.appSetting['player.volume'] * 100) })
    global.lx.event_app.player_status({ mute: global.lx.appSetting['player.isMute'] })
  })
}

const initTheme = () => {
  global.lx.theme = getTheme()
  const themeConfigKeys = ['theme.id', 'theme.lightId', 'theme.darkId']
  global.lx.event_app.on('updated_config', (keys) => {
    let requireUpdate = false
    for (const key of keys) {
      if (themeConfigKeys.includes(key)) {
        requireUpdate = true
        break
      }
    }
    if (requireUpdate) {
      global.lx.theme = getTheme()
      global.lx.event_app.theme_change()
    }
  })
  global.lx.event_app.on('system_theme_change', () => {
    if (global.lx.appSetting['theme.id'] == 'auto') {
      global.lx.theme = getTheme()
      global.lx.event_app.theme_change()
    }
  })
}

const backupDB = (backupPath: string) => {
  const dbPath = path.join(global.lxDataPath, 'lx.data.db')
  try {
    renameSync(dbPath, backupPath)
  } catch {}
  try {
    renameSync(`${dbPath}-wal`, `${backupPath}-wal`)
  } catch {}
  try {
    renameSync(`${dbPath}-shm`, `${backupPath}-shm`)
  } catch {}
  openDirInExplorer(backupPath)
}

let isInitialized = false
export const initAppSetting = async() => {
  if (!global.lx.inited) {
    const config = await initHotKey()
    global.lx.hotKey.config.local = config.local
    global.lx.hotKey.config.global = config.global
    global.lx.inited = true
  }

  if (!isInitialized) {
    let dbFileExists: boolean | null
    try {
      dbFileExists = await global.lx.worker.dbService.init(global.lxDataPath)
    } catch (error) {
      if (error instanceof Error && error.name === 'DatabaseVersionTooHighError') {
        dialog.showErrorBox('数据库版本过高', '当前应用无法打开此数据库，原数据库已保留。请使用上次打开它的应用版本或更新版本。\n\nThis database requires a newer version of the app. The original database was preserved. Use the version that last opened it or a newer one.')
      } else {
        dialog.showErrorBox('数据库初始化失败', '原数据库已保留，未移动或重建。请检查磁盘空间和数据目录权限后重新启动。\n\nDatabase initialization failed. The original database was preserved. Check disk space and data directory permissions before restarting.')
      }
      app.quit()
      throw error
    }
    if (dbFileExists === null) {
      const backupPath = path.join(global.lxDataPath, `lx.data.db.${Date.now()}.bak`)
      dialog.showMessageBoxSync({
        type: 'warning',
        message: 'Database verify failed',
        detail: `数据库表结构校验失败，我们将把有问题的数据库备份到：${backupPath}\n若此问题导致你的数据丢失，你可以尝试从备份文件找回它们。\n\nThe database table structure verification failed, we will back up the problematic database to: ${backupPath}\nIf this problem causes your data to be lost, you can try to retrieve them from the backup file.`,
      })
      backupDB(backupPath)
      dbFileExists = await global.lx.worker.dbService.init(global.lxDataPath)
    }
    global.lx.appSetting = (await initSetting()).setting
    if (!dbFileExists) await migrateDBData().catch(err => { log.error(err) })
    initTheme()
    if (envParams.cmdParams.dt == null) envParams.cmdParams.dt = !global.lx.appSetting['common.transparentWindow']
  }
  // global.lx.theme = getTheme()

  isInitialized ||= true
}

let flushToken = 0
let flushing: Promise<boolean> | undefined

// async 会包装返回值，重复退出请求需要复用同一个 Promise。
// eslint-disable-next-line @typescript-eslint/promise-function-async
export const flushBeforeQuit = (timeoutMs = 2000): Promise<boolean> => {
  if (flushing) return flushing
  const token = ++flushToken
  let cleanup = () => {}
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => { reject(new Error('等待保存超时')) }, timeoutMs)
  })
  const request = async() => {
    if (!isExistMainWindow()) return true
    const contents = getWebContents()
    if (contents.isDestroyed()) return false
    return new Promise<boolean>(resolve => {
      const channel = WIN_MAIN_RENDERER_EVENT_NAME.before_quit_flush_done
      const done = (event: Electron.IpcMainEvent, reply: { token: number, ok: unknown }) => {
        if (event.sender === contents && reply?.token === token) resolve(reply.ok === true)
      }
      const gone = () => { resolve(false) }
      cleanup = () => {
        ipcMain.removeListener(channel, done)
        contents.removeListener('destroyed', gone)
        contents.removeListener('render-process-gone', gone)
      }
      ipcMain.on(channel, done)
      contents.once('destroyed', gone)
      contents.once('render-process-gone', gone)
      contents.send(WIN_MAIN_RENDERER_EVENT_NAME.before_quit_flush, token)
    })
  }

  flushing = Promise.resolve().then(async() => {
    let ok: boolean
    try {
      ok = await Promise.race([request(), timeout])
    } finally {
      cleanup()
      await Promise.race([flushAllStores(), timeout])
    }
    if (!ok) throw new Error('渲染进程未确认保存')
    return true
  }).catch(err => {
    log.warn('退出前保存失败，最新播放进度可能未保存', err)
    return false
  }).finally(() => {
    clearTimeout(timer)
    flushing = undefined
  })
  return flushing
}

export let quitFlushCompleted = false
let quitRequested = false

export const quitApp = (install?: (failed: () => void) => void) => {
  if (quitRequested) return
  quitRequested = true
  const previousSkipTray = global.lx.isSkipTrayQuit
  global.lx.isSkipTrayQuit = true
  void flushBeforeQuit().then(() => {
    quitFlushCompleted = true
    if (!install) {
      app.quit()
      return
    }
    // 安装器可能报告失败并保留当前窗口，下一次退出必须重新提交进度。
    install(() => {
      quitRequested = false
      quitFlushCompleted = false
      global.lx.isSkipTrayQuit = previousSkipTray
    })
  })
}
