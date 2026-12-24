import { contextBridge, ipcRenderer } from 'electron'
import { CMMON_EVENT_NAME, WIN_LYRIC_RENDERER_EVENT_NAME } from '@common/ipcNames'

let channelReady = false
let pendingPort: MessagePort | null = null

const forwardPort = (port: MessagePort) => {
  window.postMessage({ type: '__lx_lyric_main_window_port__' }, '*', [port])
}

ipcRenderer.on(WIN_LYRIC_RENDERER_EVENT_NAME.provide_main_window_channel, (event) => {
  const [port] = event.ports
  if (!port) return
  if (channelReady) {
    forwardPort(port)
    return
  }
  pendingPort?.close()
  pendingPort = port
})

const subscribe = <T>(channel: string, cb: (value: T) => void) => {
  const handler = (_event: Electron.IpcRendererEvent, value: T) => { cb(value) }
  ipcRenderer.on(channel, handler)
  return () => { ipcRenderer.removeListener(channel, handler) }
}

contextBridge.exposeInMainWorld('lxLyric', {
  platform: process.platform,
  getSetting: async(): Promise<LX.DesktopLyric.Config> => ipcRenderer.invoke(WIN_LYRIC_RENDERER_EVENT_NAME.get_config),
  updateSetting: async(setting: Partial<LX.DesktopLyric.Config>): Promise<void> => ipcRenderer.invoke(WIN_LYRIC_RENDERER_EVENT_NAME.set_config, setting),
  onSettingChanged: (cb: (setting: Partial<LX.DesktopLyric.Config>) => void) => subscribe(WIN_LYRIC_RENDERER_EVENT_NAME.on_config_change, cb),
  setWindowBounds: (bounds: LX.DesktopLyric.NewBounds) => { ipcRenderer.send(WIN_LYRIC_RENDERER_EVENT_NAME.set_win_bounds, bounds) },
  sendConnectMainWindowEvent: () => { ipcRenderer.send(WIN_LYRIC_RENDERER_EVENT_NAME.request_main_window_channel) },
  readyForMainWindowChannel: () => {
    channelReady = true
    if (!pendingPort) return
    forwardPort(pendingPort)
    pendingPort = null
  },
  onMainWindowInited: (cb: () => void) => subscribe(WIN_LYRIC_RENDERER_EVENT_NAME.main_window_inited, () => { cb() }),
  sendMouseEnterLeave: (isEnter: boolean) => { ipcRenderer.send(WIN_LYRIC_RENDERER_EVENT_NAME.mouse_enter_leave, isEnter) },
  onMouseEnterLeave: (cb: (isEnter: boolean) => void) => subscribe(WIN_LYRIC_RENDERER_EVENT_NAME.mouse_enter_leave, cb),
  onThemeChange: (cb: (theme: LX.ThemeSetting) => void) => subscribe(CMMON_EVENT_NAME.theme_change, cb),
})
