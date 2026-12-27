// 这个文件导出的方法将暴露给服务端调用，第一个参数固定为当前 socket 对象
import {
  getLegacyPositionSync,
  requestLegacyRefresh,
  handleRemoteListAction,
  getLocalListData,
  setLocalListData,
  updateLegacyListPosition,
  withLegacySourceMerge,
} from '@main/modules/sync/listEvent'
import { LIST_SYNC_CHANGED } from '@common/constants_sync'
import { storedId } from '@common/utils/playlistId'
import { toMD5 } from '@common/utils/nodejs'
import { removeSelectModeListener, sendCloseSelectMode, sendSelectMode } from '@main/modules/winMain'
import log from '@main/modules/sync/log'
import { legacyFormat, saveLegacyIds } from '@main/modules/sync/legacyListFormat'
import { registerEvent, unregisterEvent } from './localEvent'

const logInfo = (eventName: string, success = false) => {
  log.info(`[${eventName}]${eventName.replace('list:sync:list_sync_', '').replaceAll('_', ' ')}${success ? ' success' : ''}`)
}
// const logError = (eventName: string, err: Error) => {
//   log.error(`[${eventName}]${eventName.replace('list:sync:list_sync_', '').replaceAll('_', ' ')} error: ${err.message}`)
// }
const getSyncMode = async(socket: LX.Sync.Client.Socket): Promise<LX.Sync.List.SyncMode> => new Promise((resolve, reject) => {
  const handleDisconnect = (err: Error) => {
    sendCloseSelectMode()
    removeSelectModeListener()
    reject(err)
  }
  let removeEventClose = socket.onClose(handleDisconnect)
  sendSelectMode(socket.data.keyInfo.serverName, 'list', (mode) => {
    if (mode == null) {
      reject(new Error('cancel'))
      return
    }
    resolve(mode)
    removeSelectModeListener()
    removeEventClose()
  })
})

const handler: LX.Sync.ClientSyncHandlerListActions<LX.Sync.Client.Socket> = {
  async onListSyncAction(socket, action) {
    if (!socket.moduleReadys?.list) return
    if (!socket.sourceListSync && action.action === 'list_music_overwrite') action = { ...action, data: withLegacySourceMerge(action.data) }
    if (!socket.sourceListSync && action.action === 'list_update' && action.data.some(list => list.locationUpdateTime == null)) {
      // 旧服务端可能先改名再处理本次移动，改名时的空时间不能清掉已经落库的移动时间。
      const times = new Map((await global.lx.worker.dbService.getAllUserList()).map(list => [list.id, list.locationUpdateTime]))
      action = { ...action, data: action.data.map(list => ({ ...list, locationUpdateTime: list.locationUpdateTime ?? times.get(storedId(list.id)) ?? null })) }
    }
    const resolved = await handleRemoteListAction(action, true)
    const format = legacyFormat(socket)
    if (resolved && format) {
      format.apply(resolved, !!socket.listBackupSync)
      // v0.0.10 收到增量后不再查询摘要。
      if (!socket.sourceListSync) await saveLegacyIds(format)
    }
    if (resolved?.action === 'list_music_overwrite') return resolved.data.backupList
    if (resolved?.action === 'list_update_position' && action.action === 'list_update_position') {
      if (action.data.locationUpdateTime === undefined) await updateLegacyListPosition(socket, resolved.data)
      return resolved.data.locationUpdateTime
    }
  },

  async list_sync_backup_reply(socket, sent, reply) {
    if (!socket.moduleReadys.list || !socket.listBackupSync) throw new Error(LIST_SYNC_CHANGED)
    await global.lx.event_list.list_backup_reply(sent, reply)
  },

  async list_sync_get_md5(socket, includeSourceSyncState = false) {
    logInfo('list:sync:list_sync_get_md5')
    const format = legacyFormat(socket)
    if (format) {
      if ((includeSourceSyncState || !socket.sourceListSync) && !socket.moduleReadys?.list) format.checkSnapshot()
      const digest = format.needed ? toMD5(JSON.stringify(format.project(await getLocalListData(includeSourceSyncState)))) : undefined
      await saveLegacyIds(format)
      // v0.0.12 淘汰歌曲缓存后会按 SQLite 的字段顺序重新计算摘要，但不通知客户端确认失败。
      // 仅异构布局在增量确认后请求一次带共同基线的复核，复核自身的摘要请求不再触发。
      if (digest !== undefined) {
        if (includeSourceSyncState && socket.listBackupSync && format.hasSongLayouts && !getLegacyPositionSync(socket)) requestLegacyRefresh(socket)
        return digest
      }
    }
    const db = global.lx.worker.dbService
    if (typeof db.getListDataMD5 === 'function') return db.getListDataMD5(includeSourceSyncState)
    return toMD5(JSON.stringify(await getLocalListData(includeSourceSyncState)))
  },


  async list_sync_get_sync_mode(socket) {
    return getSyncMode(socket)
  },

  async list_sync_get_list_data(socket) {
    logInfo('list:sync:list_sync_get_list_data')
    const refresh = getLegacyPositionSync(socket)
    // 已落库的编辑会随本次读取进入合并，不再重复发送。旧端合并不会采用新的移动时间，仍需交付移动操作。
    if (refresh) refresh.pending = refresh.pending.filter(action => action.action === 'list_update_position')
    const local = await getLocalListData(true)
    const format = legacyFormat(socket)
    if (!socket.moduleReadys?.list) format?.readForMerge(local)
    const data = format?.project(local) ?? local
    if (refresh && (refresh.backupConflict || !socket.sourceListSync)) refresh.expected = toMD5(JSON.stringify(data))
    else if (!socket.sourceListSync && format?.merging && format.needed) format.expected = toMD5(JSON.stringify(data))
    return data
  },

  async list_sync_set_list_data(socket, data, expectedMD5) {
    logInfo('list:sync:list_sync_set_list_data')
    const refresh = getLegacyPositionSync(socket)
    const format = legacyFormat(socket)
    if (refresh && (refresh.backupConflict || !socket.sourceListSync)) expectedMD5 = refresh.expected
    if (refresh && !expectedMD5) throw new Error(LIST_SYNC_CHANGED)
    if (!socket.sourceListSync && format?.expected) {
      expectedMD5 = format.expected
      format.expected = undefined
    }
    const previous = format && { removals: format.removals, readds: format.readds }
    let staged = false
    let retry = false
    if (format?.needed && expectedMD5 !== undefined) {
      // 旧端按它读到的字节做条件写入。用同一份本机数据换算规范键，Worker 提交前仍须再次核验。
      const local = await getLocalListData(true)
      if (toMD5(JSON.stringify(format.project(local))) !== expectedMD5) throw new Error(LIST_SYNC_CHANGED)
      expectedMD5 = toMD5(JSON.stringify(local))
      if (!socket.moduleReadys?.list) {
        const { replacements, removals, readds } = format.coldEdits(local, data)
        if (replacements.size) {
          // 旧端已忽略整个数字目录。保住本机新增，用文本键让它重新合并后再确认。
          data = { ...data, userList: data.userList.map(list => replacements.get(list.id) ?? list) }
          retry = true
        }
        if (removals || readds) {
          // 进程在写库和确认之间退出时，重连仍有足够信息恢复离线编辑。
          if (removals) format.removals = removals
          if (readds) format.readds = readds
          await saveLegacyIds(format)
          staged = true
        }
      }
    }
    try {
      await setLocalListData(data, expectedMD5)
    } catch (err) {
      if (staged && format && String(err).includes(LIST_SYNC_CHANGED)) {
        Object.assign(format, previous)
        await saveLegacyIds(format)
      }
      throw err
    }
    if (format) {
      if (!format.merging) {
        format.removals = []
        format.readds = []
      }
      format.replace(data)
      await saveLegacyIds(format)
    }
    if (retry && format) {
      if (socket.sourceListSync) throw new Error(LIST_SYNC_CHANGED)
      format.needsRefresh = true
    }
  },

  async list_sync_finished(socket) {
    logInfo('list:sync:finished')
    const format = legacyFormat(socket)
    if (!socket.moduleReadys?.list && format && (format.removals.length || format.readds.length)) {
      // 旧服务端此时已确认文本键基线。重放离线编辑，用新基线再合并一次。
      await format.replayRemovals()
      await format.replaySourceAdds()
      await saveLegacyIds(format)
      if (socket.sourceListSync) throw new Error(LIST_SYNC_CHANGED)
      format.needsRefresh = true
    }
    const refresh = getLegacyPositionSync(socket)
    if (refresh) {
      refresh.finished = true
      return
    }
    socket.moduleReadys.list = true
    registerEvent(socket)
    socket.onClose(() => {
      unregisterEvent()
    })
  },
}

export default handler
