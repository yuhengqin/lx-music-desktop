<template>
  <div :class="$style.songList">
    <!-- <transition enter-active-class="animated-fast fadeIn" leave-active-class="animated-fast fadeOut"> -->
    <div :class="$style.list">
      <div v-if="sourceGroups" class="thead" :class="$style.searchHeader">
        <span>#</span><span>{{ $t('music_name') }}</span><span>{{ $t('music_singer') }}</span>
        <span>{{ $t('music_album') }}</span><span>{{ $t('music_time') }}</span>
        <span>{{ $t('search__sources') }}</span><span>{{ $t('action') }}</span>
      </div>
      <div v-else class="thead">
        <table>
          <thead>
            <tr v-if="actionButtonsVisible">
              <th class="num" style="width: 5%;">#</th>
              <th class="nobreak">{{ $t('music_name') }}</th>
              <th class="nobreak" style="width: var(--song-meta-column);">{{ $t('music_singer') }}</th>
              <th class="nobreak" style="width: var(--song-meta-column);">{{ $t('music_album') }}</th>
              <th class="nobreak" style="width: var(--song-duration);">{{ $t('music_time') }}</th>
              <th class="nobreak" style="width: var(--song-actions);">{{ $t('action') }}</th>
            </tr>
            <tr v-else>
              <th class="num" style="width: 5%;">#</th>
              <th class="nobreak">{{ $t('music_name') }}</th>
              <th class="nobreak" style="width: 24%;">{{ $t('music_singer') }}</th>
              <th class="nobreak" style="width: 27%;">{{ $t('music_album') }}</th>
              <th class="nobreak" style="width: var(--song-duration);">{{ $t('music_time') }}</th>
            </tr>
          </thead>
        </table>
      </div>
      <div :class="$style.content">
        <div v-show="!noItem" ref="dom_listContent" :class="$style.content">
          <base-virtualized-list
            ref="listRef" :list="list" :key-name="rowKey" :item-height="listItemHeight" :expansion="expansion"
            container-class="scroll" content-class="list" @contextmenu.capture="handleListRightClick"
            @keydown.esc="collapse" @mousedown.capture="dismissMenu"
          >
            <template #default="{ item, index }">
              <search-song-row
                v-if="sourceGroups?.has(item.id)" :group="sourceGroups.get(item.id)" :index="index" :height="listItemHeight"
                :current-id="currentSongId" :expanded="expansion.index === index" :selected="rightClickSelectedIndex === index" :active="selectedList.includes(item)"
                @toggle="$emit('update:expandedIndex', expandedIndex === index ? -1 : index)"
                @choose="$emit('select-source', rowKey(item), $event)"
                @row-click="handleListItemClick($event, index)" @menu="handleListItemRightClick($event, index)"
                @play="handlePlayMusic(index, true, $event)" @download="handleShowDownloadModal(index, true, $event)"
                @add="handleShowMusicAddModal(index, true)"
              />
              <div
                v-else class="list-item" :aria-current="item.id === currentSongId || undefined" :class="[{ selected: rightClickSelectedIndex == index }, { active: selectedList.includes(item) }]"
                @click="handleListItemClick($event, index)" @contextmenu="handleListItemRightClick($event, index)"
              >
                <song-number style="flex: 0 0 5%;" :index="index" :name="item.name" :playable="!checkApiSource || canPlay(item)" @play="playRow(index)" />
                <div class="list-item-cell auto name">
                  <common-netease-like-btn :music="item" compact />
                  <span class="select name" :aria-label="item.name">{{ item.name }}</span>
                  <span v-if="item.meta._qualitys.flac24bit" class="no-select badge badge-theme-primary">{{ $t('tag__lossless_24bit') }}</span>
                  <span v-else-if="item.meta._qualitys.ape || item.meta._qualitys.flac || item.meta._qualitys.wav" class="no-select badge badge-theme-primary">{{ $t('tag__lossless') }}</span>
                  <span v-else-if="item.meta._qualitys['320k']" class="no-select badge badge-theme-secondary">{{ $t('tag__high_quality') }}</span>
                </div>
                <div class="list-item-cell" :style="{ flex: actionButtonsVisible ? '0 0 var(--song-meta-column)' : '0 0 24%' }"><span class="select" :aria-label="item.singer">{{ item.singer }}</span></div>
                <div class="list-item-cell" :style="{ flex: actionButtonsVisible ? '0 0 var(--song-meta-column)' : '0 0 27%' }"><span class="select" :aria-label="item.meta.albumName">{{ item.meta.albumName }}</span></div>
                <div class="list-item-cell" style="flex: 0 0 var(--song-duration);"><span class="no-select">{{ item.interval || '--/--' }}</span></div>
                <div v-if="actionButtonsVisible" class="list-item-cell" style="flex: 0 0 var(--song-actions); padding-left: 0; padding-right: 0;">
                  <material-list-buttons :index="index" :remove-btn="false" :download-btn="canPlay(item)" :play-btn="checkApiSource ? canPlay(item) : true" @btn-click="handleListBtnClick" />
                </div>
              </div>
            </template>
            <template #footer>
              <div :class="$style.pagination">
                <material-pagination :count="total" :limit="limit" :page="page" @btn-click="$emit('togglePage', $event)" />
              </div>
            </template>
          </base-virtualized-list>
        </div>
        <transition enter-active-class="animated fadeIn" leave-active-class="animated fadeOut">
          <div v-show="noItem" :class="$style.noitem">
            <p v-text="noItem" />
          </div>
        </transition>
      </div>
    </div>
    <!-- </transition> -->
    <!-- <material-flow-btn :show="isShowEditBtn && assertApiSupport(source)" :remove-btn="false" @btn-click="handleFlowBtnClick" /> -->
    <!-- <common-download-modal v-model:show="isShowDownload" :music-info="selectedDownloadMusicInfo" teleport="#view" />
    <common-download-multiple-modal v-model:show="isShowDownloadMultiple" :list="selectedList" teleport="#view" @confirm="removeAllSelect" /> -->
    <common-list-add-modal v-model:show="isShowListAdd" :music-info="selectedAddMusicInfo" teleport="#view" />
    <common-list-add-multiple-modal v-model:show="isShowListAddMultiple" :music-list="selectedList" teleport="#view" @confirm="removeAllSelect" />
    <common-download-modal v-model:show="isShowDownload" :music-info="selectedDownloadMusicInfo" teleport="#view" />
    <common-download-multiple-modal v-model:show="isShowDownloadMultiple" :list="playableSelection" teleport="#view" @confirm="removeAllSelect" />
    <base-menu v-model="isShowItemMenu" :keyboard="!!sourceGroups" :menus="menus" :xy="menuLocation" item-name="name" @menu-click="handleMenuClick" />
  </div>
</template>

<script>
import { clipboardWriteText } from '@common/utils/electron'
import { assertApiSupport } from '@renderer/store/utils'
import { computed, ref } from '@common/utils/vueTools'
import { playMusicInfo } from '@renderer/store/player/state'
import SongNumber from './SongNumber.vue'
import SearchSongRow from './SearchSongRow.vue'
import useList from './useList'
import useMenu from './useMenu'
import usePlay from './usePlay'
import useMusicDownload from './useMusicDownload'
import useMusicAdd from './useMusicAdd'
import useMusicActions from './useMusicActions'
import { appSetting } from '@renderer/store/setting'
export default {
  name: 'MaterialOnlineList',
  components: { SearchSongRow, SongNumber },
  props: {
    list: {
      type: Array,
      default() {
        return []
      },
    },
    page: {
      type: Number,
      required: true,
    },
    limit: {
      type: Number,
      required: true,
    },
    total: {
      type: Number,
      required: true,
    },
    sourceGroups: Map,
    expandedIndex: { type: Number, default: -1 },
    noItem: {
      type: String,
      default: '',
    },
    checkApiSource: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['update:expandedIndex', 'select-source', 'show-menu', 'play-list', 'togglePage'],
  setup(props, { emit }) {
    const rowKey = item => props.sourceGroups?.get(item.id)?.id ?? item.id
    const canPlay = item => assertApiSupport(item.source)
    const actionButtonsVisible = computed(() => appSetting['list.actionButtonsVisible'])
    const currentSongId = computed(() => {
      const song = playMusicInfo.musicInfo
      if (!song) return
      return 'progress' in song ? song.metadata.musicInfo.id : song.id
    })
    const rightClickSelectedIndex = ref(-1)
    const dom_listContent = ref(null)
    const listRef = ref(null)

    const {
      selectedList,
      listItemHeight,
      handleSelectData,
      removeAllSelect,
    } = useList({ props, listRef })

    // 仅浏览发行可加入歌单和操作红心，但不进入批量播放或下载。
    const playableSelection = computed(() => props.sourceGroups
      ? selectedList.value.filter(song => props.sourceGroups.get(song.id)?.selected.quality)
      : selectedList.value)
    const {
      handlePlayMusic,
      handlePlayMusicLater,
      playRow,
      doubleClickPlay,
    } = usePlay({ selectedList: playableSelection, props, removeAllSelect, emit })

    const {
      isShowListAdd,
      isShowListAddMultiple,
      selectedAddMusicInfo,
      handleShowMusicAddModal,
    } = useMusicAdd({ selectedList, props })

    const {
      isShowDownload,
      isShowDownloadMultiple,
      selectedDownloadMusicInfo,
      handleShowDownloadModal,
    } = useMusicDownload({ selectedList: playableSelection, props })

    const {
      handleSearch,
      handleOpenMusicDetail,
      handleDislikeMusic,
    } = useMusicActions({ props })

    const {
      menus,
      menuLocation,
      isShowItemMenu,
      showMenu,
      menuClick,
    } = useMenu({
      selectedList,
      props,
      assertApiSupport,
      emit,

      handleShowDownloadModal,
      handlePlayMusic,
      handlePlayMusicLater,
      handleSearch,
      handleShowMusicAddModal,
      handleOpenMusicDetail,
      handleDislikeMusic,
    })

    const expansion = computed(() => {
      if (!props.sourceGroups) return
      const index = props.expandedIndex
      const group = props.sourceGroups.get(props.list[index]?.id)
      if (!group || group.choices.length < 2) return { index: -1, height: 0 }
      const lines = group.releases.reduce((sum, release) => sum + release.lines, 1)
      return { index, height: lines * listItemHeight.value }
    })
    const collapse = async event => {
      if (!expansion.value?.height || isShowItemMenu.value) return
      event.stopPropagation()
      event.preventDefault()
      const index = props.expandedIndex
      emit('update:expandedIndex', -1)
      // 等列表完成折叠后的滚动补偿，再定位已滚出视口的按钮。
      await new Promise(resolve => requestAnimationFrame(resolve))
      const list = listRef.value
      if (!list) return
      const trigger = () => list.$el.querySelector('[data-source-index="' + index + '"]')
      if (!trigger()) {
        list.scrollToIndex(index)
        await new Promise(resolve => requestAnimationFrame(resolve))
      }
      trigger()?.focus()
    }
    const dismissMenu = event => {
      if (props.sourceGroups && isShowItemMenu.value && event.target.closest('button')) handleMenuClick()
    }
    const handleListItemClick = (event, index) => {
      if (rightClickSelectedIndex.value > -1) return
      handleSelectData(index, props.sourceGroups ? event : undefined)
      if (props.sourceGroups && (event.shiftKey || event.ctrlKey || event.metaKey)) return
      doubleClickPlay(index)
    }
    const handleListItemRightClick = (event, index) => {
      rightClickSelectedIndex.value = index
      showMenu(event, props.list[index], index)
    }
    const handleMenuClick = (action) => {
      let index = rightClickSelectedIndex.value
      rightClickSelectedIndex.value = -1
      menuClick(action, index)
    }
    const handleListRightClick = (event) => {
      if (!event.target.classList.contains('select')) return
      if (props.sourceGroups && window.getSelection()?.isCollapsed) return
      event.stopImmediatePropagation()
      let classList = dom_listContent.value.classList
      classList.add('copying')
      window.requestAnimationFrame(() => {
        let str = window.getSelection().toString()
        classList.remove('copying')
        str = str.split(/\n\n/).map(s => s.replace(/\n/g, '  ')).join('\n').trim()
        if (!str.length) return
        clipboardWriteText(str)
      })
    }
    const handleListBtnClick = ({ action, index }) => {
      switch (action) {
        case 'download':
          handleShowDownloadModal(index, true)
          break
        case 'play':
          void handlePlayMusic(index, true)
          break
        case 'search':
          handleSearch(index)
          break
        case 'listAdd':
          handleShowMusicAddModal(index, true)
          break
      }
    }
    const scrollToTop = () => {
      listRef.value.scrollTo(0, true)
    }

    return {
      expansion,
      collapse,
      dismissMenu,
      handlePlayMusic,
      handleShowDownloadModal,
      handleShowMusicAddModal,
      listItemHeight,
      handleListItemClick,
      selectedList,
      playableSelection,
      handleListItemRightClick,
      removeAllSelect,
      handleListBtnClick,
      rightClickSelectedIndex,
      dom_listContent,
      listRef,

      menus,
      isShowItemMenu,
      menuLocation,
      handleMenuClick,

      handleListRightClick,
      rowKey,
      canPlay,

      isShowListAdd,
      isShowListAddMultiple,
      selectedAddMusicInfo,

      isShowDownload,
      isShowDownloadMultiple,
      selectedDownloadMusicInfo,

      scrollToTop,
      getRowPosition: () => listRef.value.getRowPosition(),
      scrollToRowPosition: position => listRef.value.scrollToRowPosition(position),
      playRow,
      currentSongId,
      actionButtonsVisible,
    }
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.songList {
  --song-source-width: 7rem;
  --song-number: 40px;
  --song-columns: var(--song-number) minmax(0, 1fr) clamp(88px, calc(20% - 2.625rem), 20%)
    clamp(4rem, calc(35% - 11rem), 22%) var(--song-duration) var(--song-source-width) calc(4 * var(--song-action-size));
  overflow: hidden;
  height: 100%;
  display: flex;
  flex-flow: column nowrap;
  position: relative;
}

.list {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: flex;
  flex-flow: column nowrap;
  font-size: 14px;
}

.content {
  flex: auto;
  min-height: 0;
  position: relative;
  height: 100%;
}

.searchHeader {
  display: grid;
  grid-template-columns: var(--song-columns);
  align-items: center;
  font-size: @font-secondary;
  color: var(--color-caption);
  font-weight: 400;
  line-height: 18px;
  span { padding: 0 6px; .mixin-ellipsis-1(); }
  span:first-child { text-align: center; }
}
.pagination {
  text-align: center;
  padding: 15px 0;
  // left: 50%;
  // transform: translateX(-50%);
}
.noitem {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  width: 100%;
  display: flex;
  flex-flow: column nowrap;
  justify-content: center;
  align-items: center;
  // background-color: var(--color-000);

  p {
    font-size: 24px;
    color: var(--color-font-label);
  }
}

</style>
