import { nextTick, ref } from '@common/utils/vueTools'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { getAndSetListDetail } from '@renderer/store/songList/action'
import { listDetailInfo } from '@renderer/store/songList/state'
import { playSongListDetail } from './action'

const useSearchReturn = createSearchReturn<number>()

export default () => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getScrollTop() ?? 0)
  let loadId = 0

  const getListData = async(source: LX.OnlineSource, id: string, page: number, refresh: boolean) => {
    const current = ++loadId
    const restore = pendingScroll
    pendingScroll = undefined
    try {
      await getAndSetListDetail(id, source, page, refresh)
    } catch (error) {
      console.log(error)
    }
    if (current !== loadId) return false
    await nextTick()
    if (current !== loadId) return false
    if (restore != null) listRef.value?.scrollTo(restore)
    else listRef.value?.scrollToTop()
    return true
  }

  const handlePlayList = (index: number) => {
    void playSongListDetail(listDetailInfo.id, listDetailInfo.source, listDetailInfo.list, index)
  }


  return {
    listRef,
    listDetailInfo,
    getListData,
    handlePlayList,
  }
}
