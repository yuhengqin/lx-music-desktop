// 本次运行内的页面暂存：以已确认的历史位置隔离多次访问，不写入启动记录。
// 位置会在后退后新开页面时被 Vue Router 复用，因此新 push 需要丢弃旧的前进暂存。

export type VisitScope = symbol

interface VisitRecord {
  fullPath: string
  value: unknown
}

const visits = new Map<number, Map<VisitScope, VisitRecord>>()

export const saveVisitState = (scope: VisitScope, position: number, fullPath: string, value: unknown) => {
  let records = visits.get(position)
  if (!records) {
    records = new Map()
    visits.set(position, records)
  }
  records.set(scope, { fullPath, value })
}

/** 访问命中后立即取出，后续数据更新不会重复还原旧位置。 */
export const consumeVisitState = <T>(scope: VisitScope, position: number, fullPath: string): T | undefined => {
  const records = visits.get(position)
  if (!records) return
  const record = records.get(scope)
  if (!record) return
  records.delete(scope)
  if (!records.size) visits.delete(position)
  if (record.fullPath !== fullPath) return
  return record.value as T
}

export const clearVisitScopeAt = (scope: VisitScope, position: number) => {
  const records = visits.get(position)
  if (!records) return
  records.delete(scope)
  if (!records.size) visits.delete(position)
}

export const clearVisitStateAt = (position: number) => {
  visits.delete(position)
}

export const clearVisitStateFrom = (position: number) => {
  for (const key of [...visits.keys()]) {
    if (key >= position) visits.delete(key)
  }
}

export const clearAllVisitState = () => {
  visits.clear()
}
