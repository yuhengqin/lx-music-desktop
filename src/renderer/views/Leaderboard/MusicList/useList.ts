import { nextTick, onBeforeUnmount, ref, watch } from '@common/utils/vueTools'
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import {
  clearListDetail,
  getAndSetListDetail,
  getBoardsList,
  getListDetail,
  setBoard,
  setListDetail,
} from '@renderer/store/leaderboard/action'
import { listDetailInfo } from '@renderer/store/leaderboard/state'
import { playSongListDetail } from '../action'

const useSearchReturn = createSearchReturn<number>()

export interface LeaderboardFeedback {
  textKey: 'refresh__failed' | 'refresh__board_invalid'
  kind: 'failed' | 'info'
  retry: boolean
}

export default (props: { source: LX.OnlineSource, boardId?: string, page: number }) => {
  const listRef = ref<any>(null)
  let pendingScroll = useSearchReturn(() => listRef.value?.getRowPosition() ?? 0)
  let loadId = 0
  let refreshRequest: AbortController | undefined
  const loading = ref(false)
  const refreshing = ref(false)
  const feedback = ref<LeaderboardFeedback | null>(null)

  const handlePlayList = (index: number) => {
    void playSongListDetail(listDetailInfo.id, listDetailInfo.list, index)
  }

  const getList = async(id: string, page: number) => {
    const current = ++loadId
    refreshRequest?.abort()
    refreshRequest = undefined
    const restore = pendingScroll
    pendingScroll = undefined
    feedback.value = null
    refreshing.value = false
    loading.value = true
    const loaded = await getAndSetListDetail(id, page)
    if (current !== loadId) return false
    loading.value = false
    if (!loaded) return false
    await nextTick()
    if (current !== loadId) return false
    if (restore != null) listRef.value?.scrollToRowPosition(restore)
    else listRef.value?.scrollToTop()
    return true
  }

  const refresh = async(source: LX.OnlineSource, boardId: string, page: number) => {
    if (!source || !boardId || loading.value || refreshing.value) return
    const current = ++loadId
    const controller = new AbortController()
    refreshRequest = controller
    refreshing.value = true
    feedback.value = null
    const top = listRef.value?.getRowPosition() ?? 0
    try {
      // 先校验榜单目录，再取当前页；两者都成功后才一起替换。
      const boardList = await getBoardsList(source)
      if (current !== loadId) return
      if (!boardList || !Array.isArray(boardList.list)) throw new Error('榜单目录数据无效')
      if (!boardList.list.some(item => item.id === boardId)) {
        // 目录已经变化：先更新目录供重选，旧页保留并明确提示。
        setBoard(boardList, source)
        feedback.value = { textKey: 'refresh__board_invalid', kind: 'info', retry: false }
        return
      }
      const result = await getListDetail(boardId, page, true, () => current === loadId, controller.signal)
      if (current !== loadId) return
      if (!result || !Array.isArray(result.list)) throw new Error('榜单歌曲数据无效')
      setBoard(boardList, source)
      setListDetail({ ...result, source: result.source ?? source }, boardId, page)
      await nextTick()
      if (current !== loadId) return
      listRef.value?.scrollToRowPosition(top)
    } catch (error) {
      if (current !== loadId) return
      console.log(error)
      feedback.value = { textKey: 'refresh__failed', kind: 'failed', retry: true }
    } finally {
      if (current === loadId) {
        refreshing.value = false
        refreshRequest = undefined
      }
    }
  }

  const invalidate = () => {
    loadId++
    refreshRequest?.abort()
    refreshRequest = undefined
    loading.value = false
    refreshing.value = false
    feedback.value = null
  }

  watch([() => props.source, () => props.boardId, () => props.page], ([source, boardId, page]) => {
    // 换平台后，目录可能还未返回，甚至加载失败。不能等新榜选中后才作废旧请求。
    if (!source || !boardId?.startsWith(source + '__')) {
      invalidate()
      clearListDetail()
      return
    }
    getList(boardId, page).catch(error => { console.warn('排行榜加载失败', error) })
  }, { immediate: true })

  onBeforeUnmount(invalidate)

  return {
    listRef,
    listDetailInfo,
    loading,
    refreshing,
    feedback,
    refresh,
    handlePlayList,
  }
}
