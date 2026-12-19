import { app, safeStorage } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mainHandle } from '@common/mainIpc'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import type { Command, Reply } from '@common/types/heartMode'
import { createService } from '@main/modules/netease'
import { sessionFile } from '@main/modules/netease/session'
import { getWebContents } from '../main'

export default () => {
  const service = createService(sessionFile(path.join(app.getPath('userData'), 'netease.session'), safeStorage))
  mainHandle<Command, Reply>(WIN_MAIN_RENDERER_EVENT_NAME.netease, async({ event, params }) => {
    const frame = event.senderFrame
    if (!frame || event.sender !== getWebContents() || frame !== event.sender.mainFrame) throw new Error('Invalid frame')
    const url = new URL(frame.url)
    if (process.env.NODE_ENV === 'production'
      ? url.protocol !== 'file:' || fileURLToPath(url) !== path.join(__dirname, 'index.html')
      : url.origin !== 'http://localhost:9080') throw new Error('Invalid origin')
    return service(params)
  })
  global.lx.event_app.on('main_window_close', () => { void service({ op: 'cancel' }) })
}
