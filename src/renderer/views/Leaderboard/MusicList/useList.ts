import { nextTick, ref } from '@common/utils/vueTools'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { getAndSetListDetail } from '@renderer/store/leaderboard/action'
import { listDetailInfo } from '@renderer/store/leaderboard/state'
import { playSongListDetail } from '../action'

const useSearchReturn = createSearchReturn<{ page: number, top: number }>()

export default () => {
  const listRef = ref<any>(null)
  let previous = useSearchReturn(() => ({ page: listDetailInfo.page, top: listRef.value.getScrollTop() }))

  const handlePlayList = (index: number) => {
    void playSongListDetail(listDetailInfo.id, listDetailInfo.list, index)
  }

  const getList = (id: string, page: number) => {
    const restore = previous
    previous = undefined
    void getAndSetListDetail(id, restore?.page ?? page).then(loaded => {
      if (!loaded) return
      void nextTick(() => {
        if (restore) listRef.value?.scrollTo(restore.top)
        else listRef.value?.scrollToTop()
      })
    })
  }

  return {
    listRef,
    listDetailInfo,
    getList,
    handlePlayList,
  }
}
