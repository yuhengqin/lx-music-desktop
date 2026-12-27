import { ref, shallowRef, watch, computed, onBeforeUnmount } from '@common/utils/vueTools'
import { getActiveSearchId } from '@renderer/store/list/listManage/cache'
import { playMusicInfo } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'
import { createPlaylistPages } from './playlistPages'

// B0 一万首冷建约 12–15 ms，两万首起预计超过普通输入的 25 ms 等待。
const prewarmThreshold = 20_000

export default ({ props, onLoadedList, onBeforeChange, onError }) => {
  const selectedIndex = ref(-1)
  /** @type {import('vue').ShallowRef<import('./playlistPages').PlaylistPages>} */
  const list = shallowRef()
  const listVersion = ref(0)
  let prewarmTimer
  let prewarmController
  const cancelPrewarm = () => {
    clearTimeout(prewarmTimer)
    prewarmController?.abort()
    prewarmController = null
  }
  const schedulePrewarm = () => {
    const pages = list.value
    // 仅供运行时基准在进入歌单前切换 off、500 和 1500，不写入用户设置。
    const delay = window.__lxPlaylistPrewarmMs ?? 500
    if ((delay !== 500 && delay !== 1500) || document.hidden || prewarmController) return
    if (!pages.active || !pages.ready || pages.failed || pages.total < prewarmThreshold) return
    clearTimeout(prewarmTimer)
    prewarmTimer = setTimeout(() => {
      if (document.hidden || !pages.active || pages.failed || getActiveSearchId() === pages.listId) return
      prewarmController = new AbortController()
      pages.prepareSearch(prewarmController.signal)
    }, delay)
  }
  const visibilityChanged = () => {
    if (document.hidden) cancelPrewarm()
    else schedulePrewarm()
  }
  // 只在本页已订阅变更时保存刚离开的首屏。新页面重新创建选区、请求和滚动状态。
  const recent = new Map()
  const load = (retry = true) => {
    cancelPrewarm()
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
      else {
        cancelPrewarm()
        onError(new Error('PLAYLIST_STALE'))
      }
    }, onError, undefined, first)
    list.value = pages
    listVersion.value++
    pages.load().then(() => {
      if (!pages.active || !pages.ready) return
      schedulePrewarm()
      onLoadedList()
    })
  }
  watch(() => props.listId, () => { load() }, { immediate: true, flush: 'sync' })
  const handleMyListUpdate = ids => {
    for (const id of ids) recent.delete(id)
    if (ids.includes(props.listId)) load()
  }
  window.app_event.on('myListUpdate', handleMyListUpdate)
  document.addEventListener('visibilitychange', visibilityChanged)
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', visibilityChanged)
    cancelPrewarm()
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
