import { ref, onBeforeUnmount, watch } from '@common/utils/vueTools'
import { beginListPlayback } from '@renderer/core/player/listPlayback'

export default ({ props, list, setSelectedIndex, handlePlayMusic, listRef }) => {
  const isShowSearchBar = ref(false)
  let generation = 0
  let highlightTimer
  const cancelLocation = () => {
    generation++
    clearTimeout(highlightTimer)
    setSelectedIndex(-1)
  }
  const handleShowSearchBar = () => {
    cancelLocation()
    isShowSearchBar.value = true
  }
  watch(() => [props.listId, list.value], cancelLocation, { flush: 'sync' })

  const handleMusicSearchAction = async({ action, data: { id, isPlay } = {} }) => {
    isShowSearchBar.value = false
    if (action !== 'listClick') return
    cancelLocation()
    const request = generation
    const pages = list.value
    const paged = !Array.isArray(pages)
    const isCurrent = isPlay ? beginListPlayback() : null
    const valid = () => request === generation && (!paged || pages.active) && (!isCurrent || isCurrent())
    const getIndex = () => pages.findIndex(m => m.id === id)
    try {
      const targetIndex = paged ? await pages.index(id) : getIndex()
      if (targetIndex < 0 || !valid()) return
      // 跨远页直接跳转，避免动画沿途触发几十个无用请求。
      const animate = !paged || !!pages.get(targetIndex)
      listRef.value.scrollToIndex(targetIndex, -150, animate, status => {
        if (status === 'canceled' || !valid()) return
        setSelectedIndex(paged ? targetIndex : getIndex())
        highlightTimer = setTimeout(() => {
          if (request !== generation) return
          setSelectedIndex(-1)
          if (!isCurrent || !valid()) return
          if (paged || getIndex() >= 0) handlePlayMusic(id)
        }, 600)
      })
    } catch (error) {
      if (paged && valid()) pages.fail(error)
      else if (!paged) throw error
    }
  }

  window.key_event.on('key_mod+f_down', handleShowSearchBar)
  onBeforeUnmount(() => {
    cancelLocation()
    window.key_event.off('key_mod+f_down', handleShowSearchBar)
  })
  return { isShowSearchBar, handleMusicSearchAction }
}
