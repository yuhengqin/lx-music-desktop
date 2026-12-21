import { nextTick, ref } from '@common/utils/vueTools'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { getAndSetListDetail } from '@renderer/store/leaderboard/action'
import { listDetailInfo } from '@renderer/store/leaderboard/state'
import { playSongListDetail } from '../action'

const useSearchReturn = createSearchReturn<number>()

export default () => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getScrollTop() ?? 0)

  const handlePlayList = (index: number) => {
    void playSongListDetail(listDetailInfo.id, listDetailInfo.list, index)
  }

  const getList = async(id: string, page: number) => {
    const restore = pendingScroll
    pendingScroll = undefined
    const loaded = await getAndSetListDetail(id, page)
    if (!loaded) return false
    await nextTick()
    if (restore != null) listRef.value?.scrollTo(restore)
    else listRef.value?.scrollToTop()
    return true
  }

  return {
    listRef,
    listDetailInfo,
    getList,
    handlePlayList,
  }
}
