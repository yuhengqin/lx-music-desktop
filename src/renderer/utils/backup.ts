import { rendererInvoke } from '@common/rendererIpc'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import { parseBackup, type BackupKind } from '@common/utils/backup'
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
      await dialog(t(action === 'import' ? 'backup_import_failed' : 'backup_export_failed'))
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
  return { run, read, saveFile }
}
