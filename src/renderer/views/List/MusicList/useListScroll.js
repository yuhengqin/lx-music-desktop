import { onMounted, onBeforeUnmount } from '@common/utils/vueTools'
import { useRoute, useRouter } from '@common/utils/vueRouter'
import { setListPosition, getListPosition } from '@renderer/utils/data'
import { appSetting } from '@renderer/store/setting'
import { parseScrollIndex } from '../scrollIndex'

// 保留旧版以 37px 为一行的数值。ID 只在对应像素值仍匹配时生效，便于旧版往返。
const savedRowHeight = 37
const anchorKey = id => 'playlist-scroll:' + id
const readAnchor = (id, pixels) => {
  try {
    const value = JSON.parse(window.localStorage.getItem(anchorKey(id)) ?? 'null')
    if (value?.pixels === pixels && typeof value.id === 'string') return value.id
  } catch (error) {
    console.warn('歌单位置记录不可用，按原位置恢复', error)
  }
}

export default ({ props, listRef, list, handleRestoreScroll }) => {
  const route = useRoute()
  const router = useRouter()
  let request = 0
  let lastSaved
  let saveTimer
  let sameListAnchor
  const handleScroll = () => {
    // 快速拖动时目标页尚未返回；停稳后再记下 ID，切页和卸载前同步捕获。
    clearTimeout(saveTimer)
    saveTimer = setTimeout(saveListPosition, 150)
  }
  const saveListPosition = () => {
    clearTimeout(saveTimer)
    const pages = list.value
    if (!listRef.value || !pages.active || !pages.total) return
    const position = listRef.value.getRowPosition()
    const song = pages.get(Math.floor(position))
    if (!song || !Number.isFinite(position)) return
    const pixels = position * savedRowHeight
    const id = pages.listId
    sameListAnchor = { pixels, id: song.id, listId: id }
    if (!appSetting['list.isSaveScrollLocation']) return
    if (lastSaved?.pixels === pixels && lastSaved.id === song.id && lastSaved.listId === id) return
    request++
    lastSaved = sameListAnchor
    setListPosition(id, pixels)
    try {
      window.localStorage.setItem(anchorKey(id), JSON.stringify(lastSaved))
    } catch (error) {
      console.warn('无法保存歌单定位歌曲，将按原位置恢复', error)
    }
  }

  const restoreScroll = async(index, isAnimation) => {
    const pages = list.value
    const paged = !Array.isArray(pages)
    const total = paged ? pages.total : pages.length
    if (!total) return
    const current = ++request
    const local = sameListAnchor?.listId === props.listId ? sameListAnchor : null
    sameListAnchor = null
    const valid = () => current === request && pages === list.value && (!paged || pages.active)
    if (index != null) {
      const target = paged ? Math.min(index, total - 1) : index
      listRef.value?.scrollToIndex(target, -150, isAnimation && (!paged || !!pages.get(target)))
      return
    }
    if (!local && !appSetting['list.isSaveScrollLocation']) return
    const pixels = local?.pixels ?? await getListPosition(props.listId)
    if (!valid() || !Number.isFinite(pixels) || pixels <= 0) return
    let position = pixels / savedRowHeight
    const id = local?.id ?? (paged && readAnchor(props.listId, pixels))
    if (id && pages.get(Math.floor(position))?.id !== id) {
      try {
        const latest = await pages.index(id)
        if (latest >= 0) position = latest + position % 1
      } catch (error) {
        if (valid()) pages.fail(error)
        return
      }
    }
    if (valid()) listRef.value?.scrollToRowPosition(paged ? Math.min(position, total - 1) : position)
  }

  onMounted(() => {
    handleRestoreScroll(parseScrollIndex(route.query.scrollIndex), false)
    if (route.query.scrollIndex != null) {
      router.replace({
        path: '/list',
        query: {
          id: props.listId,
          updated: true,
        },
      })
    }
  })
  onBeforeUnmount(() => {
    request++
    clearTimeout(saveTimer)
  })

  return { saveListPosition, handleScroll, restoreScroll }
}
