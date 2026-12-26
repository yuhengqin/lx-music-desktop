import { computed, watch, ref, onBeforeUnmount } from '@common/utils/vueTools'
import { useSongRowHeight } from '@renderer/utils/compositions/useSongRowHeight'

const useKeyEvent = ({ listRef, handleSelectAllData }) => {
  const keyEvent = {
    isShiftDown: false,
    isModDown: false,
  }

  const handle_key_shift_down = () => {
    keyEvent.isShiftDown ||= true
  }
  const handle_key_shift_up = () => {
    keyEvent.isShiftDown &&= false
  }
  const handle_key_mod_down = () => {
    keyEvent.isModDown ||= true
  }
  const handle_key_mod_up = () => {
    keyEvent.isModDown &&= false
  }
  const handle_key_mod_a_down = ({ event }) => {
    if (event.target.tagName == 'INPUT' || document.activeElement != listRef.value?.$el) return
    event.preventDefault()
    if (event.repeat) return
    keyEvent.isModDown = false
    handleSelectAllData()
  }

  onBeforeUnmount(() => {
    window.key_event.off('key_shift_down', handle_key_shift_down)
    window.key_event.off('key_shift_up', handle_key_shift_up)
    window.key_event.off('key_mod_down', handle_key_mod_down)
    window.key_event.off('key_mod_up', handle_key_mod_up)
    window.key_event.off('key_mod+a_down', handle_key_mod_a_down)
  })
  window.key_event.on('key_shift_down', handle_key_shift_down)
  window.key_event.on('key_shift_up', handle_key_shift_up)
  window.key_event.on('key_mod_down', handle_key_mod_down)
  window.key_event.on('key_mod_up', handle_key_mod_up)
  window.key_event.on('key_mod+a_down', handle_key_mod_a_down)

  return keyEvent
}

export default ({ listRef, list, activeTab }) => {
  const selection = ref([])
  const visible = computed(() => new Set(list.value))
  // 列表变更和点击可以发生在同一轮更新，提交时只读取仍可见的原任务。
  const selectedList = computed(() => selection.value.filter(task => visible.value.has(task)))
  let anchor
  const listItemHeight = useSongRowHeight()

  const removeAllSelect = () => {
    selection.value = []
    anchor = null
  }
  const handleSelectAllData = () => {
    selection.value = [...list.value]
    anchor = list.value[0]
  }
  const keyEvent = useKeyEvent({ handleSelectAllData, listRef })

  const handleSelectData = clickIndex => {
    const task = list.value[clickIndex]
    if (keyEvent.isShiftDown) {
      const start = list.value.indexOf(anchor)
      if (!selectedList.value.length || start < 0) {
        selection.value = [task]
        anchor = task
      } else if (start === clickIndex) {
        removeAllSelect()
      } else {
        const range = list.value.slice(Math.min(start, clickIndex), Math.max(start, clickIndex) + 1)
        selection.value = start < clickIndex ? range : range.reverse()
      }
    } else if (keyEvent.isModDown) {
      anchor = task
      const index = selection.value.indexOf(task)
      if (index < 0) {
        selection.value.push(task)
      } else {
        selection.value.splice(index, 1)
      }
    } else if (selectedList.value.length) {
      removeAllSelect()
    }
  }

  watch(activeTab, removeAllSelect, { flush: 'sync' })
  watch(list, () => {
    if (selection.value.length !== selectedList.value.length) selection.value = selectedList.value
    if (anchor && !visible.value.has(anchor)) anchor = selectedList.value[0]
  })

  return {
    selectedList,
    listItemHeight,
    removeAllSelect,
    handleSelectData,
  }
}
