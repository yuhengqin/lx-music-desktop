import { ref, watch, computed, onBeforeUnmount } from '@common/utils/vueTools'
import { playMusicInfo, playInfo } from '@renderer/store/player/state'
import { getListMusics } from '@renderer/store/list/action'
import { appSetting } from '@renderer/store/setting'

let nextListVersion = 0

export default ({ props, onLoadedList }) => {
  const selectedIndex = ref(-1)

  const list = ref([])
  const listVersion = ref(0)
  const replaceList = songs => {
    list.value = songs
    listVersion.value = ++nextListVersion
  }
  watch(() => props.listId, id => {
    selectedIndex.value = -1
    replaceList([])
    getListMusics(id).then(l => {
      if (id != props.listId) return
      replaceList([...l])
      onLoadedList()
    })
  }, {
    immediate: true,
  })

  const playerInfo = computed(() => ({
    isPlayList: playMusicInfo.listId == props.listId,
    playIndex: playInfo.playIndex,
  }))

  const setSelectedIndex = index => {
    selectedIndex.value = index
  }

  const isShowSource = computed(() => appSetting['list.isShowSource'])

  const handleMyListUpdate = (ids) => {
    if (!ids.includes(props.listId)) return
    const id = props.listId
    getListMusics(id).then(l => {
      if (id === props.listId) replaceList([...l])
    })
  }

  window.app_event.on('myListUpdate', handleMyListUpdate)

  onBeforeUnmount(() => {
    window.app_event.off('myListUpdate', handleMyListUpdate)
  })

  return {
    selectedIndex,
    list,
    listVersion,
    playerInfo,
    setSelectedIndex,
    isShowSource,
  }
}
