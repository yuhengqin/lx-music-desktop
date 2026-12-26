import { rendererInvoke } from '@common/rendererIpc'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import { InvalidBackupError, parseBackup, type BackupKind } from '@common/utils/backup'
import { basename, type BackupSaveResult } from '@common/utils/nodejs'
import { defaultList, loveList } from '@renderer/store/list/state'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'
import useImportTip from './compositions/useImportTip'

export const getBackupLists = async() => {
  const { defaultList: defaults, loveList: favorites, userList } = await rendererInvoke<LX.Sync.List.ListData>(PLAYER_EVENT_NAME.list_backup_get)
  return [{ ...defaultList, list: defaults }, { ...loveList, list: favorites }, ...userList]
}

export const restoreLists = async(params: LX.List.BackupImport) => rendererInvoke(PLAYER_EVENT_NAME.list_backup_import, params)

export const useBackup = () => {
  const t = useI18n()
  const showImportTip = useImportTip()
  const run = async(action: 'import' | 'export', task: () => Promise<void>) => {
    try {
      await task()
    } catch (error) {
      console.warn('Backup failed', error instanceof Error ? error.name : 'Error')
      if (action === 'import') await dialog(t('backup_import_failed'))
      else await dialog(t(error instanceof InvalidBackupError ? 'backup_export_invalid' : 'backup_export_failed'))
    }
  }
  const read = async(file: string, kind: BackupKind) => {
    const config = await window.lx.worker.main.readLxConfigFile(file)
    const parsed = parseBackup(config, kind)
    if (!parsed) showImportTip(config.type)
    return parsed
  }
  const saveFile = async(file: string, write: (path: string) => Promise<BackupSaveResult>) => {
    const result = await write(file)
    if (!result) return
    const { existingFile } = result
    if (await dialog.confirm({
      message: t('backup_export_overwrite_confirm', { file: basename(existingFile) }),
      cancelButtonText: t('btn_cancel'),
      confirmButtonText: t('backup_export_overwrite'),
    })) await write(existingFile)
  }
  const saveBackup = async(file: string, kind: BackupKind, backup: unknown) => {
    // 历史库存也可能不完整。整份通过回读校验后才允许创建或替换文件。
    if (!parseBackup(backup, kind)) throw new InvalidBackupError('Invalid backup type')
    await saveFile(file, async path => window.lx.worker.main.saveLxConfigFile(path, backup))
  }
  return { run, read, saveFile, saveBackup }
}
