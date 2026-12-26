<template>
  <div :class="$style.list">
    <SongTable
      :key="listId" ref="listRef" :list="list" :row-key="rowKey" :row-state="rowState" :actions="actions"
      :management="management" :highlighted="selectedIndex" :no-item="list.length ? '' : $t('no_item')"
      @scroll="saveListPosition" @show-menu="$emit('show-menu')"
    />
    <SearchList :list-id="listId" :list-version="listVersion" :list="list" :visible="isShowSearchBar" @action="handleMusicSearchAction" />
    <MusicSortModal
      v-model:show="showSort" :music-info="sorting[0]" :selected-num="sorting.length > 1 ? sorting.length : 0"
      @confirm="sortMusic"
    />
    <MusicToggleModal v-model:show="isShowMusicToggleModal" :music-info="selectedToggleMusicInfo ?? undefined" @toggle="toggleSource" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, nextTick, watch } from '@common/utils/vueTools'
import { assertApiSupport } from '@renderer/store/utils'
import { playList, playListById } from '@renderer/core/player'
import { addTempPlayList } from '@renderer/store/player/action'
import { removeListMusics, updateListMusicsPosition } from '@renderer/store/list/action'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'
import SongTable from '@renderer/components/material/SongTable/index.vue'
import type { Song, SongActions, SongRowState, ListManagement } from '@renderer/components/material/SongTable/types'
import SearchList from './components/SearchList.vue'
import MusicSortModal from './components/MusicSortModal.vue'
import MusicToggleModal from './components/MusicToggleModal.vue'
import useListInfo from './useListInfo'
import useSearch from './useSearch'
import useListScroll from './useListScroll'
import useMusicToggle from './useMusicToggle'

const props = defineProps<{ listId: string }>()
defineEmits<{ 'show-menu': [] }>()
const t = useI18n()
const listRef = ref()
let scrollIndex: number | null = null
let isAnimation = false
const handleRestoreScroll = (index: number | null, animate: boolean) => {
  scrollIndex = index
  isAnimation = animate
  if (animate) void restoreScroll(index, animate)
}
const onLoadedList = () => {
  void nextTick(() => { void restoreScroll(scrollIndex, isAnimation) })
}
const { selectedIndex, list, listVersion, playerInfo, setSelectedIndex, isShowSource } = useListInfo({ props, onLoadedList })
const { saveListPosition, restoreScroll } = useListScroll({ props, listRef, list, handleRestoreScroll })
const { handleShowMusicToggleModal, isShowMusicToggleModal, selectedToggleMusicInfo, toggleSource } = useMusicToggle(props, list)

const rowKey = (song: Song) => song.id
const rowState = (song: Song, index: number): SongRowState => ({
  current: playerInfo.value.isPlayList && playerInfo.value.playIndex === index,
  playable: true,
  muted: !assertApiSupport(song.source),
  downloadable: song.source !== 'local' && assertApiSupport(song.source),
  sourceLabel: isShowSource.value ? song.source : undefined,
})
const actions: SongActions = {
  play: index => { playList(props.listId, index) },
  playLater: songs => { addTempPlayList(songs.map(musicInfo => ({ listId: props.listId, musicInfo }))) },
}
const { isShowSearchBar, handleMusicSearchAction } = useSearch({
  props,
  list,
  setSelectedIndex,
  listRef,
  handlePlayMusic: (id: string) => { playListById(props.listId, id) },
})

const showSort = ref(false)
const sorting = shallowRef<Song[]>([])
let sortingListId: string | undefined
const canSort = () => {
  if (!sortingListId || sortingListId !== props.listId) return false
  const ids = new Set(list.value.map((song: Song) => song.id))
  return sorting.value.every(song => ids.has(song.id))
}
watch([() => props.listId, list], () => {
  if (showSort.value && !canSort()) {
    sortingListId = undefined
    showSort.value = false
  }
}, { flush: 'sync' })
const sortMusic = (num: number) => {
  if (!sortingListId || !canSort()) return
  void updateListMusicsPosition({
    listId: sortingListId, position: Math.min(num, list.value.length) - 1, ids: sorting.value.map(song => song.id),
  })
  sortingListId = undefined
  listRef.value.clear()
}
const management = computed<ListManagement>(() => ({
  listId: props.listId,
  sort(songs) {
    sortingListId = props.listId
    sorting.value = songs
    showSort.value = true
  },
  replace: handleShowMusicToggleModal,
  async remove(songs) {
    const listId = props.listId
    if (songs.length > 1 && !await dialog.confirm({
      message: t('lists__remove_music_tip', { len: songs.length }),
      confirmButtonText: t('lists__remove_tip_button'),
    })) return
    await removeListMusics({ listId, ids: songs.map(song => song.id) })
  },
}))
defineExpose({ saveListPosition, handleRestoreScroll, handleMenuClick: () => listRef.value?.close() })
</script>

<style lang="less" module>
.list {
  overflow: hidden;
  height: 100%;
  flex: auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
</style>
