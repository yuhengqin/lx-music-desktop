import { computed, nextTick, onBeforeUnmount, ref, shallowReactive, shallowRef, watch } from '@common/utils/vueTools'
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
  let controller: AbortController | undefined
  const beginRequest = () => {
    controller?.abort()
    controller = new AbortController()
    return controller.signal
  }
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

  const choices = shallowReactive(new Map<string, SourceGroup['choices'][number]>())
  const expandedIndex = ref(-1)
  const rows = shallowRef(listInfo.value.list)
  watch(() => listInfo.value.queryToken, () => {
    choices.clear()
    expandedIndex.value = -1
    listRef.value?.removeAllSelect()
    listRef.value?.handleMenuClick()
  }, { flush: 'sync' })
  watch(() => listInfo.value.list, list => {
    if (!choices.size && expandedIndex.value < 0) {
      rows.value = list
      return
    }
    // 已操作时保留原行序，新行追加。用成员 ID 找回换了代表歌曲的分组。
    const byMember = new Map<string, LX.Music.MusicInfo>()
    for (const song of list) {
      for (const member of listInfo.value.groups?.get(song.id) ?? [song]) byMember.set(member.id, song)
    }
    const remaining = new Set(list)
    const ordered: LX.Music.MusicInfo[] = []
    const expanded = rows.value[expandedIndex.value]
    const representative = (song: LX.Music.MusicInfo) => byMember.get(choices.get(song.id)?.song.id ?? song.id)
    const target = expanded && representative(expanded)
    const selected = [...choices]
    for (const song of rows.value) {
      const current = representative(song)
      if (current && remaining.delete(current)) ordered.push(current)
    }
    rows.value = ordered.concat([...remaining])
    expandedIndex.value = target ? rows.value.indexOf(target) : -1
    for (const [id, option] of selected) {
      const current = byMember.get(option.song.id)
      if (current?.id !== id) choices.delete(id)
      if (current) choices.set(current.id, option)
    }
  }, { flush: 'sync' })
  const selectSource = (id: string, choice: string) => {
    const option = results.value.sourceGroups.get(id)?.choices.find(item => item.key === choice)
    if (option) choices.set(id, option)
    else choices.delete(id)
  }
  const results = computed(() => {
    const { groups } = listInfo.value
    const sourceGroups = new Map<string, SourceGroup>()
    const display = rows.value.map(song => {
      if (song.source === 'local') return song
      const members = groups?.get(song.id) ?? [song]
      const choice = choices.get(song.id)
      const resolve = (key?: string) => resolveGroup(members, qualityList.value, appSetting['player.playQuality'], key)
      let group = resolve(choice?.key)
      if (choice && !group.choice) {
        // 同平台新增发行后，选项键会附带歌曲 ID。
        const option = group.choices.find(item => item.song.id === choice.song.id && item.quality === choice.quality)
        if (option) group = resolve(option.key)
      }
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
    const signal = beginRequest()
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
    const top = listRef.value?.getRowPosition() ?? 0
    let scroll: Promise<boolean> | undefined
    const onProgress = () => {
      if (current === loadId) scroll ??= restoreScroll(current, top)
    }
    const outcome = await searchWithOutcome(text, page, source, { force: true, signal, onProgress })
    if (current !== loadId) return
    refreshing.value = false
    if (outcome.status === 'stale') return
    if (outcome.status === 'failed') {
      searchRefreshNotice.value = 'refresh-failed'
      return
    }
    if (outcome.status === 'partial') searchRefreshNotice.value = 'refresh-partial'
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
    results,
    loading,
    refreshing,
    selectSource,
    search,
    refresh,
    expandedIndex,
  }
}
