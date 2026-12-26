import { ref, shallowRef, watch, computed, onBeforeUnmount } from '@common/utils/vueTools'
import { playMusicInfo } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'
import { createPlaylistPages } from './playlistPages'

export default ({ props, onLoadedList, onBeforeChange, onError }) => {
  const selectedIndex = ref(-1)
  /** @type {import('vue').ShallowRef<import('./playlistPages').PlaylistPages>} */
  const list = shallowRef()
  const listVersion = ref(0)
  // 只在本页已订阅变更时保存刚离开的首屏。新页面重新创建选区、请求和滚动状态。
  const recent = new Map()
  const load = (retry = true) => {
    const first = recent.get(props.listId)
    recent.delete(props.listId)
    if (list.value) {
      onBeforeChange()
      if (list.value.listId !== props.listId) {
        const previous = list.value.firstPage()
        if (previous) {
          recent.set(previous.listId, previous)
          if (recent.size > 2) recent.delete(recent.keys().next().value)
        }
      }
      list.value.dispose()
    }
    selectedIndex.value = -1
    const pages = createPlaylistPages(props.listId, () => {
      if (!pages.active) return
      if (retry) load(false)
      else onError(new Error('PLAYLIST_STALE'))
    }, onError, undefined, first)
    list.value = pages
    listVersion.value++
    pages.load().then(() => {
      if (pages.active && pages.ready) onLoadedList()
    })
  }
  watch(() => props.listId, () => { load() }, { immediate: true, flush: 'sync' })
  const handleMyListUpdate = ids => {
    for (const id of ids) recent.delete(id)
    if (ids.includes(props.listId)) load()
  }
  window.app_event.on('myListUpdate', handleMyListUpdate)
  onBeforeUnmount(() => {
    onBeforeChange()
    recent.clear()
    list.value.dispose()
    window.app_event.off('myListUpdate', handleMyListUpdate)
  })

  const playerInfo = computed(() => {
    const current = playMusicInfo.musicInfo
    return {
      isPlayList: playMusicInfo.listId === props.listId,
      id: current && 'progress' in current ? current.metadata.musicInfo.id : current?.id,
    }
  })

  return {
    selectedIndex,
    list,
    listVersion,
    playerInfo,
    setSelectedIndex: index => { selectedIndex.value = index },
    isShowSource: computed(() => appSetting['list.isShowSource']),
    reload: () => { load() },
  }
}
