import { reactive } from '@common/utils/vueTools'
import { dialog } from '@renderer/plugins/Dialog'
import { createUserList, getUserLists } from './action'
import { userLists } from './state'
import syncSourceList, { promptSyncSourceList } from './syncSourceList'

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
  try {
    let existingList = findExistingList()
    if (!existingList) {
      const list = await loadList()
      // 加载歌曲期间，其他同步操作可能已收藏了同一歌单。
      existingList = findExistingList()
      if (!existingList) {
        await createUserList({ id, name, source, sourceListId })
        const isCreatedList = (item: LX.List.UserListInfo) => item.id === id && item.source === source && item.sourceListId === sourceListId
        const createdList = userLists.find(isCreatedList) ?? (await getUserLists()).find(isCreatedList)
        if (createdList) await syncSourceList(createdList, list)
        return
      }
    }

    await promptSyncSourceList(existingList, true)
  } catch (error) {
    console.warn('收藏来源列表失败', error)
    await dialog(window.i18n.t('list__collect_failed'))
  } finally {
    collectingLists.delete(key)
  }
}
