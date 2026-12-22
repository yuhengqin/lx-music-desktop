import { reactive } from '@common/utils/vueTools'
import { dialog } from '@renderer/plugins/Dialog'
import { createUserList } from './action'
import { userLists } from './state'
import syncSourceList from './syncSourceList'

const collectingLists = reactive(new Set<string>())

const getSourceKey = (source: LX.OnlineSource, sourceListId: string) => `${source}__${sourceListId}`

export const isCollectingSourceList = (source: LX.OnlineSource, sourceListId: string) => {
  return collectingLists.has(getSourceKey(source, sourceListId))
}

export const collectSourceList = async({ id, name, source, sourceListId }: {
  id: string
  name?: string
  source: LX.OnlineSource
  sourceListId: string
}, loadList: () => Promise<LX.Music.MusicInfoOnline[]>) => {
  const key = getSourceKey(source, sourceListId)
  if (collectingLists.has(key)) return
  collectingLists.add(key)

  const findExistingList = () => userLists.find(list => list.source === source && list.sourceListId === sourceListId)
  let errorMessage: 'list__collect_failed' | 'refresh__failed' = 'list__collect_failed'
  try {
    let existingList = findExistingList()
    if (!existingList) {
      const list = await loadList()
      // 加载歌曲期间，其他同步操作可能已收藏了同一歌单。
      existingList = findExistingList()
      if (!existingList) {
        await createUserList({ id, name, source, sourceListId, list })
        return
      }
    }

    const confirm = await dialog.confirm({
      message: window.i18n.t('duplicate_list_tip', { name: existingList.name }),
      cancelButtonText: window.i18n.t('lists__import_part_button_cancel'),
      confirmButtonText: window.i18n.t('confirm_button_text'),
    })
    if (confirm) {
      errorMessage = 'refresh__failed'
      await syncSourceList(existingList)
    }
  } catch (error) {
    console.warn('收藏来源列表失败', error)
    await dialog(window.i18n.t(errorMessage))
  } finally {
    collectingLists.delete(key)
  }
}
