import { type UserDataManage } from '../../user'
import { SnapshotDataManage } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { getLegacyTimes, getLocalListData, withoutSourceSyncState } from '@main/modules/sync/listEvent'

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
    await this.snapshotDataManage.saveSnapshot(md5, listData)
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
    let exact = actual === expected
    const times = !exact && allowLegacyMembership && getLegacyTimes(socket)
    if (times) {
      const data = legacy ? withoutSourceSyncState(legacy) : await this.snapshotDataManage.getSnapshot(key)
      if (!data) return false
      const userList = data.userList.map(list => {
        const pair = times.get(list.id)
        return pair && list.locationUpdateTime === pair.local ? { ...list, locationUpdateTime: pair.remote } : list
      })
      exact = actual === toMD5(JSON.stringify({ ...data, userList }))
    }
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

  getCurrentListInfoKey = async() => this.createSnapshot()

  getDeviceCurrentSnapshotKey = async(clientId: string) => {
    return this.snapshotDataManage.getDeviceCurrentSnapshotKey(clientId)
  }

  getDeviceSnapshot = async(clientId: string) => {
    const key = await this.getDeviceCurrentSnapshotKey(clientId)
    if (!key) return
    // 已有共同基线时，读取失败不能退回首次合并，否则会把已删除的歌曲当成新增。
    const snapshot = await this.snapshotDataManage.getSnapshot(key)
    if (!snapshot) throw new Error('Invalid list snapshot')
    return snapshot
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

