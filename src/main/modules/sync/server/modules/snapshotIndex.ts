import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { getUserConfig, type UserDataManage } from '../user/data'

interface SnapshotInfo {
  latest: string | null
  time: number
  list: string[]
  clients: Record<string, LX.Sync.List.ListInfo>
}

/** 歌单和不喜欢规则必须在保存共同基线后才能回复成功。 */
export abstract class SnapshotIndex {
  private snapshotInfo: SnapshotInfo
  private pending: Promise<void> = Promise.resolve()

  constructor(readonly userDataManage: UserDataManage, readonly snapshotInfoFilePath: string) {
    this.snapshotInfo = fs.existsSync(snapshotInfoFilePath)
      ? JSON.parse(fs.readFileSync(snapshotInfoFilePath, 'utf8'))
      : { latest: null, time: 0, list: [], clients: {} }
  }

  protected abstract writeSnapshot: (name: string, data: string) => Promise<void>
  abstract removeSnapshot: (name: string) => Promise<void>

  private readonly commit = async(change: (next: SnapshotInfo) => boolean | Promise<boolean>) => {
    const write = this.pending.then(async() => {
      const next = structuredClone(this.snapshotInfo)
      if (!await change(next)) return
      const used = new Set(Object.values(next.clients).map(device => device.snapshotKey))
      const limit = getUserConfig(this.userDataManage.userName).maxSnapshotNum
      const obsolete = new Set(next.list.filter(key => !used.has(key)).slice(limit))
      next.list = next.list.filter(key => !obsolete.has(key))
      const tmp = `${this.snapshotInfoFilePath}.${randomUUID()}.tmp`
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
        await fs.promises.rename(tmp, this.snapshotInfoFilePath)
      } catch (error) {
        await fs.promises.rm(tmp, { force: true })
        throw error
      }
      this.snapshotInfo = next
      for (const key of obsolete) await this.removeSnapshot(key)
    })
    // 当前调用方接收错误，下一次重试仍能进入队列。
    this.pending = write.catch(() => {})
    return write
  }

  updateDeviceSnapshotKey = async(clientId: string, key: string) => {
    await this.commit(next => {
      next.clients[clientId] = { snapshotKey: key, lastSyncDate: Date.now() }
      return true
    })
  }

  getDeviceCurrentSnapshotKey = async(clientId: string) => this.snapshotInfo.clients[clientId]?.snapshotKey

  getSnapshotInfo = async() => structuredClone(this.snapshotInfo)

  saveSnapshot = async(key: string, data: string) => {
    // 上一次设备确认可能刚回收了此版本，必须在同一队列内判断能否复用。
    await this.commit(async next => {
      if (next.latest === key) return false
      const index = next.list.indexOf(key)
      if (index === -1) await this.writeSnapshot(key, data)
      else next.list.splice(index, 1)
      if (next.latest) next.list.unshift(next.latest)
      next.latest = key
      next.time = Date.now()
      return true
    })
  }

  removeSnapshotInfo = async(clientId: string) => {
    await this.commit(next => {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete next.clients[clientId]
      return true
    })
  }
}
