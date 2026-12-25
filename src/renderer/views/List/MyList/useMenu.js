import { startHeart } from '@renderer/core/player/heartMode'
import { computed, ref, reactive, nextTick } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { userLists, defaultList, loveList, fetchingListStatus } from '@renderer/store/list/state'
import musicSdk from '@renderer/utils/musicSdk'
import { addLocalFile } from './actions'

export default ({
  emit,

  handleRename,
  handleDuplicateList,
  handleSortList,
  handleOpenSourceDetailPage,
  handleImportList,
  handleExportList,
  handleUpdateSourceList,
  handleRemove,
}) => {
  const rightClickItemId = ref(null)
  const menuControl = reactive({
    rename: true,
    duplicate: true,
    sort: true,
    local_file: true,
    sourceDetail: true,
    import: true,
    export: true,
    syncId: null,
    remove: true,
  })
  const t = useI18n()
  const menuLocation = reactive({ x: 0, y: 0 })
  const isShowMenu = ref(false)

  const menus = computed(() => {
    return [
      { name: t('heart_play'), action: 'heart' },
      {
        name: t('lists__rename'),
        action: 'rename',
        disabled: !menuControl.rename,
      },
      {
        name: t('lists__sort_list'),
        action: 'sort',
        disabled: !menuControl.sort,
      },
      {
        name: t('lists__duplicate'),
        action: 'duplicate',
        disabled: !menuControl.duplicate,
      },
      {
        name: t('lists__select_local_file'),
        action: 'local_file',
        disabled: !menuControl.local_file,
      },
      {
        name: t('lists__sync_action'),
        action: 'sync',
        disabled: !menuControl.syncId || !!fetchingListStatus[menuControl.syncId],
      },
      {
        name: t('lists__source_detail'),
        action: 'sourceDetail',
        disabled: !menuControl.sourceDetail,
      },
      {
        name: t('lists__import'),
        action: 'import',
        disabled: !menuControl.export,
      },
      {
        name: t('lists__export'),
        action: 'export',
        disabled: !menuControl.export,
      },
      {
        name: t('lists__remove'),
        action: 'remove',
        disabled: !menuControl.remove,
      },
    ]
  })

  const assertSupportDetail = (source, index) => {
    if (source) {
      const { sourceListId } = userLists[index]
      if (sourceListId) {
        if (/board__/.test(sourceListId)) {
          // const id = sourceListId.replace(/board__/, '')
          return !!musicSdk[source]?.leaderboard?.getDetailPageUrl
        } else {
          return !!musicSdk[source]?.songList?.getDetailPageUrl
        }
      }
    }
    return false
  }

  const showMenu = (event, index) => {
    const target = getListInfo(index)
    if (!target) return
    rightClickItemId.value = target.id
    let source
    switch (index) {
      case -1:
      case -2:
        menuControl.rename = false
        menuControl.remove = false
        menuControl.syncId = null
        break
      default:
        menuControl.rename = true
        menuControl.remove = true
        source = userLists[index].source
        menuControl.syncId = source && userLists[index].sourceListId && musicSdk[source]?.songList ? userLists[index].id : null
        break
    }
    // menuControl.sort = !!getList(this.getTargetListInfo(index)?.id).length
    menuControl.sourceDetail = assertSupportDetail(source, index)

    menuLocation.x = event.pageX
    menuLocation.y = event.pageY

    if (isShowMenu.value) return
    emit('show-menu')
    nextTick(() => {
      if (rightClickItemId.value === target.id) isShowMenu.value = true
    })
  }

  const getListInfo = (index) => {
    let list
    switch (index) {
      case -2:
        list = defaultList
        break
      case -1:
        list = loveList
        break
      default:
        list = userLists[index]
        if (!list) return null
        break
    }
    return list
  }

  const menuClick = (action) => {
    const id = rightClickItemId.value
    rightClickItemId.value = null
    isShowMenu.value = false
    if (!id || !action) return
    const index = id === defaultList.id ? -2 : id === loveList.id ? -1 : userLists.findIndex(list => list.id === id)
    const listInfo = getListInfo(index)
    if (listInfo?.id !== id) return
    switch (action.action) {
      case 'heart':
        startHeart({ local: id })
        break
      case 'rename':
        handleRename(index)
        break
      case 'duplicate':
        handleDuplicateList(listInfo)
        break
      case 'sort':
        handleSortList(listInfo)
        break
      case 'local_file':
        addLocalFile(listInfo)
        break
      case 'sourceDetail':
        handleOpenSourceDetailPage(listInfo)
        break
      case 'import':
        handleImportList(listInfo, index)
        break
      case 'export':
        handleExportList(listInfo)
        break
      case 'sync':
        if (listInfo?.id === menuControl.syncId && !fetchingListStatus[listInfo.id]) handleUpdateSourceList(listInfo)
        break
      case 'remove':
        handleRemove(listInfo)
        break
    }
  }

  return {
    rightClickItemId,
    menus,
    menuLocation,
    isShowMenu,
    showMenu,
    menuClick,
  }
}
