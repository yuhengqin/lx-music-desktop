import { nextTick, onBeforeUnmount, ref } from '@common/utils/vueTools'
import type { SearchListInfo } from '@renderer/store/search/songlist'
import { searchWithOutcome, listInfos } from '@renderer/store/search/songlist'
import { searchRefreshNotice } from '@renderer/store/search/state'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'

export type SearchSource = LX.OnlineSource | 'all'

const useSearchReturn = createSearchReturn<number>()

export default () => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getScrollTop() ?? 0)
  let loadId = 0
  let controller: AbortController | undefined
  const beginRequest = () => {
    controller?.abort()
    controller = new AbortController()
    return controller.signal
  }
  const loading = ref(false)
  const refreshing = ref(false)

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

  const restoreScroll = async(current: number, restore: number | undefined) => {
    await nextTick()
    if (current !== loadId) return false
    if (restore != null) listRef.value?.scrollTo(restore)
    else listRef.value?.scrollTo(0)
    return true
  }

  const search = async(text: string, source: SearchSource, page: number) => {
    const current = ++loadId
    const signal = beginRequest()
    listInfo.value = listInfos[source] as SearchListInfo
    searchRefreshNotice.value = null
    refreshing.value = false
    if (!text.length) {
      loading.value = false
      await searchWithOutcome('', page, source)
      return true
    }
    const restore = pendingScroll
    pendingScroll = undefined
    loading.value = true
    let scroll: Promise<boolean> | undefined
    const onProgress = () => {
      if (current !== loadId || scroll) return
      loading.value = false
      scroll = restoreScroll(current, restore)
    }
    const outcome = await searchWithOutcome(text, page, source, { signal, onProgress })
    if (current !== loadId) return false
    loading.value = false
    if (outcome.status === 'stale') return false
    if (outcome.status === 'partial') searchRefreshNotice.value = 'load-partial'
    return scroll ?? restoreScroll(current, restore)
  }

  const refresh = async(text: string, source: SearchSource, page: number) => {
    if (!text.length || loading.value || refreshing.value) return
    const current = ++loadId
    const signal = beginRequest()
    refreshing.value = true
    searchRefreshNotice.value = null
    const top = listRef.value?.getScrollTop() ?? 0
    let scroll: Promise<boolean> | undefined
    const onProgress = () => {
      if (current === loadId) scroll ??= restoreScroll(current, top)
    }
    const outcome = await searchWithOutcome(text, page, source, { force: true, signal, onProgress })
    if (current !== loadId) return
    refreshing.value = false
    if (outcome.status === 'stale') return
    if (outcome.status === 'failed') searchRefreshNotice.value = 'refresh-failed'
    else if (outcome.status === 'partial') searchRefreshNotice.value = 'refresh-partial'
    await (scroll ?? restoreScroll(current, top))
  }

  onBeforeUnmount(() => {
    loadId++
    controller?.abort()
    loading.value = false
    refreshing.value = false
  })

  return {
    listRef,
    listInfo,
    loading,
    refreshing,
    search,
    refresh,
  }
}
