import { ref, onBeforeUnmount } from '@common/utils/vueTools'

export default ({ list, setSelectedIndex, handlePlayMusic, listRef }) => {
  const isShowSearchBar = ref(false)
  const searchList = ref([])

  const handleShowSearchBar = () => {
    isShowSearchBar.value = true
  }

  const handleMusicSearchAction = ({ action, data: { id, index, isPlay } = {} }) => {
    isShowSearchBar.value = false
    if (action !== 'listClick') return
    const getIndex = () => id != null ? list.value.findIndex(m => m.id === id) : index
    const targetIndex = getIndex()
    if (targetIndex < 0) return
    listRef.value.scrollToIndex(targetIndex, -150, true, () => {
      setSelectedIndex(getIndex())
      setTimeout(() => {
        setSelectedIndex(-1)
        if (!isPlay) return
        const playIndex = getIndex()
        if (playIndex >= 0) handlePlayMusic(playIndex)
      }, 600)
    })
  }

  window.key_event.on('key_mod+f_down', handleShowSearchBar)

  onBeforeUnmount(() => {
    window.key_event.off('key_mod+f_down', handleShowSearchBar)
  })

  return {
    isShowSearchBar,
    searchList,
    handleMusicSearchAction,
  }
}
