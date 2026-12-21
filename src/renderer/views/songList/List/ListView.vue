<template>
  <div :class="$style.container">
    <refresh-notice v-if="notice" :notice="notice" :class="$style.notice" @retry="handleRetry" />
    <div :class="$style.list">
      <SongList ref="list_ref" :list-info="listInfo" @toggle-page="togglePage" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, watch, ref, nextTick } from '@common/utils/vueTools'
import { listInfo } from '@renderer/store/songList/state'
import { getAndSetList } from '@renderer/store/songList/action'
import { useRouter, useRoute } from '@common/utils/vueRouter'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { useRefreshHandler, runRefresh } from '@renderer/utils/refreshView'
import { useI18n } from '@renderer/plugins/i18n'
import RefreshNotice from '@renderer/components/common/RefreshNotice.vue'
import SongList from './components/SongList.vue'

const useSearchReturn = createSearchReturn<number>('songlist-list')

const props = defineProps<{
  source: LX.OnlineSource
  tagId: string
  sortId?: string
  page: number
}>()


const t = useI18n()
const list_ref = ref<any>(null)
let pendingScroll = useSearchReturn(() => list_ref.value?.getScrollTop() ?? 0)
let loadId = 0
const loading = ref(false)
const refreshing = ref(false)
const feedback = ref<null | { kind: 'failed', retry: boolean }>(null)

const router = useRouter()
const route = useRoute()

const notice = computed(() => feedback.value
  ? { text: t('refresh__failed'), kind: feedback.value.kind, retry: feedback.value.retry }
  : null)

const getListData = async(source: LX.OnlineSource, tabId: string, sortId: string, page: number) => {
  const current = ++loadId
  const restore = pendingScroll
  pendingScroll = undefined
  feedback.value = null
  refreshing.value = false
  loading.value = true
  const status = await getAndSetList(source, tabId, sortId, page)
  if (current !== loadId) return false
  loading.value = false
  if (status !== 'success') return false
  await nextTick()
  if (current !== loadId) return false
  if (restore != null) list_ref.value?.scrollTo(restore)
  else list_ref.value?.scrollTo(0)
  return true
}

const refresh = async(source: LX.OnlineSource, tabId: string, sortId: string, page: number) => {
  if (!source || !sortId || loading.value || refreshing.value) return
  const current = ++loadId
  refreshing.value = true
  feedback.value = null
  const top = list_ref.value?.getScrollTop() ?? 0
  const status = await getAndSetList(source, tabId, sortId, page, true)
  if (current !== loadId) return
  refreshing.value = false
  if (status === 'failed') {
    feedback.value = { kind: 'failed', retry: true }
    return
  }
  if (status !== 'success') return
  await nextTick()
  if (current !== loadId) return
  list_ref.value?.scrollTo(top)
}

useRefreshHandler({
  can: () => !!(props.source && props.sortId),
  busy: () => loading.value || refreshing.value,
  run: async() => { await refresh(props.source, props.tagId, props.sortId ?? '', props.page) },
})
const handleRetry = () => { runRefresh().catch(error => { console.warn('刷新失败', error) }) }

const togglePage = (page: number) => {
  void router.replace({
    path: route.path,
    query: {
      ...route.query,
      page,
    },
  })
}

watch(() => [props.source, props.tagId, props.sortId, props.page], ([source, tagId, sortId, page]) => {
  if (!source || !sortId) return
  getListData(source as LX.OnlineSource, tagId as string, sortId as string, page as number).catch(error => { console.warn('歌单列表加载失败', error) })
}, {
  immediate: true,
})

onBeforeUnmount(() => {
  loadId++
  loading.value = false
  refreshing.value = false
})

</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  flex: auto;
  min-height: 0;
  display: flex;
  flex-flow: column nowrap;
  overflow: hidden;
}
.list {
  flex: auto;
  min-height: 0;
  position: relative;
}
.notice {
  flex: none;
  margin: 0 15px 6px;
}
</style>
