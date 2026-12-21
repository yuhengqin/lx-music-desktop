import { onBeforeRouteLeave, useRoute } from '@common/utils/vueRouter'

// 各视图只暂存进入搜索前的非路由状态，不写入启动记录，也不保留后台组件和快捷键。
export const createSearchReturn = <T>() => {
  let saved: { path: string, value: T } | undefined
  return (capture: () => T) => {
    const previous = saved?.path == useRoute().fullPath ? saved.value : undefined
    saved = undefined
    onBeforeRouteLeave((to, from) => {
      if (to.name == 'Search') saved = { path: from.fullPath, value: capture() }
    })
    return previous
  }
}
