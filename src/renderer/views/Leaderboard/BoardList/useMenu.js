import { computed, ref, reactive, shallowRef, watch } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { findCollectedSourceList, isCollectingSourceList } from '@renderer/store/list/collectSourceList'
import { fetchingListStatus } from '@renderer/store/list/state'
import { promptSyncSourceList } from '@renderer/store/list/syncSourceList'
import { getBoardListId, playSongListDetail } from '../action'

export default ({ emit, list, props }) => {
  const t = useI18n()
  const menuLocation = reactive({ x: 0, y: 0 })
  const isShowMenu = ref(false)
  const menuBoard = shallowRef()
  const targetId = computed(() => menuBoard.value && getBoardListId(menuBoard.value.id))
  const collecting = computed(() => !!targetId.value && isCollectingSourceList(props.source, targetId.value))
  const collectedList = computed(() => targetId.value && !collecting.value && findCollectedSourceList(props.source, targetId.value))

  const menus = computed(() => [
    { name: t('list__play_all'), action: 'play' },
    collectedList.value
      ? { name: t('lists__sync_action'), action: 'update', disabled: !!fetchingListStatus[collectedList.value.id] }
      : { name: t(collecting.value ? 'list__collecting' : 'list__collect'), action: 'collect', disabled: collecting.value },
  ])

  const showMenu = (event, board) => {
    menuBoard.value = board
    menuLocation.x = event.pageX
    menuLocation.y = event.pageY
    emit('show-menu')
    isShowMenu.value = true
  }

  const hideMenu = () => {
    isShowMenu.value = false
    menuBoard.value = undefined
  }
  watch(list, hideMenu)

  const handleMenuClick = (action) => {
    const board = menuBoard.value
    const saved = collectedList.value
    const busy = collecting.value
    hideMenu()
    if (!board || !action || action.disabled) return
    switch (action.action) {
      case 'play':
        return playSongListDetail(board.id)
      case 'collect':
        if (!busy && !saved) emit('collect', board)
        break
      case 'update':
        if (saved && !fetchingListStatus[saved.id]) return promptSyncSourceList(saved)
        break
    }
  }

  return { menus, menuLocation, menuBoard, isShowMenu, showMenu, hideMenu, handleMenuClick }
}
