import { seedId } from '@renderer/utils/musicSdk/wy/heartMode'
import { startHeart } from '@renderer/core/player/heartMode'
import { computed, ref, shallowRef, shallowReactive, reactive, nextTick, watch } from '@common/utils/vueTools'
import musicSdk from '@renderer/utils/musicSdk'
import { useI18n } from '@renderer/plugins/i18n'
import { DOWNLOAD_STATUS } from '@common/constants'

export default ({
  list,
  activeTab,
  selectedList,
  handleStartTask,
  handlePauseTask,
  handleRemoveTask,
  handleOpenFile,
  handlePlayMusic,
  handlePlayMusicLater,
  handleShowMusicAddModal,
  handleSearch,
  handleOpenMusicDetail,
}) => {
  const menuTask = shallowRef(null)
  const itemMenuControl = reactive({
    heart: false,
    play: true,
    start: true,
    pause: true,
    playLater: true,
    file: true,
    sourceDetail: true,
    search: true,
    remove: true,
    addTo: true,
  })
  const t = useI18n()
  const menuLocation = shallowReactive({ x: 0, y: 0 })
  const isShowItemMenu = ref(false)

  const menus = computed(() => {
    return [
      {
        name: t('list__play'),
        action: 'play',
        hide: !itemMenuControl.play,
      },
      {
        name: t('heart_start'),
        action: 'heart',
        hide: !itemMenuControl.heart,
      },
      {
        name: t('list__start'),
        action: 'start',
        hide: !itemMenuControl.start,
      },
      {
        name: t('list__pause'),
        action: 'pause',
        hide: !itemMenuControl.pause,
      },
      {
        name: t('list__play_later'),
        action: 'playLater',
        hide: !itemMenuControl.playLater,
      },
      {
        name: t('list__file'),
        action: 'file',
        hide: !itemMenuControl.file,
      },
      {
        name: t('list__collect'),
        action: 'addTo',
        disabled: !itemMenuControl.addTo,
      },
      {
        name: t('list__source_detail'),
        action: 'sourceDetail',
        disabled: !itemMenuControl.sourceDetail,
      },
      {
        name: t('list__search'),
        action: 'search',
        hide: !itemMenuControl.search,
      },
      {
        name: t('list__remove'),
        action: 'remove',
        hide: !itemMenuControl.remove,
      },
    ]
  })

  const showMenu = (event, taskInfo) => {
    if (!list.value.includes(taskInfo)) return
    menuTask.value = taskInfo
    const batch = selectedList.value.length > 1 && selectedList.value.includes(taskInfo)
    itemMenuControl.heart = !batch && taskInfo.isComplate && !!seedId(taskInfo)
    itemMenuControl.sourceDetail = !!musicSdk[taskInfo.metadata.musicInfo.source]?.getMusicDetailPageUrl

    if (taskInfo.isComplate) {
      itemMenuControl.play =
        itemMenuControl.playLater =
        itemMenuControl.file = true
      itemMenuControl.start =
        itemMenuControl.pause = false
    } else if (taskInfo.status === DOWNLOAD_STATUS.ERROR || taskInfo.status === DOWNLOAD_STATUS.PAUSE) {
      itemMenuControl.play =
        itemMenuControl.playLater =
        itemMenuControl.pause =
        itemMenuControl.file = false
      itemMenuControl.start = true
    } else {
      itemMenuControl.play =
        itemMenuControl.playLater =
        itemMenuControl.start =
        itemMenuControl.file = false
      itemMenuControl.pause = true
    }

    menuLocation.x = event.pageX
    menuLocation.y = event.pageY

    if (isShowItemMenu.value) return

    nextTick(() => {
      if (menuTask.value === taskInfo && list.value.includes(taskInfo)) isShowItemMenu.value = true
    })
  }

  const hideMenu = () => {
    menuTask.value = null
    isShowItemMenu.value = false
  }

  watch(activeTab, hideMenu, { flush: 'sync' })
  watch(list, tasks => {
    if (menuTask.value && !tasks.includes(menuTask.value)) hideMenu()
  })

  const menuClick = action => {
    const task = menuTask.value
    hideMenu()
    if (!action || !task) return
    const index = list.value.indexOf(task)
    if (index < 0) return
    const single = !selectedList.value.includes(task)
    switch (action.action) {
      case 'heart':
        startHeart(task)
        break
      case 'start':
        handleStartTask(index, single)
        break
      case 'pause':
        handlePauseTask(index, single)
        break
      case 'file':
        handleOpenFile(index)
        break
      case 'play':
        handlePlayMusic(index)
        break
      case 'playLater':
        handlePlayMusicLater(index, single)
        break
      case 'addTo':
        handleShowMusicAddModal(index, single)
        break
      case 'search':
        handleSearch(index)
        break
      case 'remove':
        handleRemoveTask(index, single)
        break
      case 'sourceDetail':
        handleOpenMusicDetail(index)
    }
  }

  return {
    menuTask,
    menus,
    menuLocation,
    isShowItemMenu,
    showMenu,
    menuClick,
  }
}
