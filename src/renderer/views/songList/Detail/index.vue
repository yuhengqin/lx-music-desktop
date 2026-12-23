<template>
  <div :class="$style.container">
    <div :class="$style.songListHeader">
      <SongListCover :key="source + ':' + id" :src="picUrl" :fallback="detailCover" />
      <div :class="$style.songListHeaderMiddle">
        <h3>{{ listDetailInfo.info.name }}</h3>
        <p>{{ listDetailInfo.info.desc }}</p>
      </div>
      <div :class="$style.songListHeaderRight" @keydown.space.stop @keyup.space.stop @keydown.enter.stop>
        <base-btn
          primary
          :class="$style.headerRightBtn"
          :disabled="unavailable"
          @click="playSongListDetail(id, source)"
        >
          <svg :class="$style.playIcon" aria-hidden="true" viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
          {{ $t('list__play_all') }}
        </base-btn>
        <base-btn
          v-if="source === 'wy' && listDetailInfo.list.length" :class="$style.headerRightBtn"
          :disabled="unavailable || preparing" @click="startHeart({ online: id, page: [...listDetailInfo.list] })"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-heart-mode" /></svg>
          {{ $t('heart_play') }}
        </base-btn>
        <div v-if="collectedList" :class="$style.collection">
          <span :class="$style.collected">
            <svg aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-collected" /></svg>
            {{ $t('list__collected') }}
          </span>
          <base-btn
            :class="$style.headerRightBtn" :disabled="unavailable" aria-haspopup="dialog"
            :aria-disabled="updating || undefined" :aria-busy="updating || undefined"
            @click="!updating && promptSyncSourceList(collectedList)"
          >
            {{ $t('lists__sync_action') }}
          </base-btn>
        </div>
        <base-btn
          v-else :class="$style.headerRightBtn"
          :disabled="unavailable || collecting"
          :aria-busy="collecting ? 'true' : undefined"
          @click="collect"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" :class="{ [$style.spin]: collecting }">
            <use :xlink:href="collecting ? '#icon-refresh' : '#icon-collect'" />
          </svg>
          {{ $t(collecting ? 'list__collecting' : 'list__collect') }}
        </base-btn>
      </div>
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
    <div role="status" :class="$style.toast">
      <span v-if="showCollected">{{ $t('list__collect_success') }}</span>
    </div>
  </div>
</template>

<script lang="ts">
import { startHeart } from '@renderer/core/player/heartMode'
import { preparing } from '@renderer/store/heartMode/state'
import { computed, ref, watch } from '@common/utils/vueTools'
import { useRefreshHandler, runRefresh } from '@renderer/utils/refreshView'
import RefreshNotice from '@renderer/components/common/RefreshNotice.vue'
import { sources as songListSources } from '@renderer/store/songList/state'
import { findCollectedSourceList, isCollectingSourceList } from '@renderer/store/list/collectSourceList'
import { fetchingListStatus } from '@renderer/store/list/state'
import { promptSyncSourceList } from '@renderer/store/list/syncSourceList'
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
  components: { RefreshNotice, SongListCover },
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
    const collecting = computed(() => isCollectingSourceList(source.value, id.value))
    const collectedList = computed(() => collecting.value ? undefined : findCollectedSourceList(source.value, id.value))
    const updating = computed(() => !!collectedList.value && !!fetchingListStatus[collectedList.value.id])
    const showCollected = ref(false)
    const collect = async() => {
      const created = await addSongListDetail(id.value, source.value, listDetailInfo.info.name)
      if (created && created === collectedList.value) showCollected.value = true
    }
    watch([collectedList, updating], () => { showCollected.value = false })
    watch(showCollected, (visible, _, cleanup) => {
      if (!visible) return
      const timer = setTimeout(() => { showCollected.value = false }, 2000)
      cleanup(() => { clearTimeout(timer) })
    })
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
      collecting,
      collectedList,
      updating,
      showCollected,
      handleRetry,
      togglePage,
      startHeart,
      preparing,
      collect,
      promptSyncSourceList,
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
.songListHeaderRight {
  flex: none;
  max-width: 55%;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-content: center;
  align-items: center;
  gap: 8px;
  .headerRightBtn, .collected {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    font-size: 14px;
    white-space: nowrap;
    svg { width: 17px; height: 17px; }
  }
  .headerRightBtn {
    padding-inline: 12px;
    &[aria-busy=true] { opacity: 1; cursor: progress; }
    .playIcon { width: 14px; height: 14px; }
  }
  .collection {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-left: 4px;
  }
  .collected {
    color: var(--color-accent-text);
    font-weight: 500;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .spin { animation: spin 1s linear infinite; }
}
@keyframes spin {
  to { transform: rotate(360deg); }
}

.toast {
  position: absolute;
  bottom: 16px;
  inset-inline: 0;
  display: flex;
  justify-content: center;
  z-index: 2;
  pointer-events: none;
  span {
    padding: 9px 18px;
    border-radius: 8px;
    background-color: var(--color-font);
    color: var(--color-content-background);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, .12);
  }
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

