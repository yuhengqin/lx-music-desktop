<template>
  <div v-if="appSetting['common.isAgreePact']" :class="$style.leaderboard">
    <div :class="$style.lists">
      <div :class="$style.listsSelect">
        <base-selection :model-value="source" :class="$style.select" :list="sourceList" item-key="id" item-name="name" @update:model-value="handleToggleSource" />
      </div>
      <BoardList ref="boardListRef" :board-id="boardId" :source="source" @collect="collect" @show-menu="$refs.musicListRef?.hideMenu()" />
    </div>
    <div :class="$style.list">
      <header v-if="board" :class="$style.header">
        <h2>{{ board.name }}</h2>
        <ListActions
          :target="{ source, sourceListId: getBoardListId(board.id) }"
          :disabled="listDetailInfo.id !== board.id || !listDetailInfo.list.length"
          @play="playSongListDetail(board.id)" @collect="collect(board)"
        />
      </header>
      <MusicList ref="musicListRef" :source="source" :board-id="boardId" :page="page" @show-menu="$refs.boardListRef?.hideMenu()" />
    </div>
    <CollectionNotice :key="source + ':' + boardId" :list="justCollected" :message="$t('leaderboard__collect_success')" />
  </div>
</template>

<script>
import { computed, ref, shallowRef, watch } from '@common/utils/vueTools'
import { DEFAULT_SETTING } from '@common/constants'
import { getLeaderboardSetting, setLeaderboardSetting } from '@renderer/utils/data'
import BoardList from './BoardList/index.vue'
import MusicList from './MusicList/index.vue'
import CollectionNotice from '@renderer/components/common/CollectionNotice.vue'
import ListActions from '@renderer/components/common/ListActions.vue'
import { addSongListDetail, getBoardListId, playSongListDetail } from './action'
import { boards, listDetailInfo, sources } from '@renderer/store/leaderboard/state'
import { sourceNames } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { useRoute, useRouter } from '@common/utils/vueRouter'


const verifyQueryParams = async function(to, from, next) {
  let _source = to.query.source
  let _boardId = to.query.boardId
  let _page = to.query.page
  let changed = false

  if (_source == null) {
    const setting = await getLeaderboardSetting()
    _source = setting.source
    if (_boardId == null) _boardId = setting.boardId
    changed = true
  }
  if (typeof _source !== 'string' || !sources.includes(_source)) {
    _source = DEFAULT_SETTING.leaderboard.source
    changed = true
  }
  if (typeof _page !== 'string' || !/^\d+$/.test(_page) || Number(_page) < 1) {
    _page = '1'
    changed = true
  }
  if (changed) {
    next({
      path: to.path,
      query: { ...to.query, source: _source, ...(_boardId != null ? { boardId: _boardId } : {}), page: _page },
    })
    return
  }
  next()
}


export default {
  components: {
    BoardList,
    MusicList,
    CollectionNotice,
    ListActions,
  },
  beforeRouteEnter: verifyQueryParams,
  beforeRouteUpdate: verifyQueryParams,
  setup() {
    const route = useRoute()
    const router = useRouter()
    const musicListRef = ref(null)
    const boardListRef = ref(null)
    const source = computed(() => typeof route.query.source === 'string' ? route.query.source : DEFAULT_SETTING.leaderboard.source)
    const boardId = computed(() => typeof route.query.boardId === 'string' && route.query.boardId ? route.query.boardId : undefined)
    const board = computed(() => boards[source.value]?.list.find(item => item.id === boardId.value))
    const justCollected = shallowRef()
    const collect = async(board) => {
      // 右键可以收藏未选中的榜单，切换页面后不再提示旧操作。
      const current = boardId.value
      const created = await addSongListDetail(board.id, board.name, source.value)
      if (created && created.source === source.value && current === boardId.value) justCollected.value = created
    }
    const page = computed(() => {
      const value = Number.parseInt(String(route.query.page ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 1
    })
    const sourceList = computed(() => {
      return sources.map(s => ({ id: s, name: sourceNames.value[s] }))
    })
    const handleToggleSource = (id) => {
      if (id === source.value) return
      void router.replace({
        path: route.path,
        query: { ...route.query, source: id, boardId: undefined, page: '1' },
      })
    }
    watch([source, boardId], ([_source, _boardId]) => {
      if (!_source) return
      void setLeaderboardSetting({ source: _source, ...(_boardId ? { boardId: _boardId } : {}) })
    }, { immediate: true })

    return {
      appSetting,
      source,
      boardId,
      board,
      listDetailInfo,
      getBoardListId,
      playSongListDetail,
      collect,
      justCollected,
      page,
      sourceList,
      handleToggleSource,
      musicListRef,
      boardListRef,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.leaderboard {
  height: 100%;
  display: flex;
  position: relative;
}
.header {
  flex: none;
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 4px var(--page-inset) 8px;
  h2 {
    flex: auto;
    min-width: 0;
    .mixin-ellipsis-1();
    color: var(--color-song-title);
    font-size: 20px;
    line-height: 28px;
    font-weight: 600;
  }
}
.tab {
  flex: auto;
}
.select {
  flex: none;
  width: 80px;
}
.content {
  flex: auto;
  display: flex;
  overflow: hidden;
  flex-flow: column nowrap;
}

.lists {
  flex: none;
  width: var(--secondary-size);
  display: flex;
  flex-flow: column nowrap;
}
.listsHeader {
  position: relative;
}

.listsSelect {
  font-size: 14px;

  &:hover {
    :global(.icon) {
      opacity: 1;
    }
  }

  >:global(.content) {
    display: block;
    width: 100%;
  }
  :global(.label-content) {
    background-color: transparent !important;
    line-height: var(--table-head-height);
    height: var(--table-head-height);
    border-radius: 0;
    &:hover {
      background: none !important;
    }
  }
  :global(.label) {
    color: var(--color-font) !important;
  }
  :global(.icon) {
    opacity: .6;
    transition: opacity .3s ease;
  }

  :global(.selection-list) {
    max-height: 500px;
    box-shadow: 0 1px 8px 0 rgba(0,0,0,.2);
    li {
      // background-color: var(--color-main-background);
      line-height: 38px;
      font-size: 14px;
      &:hover {
        background-color: var(--color-button-background-hover);
      }
      &:active {
        background-color: var(--color-button-background-active);
      }
    }
  }
  // line-height: 38px;
  // padding: 0 10px;
  border-bottom: var(--color-list-header-border-bottom);
  flex: none;
}

.list {
  position: relative;
  overflow: hidden;
  height: 100%;
  flex: auto;
  display: flex;
  flex-flow: column nowrap;
  // .noItem {

  // }
}

</style>
