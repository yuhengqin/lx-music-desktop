<template>
  <material-search-input
    :model-value="displayText" :placeholder="$t('search__placeholder')" :active="inSearch"
    :list="options" @update:model-value="edit" @focus="focus" @blur="blur"
    @open="open = true" @dismiss="open = false" @submit="submit()" @select="select" @remove="remove"
  />
</template>

<script setup>
import music from '@renderer/utils/musicSdk'
import { computed, nextTick, ref, watch } from '@common/utils/vueTools'
import { useRouter, useRoute } from '@common/utils/vueRouter'
import { appSetting } from '@renderer/store/setting'
import { historyList, lastSearchQuery, lastSearchText } from '@renderer/store/search/state'
import { getHistoryList, removeHistoryWord } from '@renderer/store/search/action'
import { getList } from '@renderer/store/hotSearch'
import { getSearchSetting } from '@renderer/utils/data'
import { useI18n } from '@renderer/plugins/i18n'

const t = useI18n()
const route = useRoute()
const router = useRouter()
const inSearch = computed(() => route.name == 'Search')
const draft = ref('')
const focused = ref(false)
const open = ref(false)
const editing = ref(false)
const tips = ref([])
const hot = ref([])

// 离开结果页后不让关键词看起来像当前列表的筛选条件。保留的输入只在重新聚焦时选中。
const displayText = computed(() => inSearch.value || focused.value || editing.value ? draft.value : '')
const showShortcuts = computed(() => open.value && !inSearch.value && (!editing.value || !draft.value))

watch(router.currentRoute, (to, from) => {
  open.value = false
  if (to.name == 'Search') {
    draft.value = typeof to.query.text === 'string' ? to.query.text : ''
    editing.value = false
  } else if (from?.name == 'Search') {
    editing.value = false
    if (appSetting['odc.isAutoClearSearchInput']) draft.value = ''
  }
}, { immediate: true })

const focus = input => {
  focused.value = true
  open.value = true
  if (!inSearch.value && !editing.value) void nextTick(() => input.select())
}
const blur = () => {
  focused.value = false
  open.value = false
}
const edit = text => {
  draft.value = text
  editing.value = true
  open.value = true
}

watch(showShortcuts, visible => {
  if (!visible || !appSetting['common.isAgreePact']) return
  if (appSetting['search.isShowHistorySearch']) void getHistoryList()
  if (appSetting['search.isShowHotSearch']) void getList('all').then(list => { hot.value = list })
})

watch(() => open.value && !showShortcuts.value ? draft.value.trim() : '', (text, _, onCleanup) => {
  tips.value = []
  if (!text) return
  let cancelled = false
  let provider
  const timer = setTimeout(async() => {
    const { temp_source } = await getSearchSetting()
    if (cancelled) return
    provider = music[temp_source].tipSearch
    try {
      const list = await provider.search(text)
      if (!cancelled) tips.value = list
    } catch (error) {
      // 联想不可用时仍可直接提交关键词。
      if (!cancelled) console.warn('搜索建议加载失败', error)
    }
  }, 50)
  onCleanup(() => {
    cancelled = true
    clearTimeout(timer)
    provider?.cancelTipSearch()
  })
})

const options = computed(() => {
  if (!open.value) return []
  if (!showShortcuts.value) return tips.value.map(text => ({ text }))
  const list = []
  if (lastSearchText.value) list.push({ kind: 'previous', label: t('search__previous'), text: lastSearchText.value })
  if (appSetting['search.isShowHistorySearch']) {
    for (const [index, text] of historyList.entries()) {
      if (text != lastSearchText.value) list.push({ kind: 'history', label: t('history_search'), text, index })
    }
  }
  if (appSetting['search.isShowHotSearch']) {
    for (const text of hot.value) list.push({ kind: 'hot', label: t('search__hot_search'), text })
  }
  return list
})

const submit = (query = { text: draft.value.trim() }) => {
  open.value = false
  if (!query.text && !inSearch.value) return
  draft.value = query.text
  editing.value = false
  if (inSearch.value && query.source == null) {
    // 换词沿用当前来源与类型，从第 1 页重新查询；「上次搜索」保留自己的完整条件。
    query = { ...query, source: route.query.source, type: route.query.type, page: '1' }
  }
  const target = { path: '/search', query }
  if (inSearch.value) void router.replace(target)
  else void router.push(target)
}
const select = item => {
  submit(item.kind == 'previous' ? lastSearchQuery.value : { text: item.text })
}
const remove = item => {
  if (item.kind == 'history') removeHistoryWord(item.index)
}
</script>
