<template>
  <div :class="$style.container">
    <div :class="$style.songListHeader">
      <SongListCover :key="source + ':' + id" :src="picUrl" :fallback="detailCover" />
      <div :class="$style.songListHeaderMiddle">
        <h3>{{ listDetailInfo.info.name }}</h3>
        <p>{{ listDetailInfo.info.desc }}</p>
      </div>
      <ListActions
        :class="$style.songListHeaderRight" :disabled="unavailable"
        :target="{ source, sourceListId: id }" :heart="source === 'wy' && !!listDetailInfo.list.length"
        @play="playSongListDetail(id, source)" @collect="collect"
        @heart="startHeart({ online: id, page: [...listDetailInfo.list] })"
      />
    </div>
    <refresh-notice v-if="notice" :notice="notice" :class="$style.notice" @retry="handleRetry" />
    <div :class="$style.list">
      <material-online-list
        ref="listRef"
        :page="listDetailInfo.page"
        :limit="listDetailInfo.limit"
        :total="listDetailInfo.total"
        :list="listDetailInfo.list"
        :no-item="listDetailInfo.noItemLabel"
        @play-list="handlePlayList"
        @toggle-page="togglePage"
      />
    </div>
    <CollectionNotice :key="source + ':' + id" :list="justCollected" :message="$t('list__collect_success')" />
  </div>
</template>

<script lang="ts">
import { startHeart } from '@renderer/core/player/heartMode'
import { computed, shallowRef, watch } from '@common/utils/vueTools'
import { useRefreshHandler, runRefresh } from '@renderer/utils/refreshView'
import RefreshNotice from '@renderer/components/common/RefreshNotice.vue'
import { sources as songListSources } from '@renderer/store/songList/state'
import { findCollectedSourceList } from '@renderer/store/list/collectSourceList'
import ListActions from '@renderer/components/common/ListActions.vue'
import CollectionNotice from '@renderer/components/common/CollectionNotice.vue'
import { useRoute, useRouter } from '@common/utils/vueRouter'
import { addSongListDetail, playSongListDetail } from './action'
import useList from './useList'
import useKeyBack from './useKeyBack'
import SongListCover from '../SongListCover.vue'


const verifyQueryParams = function(to: any, from: any, next: (route?: { path: string, query?: any }) => void) {
  const _source = to.query.source
  const _id = to.query.id
  if (typeof _source !== 'string' || !songListSources.includes(_source as LX.OnlineSource) || typeof _id !== 'string' || !_id) {
    next({ path: '/songList/list', query: {} })
    return
  }
  if (typeof to.query.page !== 'string' || !/^\d+$/.test(to.query.page) || Number(to.query.page) < 1) {
    next({ path: to.path, query: { ...to.query, page: '1' } })
    return
  }
  next()
}


export default {
  components: { RefreshNotice, SongListCover, ListActions, CollectionNotice },
  beforeRouteEnter: verifyQueryParams,
  beforeRouteUpdate: verifyQueryParams,
  setup() {
    const route = useRoute()
    const router = useRouter()

    const {
      listRef,
      listDetailInfo,
      loading,
      refreshing,
      feedback,
      getListData,
      refresh,
      handlePlayList,
    } = useList()

    const notice = computed(() => feedback.value
      ? { text: window.i18n.t('refresh__failed'), kind: feedback.value.kind, retry: feedback.value.retry }
      : null)
    const handleRetry = () => { runRefresh().catch(error => { console.warn('刷新失败', error) }) }
    useRefreshHandler({
      can: () => !!(route.query.source && route.query.id),
      busy: () => loading.value || refreshing.value,
      run: async() => { await refresh(route.query.source as LX.OnlineSource, String(route.query.id), Number(route.query.page) || 1) },
    })

    const source = computed(() => route.query.source as LX.OnlineSource)
    const id = computed(() => typeof route.query.id === 'string' ? route.query.id : '')
    const unavailable = computed(() => !!listDetailInfo.noItemLabel || listDetailInfo.source !== source.value || listDetailInfo.id !== id.value)
    const justCollected = shallowRef<LX.List.UserListInfo>()
    const collect = async() => {
      const created = await addSongListDetail(id.value, source.value, listDetailInfo.info.name)
      if (created && created === findCollectedSourceList(source.value, id.value)) justCollected.value = created
    }
    const page = computed(() => {
      const value = Number.parseInt(String(route.query.page ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 1
    })
    const picUrl = computed(() => typeof route.query.picUrl === 'string' ? route.query.picUrl : '')
    const detailCover = computed(() => listDetailInfo.source === source.value && listDetailInfo.id === id.value
      ? listDetailInfo.info.img
      : undefined)
    const forceRefresh = computed(() => route.query.refresh === 'true')

    const togglePage = (page: number) => {
      void router.replace({
        path: route.path,
        query: {
          ...route.query,
          page,
        },
      })
    }

    useKeyBack()

    watch([source, id, page, forceRefresh], ([_source, _id, _page, _force]) => {
      if (!_source || !_id) return
      getListData(_source, _id, _page, _force).catch(error => { console.warn('歌单详情加载失败', error) })
    }, {
      immediate: true,
    })

    return {
      source,
      id,
      page,
      picUrl,
      detailCover,
      refresh,
      listDetailInfo,
      listRef,
      notice,
      unavailable,
      justCollected,
      handleRetry,
      togglePage,
      startHeart,
      collect,
      playSongListDetail,
      handlePlayList,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  // position: absolute;
  // left: 0;
  // top: 0;
  // width: 100%;
  // height: 100%;
  display: flex;
  flex-flow: column nowrap;
}

.songListHeader {
  flex: none;
  display: flex;
  flex-flow: row nowrap;
  gap: 16px;
  padding: 0 var(--page-inset);
  margin-bottom: 16px;
}

.songListHeaderMiddle {
  flex: auto;
  min-width: 0;
  h3 {
    .mixin-ellipsis-1();
    font-size: 20px;
    font-weight: 600;
    line-height: 28px;
    margin-bottom: 8px;
    color: var(--color-font);
  }
  p {
    .mixin-ellipsis(3);
    font-size: 13px;
    line-height: 20px;
    color: var(--color-font-label);
  }
}
.songListHeader .songListHeaderRight {
  max-width: 55%;
}

.notice {
  flex: none;
  margin: 0 15px 6px;
}

.list {
  position: relative;
  width: 100%;
  min-height: 0;
  flex: auto;
  height: 100%;
}
</style>

