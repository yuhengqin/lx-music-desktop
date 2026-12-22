import { nextTick, onBeforeUnmount, ref } from '@common/utils/vueTools'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { getAndSetListDetail } from '@renderer/store/songList/action'
import { listDetailInfo } from '@renderer/store/songList/state'
import { playSongListDetail } from './action'

const useSearchReturn = createSearchReturn<number>()

export default () => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getRowPosition() ?? 0)
  let loadId = 0
  const loading = ref(false)
  const refreshing = ref(false)
  const feedback = ref<null | { kind: 'failed', retry: boolean }>(null)

  const getListData = async(source: LX.OnlineSource, id: string, page: number, force: boolean) => {
    const current = ++loadId
    const restore = pendingScroll
    pendingScroll = undefined
    feedback.value = null
    refreshing.value = false
    loading.value = true
    const status = await getAndSetListDetail(id, source, page, false, force)
    if (current !== loadId) return false
    loading.value = false
    if (status !== 'success') return false
    await nextTick()
    if (current !== loadId) return false
    if (restore != null) listRef.value?.scrollToRowPosition(restore)
    else listRef.value?.scrollToTop()
    return true
  }

  const refresh = async(source: LX.OnlineSource, id: string, page: number) => {
    if (!source || !id || loading.value || refreshing.value) return
    const current = ++loadId
    refreshing.value = true
    feedback.value = null
    const top = listRef.value?.getRowPosition() ?? 0
    const status = await getAndSetListDetail(id, source, page, true)
    if (current !== loadId) return
    refreshing.value = false
    if (status === 'failed') {
      feedback.value = { kind: 'failed', retry: true }
      return
    }
    if (status !== 'success') return
    await nextTick()
    if (current !== loadId) return
    listRef.value?.scrollToRowPosition(top)
  }

  const handlePlayList = (index: number) => {
    void playSongListDetail(listDetailInfo.id, listDetailInfo.source, listDetailInfo.list, index)
  }

  onBeforeUnmount(() => {
    loadId++
    loading.value = false
    refreshing.value = false
  })

  return {
    listRef,
    listDetailInfo,
    loading,
    refreshing,
    feedback,
    getListData,
    refresh,
    handlePlayList,
  }
}
