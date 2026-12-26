import { LIST_IDS } from '@common/constants'
import { allMusicList } from './state'

export const DEFAULT_LIST_CACHE_LIMIT = 12
// 兼容整单入口只缓存小列表，按每条约 1 KiB 估算，避免为了计量再次串行化完整 meta。
const trackBudget = 8192
type ProtectedIds = Iterable<string | null | undefined>

let cacheLimit = DEFAULT_LIST_CACHE_LIMIT
let activeDisplay: { id: string } | null = null
let activeSearch: { id: string } | null = null
let protectedIdsProvider: (() => ProtectedIds) | null = null
const pins = new Map<string, number>()

export const getListCacheLimit = () => cacheLimit

export const resetListCacheState = () => {
  pins.clear()
  activeDisplay = null
  activeSearch = null
  protectedIdsProvider = null
  cacheLimit = DEFAULT_LIST_CACHE_LIMIT
}

export const touchListCache = (listId: string) => {
  const list = allMusicList.get(listId)
  if (!list) return
  allMusicList.delete(listId)
  allMusicList.set(listId, list)
}

const protectedLists = (extra?: ProtectedIds) => new Set([
  LIST_IDS.LOVE, LIST_IDS.TEMP, activeDisplay?.id, ...pins.keys(),
  ...(protectedIdsProvider?.() ?? []),
  ...(extra ?? []),
])

export const trimListCache = () => {
  const keep = protectedLists()
  for (const id of allMusicList.keys()) {
    if (!keep.has(id)) allMusicList.delete(id)
  }
  return activeDisplay?.id ?? null
}

export const evictListCache = (extraProtectedIds?: ProtectedIds) => {
  let tracks = 0
  for (const [id, items] of allMusicList) {
    if (id !== LIST_IDS.TEMP) tracks += items.length
  }
  if (tracks <= trackBudget && allMusicList.size <= cacheLimit) return
  const protectedIds = protectedLists(extraProtectedIds)
  for (const [id, items] of allMusicList) {
    if (items.length > trackBudget && id !== LIST_IDS.TEMP && !pins.has(id)) {
      allMusicList.delete(id)
      tracks -= items.length
    }
  }
  for (const [id, items] of allMusicList) {
    if (tracks <= trackBudget && allMusicList.size <= cacheLimit) break
    if (protectedIds.has(id) && (tracks <= trackBudget || id === LIST_IDS.TEMP || pins.has(id))) continue
    allMusicList.delete(id)
    tracks -= items.length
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

// 仍在浏览歌单不代表搜索框还开着。仅让未结束的搜索保留索引。
export const getActiveSearchId = () => activeSearch?.id ?? null

export const keepSearchIndex = (id: string) => {
  const current = activeSearch = { id }
  return () => {
    if (activeSearch === current) activeSearch = null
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
