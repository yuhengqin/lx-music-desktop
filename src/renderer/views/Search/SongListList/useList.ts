import { nextTick, ref } from '@common/utils/vueTools'
import type { SearchListInfo } from '@renderer/store/search/songlist'
import { search as searchSongList, listInfos, resetListInfo } from '@renderer/store/search/songlist'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'

export type SearchSource = LX.OnlineSource | 'all'

const useSearchReturn = createSearchReturn<number>()

export default () => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getScrollTop() ?? 0)
  let loadId = 0

  const listInfo = ref<SearchListInfo>({
    page: 1,
    limit: 30,
    total: 0,
    list: [],
    key: null,
    noItemLabel: '',
    tagId: '',
    sortId: '',
  })

  const search = async(text: string, source: SearchSource, page: number) => {
    const current = ++loadId
    listInfo.value = listInfos[source] as SearchListInfo
    if (!text.length) {
      resetListInfo(source)
      return true
    }
    const restore = pendingScroll
    pendingScroll = undefined
    try {
      await searchSongList(text, page, source)
    } catch (error) {
      console.log(error)
    }
    if (current !== loadId) return false
    await nextTick()
    if (current !== loadId) return false
    if (restore != null) listRef.value?.scrollTo(restore)
    else listRef.value?.scrollTo(0)
    return current === loadId
  }

  return {
    listRef,
    listInfo,
    search,
  }
}
