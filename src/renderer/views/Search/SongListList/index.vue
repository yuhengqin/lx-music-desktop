<template>
  <div :class="$style.container">
    <SongList ref="listRef" :list-info="listInfo" :visible-source="sourceId == 'all'" @toggle-page="togglePage" />
  </div>
</template>

<script setup lang="ts">
import { watch } from '@common/utils/vueTools'
import { useRouter, useRoute } from '@common/utils/vueRouter'
import useList, { type SearchSource } from './useList'
import { useRefreshHandler } from '@renderer/utils/refreshView'
import SongList from '@renderer/views/songList/List/components/SongList.vue'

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
  loading,
  refreshing,
  search,
  refresh,
} = useList()

useRefreshHandler({
  can: () => !!props.text,
  busy: () => loading.value || refreshing.value,
  run: async() => { await refresh(props.text, props.sourceId, props.page) },
})

watch(() => [props.text, props.sourceId, props.page], () => {
  search(props.text, props.sourceId, props.page).catch(error => { console.warn('歌单搜索加载失败', error) })
}, {
  immediate: true,
})

const togglePage = (page: number) => {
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
  padding-top: 5px;
}

// .list {
//   overflow: hidden;
//   height: 100%;
//   flex: auto;
// }

</style>
