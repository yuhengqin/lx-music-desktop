import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from '@common/utils/vueRouter'
import { getConfirmedHistoryPosition } from '@renderer/utils/navigation'
import { clearVisitScopeAt, consumeVisitState, saveVisitState } from '@renderer/utils/visitState'

// 各视图只暂存本次运行内的非路由状态（滚动位置、活动标签等），不写入启动记录。
// 以已确认的历史位置区分多次访问：即使 fullPath 相同，也能分别恢复。
let scopeSequence = 0
const keyedScopes = new Map<string, symbol>()

export const createSearchReturn = <T>(key?: string) => {
  // `<script setup>` 顶层的调用每次渲染都会重新执行；具名 key 让同一路由视图跨实例共享暂存域。
  let scope: symbol
  if (key) {
    scope = keyedScopes.get(key) ?? Symbol(key)
    keyedScopes.set(key, scope)
  } else {
    scope = Symbol('visit-state-' + (++scopeSequence))
  }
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
