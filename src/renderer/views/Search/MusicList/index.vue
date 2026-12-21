<template>
  <div :class="$style.container">
    <material-online-list
      ref="listRef"
      :page="listInfo.page"
      :limit="listInfo.limit"
      :total="listInfo.total"
      :list="results.list"
      :source-groups="results.sourceGroups"
      :no-item="listInfo.noItemLabel"
      :source-tag="sourceId == 'all'"
      check-api-source
      @select-source="selectSource"
      @toggle-page="handleTogglePage"
      @play-list="handlePlayList"
    />
  </div>
</template>

<script setup lang="ts">
import { watch } from '@common/utils/vueTools'
import { useRouter, useRoute } from '@common/utils/vueRouter'
import useList, { type SearchSource } from './useList'
import { useRefreshHandler } from '@renderer/utils/refreshView'

interface Props {
  sourceId: SearchSource
  page: number
  text: string
}

const props = defineProps<Props>()
const router = useRouter()
const route = useRoute()

const {
  listRef,
  listInfo,
  results,
  loading,
  refreshing,
  selectSource,
  search,
  refresh,
  handlePlayList,
} = useList()

useRefreshHandler({
  can: () => !!props.text,
  busy: () => loading.value || refreshing.value,
  run: async() => { await refresh(props.text, props.sourceId, props.page) },
})

watch(() => [props.text, props.sourceId, props.page], () => {
  search(props.text, props.sourceId, props.page).catch(error => { console.warn('搜索列表加载失败', error) })
}, {
  immediate: true,
})

const handleTogglePage = (page: number) => {
  void router.replace({
    path: route.path,
    query: {
      ...route.query,
      page,
    },
  })
}


</script>


<style lang="less" module>
.container {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
}

.list {
  overflow: hidden;
  height: 100%;
  flex: auto;
}

</style>
