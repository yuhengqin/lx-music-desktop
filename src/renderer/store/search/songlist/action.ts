import { markRawList } from '@common/utils/vueTools'
import music from '@renderer/utils/musicSdk'
import { PlatformLruCache, runDedupedRequest, validatePage } from '../platformCache'
import { rankSongLists } from './ranking'

import type { ListInfoItem } from './state'
import { sources, listInfos } from './state'

interface SearchResult {
  list: ListInfoItem[]
  limit: number
  total: number
  source: LX.OnlineSource
}

export type SearchOutcomeStatus = 'success' | 'partial' | 'failed' | 'stale'

export interface SearchOutcome {
  status: SearchOutcomeStatus
  list: ListInfoItem[]
  failedSources?: LX.OnlineSource[]
}

export interface SearchRequestOptions {
  force?: boolean
  signal?: AbortSignal
  mergeWindowMs?: number
  onProgress?: (outcome: SearchOutcome) => void
}


// 歌曲和歌单共用首批窗口。慢源只合并相邻返回，不推迟最后一批。
const tailWindowMs = 50
export const mergePlatforms = async<T extends { list: unknown[] }, R>(
  platforms: LX.OnlineSource[],
  load: (source: LX.OnlineSource) => Promise<T>,
  signal: AbortSignal,
  mergeWindowMs: number | undefined,
  apply: (results: T[], failed: LX.OnlineSource[], first: boolean) => R,
  fail: () => R,
  stale: () => R,
  hasItems: (data: T) => boolean = data => data.list.length > 0,
): Promise<R> => {
  if (signal.aborted) return stale()
  const results = new Map<LX.OnlineSource, T>()
  const failed = new Set<LX.OnlineSource>()
  let first = true
  let windowElapsed = false
  let hasResults = false
  const publish = () => {
    // 始终按平台顺序聚合，避免响应顺序改变排序和分组。
    const outcome = apply(platforms.filter(id => results.has(id)).map(id => results.get(id)!), platforms.filter(id => failed.has(id)), first)
    first = false
    return outcome
  }
  const batch = { next: Promise.withResolvers<boolean>() }
  const wake = () => { batch.next.resolve(true) }
  // 默认从发起算最多合并 100 ms。一个有效来源只等 30 ms，第二个有效来源到达即可展示。
  let firstTimer: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(wake, mergeWindowMs ?? 100)
  signal.addEventListener('abort', wake, { once: true })
  try {
    const done = Promise.all(platforms.map(async source => {
      let data: T
      try {
        data = await load(source)
      } catch (error) {
        if (!signal.aborted) console.log(error)
        failed.add(source)
        return
      }
      results.set(source, data)
      if (!hasItems(data)) return
      hasResults = true
      if (signal.aborted || results.size + failed.size === platforms.length) return
      if (!windowElapsed) {
        if (mergeWindowMs == null) {
          if (firstTimer) wake()
          else firstTimer = setTimeout(wake, 30)
        }
        return
      }
      // 窗口内全空时，首个有效来源立即解锁。其后以第一个慢源为起点限时合并。
      if (first) wake()
      else timer ??= setTimeout(wake, tailWindowMs)
    }))
    while (await Promise.race([done, batch.next.promise]) === true) {
      if (signal.aborted) return stale()
      if (results.size + failed.size === platforms.length) break
      clearTimeout(firstTimer)
      clearTimeout(timer)
      timer = undefined
      batch.next = Promise.withResolvers<boolean>()
      windowElapsed = true
      if (hasResults) publish()
    }
    if (signal.aborted) return stale()
    if (failed.size && !hasResults) return fail()
    return publish()
  } finally {
    windowElapsed = false
    signal.removeEventListener('abort', wake)
    clearTimeout(firstTimer)
    clearTimeout(timer)
  }
}

// 只保留当前聚合查询的分页上限。首次恢复到中间页或来源请求失败时，页数未知。
let pagination: { text: string, limit: number, maxPages: Map<LX.OnlineSource, number> } | undefined

const setLists = (results: SearchResult[], page: number, text: string, maxPages: Map<LX.OnlineSource, number>): ListInfoItem[] => {
  let totals = []
  let limit = 0
  for (const source of results) {
    totals.push(source.total)
    if (source.limit > 0 && Number.isFinite(source.total) && source.total >= 0) {
      maxPages.set(source.source, Math.ceil(source.total / source.limit))
    }
    limit = Math.max(source.limit, limit)
  }
  const list = markRawList(rankSongLists(results, text))

  let listInfo = listInfos.all
  const total = Math.max(0, ...totals)
  if (page == 1 || (total && list.length)) listInfo.total = total
  else listInfo.total = limit * page
  listInfo.page = page
  listInfo.list = list
  pagination = { text, limit: listInfo.limit, maxPages }
  if (text && !list.length) listInfo.noItemLabel = window.i18n.t('no_item')
  else listInfo.noItemLabel = ''
  return listInfo.list
}

const setList = (datas: SearchResult, page: number, text: string): ListInfoItem[] => {
  // console.log(datas.source, datas.list)
  let listInfo = listInfos[datas.source]!
  listInfo.list = markRawList(datas.list)
  if (page == 1 || (datas.total && datas.list.length)) listInfo.total = datas.total
  else listInfo.total = datas.limit * page
  listInfo.page = page
  listInfo.limit = datas.limit
  if (text && !datas.list.length) listInfo.noItemLabel = window.i18n.t('no_item')
  else listInfo.noItemLabel = ''
  return listInfo.list
}

const cache = new PlatformLruCache<SearchResult>(600_000, 50)
let aggregateText = ''
let queryToken = 0
const active = new Map<LX.OnlineSource | 'all', AbortController>()

export const resetListInfo = (sourceId: LX.OnlineSource | 'all'): [] => {
  active.get(sourceId)?.abort()
  active.delete(sourceId)
  let listInfo = listInfos[sourceId]
  if (!listInfo) return []
  listInfo.queryToken = ++queryToken
  if (sourceId === 'all') {
    pagination = undefined
    aggregateText = ''
  }
  listInfo.page = 1
  listInfo.total = 0
  listInfo.list = []
  listInfo.key = null
  listInfo.noItemLabel = ''
  listInfo.tagId = ''
  listInfo.sortId = ''
  return []
}

const failRequest = (sourceId: LX.OnlineSource | 'all', force: boolean): SearchOutcome => {
  const listInfo = listInfos[sourceId]!
  if (force) {
    if (!listInfo.list.length) listInfo.noItemLabel = window.i18n.t('list__load_failed')
  } else {
    resetListInfo(sourceId)
    listInfo.noItemLabel = window.i18n.t('list__load_failed')
  }
  return { status: 'failed', list: [], failedSources: [sourceId as LX.OnlineSource] }
}

export const searchWithOutcome = async(
  text: string,
  page: number,
  sourceId: LX.OnlineSource | 'all',
  options: SearchRequestOptions = {},
): Promise<SearchOutcome> => {
  const listInfo = listInfos[sourceId]!
  if (!text) return { status: 'success', list: resetListInfo(sourceId) }
  const key = `${page}__${sourceId}__${text}`
  if (options.signal?.aborted) return { status: 'stale', list: [] }
  const force = !!options.force
  active.get(sourceId)?.abort()
  const controller = new AbortController()
  active.set(sourceId, controller)
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
  const previousLabel = listInfo.noItemLabel
  const stale = (): SearchOutcome => {
    if (active.get(sourceId) === controller && !force && listInfo.noItemLabel === window.i18n.t('list__loading')) {
      listInfo.noItemLabel = previousLabel
    }
    return { status: 'stale', list: [] }
  }
  // 切换到同一关键词的单平台时，沿用聚合页大小和偏移量。
  if (sourceId === 'all') aggregateText = text
  const limit = aggregateText === text ? listInfos.all.limit : listInfo.limit
  const load = async(source: LX.OnlineSource) => runDedupedRequest(
    JSON.stringify(['songlist', source, text, page, limit]),
    async signal => {
      const data: SearchResult = await music[source].songList.search(text, page, limit, { signal })
      validatePage(data)
      if (data.list.some(item => item.id == null || typeof item.name !== 'string')) throw new Error('invalid song list')
      return { ...data, source }
    },
    { cache, force, signal, canCommit: data => data.limit === limit },
  )
  if (sourceId == 'all') {
    if (!force) listInfo.noItemLabel = window.i18n.t('list__loading')
    const knownPages = !force && page > 1 && pagination?.text === text && pagination.limit === limit
      ? pagination.maxPages
      : undefined
    const maxPages = new Map<LX.OnlineSource, number>()
    const platforms: LX.OnlineSource[] = []
    for (const source of sources) {
      if (source == 'all') continue
      const lastPage = knownPages?.get(source)
      if (lastPage != null && page > lastPage) {
        maxPages.set(source, lastPage)
        continue
      }
      platforms.push(source)
    }
    return mergePlatforms(platforms, load, signal, options.mergeWindowMs, (results, failedSources, first) => {
      if (first) listInfo.queryToken = ++queryToken
      const list = setLists(results, page, text, maxPages)
      listInfo.key = key
      const outcome: SearchOutcome = failedSources.length ? { status: 'partial', list, failedSources } : { status: 'success', list }
      options.onProgress?.(outcome)
      return outcome
    }, () => failRequest(sourceId, force), stale)
  } else {
    if (!force) listInfo.noItemLabel = window.i18n.t('list__loading')
    try {
      const data = await load(sourceId)
      if (signal.aborted) return stale()
      listInfo.queryToken = ++queryToken
      const list = setList(data, page, text)
      listInfo.key = key
      return { status: 'success', list }
    } catch (error) {
      if (signal.aborted) return stale()
      console.log(error)
      return failRequest(sourceId, force)
    }
  }
}

export const search = async(
  text: string,
  page: number,
  sourceId: LX.OnlineSource | 'all',
  options: SearchRequestOptions = {},
): Promise<ListInfoItem[]> => {
  return (await searchWithOutcome(text, page, sourceId, options)).list
}
