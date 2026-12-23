import { reactive } from '@common/utils/vueTools'
import { dialog } from '@renderer/plugins/Dialog'
import { createUserList, getUserLists } from './action'
import { userLists } from './state'
import syncSourceList, { isCollectionIncomplete, promptSyncSourceList } from './syncSourceList'

const collectingLists = reactive(new Set<string>())

const getSourceKey = (source: LX.OnlineSource, sourceListId: string) => `${source}__${sourceListId}`

export const isCollectingSourceList = (source: LX.OnlineSource, sourceListId: string) => {
  return collectingLists.has(getSourceKey(source, sourceListId))
}

const findSourceList = (source: LX.OnlineSource, sourceListId: string) => {
  return userLists.find(list => list.source === source && list.sourceListId === sourceListId)
}

export const findCollectedSourceList = (source: LX.OnlineSource, sourceListId: string) => {
  const list = findSourceList(source, sourceListId)
  if (list && !isCollectionIncomplete(list)) return list
}

// 仅首次收藏且歌曲已成功写入时返回新列表，更新、取消和过期请求不触发收藏提示。
export const collectSourceList = async({ id, name, source, sourceListId }: {
  id: string
  name?: string
  source: LX.OnlineSource
  sourceListId: string
}, loadList: () => Promise<LX.Music.MusicInfoOnline[]>) => {
  const key = getSourceKey(source, sourceListId)
  if (collectingLists.has(key)) return
  collectingLists.add(key)

  try {
    const existing = findCollectedSourceList(source, sourceListId)
    if (existing) {
      await promptSyncSourceList(existing)
      return
    }

    const list = await loadList()
    // 加载歌曲期间，其他同步操作可能已收藏了同一歌单。
    const current = findSourceList(source, sourceListId)
    if (current) {
      if (isCollectionIncomplete(current)) return await syncSourceList(current, list)
      await promptSyncSourceList(current)
      return
    }

    await createUserList({ id, name, source, sourceListId })
    const isCreatedList = (item: LX.List.UserListInfo) => item.id === id && item.source === source && item.sourceListId === sourceListId
    const createdList = userLists.find(isCreatedList) ?? (await getUserLists()).find(isCreatedList)
    if (createdList) return await syncSourceList(createdList, list)
  } catch (error) {
    console.warn('收藏来源列表失败', error)
    await dialog(window.i18n.t('list__collect_failed'))
  } finally {
    collectingLists.delete(key)
  }
}
