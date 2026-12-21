import { computed, shallowReactive, shallowRef } from '@common/utils/vueTools'
import type { LocationQuery } from 'vue-router'


// 「上次搜索」只保留最近一次搜索页路由的完整条件；当前查询由已确认的路由决定，输入草稿由搜索控件维护。
export const lastSearchQuery = shallowRef<LocationQuery>({})
export const lastSearchText = computed(() => typeof lastSearchQuery.value.text == 'string' ? lastSearchQuery.value.text : '')

export type onlineSource = LX.OnlineSource


export const historyList = shallowReactive<string[]>([])

export type SearchRefreshNotice = 'load-partial' | 'refresh-partial' | 'refresh-failed'
// 仅由当前挂载的搜索列表写入；普通加载或切换查询时清除。
export const searchRefreshNotice = shallowRef<SearchRefreshNotice | null>(null)
