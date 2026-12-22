<template>
  <div :class="$style.container">
    <div :class="$style.songListHeader">
      <div :class="$style.songListHeaderLeft" :style="{ backgroundImage: 'url('+(picUrl || listDetailInfo.info.img)+')' }">
        <!-- <span v-if="listDetailInfo.info.play_count" :class="$style.playNum">{{ listDetailInfo.info.play_count }}</span> -->
      </div>
      <div :class="$style.songListHeaderMiddle">
        <h3>{{ listDetailInfo.info.name }}</h3>
        <p>{{ listDetailInfo.info.desc }}</p>
      </div>
      <div :class="$style.songListHeaderRight">
        <base-btn
          primary
          :class="$style.headerRightBtn"
          :disabled="!!listDetailInfo.noItemLabel"
          @click="playSongListDetail(listDetailInfo.id, listDetailInfo.source, listDetailInfo.list)"
        >
          {{ $t('list__play') }}
        </base-btn>
        <base-btn
          v-if="listDetailInfo.source === 'wy' && listDetailInfo.list.length" :class="$style.headerRightBtn"
          :disabled="preparing" @click="startHeart({ online: listDetailInfo.id, page: [...listDetailInfo.list] })"
        >
          {{ $t('heart_play') }}
        </base-btn>
        <base-btn
          :class="$style.headerRightBtn"
          :disabled="!!listDetailInfo.noItemLabel || collecting"
          :aria-busy="collecting ? 'true' : undefined"
          @click="addSongListDetail(listDetailInfo.id, listDetailInfo.source, listDetailInfo.info.name)"
        >
          {{ $t('list__collect') }}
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
  </div>
</template>

<script lang="ts">
import { startHeart } from '@renderer/core/player/heartMode'
import { preparing } from '@renderer/store/heartMode/state'
import { computed, watch } from '@common/utils/vueTools'
import { useRefreshHandler, runRefresh } from '@renderer/utils/refreshView'
import RefreshNotice from '@renderer/components/common/RefreshNotice.vue'
import { sources as songListSources } from '@renderer/store/songList/state'
import { isCollectingSourceList } from '@renderer/store/list/collectSourceList'
import { useRoute, useRouter } from '@common/utils/vueRouter'
import { addSongListDetail, playSongListDetail } from './action'
import useList from './useList'
import useKeyBack from './useKeyBack'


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
  components: { RefreshNotice },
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
    const collecting = computed(() => isCollectingSourceList(listDetailInfo.source, listDetailInfo.id))
    const handleRetry = () => { runRefresh().catch(error => { console.warn('刷新失败', error) }) }
    useRefreshHandler({
      can: () => !!(route.query.source && route.query.id),
      busy: () => loading.value || refreshing.value,
      run: async() => { await refresh(route.query.source as LX.OnlineSource, String(route.query.id), Number(route.query.page) || 1) },
    })

    const source = computed(() => route.query.source as LX.OnlineSource)
    const id = computed(() => typeof route.query.id === 'string' ? route.query.id : '')
    const page = computed(() => {
      const value = Number.parseInt(String(route.query.page ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 1
    })
    const picUrl = computed(() => typeof route.query.picUrl === 'string' ? route.query.picUrl : '')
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
      refresh,
      listDetailInfo,
      listRef,
      notice,
      collecting,
      handleRetry,
      togglePage,
      startHeart,
      preparing,
      addSongListDetail,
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
.songListHeaderLeft {
  flex: none;
  width: var(--playlist-cover);
  height: var(--playlist-cover);
  position: relative;
  overflow: hidden;
  border-radius: 6px;
  background-position: center;
  background-size: cover;
  opacity: .9;
  box-shadow: 0 0 2px 0 rgba(0,0,0,.2);
}
.playNum {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  padding: 4px;
  background-color: rgba(0, 0, 0, 0.4);
  color: #fff;
  font-size: 12px;
  text-align: right;
  .mixin-ellipsis-1();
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
  display: flex;
  align-items: center;

  gap: 8px;
  .headerRightBtn {
    height: 32px;
    padding-inline: 10px;
    font-size: 14px;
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

