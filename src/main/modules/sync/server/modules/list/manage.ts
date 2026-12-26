import { type UserDataManage } from '../../user'
import { SnapshotDataManage, validateListSnapshot } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { getLegacyTimes, getLocalListData, withoutSourceSyncState } from '@main/modules/sync/listEvent'

interface SnapshotKeys {
  revision: string
  fileRevision: string
  key: string
  legacyKey: string
}

const getLegacyKey = (data: LX.Sync.List.ListData) => toMD5(JSON.stringify(withoutSourceSyncState(data)))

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
  private snapshotQueue: Promise<void> = Promise.resolve()
  private pending?: { revision: string, task: Promise<{ key: string, data: LX.Sync.List.ListData }> }
  private cached?: SnapshotKeys
  private readonly confirmations = new Map<string, symbol>()

  constructor(userDataManage: UserDataManage) {
    this.snapshotDataManage = new SnapshotDataManage(userDataManage)
  }

  private readonly getRevision = async() => {
    const db = global.lx.worker.dbService
    if (typeof db.getLibraryRevision === 'function' && typeof db.getVersionedListData === 'function' &&
      typeof this.snapshotDataManage.getSnapshotFileRevision === 'function') return db.getLibraryRevision()
  }

  private readonly isCurrent = async(snapshot: SnapshotKeys) => {
    return await this.snapshotDataManage.getSnapshotFileRevision(snapshot.key) === snapshot.fileRevision &&
      await this.getRevision() === snapshot.revision && this.cached === snapshot
  }

  private readonly saveCurrentSnapshot = async(requested?: string) => {
    const cached = this.cached
    if (cached && cached.revision === requested && await this.snapshotDataManage.getSnapshotFileRevision(cached.key) === cached.fileRevision) {
      // 完整数据只在请求进行时共享，之后的广播从已校验的快照重新读取。
      const data = await this.snapshotDataManage.getSnapshot(cached.key)
      if (data && await this.getRevision() === cached.revision) return { key: cached.key, data }
    }
    // 请求时的版本只用于合并在途读取。排队期间可能已提交编辑，必须以实际读取视图为准。
    const { data, revision } = requested === undefined
      ? { data: await this.getListData(), revision: undefined }
      : await global.lx.worker.dbService.getVersionedListData(true)
    // 旧端命中摘要时不会再解析文件，生成时须先通过与磁盘读取相同的结构检查。
    if (revision !== undefined) validateListSnapshot(data)
    const listData = JSON.stringify(data)
    const key = toMD5(listData)
    // 两个键分别对应同一读取视图中包含来源状态的完整 JSON 和旧版字段顺序的 JSON。
    const keys = revision !== undefined ? { revision, key, legacyKey: getLegacyKey(data) } : undefined
    const fileRevision = await this.snapshotDataManage.saveSnapshot(key, listData, revision !== undefined)
    this.cached = keys && fileRevision !== undefined ? { ...keys, fileRevision } : undefined
    return { key, data }
  }

  createSnapshotWithData = async() => {
    const revision = await this.getRevision()
    if (revision !== undefined && this.pending?.revision === revision) return this.pending.task
    // 前一批真正读取时可能已包含后续编辑。排队的广播开始执行时重新核对版本。
    const queued = this.pending != null
    const task = this.snapshotQueue.then(async() => this.saveCurrentSnapshot(queued ? await this.getRevision() : revision))
    if (revision !== undefined) this.pending = { revision, task }
    const release = () => {
      if (this.pending?.task === task) this.pending = undefined
    }
    // 队尾也不能持有成功任务返回的整库对象。
    this.snapshotQueue = task.then(release, release)
    return task
  }

  createSnapshot = async() => {
    const cached = this.cached
    if (cached && await this.isCurrent(cached)) return cached.key
    return (await this.createSnapshotWithData()).key
  }

  /** 只有设备的实际数据与快照一致时才更新共同基线，迟到的确认不能回退基线。 */
  confirmDeviceSnapshot = async(socket: LX.Sync.Server.Socket, key: string, allowLegacyMembership = true) => {
    const clientId = socket.keyInfo.clientId
    const token = Symbol('list snapshot confirmation')
    this.confirmations.set(clientId, token)
    const includeState = !!(socket.feature.list && socket.feature.list.sourceListSync)
    const legacy = includeState ? undefined : await this.getLegacySnapshot(key)
    const expected = includeState ? key : legacy?.legacyKey
    if (!expected) return false
    const actual = includeState ? await socket.remoteQueueList.list_sync_get_md5(true) : await socket.remoteQueueList.list_sync_get_md5()
    let exact = actual === expected
    let sameMembership = false
    if (!exact && allowLegacyMembership) {
      const times = getLegacyTimes(socket)
      if (!times && includeState) return false
      const snapshot = legacy?.data ?? await this.snapshotDataManage.getSnapshot(key)
      if (!snapshot) return false
      if (times) {
        const data = includeState ? snapshot : withoutSourceSyncState(snapshot)
        const userList = data.userList.map(list => {
          const pair = times.get(list.id)
          return pair && list.locationUpdateTime === pair.local ? { ...list, locationUpdateTime: pair.remote } : list
        })
        exact = actual === toMD5(JSON.stringify({ ...data, userList }))
      }
      if (!exact && !includeState) {
        const remote = await socket.remoteQueueList.list_sync_get_list_data()
        sameMembership = getLegacySourceMembershipKey(remote) === getLegacySourceMembershipKey(snapshot)
      }
    }
    if ((!exact && !sameMembership) || await this.createSnapshot() !== key || this.confirmations.get(clientId) !== token) return false
    const cached = this.cached
    if (cached) {
      const confirmed = await this.snapshotDataManage.updateDeviceSnapshotKey(clientId, key, async() =>
        cached.key === key && await this.isCurrent(cached) && this.confirmations.get(clientId) === token)
      if (!confirmed) return false
    } else await this.updateDeviceSnapshotKey(clientId, key)
    // 旧端不支持来源顺序修正，但若歌曲集合已经一致，可以安全推进增删的共同基线。
    return exact
  }

  private readonly getLegacySnapshot = async(key: string): Promise<{ legacyKey: string, data?: LX.Sync.List.ListData } | undefined> => {
    const cached = this.cached
    if (cached?.key === key && await this.getRevision() === cached.revision) {
      if (await this.snapshotDataManage.getSnapshotFileRevision(key) === cached.fileRevision) return cached
      if (await this.createSnapshot() === key && this.cached?.key === key) return this.cached
      return
    }
    const data = await this.snapshotDataManage.getSnapshot(key)
    if (data) return { legacyKey: getLegacyKey(data), data }
  }

  getLegacySnapshotKey = async(key: string) => (await this.getLegacySnapshot(key))?.legacyKey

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
    this.confirmations.delete(clientId)
    await this.snapshotDataManage.removeSnapshotInfo(clientId)
  }

  getListData = async(): Promise<LX.Sync.List.ListData> => {
    return getLocalListData(true)
  }
}

