import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getUserConfig, type UserDataManage } from '../user/data'
import syncLog from '../../log'

type ConfirmSnapshot = () => Promise<boolean>

const getFileRevision = async(file: string) => {
  try {
    const stat = await fs.promises.stat(file, { bigint: true })
    if (stat.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

const replaceFile = async(file: string, data: string | Uint8Array, canConfirm?: ConfirmSnapshot) => {
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.promises.writeFile(tmp, data, { flag: 'wx', mode: 0o600 })
    // 确认排队或写临时索引期间仍可能有新编辑。过期时保留原索引和历史文件。
    if (canConfirm && !await canConfirm()) {
      await fs.promises.rm(tmp, { force: true })
      return false
    }
    await fs.promises.rename(tmp, file)
    return true
  } catch (error) {
    await fs.promises.rm(tmp, { force: true })
    throw error
  }
}

interface SnapshotInfo {
  latest: string | null
  time: number
  list: string[]
  clients: Record<string, LX.Sync.List.ListInfo>
}

/** 歌单和不喜欢规则必须在保存共同基线后才能回复成功。 */
export abstract class SnapshotIndex {
  private snapshotInfo: SnapshotInfo
  private pending: Promise<unknown> = Promise.resolve()

  constructor(readonly userDataManage: UserDataManage, readonly snapshotInfoFilePath: string) {
    this.snapshotInfo = fs.existsSync(snapshotInfoFilePath)
      ? JSON.parse(fs.readFileSync(snapshotInfoFilePath, 'utf8'))
      : { latest: null, time: 0, list: [], clients: {} }
  }

  abstract readonly snapshotDir: string
  abstract removeSnapshot: (name: string) => Promise<void>

  private readonly commit = async(change: (next: SnapshotInfo) => boolean | Promise<boolean>, canConfirm?: ConfirmSnapshot) => {
    const write = this.pending.then(async() => {
      const next = structuredClone(this.snapshotInfo)
      if (!await change(next)) return false
      const used = new Set(Object.values(next.clients).map(device => device.snapshotKey))
      const limit = getUserConfig(this.userDataManage.userName).maxSnapshotNum
      const obsolete = new Set(next.list.filter(key => !used.has(key)).slice(limit))
      next.list = next.list.filter(key => !obsolete.has(key))
      if (!await replaceFile(this.snapshotInfoFilePath, JSON.stringify(next), canConfirm)) return false
      this.snapshotInfo = next
      for (const key of obsolete) await this.removeSnapshot(key)
      return true
    })
    // 当前调用方接收错误，下一次重试仍能进入队列。
    this.pending = write.catch(() => {})
    return write
  }

  updateDeviceSnapshotKey = async(clientId: string, key: string, canConfirm?: ConfirmSnapshot) => {
    return this.commit(next => {
      if (canConfirm && next.latest !== key) return false
      next.clients[clientId] = { snapshotKey: key, lastSyncDate: Date.now() }
      return true
    }, canConfirm)
  }

  getDeviceCurrentSnapshotKey = async(clientId: string) => this.snapshotInfo.clients[clientId]?.snapshotKey

  getSnapshotInfo = async() => structuredClone(this.snapshotInfo)

  getSnapshotFileRevision = async(key: string) => {
    if (this.snapshotInfo.latest === key) return getFileRevision(path.join(this.snapshotDir, 'snapshot_' + key))
  }

  saveSnapshot = async(key: string, data: string | Uint8Array, trackFile = false) => {
    let fileRevision: string | undefined
    // 上一次设备确认可能刚回收了此版本，必须在同一队列内判断能否复用。
    await this.commit(async next => {
      const index = next.list.indexOf(key)
      const file = path.join(this.snapshotDir, 'snapshot_' + key)
      // 索引存在不代表文件可读。只用此次实际生成的同版本内容修复，不能猜测其他共同基线。
      let reusable = false
      if (next.latest === key || index !== -1) {
        try {
          const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          reusable = (await fs.promises.readFile(file)).equals(bytes)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
      }
      if (!reusable) {
        syncLog.info('saveSnapshot', this.userDataManage.userName, key)
        await replaceFile(file, data)
      }
      // 文件刚写入或逐字节核实后就记录版本，不能等索引替换和历史清理完成才取样。
      if (trackFile) {
        fileRevision = await getFileRevision(file)
        if (!fileRevision) throw new Error('Missing snapshot after save')
      }
      if (next.latest === key) return false
      if (index !== -1) next.list.splice(index, 1)
      if (next.latest) next.list.unshift(next.latest)
      next.latest = key
      next.time = Date.now()
      return true
    })
    return fileRevision
  }

  removeSnapshotInfo = async(clientId: string) => {
    await this.commit(next => {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete next.clients[clientId]
      return true
    })
  }
}
