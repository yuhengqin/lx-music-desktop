<template>
  <material-search-input
    ref="materialRef"
    :model-value="displayText" :placeholder="$t('search__placeholder')" :active="inSearch"
    :groups="groups" :open="open" :clear-history-visible="clearHistoryVisible"
    @update:model-value="edit" @focus="handleFocus" @blur="handleBlur"
    @open="handleOpen" @dismiss="handleDismiss" @submit="submitText" @select="select" @remove="remove"
    @clear="handleClear" @clear-history="handleClearHistory"
  />
</template>

<script setup>
import music from '@renderer/utils/musicSdk'
import { computed, nextTick, ref, watch } from '@common/utils/vueTools'
import { useRouter, useRoute } from '@common/utils/vueRouter'
import { isNavigationFailure, NavigationFailureType } from 'vue-router'
import { DEFAULT_SETTING } from '@common/constants'
import { appSetting } from '@renderer/store/setting'
import { historyList, lastSearchQuery, lastSearchText } from '@renderer/store/search/state'
import { getHistoryList, removeHistoryWord, clearHistoryList } from '@renderer/store/search/action'
import { getList } from '@renderer/store/hotSearch'
import { sourceNames } from '@renderer/store'
import { getSearchSetting } from '@renderer/utils/data'
import { useI18n } from '@renderer/plugins/i18n'
import { buildSearchCandidateGroups, readSearchQuerySummary } from '@renderer/utils/searchCandidates'
import { submitSearchQuery } from '@renderer/utils/searchNavigation'

const t = useI18n()
const route = useRoute()
const router = useRouter()
const materialRef = ref(null)

const inSearch = computed(() => route.name == 'Search')
const committedText = computed(() => typeof route.query.text === 'string' ? route.query.text : '')

// 草稿只在本次运行、当前页有效；提交、历史遍历与页面导航会重新确定它。
const focused = ref(false)
const open = ref(false)
const editing = ref(false)
const draft = ref('')
const retainedText = ref('')
const tips = ref([])
const hot = ref([])

const showHistory = computed(() => !!appSetting['search.isShowHistorySearch'])
const showHot = computed(() => !!appSetting['search.isShowHotSearch'])

const displayText = computed(() => {
  if (focused.value) return draft.value
  if (inSearch.value) return committedText.value
  return ''
})

const queryText = r => r && typeof r.query?.text === 'string' ? r.query.text : ''

watch(router.currentRoute, (to, from) => {
  const toSearch = to.name == 'Search'
  const fromSearch = from?.name == 'Search'
  const toText = queryText(to)

  if (toSearch) {
    if (fromSearch && toText == queryText(from)) {
      // 同一搜索条目的来源、类型、页码变化保留草稿与编辑状态。
      open.value = false
      return
    }
    draft.value = toText
    editing.value = false
    open.value = false
    return
  }

  if (fromSearch) {
    retainedText.value = appSetting['odc.isAutoClearSearchInput'] ? '' : queryText(from)
  }
  editing.value = false
  draft.value = retainedText.value
  open.value = false
}, { immediate: true })

const suggestionText = computed(() => {
  if (!open.value) return ''
  const value = inSearch.value && !editing.value ? committedText.value : draft.value
  if (inSearch.value) return value.trim()
  return editing.value ? value.trim() : ''
})

let tipRequest = 0
watch(suggestionText, (text, _, onCleanup) => {
  const request = ++tipRequest
  tips.value = []
  if (!text) return
  let cancelled = false
  let provider
  const timer = window.setTimeout(async() => {
    try {
      const { temp_source } = await getSearchSetting()
      if (cancelled) return
      provider = music[temp_source]?.tipSearch
      if (!provider?.search) return
      const list = await provider.search(text)
      if (cancelled || request !== tipRequest) return
      if (!open.value || suggestionText.value !== text) return
      tips.value = list
    } catch (error) {
      // 联想不可用时仍允许直接提交关键词。
      if (!cancelled) console.warn('搜索建议加载失败', error)
    }
  }, 50)
  onCleanup(() => {
    cancelled = true
    clearTimeout(timer)
    provider?.cancelTipSearch?.()
  })
}, { immediate: true })

let hotRequest = 0
watch(
  () => [open.value, suggestionText.value === '', inSearch.value, String(route.query.source ?? ''), showHistory.value, showHot.value],
  () => {
    if (!open.value || suggestionText.value) return
    if (!appSetting['common.isAgreePact']) return
    if (showHistory.value) {
      void getHistoryList().catch(error => { console.warn('搜索历史加载失败', error) })
    }
    if (showHot.value) {
      const target = inSearch.value ? String(route.query.source ?? DEFAULT_SETTING.search.source) : 'all'
      const request = ++hotRequest
      void getList(target).then(list => {
        if (request !== hotRequest || !open.value) return
        hot.value = list
      }).catch(error => {
        if (request !== hotRequest) return
        hot.value = []
        console.warn('热门搜索加载失败', error)
      })
    }
  },
  { immediate: true },
)

const previousMeta = computed(() => {
  const summary = readSearchQuerySummary(lastSearchQuery.value)
  const sourceName = summary.source ? (sourceNames.value[summary.source] ?? summary.source) : ''
  const typeName = t(summary.type == 'songlist' ? 'search__type_songlist' : 'search__type_music')
  return [sourceName, typeName, t('search__page', { page: summary.page })].filter(Boolean).join(' · ')
})

const groups = computed(() => {
  const raw = buildSearchCandidateGroups({
    inSearch: inSearch.value,
    suggestions: suggestionText.value ? tips.value : null,
    previousText: lastSearchText.value,
    history: historyList,
    hot: hot.value,
    showHistory: showHistory.value,
    showHot: showHot.value,
  })
  const labels = {
    previous: t('search__previous'),
    history: t('history_search'),
    hot: t('search__hot_search'),
    tips: t('search__suggestions'),
  }
  return raw.map(group => ({
    key: group.key,
    label: labels[group.key],
    items: group.items.map(item => item.kind == 'previous' ? { ...item, meta: previousMeta.value } : item),
  }))
})

const clearHistoryVisible = computed(() => open.value && !suggestionText.value && showHistory.value && historyList.length > 0)

const edit = text => {
  draft.value = text
  editing.value = true
  open.value = true
}
const handleFocus = () => {
  focused.value = true
  if (inSearch.value) {
    if (!editing.value) draft.value = committedText.value
  } else if (!editing.value) {
    draft.value = retainedText.value
    if (retainedText.value) void nextTick(() => materialRef.value?.selectText())
  }
  open.value = true
}
const handleBlur = () => {
  focused.value = false
  open.value = false
}
const handleOpen = () => { open.value = true }
const handleDismiss = () => { open.value = false }

const finishSubmit = text => {
  draft.value = text
  editing.value = false
  open.value = false
}

const submitText = async rawText => {
  const text = String(rawText ?? '').trim()
  if (!text) {
    open.value = true
    materialRef.value?.focusInput()
    return false
  }
  let query
  if (inSearch.value) {
    query = {
      text,
      source: typeof route.query.source === 'string' ? route.query.source : DEFAULT_SETTING.search.source,
      type: route.query.type == 'songlist' ? 'songlist' : 'music',
      page: '1',
    }
  } else {
    query = { text }
  }
  const ok = await submitSearchQuery(router, query, { replace: inSearch.value })
  if (!ok) return false
  finishSubmit(text)
  return true
}

const select = async item => {
  if (item.kind == 'previous') {
    const query = { ...lastSearchQuery.value }
    if (typeof query.text !== 'string' || !query.text.trim()) return
    const ok = await submitSearchQuery(router, query, { replace: inSearch.value })
    if (!ok) return
    finishSubmit(query.text)
    return
  }
  await submitText(item.text)
}
const remove = item => {
  if (item.kind != 'history' || item.historyIndex == null) return
  removeHistoryWord(item.historyIndex)
}
const handleClearHistory = () => {
  clearHistoryList()
  void nextTick(() => materialRef.value?.focusInput())
}
const handleClear = async() => {
  draft.value = ''
  editing.value = true
  open.value = true
  if (!inSearch.value) return
  const query = { ...route.query, page: '1' }
  delete query.text
  const result = await router.replace({ path: route.path, query })
  if (isNavigationFailure(result) && !isNavigationFailure(result, NavigationFailureType.duplicated)) return
  await nextTick()
  if (route.name != 'Search' || committedText.value) return
  draft.value = ''
  editing.value = true
  open.value = true
}
</script>
