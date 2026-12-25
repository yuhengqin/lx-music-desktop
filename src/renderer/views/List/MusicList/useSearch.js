import { ref, onBeforeUnmount, watch } from '@common/utils/vueTools'
import { beginListPlayback } from '@renderer/core/player/listPlayback'

export default ({ props, list, setSelectedIndex, handlePlayMusic, listRef }) => {
  const isShowSearchBar = ref(false)
  const searchList = ref([])

  const handleShowSearchBar = () => {
    isShowSearchBar.value = true
  }

  let generation = 0
  let highlightTimer
  const cancelLocation = () => {
    generation++
    clearTimeout(highlightTimer)
    setSelectedIndex(-1)
  }
  watch(() => props.listId, cancelLocation, { flush: 'sync' })

  const handleMusicSearchAction = ({ action, data: { id, isPlay } = {} }) => {
    isShowSearchBar.value = false
    if (action !== 'listClick') return
    cancelLocation()
    const getIndex = () => list.value.findIndex(m => m.id === id)
    const targetIndex = getIndex()
    if (targetIndex < 0) return
    const request = generation
    const isCurrent = isPlay ? beginListPlayback() : null
    listRef.value.scrollToIndex(targetIndex, -150, true, status => {
      if (status === 'canceled' || request !== generation || (isCurrent && !isCurrent())) return
      setSelectedIndex(getIndex())
      highlightTimer = setTimeout(() => {
        if (request !== generation) return
        setSelectedIndex(-1)
        if (!isCurrent?.()) return
        if (getIndex() >= 0) handlePlayMusic(id)
      }, 600)
    })
  }

  window.key_event.on('key_mod+f_down', handleShowSearchBar)

  onBeforeUnmount(() => {
    cancelLocation()
    window.key_event.off('key_mod+f_down', handleShowSearchBar)
  })

  return {
    isShowSearchBar,
    searchList,
    handleMusicSearchAction,
  }
}
