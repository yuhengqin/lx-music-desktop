import { LIST_IDS } from '@common/constants'
import { allMusicList } from './state'

export const DEFAULT_LIST_CACHE_LIMIT = 12
type ProtectedIds = Iterable<string | null | undefined>

let cacheLimit = DEFAULT_LIST_CACHE_LIMIT
let activeDisplay: { id: string } | null = null
let protectedIdsProvider: (() => ProtectedIds) | null = null
const pins = new Map<string, number>()

export const getListCacheLimit = () => cacheLimit

export const resetListCacheState = () => {
  pins.clear()
  activeDisplay = null
  protectedIdsProvider = null
  cacheLimit = DEFAULT_LIST_CACHE_LIMIT
}

export const touchListCache = (listId: string) => {
  const list = allMusicList.get(listId)
  if (!list) return
  allMusicList.delete(listId)
  allMusicList.set(listId, list)
}

export const evictListCache = (extraProtectedIds?: ProtectedIds) => {
  if (allMusicList.size <= cacheLimit) return
  const protectedIds = new Set([
    LIST_IDS.LOVE, LIST_IDS.TEMP, activeDisplay?.id, ...pins.keys(),
    ...(protectedIdsProvider?.() ?? []),
    ...(extraProtectedIds ?? []),
  ])
  for (const id of allMusicList.keys()) {
    if (allMusicList.size <= cacheLimit) break
    if (!protectedIds.has(id)) allMusicList.delete(id)
  }
}

export const setListCacheLimit = (limit: number) => {
  cacheLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : DEFAULT_LIST_CACHE_LIMIT
  evictListCache()
}

export const registerProtectedListIdsProvider = (provider: (() => ProtectedIds) | null) => {
  protectedIdsProvider = provider
  evictListCache()
}

export const setActiveDisplayListId = (listId: string | null) => {
  const display = listId == null ? null : { id: listId }
  activeDisplay = display
  evictListCache()
  // 旧页面卸载时不能清除新页面的保护，即使两者展示同一歌单。
  return () => {
    if (activeDisplay === display) setActiveDisplayListId(null)
  }
}

export const pinListCache = (listId: string) => {
  pins.set(listId, (pins.get(listId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = pins.get(listId)
    if (count == null) return
    if (count > 1) pins.set(listId, count - 1)
    else {
      pins.delete(listId)
      evictListCache()
    }
  }
}
