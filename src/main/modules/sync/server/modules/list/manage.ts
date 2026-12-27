import { type UserDataManage } from '../../user'
import { SnapshotDataManage, validateListSnapshot } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { storedId, storedListData } from '@common/utils/playlistId'
import { LegacyFormat, rememberLegacyPeer } from '@main/modules/sync/legacyListFormat'
import { getLegacyTimes, getLocalListData, getSourceListOrders, withoutSourceSyncState } from '@main/modules/sync/listEvent'

interface Snapshot {
  revision?: string
  fileRevision?: string
  key: string
  legacyKey?: string
}

type SnapshotKeys = Required<Snapshot>

// 只对已明确识别的旧桌面客户端处理热缓存布局差异。
const isLegacyDesktop = (info: Partial<LX.Sync.ServerKeyInfo>, list: LX.Sync.ListConfig) =>
  info.isMobile === false && !list.canonicalList

const getLegacyKey = (data: LX.Sync.List.ListData) => toMD5(JSON.stringify(withoutSourceSyncState(data)))

const getLegacySourceMembershipKey = (data: LX.Sync.List.ListData) => {
  const legacy = withoutSourceSyncState(storedListData(data))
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
  private pending?: { revision: string, task: Promise<Snapshot> }
  private cached?: SnapshotKeys
  private readonly sourceOrders = new WeakMap<Snapshot, Map<string, LX.List.SourceListOrder | null>>()
  private readonly confirmations = new Map<string, symbol>()

  constructor(userDataManage: UserDataManage) {
    this.snapshotDataManage = new SnapshotDataManage(userDataManage)
  }

  private readonly getRevision = async() => {
    const db = global.lx.worker.dbService
    if (typeof db.getLibraryRevision === 'function' &&
      (typeof db.getVersionedListSnapshot === 'function' || typeof db.getVersionedListData === 'function') &&
      typeof this.snapshotDataManage.getSnapshotFileRevision === 'function') return db.getLibraryRevision()
  }

  private readonly isCurrent = async(snapshot: SnapshotKeys) => {
    return await this.snapshotDataManage.getSnapshotFileRevision(snapshot.key) === snapshot.fileRevision &&
      await this.getRevision() === snapshot.revision && this.cached === snapshot
  }

  private readonly saveCurrentSnapshot = async(requested?: string, onData?: (data: LX.Sync.List.ListData) => void): Promise<Snapshot> => {
    const cached = this.cached
    if (cached && cached.revision === requested && await this.isCurrent(cached)) return cached
    // 排队期间可能已提交编辑，摘要、完整内容均以 Worker 实际读取的版本为准。
    const db = global.lx.worker.dbService
    if (requested !== undefined && typeof db.getVersionedListSnapshot === 'function') {
      const { revision, key, legacyKey, fullBytes, fullJson } = await db.getVersionedListSnapshot({ includeBytes: true, includeJson: false, includeLegacy: false })
      const payload = fullBytes ?? fullJson
      if (payload === undefined) throw new Error('Missing list snapshot JSON')
      const fileRevision = await this.snapshotDataManage.saveSnapshot(key, payload, true)
      if (fileRevision === undefined) throw new Error('Missing snapshot after save')
      this.cached = { revision, key, legacyKey, fileRevision }
      return this.cached
    }

    const { data, revision } = requested === undefined
      ? { data: await this.getListData(), revision: undefined }
      : await db.getVersionedListData(true)
    if (revision !== undefined) validateListSnapshot(data)
    const listData = JSON.stringify(data)
    const key = toMD5(listData)
    const keys = revision !== undefined ? { revision, key, legacyKey: getLegacyKey(data) } : undefined
    const fileRevision = await this.snapshotDataManage.saveSnapshot(key, listData, revision !== undefined)
    this.cached = keys && fileRevision !== undefined ? { ...keys, fileRevision } : undefined
    // 旧接口已经返回了整库时，仅交给发起读取的兼容调用方，不写入共享任务结果。
    onData?.(data)
    return this.cached ?? { key }
  }

  private readonly queueSnapshot = async(revision?: string, onData?: (data: LX.Sync.List.ListData) => void) => {
    if (revision !== undefined && this.pending?.revision === revision) return this.pending.task
    const queued = this.pending != null
    const task = this.snapshotQueue.then(async() => this.saveCurrentSnapshot(queued ? await this.getRevision() : revision, onData))
    if (revision !== undefined) this.pending = { revision, task }
    const release = () => {
      if (this.pending?.task === task) this.pending = undefined
    }
    this.snapshotQueue = task.then(release, release)
    return task
  }

  ensureSnapshot = async(): Promise<Snapshot> => {
    const revision = await this.getRevision()
    if (revision === undefined) return { key: (await this.createSnapshotWithData()).key }
    return this.queueSnapshot(revision)
  }

  createSnapshotWithData = async() => {
    let data: LX.Sync.List.ListData | undefined
    const { key } = await this.queueSnapshot(await this.getRevision(), value => { data = value })
    const snapshot = data ?? await this.snapshotDataManage.getSnapshot(key)
    if (!snapshot) throw new Error('Invalid list snapshot')
    return { key, data: snapshot }
  }

  createSnapshot = async() => {
    const cached = this.cached
    if (cached && await this.isCurrent(cached)) return cached.key
    return (await this.ensureSnapshot()).key
  }

  getOrdersForSnapshot = async(snapshot: Snapshot, listIds: string[]) => {
    const ids = [...new Set(listIds.map(storedId))]
    if (!ids.length) return []
    const { revision, key } = snapshot
    const db = global.lx.worker.dbService
    if (revision === undefined || typeof db.getVersionedSourceListOrders !== 'function') {
      const data = await this.snapshotDataManage.getSnapshot(key)
      if (!data) throw new Error('Invalid list snapshot')
      return getSourceListOrders(ids, data)
    }

    // 同一快照的迟到请求仅补查缺项。换版后在途请求仍写入自己的缓存。
    let cache = this.sourceOrders.get(snapshot)
    if (!cache) this.sourceOrders.set(snapshot, cache = new Map())
    const missing = ids.filter(id => !cache.has(id))
    if (missing.length) {
      const result = await db.getVersionedSourceListOrders(revision, missing)
      if (result?.revision !== revision) return null
      for (const id of missing) cache.set(id, null)
      for (const order of result.orders) cache.set(order.listId, order)
    }
    return ids.flatMap(id => cache.get(id) ?? [])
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
    // 旧端冷读后可能已改用 SQLite 文本键，字节完全一致时丢弃上次热缓存的数字映射。
    if (exact && !includeState && this.confirmations.get(clientId) === token) rememberLegacyPeer(socket)
    let sameMembership = false
    if (!exact && allowLegacyMembership) {
      const times = getLegacyTimes(socket)
      const oldDesktop = socket.feature.list && isLegacyDesktop(socket.keyInfo, socket.feature.list)
      if (!times && includeState && !oldDesktop) return false
      const snapshot = legacy?.data ?? await this.snapshotDataManage.getSnapshot(key)
      if (!snapshot) return false
      let compatible = includeState ? snapshot : withoutSourceSyncState(snapshot)
      if (times) {
        const userList = compatible.userList.map(list => {
          const pair = times.get(list.id)
          return pair && list.locationUpdateTime === pair.local ? { ...list, locationUpdateTime: pair.remote } : list
        })
        compatible = { ...compatible, userList }
        exact = actual === toMD5(JSON.stringify(compatible))
      }
      if (!exact && oldDesktop && includeState) {
        // 旧客户端没有格式协商。只在旧格式下完整内容逐字节相同且双方版本未变时，条件写回规范快照。
        const peer = await socket.remoteQueueList.list_sync_get_list_data()
        validateListSnapshot(peer)
        const format = new LegacyFormat()
        format.replace(peer)
        const bytes = JSON.stringify(peer)
        if (!format.needed || toMD5(bytes) !== actual || JSON.stringify(format.project(snapshot)) !== bytes ||
          await this.createSnapshot() !== key || this.confirmations.get(clientId) !== token) return false
        await socket.remoteQueueList.list_sync_set_list_data(snapshot, actual)
        exact = await socket.remoteQueueList.list_sync_get_md5(true) === expected
      }
      if (!exact && !includeState) {
        const remote = await socket.remoteQueueList.list_sync_get_list_data()
        if (this.confirmations.get(clientId) !== token) return false
        if (oldDesktop) {
          // v0.0.10 不支持条件写回。只按它实际发来的布局比对，不能把旧摘要配上新内容。
          validateListSnapshot(remote)
          const bytes = JSON.stringify(remote)
          if (toMD5(bytes) !== actual) return false
          const format = new LegacyFormat()
          format.replace(remote)
          compatible = format.project(compatible)
          exact = JSON.stringify(compatible) === bytes
        }
        rememberLegacyPeer(socket, remote)
        if (!exact) sameMembership = getLegacySourceMembershipKey(remote) === getLegacySourceMembershipKey(oldDesktop ? compatible : snapshot)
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

