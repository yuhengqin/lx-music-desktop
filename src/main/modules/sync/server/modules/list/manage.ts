import { type UserDataManage } from '../../user'
import { SnapshotDataManage } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { getLocalListData, withoutSourceSyncState } from '@main/modules/sync/listEvent'

const getLegacySourceMembershipKey = (data: LX.Sync.List.ListData) => {
  const legacy = withoutSourceSyncState(data)
  return toMD5(JSON.stringify({
    ...legacy,
    userList: legacy.userList.map(list => list.source && list.sourceListId
      ? { ...list, list: [...list.list].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }
      : list),
  }))
}

export class ListManage {
  snapshotDataManage: SnapshotDataManage
  private snapshotQueue: Promise<unknown> = Promise.resolve()
  private readonly confirmations = new Map<string, symbol>()

  constructor(userDataManage: UserDataManage) {
    this.snapshotDataManage = new SnapshotDataManage(userDataManage)
  }

  private readonly saveCurrentSnapshot = async() => {
    const data = await this.getListData()
    const listData = JSON.stringify(data)
    const md5 = toMD5(listData)
    const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    console.log(md5, snapshotInfo.latest)
    if (snapshotInfo.latest == md5) return { key: md5, data }
    if (snapshotInfo.list.includes(md5)) {
      snapshotInfo.list.splice(snapshotInfo.list.indexOf(md5), 1)
    } else await this.snapshotDataManage.saveSnapshot(md5, listData)
    if (snapshotInfo.latest) snapshotInfo.list.unshift(snapshotInfo.latest)
    snapshotInfo.latest = md5
    snapshotInfo.time = Date.now()
    await this.snapshotDataManage.saveSnapshotInfo(snapshotInfo)
    return { key: md5, data }
  }

  createSnapshotWithData = async() => {
    const task = this.snapshotQueue.then(this.saveCurrentSnapshot)
    this.snapshotQueue = task.catch(() => {})
    return task
  }

  createSnapshot = async() => (await this.createSnapshotWithData()).key

  /** 只有设备的实际数据与快照一致时才更新共同基线，迟到的确认不能回退基线。 */
  confirmDeviceSnapshot = async(socket: LX.Sync.Server.Socket, key: string, allowLegacyMembership = true) => {
    const clientId = socket.keyInfo.clientId
    const token = Symbol('list snapshot confirmation')
    this.confirmations.set(clientId, token)
    const includeState = !!(socket.feature.list && socket.feature.list.sourceListSync)
    const legacy = includeState ? undefined : await this.snapshotDataManage.getSnapshot(key)
    const expected = includeState ? key : legacy && toMD5(JSON.stringify(withoutSourceSyncState(legacy)))
    if (!expected) return false
    const actual = includeState ? await socket.remoteQueueList.list_sync_get_md5(true) : await socket.remoteQueueList.list_sync_get_md5()
    const exact = actual === expected
    let sameMembership = false
    if (!exact && legacy && allowLegacyMembership) {
      const remote = await socket.remoteQueueList.list_sync_get_list_data()
      sameMembership = getLegacySourceMembershipKey(remote) === getLegacySourceMembershipKey(legacy)
    }
    if ((!exact && !sameMembership) || await this.createSnapshot() !== key || this.confirmations.get(clientId) !== token) return false
    await this.updateDeviceSnapshotKey(clientId, key)
    // 旧端不支持来源顺序修正，但若歌曲集合已经一致，可以安全推进增删的共同基线。
    return exact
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
    await this.snapshotDataManage.removeSnapshotInfo(clientId)
  }

  getListData = async(): Promise<LX.Sync.List.ListData> => {
    return getLocalListData(true)
  }
}

