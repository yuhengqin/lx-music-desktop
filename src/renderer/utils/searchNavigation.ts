import { isNavigationFailure, NavigationFailureType, type LocationQueryRaw, type Router } from 'vue-router'
import { addHistoryWord } from '@renderer/store/search/action'

interface SearchNavigationOptions {
  replace?: boolean
  addHistory?: boolean
}

/** 统一的站内搜索提交入口：成功落地后记录搜索历史，重复导航按成功处理。 */
export const submitSearchQuery = async(
  router: Router,
  query: LocationQueryRaw,
  options: SearchNavigationOptions = {},
): Promise<boolean> => {
  // 已在搜索页换词走 replace（与顶部搜索框一致），其他页面发起进入才 push。
  const replace = options.replace ?? router.currentRoute.value.name === 'Search'
  const result = replace
    ? await router.replace({ path: '/search', query })
    : await router.push({ path: '/search', query })
  if (isNavigationFailure(result) && !isNavigationFailure(result, NavigationFailureType.duplicated)) return false
  if (options.addHistory !== false) {
    const text = typeof query.text === 'string' ? query.text.trim() : ''
    if (text) {
      addHistoryWord(text).catch(error => { console.warn('搜索历史保存失败', error) })
    }
  }
  return true
}

/** 搜索框和歌曲菜单提交新词时只沿用当前搜索页的筛选，跨页进入由路由补全默认值。 */
export const submitSearchText = async(router: Router, text: string): Promise<boolean> => {
  const current = router.currentRoute.value
  if (current.name !== 'Search') return submitSearchQuery(router, { text })
  const { source, type } = current.query
  return submitSearchQuery(router, { text, source, type, page: '1' })
}
