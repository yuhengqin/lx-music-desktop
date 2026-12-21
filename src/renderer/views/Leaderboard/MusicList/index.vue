<template>
  <div :class="$style.container">
    <refresh-notice v-if="notice" :notice="notice" :class="$style.notice" @retry="handleRetry" />
    <div :class="$style.listWrap">
      <material-online-list
        ref="listRef"
        :page="listDetailInfo.page"
        :limit="listDetailInfo.limit"
        :total="listDetailInfo.total"
        :list="listDetailInfo.list"
        :no-item="listDetailInfo.noItemLabel"
        @show-menu="hideListsMenu"
        @play-list="handlePlayList"
        @toggle-page="togglePage"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from '@common/utils/vueTools'
import useList from './useList'
import { useRefreshHandler, runRefresh } from '@renderer/utils/refreshView'
import { boardListLoading } from '@renderer/store/leaderboard/state'
import { useI18n } from '@renderer/plugins/i18n'
import RefreshNotice from '@renderer/components/common/RefreshNotice.vue'
import { useRoute, useRouter } from '@common/utils/vueRouter'


const props = defineProps<{
  source: LX.OnlineSource
  boardId?: string
  page: number
}>()

const emit = defineEmits(['show-menu'])
const route = useRoute()
const router = useRouter()

const t = useI18n()
const {
  listRef,
  listDetailInfo,
  loading,
  refreshing,
  feedback,
  getList,
  refresh,
  handlePlayList,
} = useList()

const notice = computed(() => feedback.value
  ? { text: t(feedback.value.textKey), kind: feedback.value.kind, retry: feedback.value.retry }
  : null)
const handleRetry = () => { runRefresh().catch(error => { console.warn('刷新失败', error) }) }

useRefreshHandler({
  can: () => !!props.source && !!props.boardId,
  busy: () => loading.value || refreshing.value || boardListLoading.value,
  run: async() => { await refresh(props.source, props.boardId ?? '', props.page) },
})

watch(() => [props.source, props.boardId, props.page], ([source, boardId, page]) => {
  if (!source || !boardId) {
    feedback.value = null
    return
  }
  getList(boardId as string, page as number).catch(error => { console.warn('排行榜加载失败', error) })
}, {
  immediate: true,
})


const hideListsMenu = () => {
  emit('show-menu')
}

const togglePage = (page: number) => {
  void router.replace({
    path: route.path,
    query: {
      ...route.query,
      page,
    },
  })
}

const hideMenu = () => {
  listRef.value.handleMenuClick()
}

defineExpose({ hideMenu })


</script>


<style lang="less" module>
.container {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: flex;
  flex-flow: column nowrap;
}
.listWrap {
  position: relative;
  flex: auto;
  min-height: 0;
}
.notice {
  flex: none;
  margin: 0 15px 6px;
}

.list {
  overflow: hidden;
  height: 100%;
  flex: auto;
}

</style>
