import { nextTick, ref } from '@common/utils/vueTools'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { getAndSetListDetail } from '@renderer/store/songList/action'
import { listDetailInfo } from '@renderer/store/songList/state'
import { playSongListDetail } from './action'

const useSearchReturn = createSearchReturn<{ page: number, top: number }>()

export default () => {
  const listRef = ref<any>(null)
  let previous = useSearchReturn(() => ({ page: listDetailInfo.page, top: listRef.value.getScrollTop() }))

  const getListData = async(source: LX.OnlineSource, id: string, page: number, refresh: boolean) => {
    const restore = previous
    previous = undefined
    await getAndSetListDetail(id, source, restore?.page ?? page, refresh)
    await nextTick()
    if (restore) listRef.value?.scrollTo(restore.top)
    else listRef.value?.scrollToTop()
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
