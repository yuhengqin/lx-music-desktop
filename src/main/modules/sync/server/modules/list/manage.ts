import { type UserDataManage } from '../../user'
import { SnapshotDataManage } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { getLocalListData, withoutSourceSyncState } from '@main/modules/sync/listEvent'

export class ListManage {
  snapshotDataManage: SnapshotDataManage
  private snapshotQueue: Promise<unknown> = Promise.resolve()
  private readonly confirmations = new Map<string, symbol>()

  constructor(userDataManage: UserDataManage) {
    this.snapshotDataManage = new SnapshotDataManage(userDataManage)
  }

  private readonly saveCurrentSnapshot = async() => {
    const listData = JSON.stringify(await this.getListData())
    const md5 = toMD5(listData)
    const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    console.log(md5, snapshotInfo.latest)
    if (snapshotInfo.latest == md5) return md5
    if (snapshotInfo.list.includes(md5)) {
      snapshotInfo.list.splice(snapshotInfo.list.indexOf(md5), 1)
    } else await this.snapshotDataManage.saveSnapshot(md5, listData)
    if (snapshotInfo.latest) snapshotInfo.list.unshift(snapshotInfo.latest)
    snapshotInfo.latest = md5
    snapshotInfo.time = Date.now()
    this.snapshotDataManage.saveSnapshotInfo(snapshotInfo)
    return md5
  }

  createSnapshot = async() => {
    const task = this.snapshotQueue.then(this.saveCurrentSnapshot)
    this.snapshotQueue = task.catch(() => {})
    return task
  }

  /** 只有设备的实际数据与快照一致时才更新共同基线，迟到的确认不能回退基线。 */
  confirmDeviceSnapshot = async(socket: LX.Sync.Server.Socket, key: string) => {
    const clientId = socket.keyInfo.clientId
    const token = Symbol('list snapshot confirmation')
    this.confirmations.set(clientId, token)
    const includeState = !!(socket.feature.list && socket.feature.list.sourceListSync)
    const expected = includeState ? key : await this.getLegacySnapshotKey(key)
    if (!expected) return false
    const actual = includeState ? await socket.remoteQueueList.list_sync_get_md5(true) : await socket.remoteQueueList.list_sync_get_md5()
    if (actual !== expected || await this.createSnapshot() !== key || this.confirmations.get(clientId) !== token) return false
    await this.updateDeviceSnapshotKey(clientId, key)
    return true
  }

  getLegacySnapshotKey = async(key: string) => {
    const snapshot = await this.snapshotDataManage.getSnapshot(key)
    if (snapshot) return toMD5(JSON.stringify(withoutSourceSyncState(snapshot)))
  }

  getCurrentListInfoKey = async() => {
    // const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    // if (snapshotInfo.latest) {
    //   return snapshotInfo.latest
    // }
    // snapshotInfo.latest = toMD5(JSON.stringify(await this.getListData()))
    // this.snapshotDataManage.saveSnapshotInfo(snapshotInfo)
    // return snapshotInfo.latest
    return this.createSnapshot()
  }

  getDeviceCurrentSnapshotKey = async(clientId: string) => {
    return this.snapshotDataManage.getDeviceCurrentSnapshotKey(clientId)
  }

  updateDeviceSnapshotKey = async(clientId: string, key: string) => {
    await this.snapshotDataManage.updateDeviceSnapshotKey(clientId, key)
  }

  removeDevice = async(clientId: string) => {
    this.snapshotDataManage.removeSnapshotInfo(clientId)
  }

  getListData = async(): Promise<LX.Sync.List.ListData> => {
    return getLocalListData(true)
  }
}

