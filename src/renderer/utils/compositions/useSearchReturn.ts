import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from '@common/utils/vueRouter'
import { getConfirmedHistoryPosition } from '@renderer/utils/navigation'
import { clearVisitScopeAt, consumeVisitState, saveVisitState } from '@renderer/utils/visitState'

// 各视图只暂存本次运行内的非路由状态（滚动位置、活动标签等），不写入启动记录。
// 以已确认的历史位置区分多次访问：即使 fullPath 相同，也能分别恢复。
export const createSearchReturn = <T>() => {
  const scope: symbol = Symbol('visit-state')
  return (capture: () => T): T | undefined => {
    const route = useRoute()
    const position = getConfirmedHistoryPosition()
    const previous = position == null
      ? undefined
      : consumeVisitState<T>(scope, position, route.fullPath)

    onBeforeRouteLeave((to, from) => {
      const current = getConfirmedHistoryPosition()
      if (current == null) return
      saveVisitState(scope, current, from.fullPath, capture())
    })
    onBeforeRouteUpdate(() => {
      const current = getConfirmedHistoryPosition()
      if (current != null) clearVisitScopeAt(scope, current)
    })
    return previous
  }
}
