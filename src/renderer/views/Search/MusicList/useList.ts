import { computed, nextTick, onBeforeUnmount, ref, shallowReactive, watch } from '@common/utils/vueTools'
import { searchWithOutcome, listInfos, type ListInfo } from '@renderer/store/search/music'
import { searchRefreshNotice } from '@renderer/store/search/state'
import { qualityList } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { resolveGroup, type SourceGroup } from '@renderer/store/search/music/groups'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'

export type SearchSource = LX.OnlineSource | 'all'

const useSearchReturn = createSearchReturn<number>()

export default () => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getRowPosition() ?? 0)
  let loadId = 0
  const loading = ref(false)
  const refreshing = ref(false)

  const listInfo = ref<ListInfo>({
    page: 1,
    maxPage: 0,
    limit: 30,
    total: 0,
    list: [],
    key: null,
    noItemLabel: '',
  })

  const choices = shallowReactive(new Map<string, string>())
  const expandedIndex = ref(-1)
  watch(() => listInfo.value.list, () => {
    choices.clear()
    expandedIndex.value = -1
    listRef.value?.removeAllSelect()
    if (listRef.value?.isShowItemMenu) listRef.value.handleMenuClick()
  }, { flush: 'sync' })
  const selectSource = (id: string, choice: string) => {
    if (choice) choices.set(id, choice)
    else choices.delete(id)
  }
  const results = computed(() => {
    const { list, groups } = listInfo.value
    const sourceGroups = new Map<string, SourceGroup>()
    const display = list.map(song => {
      if (song.source === 'local') return song
      const members = groups?.get(song.id) ?? [song]
      const group = resolveGroup(members, qualityList.value, appSetting['player.playQuality'], choices.get(song.id))
      // 手选切换发行后，旧、新歌曲 ID 仍然指向同一个结果。
      for (const member of members) sourceGroups.set(member.id, group)
      return group.selected.song
    })
    return { list: display, sourceGroups }
  })

  const restoreScroll = async(current: number, restore: number | undefined) => {
    await nextTick()
    if (current !== loadId) return false
    if (restore != null) listRef.value?.scrollToRowPosition(restore)
    else listRef.value?.scrollToTop()
    return true
  }

  const search = async(text: string, source: SearchSource, page: number) => {
    const current = ++loadId
    listInfo.value = listInfos[source] as ListInfo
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
    const outcome = await searchWithOutcome(text, page, source)
    if (current !== loadId) return false
    loading.value = false
    if (outcome.status === 'stale') return false
    if (outcome.status === 'partial') searchRefreshNotice.value = 'load-partial'
    return restoreScroll(current, restore)
  }

  const refresh = async(text: string, source: SearchSource, page: number) => {
    if (!text.length || loading.value || refreshing.value) return
    const current = ++loadId
    refreshing.value = true
    searchRefreshNotice.value = null
    const top = listRef.value?.getRowPosition() ?? 0
    const outcome = await searchWithOutcome(text, page, source, { force: true })
    if (current !== loadId) return
    refreshing.value = false
    if (outcome.status === 'stale') return
    if (outcome.status === 'failed') {
      searchRefreshNotice.value = 'refresh-failed'
      return
    }
    if (outcome.status === 'partial') searchRefreshNotice.value = 'refresh-partial'
    await nextTick()
    if (current !== loadId) return
    // 内容缩短时由滚动容器自动限制到新的有效范围。
    listRef.value?.scrollToRowPosition(top)
  }

  onBeforeUnmount(() => {
    loadId++
    loading.value = false
    refreshing.value = false
  })

  return {
    listRef,
    listInfo,
    results,
    loading,
    refreshing,
    selectSource,
    search,
    refresh,
    expandedIndex,
  }
}
