import { computed, reactive } from '@common/utils/vueTools'
import { dialog } from '@renderer/plugins/Dialog'
import { createUserList, getUserLists } from './action'
import { userLists } from './state'
import syncSourceList, { isCollectionIncomplete, promptSyncSourceList } from './syncSourceList'

const collectingLists = reactive(new Set<string>())

// 酷我浏览页的 digest-8 和搜索页的纯数字都指向普通歌单。专辑、榜单等保留各自的前缀。
const getSourceKey = (source: LX.OnlineSource, sourceListId: string) => {
  const id = source === 'kw' ? sourceListId.replace(/^digest-8__(?=\d+$)/, '') : sourceListId
  return `${source}__${id}`
}

export const isCollectingSourceList = (source: LX.OnlineSource, sourceListId: string) => {
  return collectingLists.has(getSourceKey(source, sourceListId))
}

// 卡片和榜单目录共用索引。旧版可能分别收藏过两种格式，优先更新原始 ID 完全匹配的那份。
const sourceLists = computed(() => {
  const index = new Map<string, LX.List.UserListInfo>()
  for (const list of userLists) {
    if (!list.source || !list.sourceListId) continue
    const key = `${list.source}__${list.sourceListId}`
    if (!index.has(key)) index.set(key, list)
  }
  return index
})

const findSourceList = (source: LX.OnlineSource, sourceListId: string) => {
  const exact = sourceLists.value.get(`${source}__${sourceListId}`)
  if (exact || source !== 'kw') return exact
  if (/^\d+$/.test(sourceListId)) return sourceLists.value.get(`kw__digest-8__${sourceListId}`)
  return sourceLists.value.get(getSourceKey(source, sourceListId))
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

    // 取消收藏后保留的本地歌单仍使用原 ID，再次收藏需要独立的列表。
    if (userLists.some(item => item.id === id)) id = `${id}_${crypto.randomUUID()}`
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
