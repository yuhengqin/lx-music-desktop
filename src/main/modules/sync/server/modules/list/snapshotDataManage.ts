import { SnapshotIndex } from '../snapshotIndex'
import fs from 'node:fs'
import path from 'node:path'
import syncLog from '../../../log'
import type { UserDataManage } from '../../user/data'
import { File } from '../../../../../../common/constants_sync'
import { checkAndCreateDirSync, toMD5 } from '../../utils'

// 历史数据中有数字 ID。缺少 ID 则无法凭共同快照判断歌曲或歌单是否已删除。
const hasId = (item: { id: unknown }) => (typeof item?.id === 'string' && item.id !== '') || Number.isFinite(item?.id)
const hasSongIds = (songs: LX.Music.MusicInfo[]) => Array.isArray(songs) && songs.every(hasId)

export class SnapshotDataManage extends SnapshotIndex {
  readonly snapshotDir: string

  getSnapshot = async(name: string) => {
    const filePath = path.join(this.snapshotDir, `snapshot_${name}`)
    try {
      const content = await fs.promises.readFile(filePath, 'utf8')
      if (toMD5(content) !== name) throw new Error('List snapshot checksum mismatch')
      const data: LX.Sync.List.ListData = JSON.parse(content)
      if (!hasSongIds(data?.defaultList) || !hasSongIds(data.loveList) || !Array.isArray(data.userList) ||
        !data.userList.every(list => hasId(list) && typeof list.name === 'string' && hasSongIds(list.list))) {
        throw new Error('Invalid list snapshot data')
      }
      return data
    } catch (err) {
      syncLog.warn(err)
      return null
    }
  }

  protected writeSnapshot = async(name: string, data: string) => {
    syncLog.info('saveSnapshot', this.userDataManage.userName, name)
    const filePath = path.join(this.snapshotDir, `snapshot_${name}`)
    try {
      await fs.promises.writeFile(filePath, data)
    } catch (err) {
      syncLog.error(err)
      throw err
    }
  }

  removeSnapshot = async(name: string) => {
    syncLog.info('removeSnapshot', this.userDataManage.userName, name)
    const filePath = path.join(this.snapshotDir, `snapshot_${name}`)
    try {
      await fs.promises.unlink(filePath)
    } catch (err) {
      syncLog.error(err)
    }
  }


  constructor(userDataManage: UserDataManage) {
    const dir = path.join(userDataManage.userDir, File.listDir)
    checkAndCreateDirSync(dir)
    super(userDataManage, path.join(dir, File.listSnapshotInfoJSON))
    this.snapshotDir = path.join(dir, File.listSnapshotDir)
    checkAndCreateDirSync(this.snapshotDir)
  }
}
