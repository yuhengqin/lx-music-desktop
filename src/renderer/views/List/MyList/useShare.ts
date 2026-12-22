import { toRaw } from '@common/utils/vueTools'
import { openSaveDir, showSelectDialog } from '@renderer/utils/ipc'
import { useI18n } from '@renderer/plugins/i18n'
import { filterFileName, toNewMusicInfo, fixNewMusicInfoQuality, filterMusicList } from '@renderer/utils'
import { getSourceListData, updateUserList, addListMusics, overwriteListMusics, createUserList } from '@renderer/store/list/action'
import { restoreSourceListState } from '@common/utils/listSync'
import { defaultList, loveList, userLists } from '@renderer/store/list/state'
import useImportTip from '@renderer/utils/compositions/useImportTip'
import { dialog } from '@renderer/plugins/Dialog'


export default () => {
  const t = useI18n()
  const showImportTip = useImportTip()

  const handleExportList = (listInfo: LX.List.MyListInfo) => {
    if (!listInfo) return
    void openSaveDir({
      title: t('lists__export_part_desc'),
      defaultPath: `lx_list_part_${filterFileName(listInfo.name)}.lxmc`,
    }).then(async result => {
      if (result.canceled || !result.filePath) return
      const { musicInfos, sourceSyncState } = await getSourceListData(listInfo.id)
      void window.lx.worker.main.saveLxConfigFile(result.filePath, {
        type: 'playListPart_v2',
        data: { ...toRaw(listInfo), list: musicInfos, sourceSyncState },
      })
    })
  }
  const handleImportList = (listInfo: LX.List.MyListInfo, index: number) => {
    void showSelectDialog({
      title: t('lists__import_part_desc'),
      properties: ['openFile'],
      filters: [
        { name: 'Play List Part', extensions: ['json', 'lxmc'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    }).then(async result => {
      if (result.canceled) return
      const filePath = result.filePaths[0]
      if (!filePath) return
      let configData: any
      try {
        configData = await window.lx.worker.main.readLxConfigFile(filePath)
      } catch (error) {
        return
      }

      let listData: LX.ConfigFile.MyListInfoPart['data']
      switch (configData.type) {
        case 'playListPart':
          listData = configData.data
          listData.list = filterMusicList(listData.list.map(m => toNewMusicInfo(m)))
          break
        case 'playListPart_v2':
          listData = configData.data
          listData.list = filterMusicList(listData.list).map(m => fixNewMusicInfoQuality(m))
          break
        default:
          showImportTip(configData.type)
          return
      }

      const { source, sourceListId, sourceSyncState } = listData as LX.List.UserListInfoFull
      const sourceState = listData.id !== defaultList.id && listData.id !== loveList.id
        ? restoreSourceListState(source, sourceListId, listData.list.map(music => music.id), sourceSyncState, crypto.randomUUID())
        : null
      const targetList = [defaultList, loveList, ...userLists].find(l => l.id == listData.id)
      if (targetList) {
        const confirm = await dialog.confirm({
          message: t('lists__import_part_confirm', { importName: listData.name, localName: targetList.name }),
          cancelButtonText: t('lists__import_part_button_cancel'),
          confirmButtonText: t('lists__import_part_button_confirm'),
        })
        if (confirm) {
          listData.name = targetList.name
          switch (listData.id) {
            case defaultList.id:
            case loveList.id:
              break
            default:
              await updateUserList([
                {
                  name: listData.name,
                  id: listData.id,
                  source,
                  sourceListId,
                  locationUpdateTime: (targetList as LX.List.UserListInfo).locationUpdateTime,
                },
              ])
              break
          }
          await overwriteListMusics({
            listId: listData.id,
            musicInfos: listData.list.map(m => fixNewMusicInfoQuality(m)),
            sourceSyncState: sourceState,
          })
          return
        }
        listData.id += `__${Date.now()}`
      }
      await createUserList({
        position: index,
        name: listData.name,
        id: listData.id,
        source,
        sourceListId,
      })
      const musicInfos = listData.list.map(m => fixNewMusicInfoQuality(m))
      if (source && sourceListId) await overwriteListMusics({ listId: listData.id, musicInfos, sourceSyncState: sourceState })
      else await addListMusics(listData.id, musicInfos)
    })
  }

  return {
    handleExportList,
    handleImportList,
  }
}
