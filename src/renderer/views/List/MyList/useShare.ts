import { toRaw } from '@common/utils/vueTools'
import { openSaveDir, showSelectDialog } from '@renderer/utils/ipc'
import { useI18n } from '@renderer/plugins/i18n'
import { filterFileName } from '@renderer/utils'
import { getSourceListData } from '@renderer/store/list/action'
import { defaultList, loveList, userLists } from '@renderer/store/list/state'
import { useBackup, restoreLists } from '@renderer/utils/backup'
import { dialog } from '@renderer/plugins/Dialog'

export default () => {
  const t = useI18n()
  const { run, read, saveFile } = useBackup()
  const handleExportList = (listInfo: LX.List.MyListInfo) => run('export', async() => {
    if (!listInfo) return
    const result = await openSaveDir({
      title: t('lists__export_part_desc'),
      defaultPath: `lx_list_part_${filterFileName(listInfo.name)}.lxmc`,
      properties: ['showOverwriteConfirmation'],
    })
    if (result.canceled || !result.filePath) return
    const { musicInfos, sourceSyncState } = await getSourceListData(listInfo.id)
    if (![defaultList, loveList, ...userLists].some(item => item.id === listInfo.id)) throw new Error('Playlist removed')
    const backup = {
      type: 'playListPart_v2',
      data: { ...toRaw(listInfo), list: musicInfos, sourceSyncState },
    }
    await saveFile(result.filePath, async path => window.lx.worker.main.saveLxConfigFile(path, backup))
  })

  const handleImportList = (_listInfo: LX.List.MyListInfo, index: number) => run('import', async() => {
    const result = await showSelectDialog({
      title: t('lists__import_part_desc'),
      properties: ['openFile'],
      filters: [
        { name: 'Play List Part', extensions: ['json', 'lxmc'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    })
    if (result.canceled || !result.filePaths[0]) return
    const lists = (await read(result.filePaths[0], 'part'))?.lists
    if (!lists) return
    const incoming = lists[0]
    const target = [defaultList, loveList, ...userLists].find(l => l.id === incoming.id)
    let expectedName = target?.name ?? null
    if (target) {
      const replace = await dialog.confirm({
        message: t('lists__import_part_confirm', { importName: incoming.name, localName: target.name }),
        cancelButtonText: t('lists__import_part_button_cancel'),
        confirmButtonText: t('lists__import_part_button_confirm'),
      })
      if (!replace) {
        incoming.id += `__${crypto.randomUUID()}`
        expectedName = null
      }
    }
    await restoreLists({ lists, part: { position: index, expectedName } })
  })

  return { handleExportList, handleImportList }
}
