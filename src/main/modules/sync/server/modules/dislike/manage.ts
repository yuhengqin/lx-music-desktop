import { SYNC_CLOSE_CODE } from '@common/constants_sync'
import { type UserDataManage } from '../../user'
import { SnapshotDataManage } from './snapshotDataManage'
import { toMD5 } from '../../utils'
import { getLocalDislikeData } from '@main/modules/sync/dislikeEvent'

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

  confirmDeviceSnapshot = async(socket: LX.Sync.Server.Socket) => {
    const token = Symbol('dislike snapshot confirmation')
    this.confirming.set(socket, token)
    const remote = await socket.remoteQueueDislike.dislike_sync_get_md5()
    const local = await this.createSnapshot()
    if (this.confirming.get(socket) !== token) return
    if (remote !== local) {
      // 各端并发新增的顺序可能不同，不能继续使用旧基线接受整表写入。
      socket.moduleReadys.dislike = false
      socket.close(SYNC_CLOSE_CODE.listChanged)
      return
    }
    await this.updateDeviceSnapshotKey(socket.keyInfo.clientId, local)
  }

  private readonly saveSnapshot = async() => {
    const listData = await this.getDislikeRules()
    const md5 = toMD5(listData.trim())
    const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    if (snapshotInfo.latest == md5) return md5
    if (snapshotInfo.list.includes(md5)) {
      snapshotInfo.list.splice(snapshotInfo.list.indexOf(md5), 1)
    } else await this.snapshotDataManage.saveSnapshot(md5, listData)
    if (snapshotInfo.latest) snapshotInfo.list.unshift(snapshotInfo.latest)
    snapshotInfo.latest = md5
    snapshotInfo.time = Date.now()
    await this.snapshotDataManage.saveSnapshotInfo(snapshotInfo)
    return md5
  }

  getCurrentListInfoKey = async() => {
    // const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    // if (snapshotInfo.latest) {
    //   return snapshotInfo.latest
    // }
    // snapshotInfo.latest = toMD5((await this.getDislikeRules()).trim())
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

  getDislikeRules = async() => {
    return getLocalDislikeData()
  }
}

