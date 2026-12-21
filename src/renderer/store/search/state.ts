import { computed, shallowReactive, shallowRef } from '@common/utils/vueTools'
import type { LocationQuery } from 'vue-router'


// 仅在本次运行中保留最后提交的搜索条件，与输入草稿和持久化历史分开。
export const searchQuery = shallowRef<LocationQuery>({})
export const searchText = computed(() => typeof searchQuery.value.text == 'string' ? searchQuery.value.text : '')

export type onlineSource = LX.OnlineSource


export const historyList = shallowReactive<string[]>([])
