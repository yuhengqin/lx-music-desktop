import { computed, nextTick, reactive, ref, watch } from '@common/utils/vueTools'
import { toOldMusicInfo } from '@renderer/utils'
import music from '@renderer/utils/musicSdk'
import { requestMsg } from '@renderer/utils/message'

const emptyPage = () => ({ page: 1, nextPage: 1, limit: 20, total: 0, list: [], canJumpToLast: true, isLoading: false, isLoadError: false })

export default (props) => {
  const currentMusicInfo = computed(() => {
    const info = props.musicInfo
    return info && 'progress' in info ? info.metadata.musicInfo : info
  })
  const adapter = computed(() => {
    const source = currentMusicInfo.value?.source
    return source && source !== 'local' ? music[source]?.comment : null
  })
  const available = computed(() => !!adapter.value)

  const createPage = method => {
    const state = reactive(emptyPage())
    const container = ref(null)
    const retry = ref(null)
    let controller
    let pagination
    const cancel = () => { controller?.abort() }
    const load = async page => {
      if (!props.show || !available.value) return
      cancel()
      controller = new AbortController()
      const { signal } = controller
      // 重试按钮会立即移除，先把键盘焦点留在评论区。等待期间用户移走焦点就不再调整。
      const panel = container.value
      let trigger = panel?.querySelector?.('button:focus-visible')
      if (trigger && trigger === retry.value) {
        panel.focus({ preventScroll: true })
        trigger = panel
      }
      state.nextPage = page
      state.isLoading = true
      state.isLoadError = false
      const service = adapter.value
      const song = toOldMusicInfo(currentMusicInfo.value)
      let result
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          result = await service[method](song, page, state.limit, { signal, pagination })
          break
        } catch (error) {
          if (signal.aborted) return
          if (attempt < 3 && error.name !== 'AbortError' && error.message !== requestMsg.cancelRequest) continue
          state.isLoading = false
          state.isLoadError = true
          console.warn('评论加载失败', error)
          if (trigger) {
            await nextTick()
            if (!signal.aborted && trigger.matches(':focus-visible')) retry.value?.focus()
          }
          return
        }
      }
      if (signal.aborted) return
      if (trigger?.matches(':focus-visible')) panel.focus({ preventScroll: true })
      state.total = result.total
      state.canJumpToLast = result.canJumpToLast ?? true
      state.page = page
      state.list = result.comments
      state.isLoading = false
      await nextTick()
      if (!signal.aborted) container.value?.scrollTo(0, 0)
    }
    const reset = () => {
      cancel()
      pagination = {}
      Object.assign(state, emptyPage())
      return load(1)
    }
    return { state, container, retry, load, cancel, reset }
  }

  // 两个标签各自翻页、重试。关闭、切歌和卸载同时作废两边的请求。
  const hot = createPage('getHotComment')
  const latest = createPage('getComment')
  const handleShowComment = () => Promise.all([hot.reset(), latest.reset()])
  watch(() => props.show && currentMusicInfo.value, (_, __, cleanup) => {
    cleanup(() => {
      hot.cancel()
      latest.cancel()
    })
    return handleShowComment()
  }, { immediate: true })

  return {
    available,
    currentMusicInfo,
    hotComment: hot.state,
    newComment: latest.state,
    dom_commentHot: hot.container,
    dom_commentNew: latest.container,
    dom_retryHot: hot.retry,
    dom_retryNew: latest.retry,
    handleShowComment,
    handleToggleHotCommentPage: hot.load,
    handleToggleCommentPage: latest.load,
  }
}
