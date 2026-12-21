import { reactive } from '@common/utils/vueTools'
import type { Router } from 'vue-router'
import { createNavigationHistoryTracker } from './navigationHistory'
import { clearAllVisitState, clearVisitStateAt, clearVisitStateFrom } from './visitState'

// 应用只观察 Vue Router 已确认的导航结果与当前历史条目的相邻记录，
// 前进、后退由 Vue Router 处理，应用不维护第二套导航栈。
const tracker = createNavigationHistoryTracker()

export const navigationState = reactive({
  canGoBack: false,
  canGoForward: false,
  ready: false,
})

let routerRef: Router | null = null

export const getConfirmedHistoryPosition = () => tracker.getCurrentPosition()

export const initNavigation = (router: Router) => {
  routerRef = router
  router.beforeEach(() => {
    tracker.beforeNavigation(window.history.state)
  })
  router.afterEach((to, from, failure) => {
    if (failure) return
    const update = tracker.afterNavigation(window.history.state, !!to.name)
    if (update.kind === 'ignore' || update.position == null) return
    if (update.kind === 'start') clearAllVisitState()
    else if (update.kind === 'replace') clearVisitStateAt(update.position)
    else if (update.kind === 'push') clearVisitStateFrom(update.position)
    navigationState.canGoBack = update.canGoBack
    navigationState.canGoForward = update.canGoForward
    navigationState.ready = true
  })
}

export const goBack = () => {
  if (!navigationState.canGoBack) return false
  void routerRef?.back()
  return true
}

export const goForward = () => {
  if (!navigationState.canGoForward) return false
  void routerRef?.forward()
  return true
}
