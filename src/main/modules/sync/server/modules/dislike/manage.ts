import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { SPLIT_CHAR } from '@common/constants'
import { type UserDataManage } from '../../user'
import { SnapshotDataManage } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { getLocalDislikeData } from '@main/modules/sync/dislikeEvent'
import { filterRules } from './utils'

interface AppliedAction {
  action: LX.Sync.Dislike.ActionList
  receiver: 'server' | 'client'
}

export class DislikeManage {
  snapshotDataManage: SnapshotDataManage

  constructor(userDataManage: UserDataManage) {
    this.snapshotDataManage = new SnapshotDataManage(userDataManage)
  }

  private pending: Promise<unknown> = Promise.resolve()

  createSnapshot = async() => {
    const write = this.pending.then(this.saveSnapshot)
    this.pending = write.catch(() => {})
    return write
  }

  private readonly confirming = new WeakMap<LX.Sync.Server.Socket, symbol>()

  private readonly appliedRules = async(clientId: string, action: LX.Sync.Dislike.ActionList) => {
    if (action.action === 'dislike_music_clear') return ''
    if (action.action === 'dislike_data_overwrite') return [...filterRules(action.data)].join('\n')
    const key = await this.getDeviceCurrentSnapshotKey(clientId)
    if (!key) return
    const base = await this.snapshotDataManage.getSnapshot(key)
    if (base == null || toMD5(base.trim()) !== key) throw new Error('Invalid dislike snapshot')
    const added = action.data.map(({ name, singer }) => name + SPLIT_CHAR.DISLIKE_NAME + singer)
    return [...filterRules([base, ...added].join('\n'))].join('\n')
  }

  confirmDeviceSnapshot = async(socket: LX.Sync.Server.Socket, applied?: AppliedAction) => {
    const token = Symbol('dislike snapshot confirmation')
    this.confirming.set(socket, token)
    const remote = await socket.remoteQueueDislike.dislike_sync_get_md5()
    const local = await this.createSnapshot()
    if (this.confirming.get(socket) !== token) return
    const clientId = socket.keyInfo.clientId
    if (remote === local) return this.updateDeviceSnapshotKey(clientId, local)

    // 发送端可能已执行下一次编辑。只记录双方已执行的这一步，不把接收端的并发改动算进基线。
    if (applied) {
      const rules = await this.appliedRules(clientId, applied.action)
      if (this.confirming.get(socket) !== token) return
      if (rules != null) {
        const key = toMD5(rules.trim())
        if (key !== local) await this.snapshotDataManage.saveSnapshot(key, rules)
        if (this.confirming.get(socket) !== token) return
        await this.updateDeviceSnapshotKey(clientId, key)
        if (key === (applied.receiver === 'server' ? local : remote)) return
      }
    }
    // 接收端也有并发编辑，先按共同操作合并，再接受新的整表写入。
    socket.moduleReadys.dislike = false
    socket.close(SYNC_CLOSE_CODE.listChanged)
  }

  private readonly saveSnapshot = async() => {
    const listData = await this.getDislikeRules()
    const md5 = toMD5(listData.trim())
    await this.snapshotDataManage.saveSnapshot(md5, listData)
    return md5
  }

  getCurrentListInfoKey = async() => this.createSnapshot()

  getDeviceCurrentSnapshotKey = async(clientId: string) => {
    return this.snapshotDataManage.getDeviceCurrentSnapshotKey(clientId)
  }

  updateDeviceSnapshotKey = async(clientId: string, key: string) => {
    await this.snapshotDataManage.updateDeviceSnapshotKey(clientId, key)
  }

  removeDevice = async(clientId: string) => {
    await this.snapshotDataManage.removeSnapshotInfo(clientId)
  }

  getDislikeRules = async() => {
    return getLocalDislikeData()
  }
}

