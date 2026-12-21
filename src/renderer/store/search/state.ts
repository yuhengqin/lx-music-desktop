import { computed, shallowReactive, shallowRef } from '@common/utils/vueTools'
import type { LocationQuery } from 'vue-router'


// 「上次搜索」只保留最近一次搜索页路由的完整条件；当前查询由已确认的路由决定，输入草稿由搜索控件维护。
export const lastSearchQuery = shallowRef<LocationQuery>({})
export const lastSearchText = computed(() => typeof lastSearchQuery.value.text == 'string' ? lastSearchQuery.value.text : '')

export type onlineSource = LX.OnlineSource


export const historyList = shallowReactive<string[]>([])
