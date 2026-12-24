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
const active = new Map<LX.OnlineSource | 'all', AbortController>()

export const resetListInfo = (sourceId: LX.OnlineSource | 'all'): [] => {
  active.get(sourceId)?.abort()
  active.delete(sourceId)
  let listInfo = listInfos[sourceId]
  if (!listInfo) return []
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
    if (active.get(sourceId) === controller) listInfo.noItemLabel = previousLabel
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
    interface SourceTask { source: LX.OnlineSource, ok: boolean, data?: SearchResult }
    const task: Array<Promise<SourceTask>> = []
    for (const source of sources) {
      if (source == 'all') continue
      const lastPage = knownPages?.get(source)
      if (lastPage != null && page > lastPage) {
        maxPages.set(source, lastPage)
        continue
      }
      task.push((async(): Promise<SourceTask> => {
        try {
          return { source, ok: true, data: await load(source) }
        } catch (error) {
          if (!signal.aborted) console.log(error)
          return { source, ok: false }
        }
      })())
    }
    const results = await Promise.all(task)
    if (signal.aborted) return stale()
    const success = results.filter(item => item.ok).map(item => item.data!)
    const failedSources = results.filter(item => !item.ok).map(item => item.source)
    const hasResult = success.some(item => item.list.length > 0)
    if (failedSources.length && !hasResult) return failRequest(sourceId, force)
    const list = setLists(success, page, text, maxPages)
    listInfo.key = key
    if (failedSources.length) return { status: 'partial', list, failedSources }
    return { status: 'success', list }
  } else {
    if (!force) listInfo.noItemLabel = window.i18n.t('list__loading')
    try {
      const data = await load(sourceId)
      if (signal.aborted) return stale()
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
