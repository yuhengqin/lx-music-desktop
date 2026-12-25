// 这个文件导出的方法将暴露给服务端调用，第一个参数固定为当前 socket 对象
import { handleRemoteDislikeAction, getLocalDislikeData, setLocalDislikeData } from '@main/modules/sync/dislikeEvent'
import { DISLIKE_SYNC_CHANGED } from '@common/constants_sync'
import { toMD5 } from '@common/utils/nodejs'
import { removeSelectModeListener, sendCloseSelectMode, sendSelectMode } from '@main/modules/winMain'
import log from '@main/modules/sync/log'
import { registerEvent, unregisterEvent } from './localEvent'

const logInfo = (eventName: string, success = false) => {
  log.info(`[${eventName}]${eventName.replace('dislike:sync:dislike_sync_', '').replaceAll('_', ' ')}${success ? ' success' : ''}`)
}
// const logError = (eventName: string, err: Error) => {
//   log.error(`[${eventName}]${eventName.replace('dislike:sync:dislike_sync_', '').replaceAll('_', ' ')} error: ${err.message}`)
// }
const getSyncMode = async(socket: LX.Sync.Client.Socket): Promise<LX.Sync.Dislike.SyncMode> => new Promise((resolve, reject) => {
  const handleDisconnect = (err: Error) => {
    sendCloseSelectMode()
    removeSelectModeListener()
    reject(err)
  }
  let removeEventClose = socket.onClose(handleDisconnect)
  sendSelectMode(socket.data.keyInfo.serverName, 'dislike', (mode) => {
    if (mode == null) {
      reject(new Error('cancel'))
      return
    }
    resolve(mode)
    removeSelectModeListener()
    removeEventClose()
  })
})
// 旧服务端不传预期版本时，也要保留它刚刚读取的本机状态。
const observed = new WeakMap<LX.Sync.Client.Socket, string>()
const observe = async(socket: LX.Sync.Client.Socket) => {
  const rules = await getLocalDislikeData()
  observed.set(socket, toMD5(rules.trim()))
  return rules
}

const handler: LX.Sync.ClientSyncHandlerDislikeActions<LX.Sync.Client.Socket> = {
  async onDislikeSyncAction(socket, action) {
    if (!socket.moduleReadys?.dislike) return
    await handleRemoteDislikeAction(action)
  },

  async dislike_sync_get_md5(socket) {
    logInfo('dislike:sync:dislike_sync_get_md5')
    return toMD5((await observe(socket)).trim())
  },


  async dislike_sync_get_sync_mode(socket) {
    return getSyncMode(socket)
  },

  async dislike_sync_get_list_data(socket) {
    logInfo('dislike:sync:dislike_sync_get_list_data')
    return observe(socket)
  },

  async dislike_sync_set_list_data(socket, data, expected) {
    logInfo('dislike:sync:dislike_sync_set_list_data')
    try {
      await setLocalDislikeData(data, expected ?? observed.get(socket))
    } catch (error) {
      // message2call 队列在 RPC 被拒绝后不可继续使用。协商过版本保护的对端可以重读并重试。
      if (expected !== undefined && String(error).includes(DISLIKE_SYNC_CHANGED)) return false
      throw error
    }
    observed.delete(socket)
    return undefined
  },

  async dislike_sync_finished(socket, expected) {
    if (expected !== undefined && toMD5((await getLocalDislikeData()).trim()) !== expected) return false
    observed.delete(socket)
    logInfo('dislike:sync:finished')
    socket.moduleReadys.dislike = true
    registerEvent(socket)
    socket.onClose(() => {
      unregisterEvent()
    })
    return undefined
  },
}

export default handler

