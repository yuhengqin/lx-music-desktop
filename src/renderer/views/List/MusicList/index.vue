<template>
  <div :class="$style.list">
    <SongTable
      :key="listId" ref="listRef" :list="emptyList" :pages="list" :row-key="rowKey" :row-state="rowState" :actions="actions"
      :management="management" :highlighted="selectedIndex" :no-item="list.ready && !list.total ? $t('no_item') : ''" @retry="reload"
      @scroll="handleScroll" @show-menu="$emit('show-menu')"
    />
    <SearchList :list-id="listId" :list-version="listVersion" :pages="list" :visible="isShowSearchBar" @action="handleMusicSearchAction" />
    <MusicSortModal
      v-model:show="showSort" :music-info="sorting?.song" :selected-num="sortingCount"
      @confirm="sortMusic"
    />
    <MusicToggleModal v-model:show="isShowMusicToggleModal" :music-info="selectedToggleMusicInfo ?? undefined" @toggle="toggleSource" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, nextTick, watch, watchEffect } from '@common/utils/vueTools'
import { assertApiSupport } from '@renderer/store/utils'
import { playListById } from '@renderer/core/player'
import { addTempPlayList } from '@renderer/store/player/action'
import { removeListMusics, updateListMusicsPosition } from '@renderer/store/list/action'
import { keepSearchIndex } from '@renderer/store/list/listManage/cache'
import { isStalePlaylistError } from '@renderer/store/list/playlistQuery'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'
import SongTable from '@renderer/components/material/SongTable/index.vue'
import type { Song, SongActions, SongRowState, ListManagement } from '@renderer/components/material/SongTable/types'
import SearchList from './components/SearchList.vue'
import MusicSortModal from './components/MusicSortModal.vue'
import MusicToggleModal from './components/MusicToggleModal.vue'
import useListInfo from './useListInfo'
import type { PlaylistPages } from './playlistPages'
import useSearch from './useSearch'
import useListScroll from './useListScroll'
import useMusicToggle from './useMusicToggle'

const props = defineProps<{ listId: string }>()
defineEmits<{ 'show-menu': [] }>()
const t = useI18n()
const listRef = ref()
const emptyList: Song[] = []
let scrollIndex: number | null = null
let isAnimation = false
const handleRestoreScroll = (index: number | null, animate: boolean) => {
  if (animate && list.value.ready) {
    void restoreScroll(index, animate)
    return
  }
  scrollIndex = index
  isAnimation = animate
}
const onLoadedList = () => {
  const source = list.value
  void nextTick(() => {
    if (list.value !== source) return
    void restoreScroll(scrollIndex, isAnimation)
    scrollIndex = null
    isAnimation = false
  })
}
const onError = (error: unknown) => {
  console.warn('歌单操作未完成', error)
  void dialog(t(isStalePlaylistError(error) ? 'lists__uncollect_changed' : 'refresh__failed'))
}
const { selectedIndex, list, listVersion, playerInfo, setSelectedIndex, isShowSource, reload } = useListInfo({
  props, onLoadedList, onBeforeChange: () => { saveListPosition() }, onError,
})
const { saveListPosition, handleScroll, restoreScroll } = useListScroll({ props, listRef, list, handleRestoreScroll })
const { handleShowMusicToggleModal, isShowMusicToggleModal, selectedToggleMusicInfo, toggleSource } = useMusicToggle(props, list)

const rowKey = (song: Song) => song.id
const rowState = (song: Song): SongRowState => ({
  current: playerInfo.value.isPlayList && playerInfo.value.id === song.id,
  playable: true,
  muted: !assertApiSupport(song.source),
  downloadable: song.source !== 'local' && assertApiSupport(song.source),
  sourceLabel: isShowSource.value ? song.source : undefined,
})
const actions: SongActions = {
  play: index => {
    const page = list.value
    const song = page.get(index)
    if (page.active && page.listId === props.listId && song) void playListById(page.listId, song.id)
  },
  playLater: songs => { addTempPlayList(songs.map(musicInfo => ({ listId: props.listId, musicInfo }))) },
}
const { isShowSearchBar, handleMusicSearchAction } = useSearch({
  props,
  list,
  setSelectedIndex,
  listRef,
  handlePlayMusic: (id: string) => { void playListById(props.listId, id) },
})

watchEffect(onCleanup => {
  if (isShowSearchBar.value) onCleanup(keepSearchIndex(props.listId))
})

const showSort = ref(false)
const sorting = shallowRef<{
  listId: string
  song: Pick<Song, 'id' | 'name'>
  ids: string[]
  source: PlaylistPages | Song[]
}>()
const sortingCount = computed(() => {
  const count = sorting.value?.ids.length ?? 0
  return count > 1 ? count : 0
})
watch([() => props.listId, list], () => {
  sorting.value = undefined
  showSort.value = false
}, { flush: 'sync' })
const sortMusic = async(num: number) => {
  const target = sorting.value
  if (!target || target.listId !== props.listId || target.source !== list.value) return
  sorting.value = undefined
  const { listId, ids, source } = target
  const total = Array.isArray(source) ? source.length : source.total
  const write = { listId, position: Math.min(num, total) - 1, ids }
  try {
    if (Array.isArray(source)) await updateListMusicsPosition(write)
    else if (source.active) await updateListMusicsPosition({ ...write, expectedRevision: source.revision })
    if (list.value === source) listRef.value?.clear()
  } catch (error) {
    if (list.value === source) onError(error)
  }
}
const management = computed<ListManagement>(() => ({
  listId: props.listId,
  sort(songs, ids = songs.map(song => song.id)) {
    sorting.value = { listId: props.listId, ids, song: songs[0], source: list.value }
    showSort.value = true
  },
  replace: handleShowMusicToggleModal,
  async remove(ids) {
    const page = list.value
    if (ids.length > 1 && !await dialog.confirm({
      message: t('lists__remove_music_tip', { len: ids.length }),
      confirmButtonText: t('lists__remove_tip_button'),
    })) return
    if (!page.active || page !== list.value) return
    try {
      await removeListMusics({ listId: page.listId, ids, expectedRevision: page.revision })
    } catch (error) {
      if (page.active) onError(error)
    }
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
