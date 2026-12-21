interface CachedList {
  key: string | null
  list: readonly unknown[]
  noItemLabel: string
}

// key 始终对应已写入的行。切页请求尚未结束就退回原页时，也要撤掉加载提示。
export const restoreCachedList = (info: CachedList, key: string): boolean => {
  if (info.key !== key || !info.list.length) return false
  info.noItemLabel = ''
  return true
}
