import { flushBeforeQuit, quitFlushCompleted } from '@main/app'
import { app, BrowserWindow, dialog, screen, session } from 'electron'
import path from 'node:path'
import { createTaskBarButtons, getWindowBounds } from './utils'
import { getOSVersion, getPlatform, isLinux, isMac, isWin } from '@common/utils'
import { getProxy, openDevTools as handleOpenDevTools } from '@main/utils'
import { mainSend } from '@common/mainIpc'
import { sendFocus, sendFullscreen, sendTaskbarButtonClick } from './rendererEvent'
import { getMacTitlebarInset, watchMacTitlebar } from './macTitlebar'
import { encodePath } from '@common/utils/electron'

let browserWindow: Electron.BrowserWindow | null = null

export const getMainWindowSession = () => session.fromPartition('persist:win-main')

const winEvent = () => {
  if (!browserWindow) return

  const win = browserWindow
  let closing = false
  let closeFlushed = false
  win.on('close', event => {
    if (browserWindow !== win) return
    if (global.lx.isSkipTrayQuit || !global.lx.appSetting['tray.enable']) {
      if (!quitFlushCompleted && !closeFlushed) {
        event.preventDefault()
        if (closing) return
        closing = true
        void flushBeforeQuit().then(() => {
          if (browserWindow !== win || win.isDestroyed() || quitFlushCompleted) return
          closeFlushed = true
          win.close()
        })
        return
      }
      win.setProgressBar(-1)
      // global.lx.mainWindowClosed = true
      global.lx.event_app.main_window_close()
      return
    }

    event.preventDefault()
    win.hide()
  })

  win.on('closed', () => {
    if (browserWindow === win) browserWindow = null
  })

  // browserWindow.on('restore', () => {
  //   browserWindow.webContents.send('restore')
  // })
  browserWindow.on('focus', () => {
    sendFocus()
    global.lx.event_app.main_window_focus()
  })

  browserWindow.on('blur', () => {
    global.lx.event_app.main_window_blur()
  })
  // 先建立普通窗口，再走与 F11 相同的切换流程。隐藏启动时等到第一次显示。
  if (global.lx.appSetting['common.startInFullscreen']) {
    win.once('show', () => {
      setFullScreen(true)
    })
  }
  let normalBounds = win.getNormalBounds()
  win.on('enter-full-screen', () => {
    normalBounds = win.getNormalBounds()
    if (isMac) watchMacTitlebar(win, topInset => { sendFullscreen(true, topInset) })
    else sendFullscreen(true)
    global.lx.event_app.main_window_fullscreen(true)
  })
  win.on('leave-full-screen', () => {
    // macOS 退出时可能只还原了位置，仍保留全屏尺寸。
    applyWindowSize(normalBounds)
    if (win.isResizable()) win.setResizable(false)
    sendFullscreen(false)
    global.lx.event_app.main_window_fullscreen(false)
  })

  // https://github.com/electron/electron/issues/48859
  let isWindowShown = false
  const showWindowHandle = () => {
    if (isWindowShown || browserWindow !== win) return
    isWindowShown = true
    if (!global.envParams.cmdParams.hidden) {
      showWindow()
      setThumbarButtons()
    }
    global.lx.event_app.main_window_ready_to_show()
  }
  browserWindow.once('ready-to-show', showWindowHandle)
  if (process.platform == 'linux' && app.commandLine.getSwitchValue('ozone-platform') == 'wayland') {
    browserWindow.webContents.once('did-finish-load', showWindowHandle)
  }

  browserWindow.on('show', () => {
    global.lx.event_app.main_window_show()

    // 修复隐藏窗口后再显示时任务栏按钮丢失的问题
    setThumbarButtons()
  })
  browserWindow.on('hide', () => {
    global.lx.event_app.main_window_hide()
  })
}


export const createWindow = () => {
  if (isExistWindow()) return

  const { shouldUseDarkColors, theme } = global.lx.theme
  const ses = getMainWindowSession()
  const proxy = getProxy()
  setSesProxy(ses, proxy?.host, proxy?.port)

  /**
   * Initial window options
   */
  const options: Electron.BrowserWindowConstructorOptions = {
    ...getWindowBounds(global.lx.appSetting['common.windowSizeId'], screen.getPrimaryDisplay().workArea),
    useContentSize: true,
    frame: false,
    transparent: !global.envParams.cmdParams.dt,
    hasShadow: global.envParams.cmdParams.dt,
    // enableRemoteModule: false,
    // icon: join(global.__static, isWin ? 'icons/256x256.ico' : 'icons/512x512.png'),
    resizable: false,
    maximizable: false,
    fullscreenable: true,
    roundedCorners: global.envParams.cmdParams.dt,
    show: false,
    webPreferences: {
      session: ses,
      nodeIntegrationInWorker: true,
      contextIsolation: false,
      webSecurity: false,
      nodeIntegration: true,
      sandbox: false,
      enableWebSQL: false,
      webgl: false,
      spellcheck: false, // 禁用拼写检查器
    },
  }
  if (global.envParams.cmdParams.dt) options.backgroundColor = theme.colors['--color-primary-light-1000']
  browserWindow = new BrowserWindow(options)

  const winURL = process.env.NODE_ENV !== 'production' ? 'http://localhost:9080' : `file://${path.join(encodePath(__dirname), 'index.html')}`
  void browserWindow.loadURL(winURL + `?os=${getPlatform()}&osver=${encodeURIComponent(getOSVersion())}&dt=${global.envParams.cmdParams.dt}&dark=${shouldUseDarkColors}&theme=${encodeURIComponent(JSON.stringify(theme))}`)

  winEvent()

  if (global.envParams.cmdParams.odt) handleOpenDevTools(browserWindow.webContents)

  // global.lx.mainWindowClosed = false
  // browserWindow.webContents.openDevTools()
  global.lx.event_app.main_window_created(browserWindow)
}

export const isExistWindow = (): boolean => !!browserWindow && !browserWindow.isDestroyed()
export const isShowWindow = (): boolean => {
  if (!browserWindow) return false
  return browserWindow.isVisible() && (isWin ? true : browserWindow.isFocused())
}

export const closeWindow = () => {
  if (!browserWindow) return
  browserWindow.close()
}

const setSesProxy = (ses: Electron.Session, host?: string, port?: string | number) => {
  if (host) {
    void ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: `http://${host}:${port}`,
    })
  } else {
    void ses.setProxy({
      mode: 'direct',
    })
  }
}
export const setProxy = () => {
  if (!browserWindow) return
  const proxy = getProxy()
  setSesProxy(browserWindow.webContents.session, proxy?.host, proxy?.port)
}


export const sendEvent = <T = any>(name: string, params?: T) => {
  if (!browserWindow) return
  mainSend(browserWindow, name, params)
}

export const showSelectDialog = async(options: Electron.OpenDialogOptions) => {
  if (!browserWindow) throw new Error('main window is undefined')
  return dialog.showOpenDialog(browserWindow, options)
}
export const showDialog = ({ type, message, detail }: Electron.MessageBoxSyncOptions) => {
  if (!browserWindow) return
  dialog.showMessageBoxSync(browserWindow, {
    type,
    message,
    detail,
  })
}
export const showSaveDialog = async(options: Electron.SaveDialogOptions) => {
  if (!browserWindow) throw new Error('main window is undefined')
  return dialog.showSaveDialog(browserWindow, options)
}
export const minimize = () => {
  if (!browserWindow) return
  browserWindow.minimize()
}
export const maximize = () => {
  if (!browserWindow) return
  browserWindow.maximize()
}
export const unmaximize = () => {
  if (!browserWindow) return
  browserWindow.unmaximize()
}
export const toggleHide = () => {
  if (!browserWindow) return
  browserWindow.isVisible()
    ? browserWindow.hide()
    : browserWindow.show()
}
export const toggleMinimize = () => {
  if (!browserWindow) return
  if (browserWindow.isVisible()) {
    if (browserWindow.isMinimized()) browserWindow.restore()
    else browserWindow.minimize()
  } else browserWindow.show()
}
export const showWindow = () => {
  if (!browserWindow) return
  if (browserWindow.isVisible()) {
    if (browserWindow.isMinimized()) browserWindow.restore()
    else browserWindow.focus()
  } else browserWindow.show()
}
export const hideWindow = () => {
  if (!browserWindow) return
  browserWindow.hide()
}
export const applyWindowSize = (previous?: Electron.Rectangle) => {
  if (!browserWindow || browserWindow.isFullScreen()) return
  const current = browserWindow.getBounds()
  const position = previous ?? current
  const { workArea } = screen.getDisplayMatching(position)
  const bounds = getWindowBounds(global.lx.appSetting['common.windowSizeId'], workArea, position)
  if (bounds.x != current.x || bounds.y != current.y || bounds.width != current.width || bounds.height != current.height) {
    browserWindow.setBounds(bounds)
  }
}
export const setProgressBar = (progress: number, options?: Electron.ProgressBarOptions) => {
  if (!browserWindow) return
  browserWindow.setProgressBar(progress, options)
}
export const setIgnoreMouseEvents = (ignore: boolean, options?: Electron.IgnoreMouseEventsOptions) => {
  if (!browserWindow) return
  browserWindow.setIgnoreMouseEvents(ignore, options)
}
export const toggleDevTools = () => {
  if (!browserWindow) return
  if (browserWindow.webContents.isDevToolsOpened()) {
    browserWindow.webContents.closeDevTools()
  } else {
    handleOpenDevTools(browserWindow.webContents)
  }
}

export const isFullScreen = () => browserWindow?.isFullScreen() ?? false

export const getFullscreenTopInset = () => isMac && browserWindow?.isFullScreen() ? getMacTitlebarInset(browserWindow) : 0

export const setFullScreen = (fullscreen: boolean) => {
  if (!browserWindow || browserWindow.isFullScreen() == fullscreen) return
  // Linux 和非透明窗口需要先允许调整尺寸，macOS 在退出动画完成后才能锁回固定尺寸。
  if (fullscreen && (isLinux || isMac || global.envParams.cmdParams.dt)) browserWindow.setResizable(true)
  browserWindow.setFullScreen(fullscreen)
}

const taskBarButtonFlags: LX.TaskBarButtonFlags = {
  empty: true,
  collect: false,
  play: false,
  next: true,
  prev: true,
}
export const setThumbarButtons = ({ empty, collect, play, next, prev }: LX.TaskBarButtonFlags = taskBarButtonFlags) => {
  if (!isWin || !browserWindow) return
  taskBarButtonFlags.empty = empty
  taskBarButtonFlags.collect = collect
  taskBarButtonFlags.play = play
  taskBarButtonFlags.next = next
  taskBarButtonFlags.prev = prev
  browserWindow.setThumbarButtons(createTaskBarButtons(taskBarButtonFlags, action => {
    sendTaskbarButtonClick(action)
  }))
}

export const setThumbnailClip = (region: Electron.Rectangle) => {
  if (!browserWindow) return
  browserWindow.setThumbnailClip(region)
}


export const clearCache = async() => {
  if (!browserWindow) throw new Error('main window is undefined')
  await browserWindow.webContents.session.clearCache()
}

export const getCacheSize = async() => {
  if (!browserWindow) throw new Error('main window is undefined')
  return browserWindow.webContents.session.getCacheSize()
}

export const getWebContents = (): Electron.WebContents => {
  if (!browserWindow) throw new Error('main window is undefined')
  return browserWindow.webContents
}
