import { SnapshotIndex } from '../snapshotIndex'
import fs from 'node:fs'
import path from 'node:path'
import syncLog from '../../../log'
import type { UserDataManage } from '../../user/data'
import { File } from '../../../../../../common/constants_sync'
import { checkAndCreateDirSync } from '../../utils'


export class SnapshotDataManage extends SnapshotIndex {
  readonly snapshotDir: string

  getSnapshot = async(name: string) => {
    const filePath = path.join(this.snapshotDir, `snapshot_${name}`)
    let listData: LX.Dislike.DislikeRules
    try {
      listData = (await fs.promises.readFile(filePath)).toString('utf-8')
    } catch (err) {
      syncLog.warn(err)
      return null
    }
    return listData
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
    const dir = path.join(userDataManage.userDir, File.dislikeDir)
    checkAndCreateDirSync(dir)
    super(userDataManage, path.join(dir, File.dislikeSnapshotInfoJSON))
    this.snapshotDir = path.join(dir, File.dislikeSnapshotDir)
    checkAndCreateDirSync(this.snapshotDir)
  }
}
