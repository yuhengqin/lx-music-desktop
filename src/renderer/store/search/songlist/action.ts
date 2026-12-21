import { markRawList } from '@common/utils/vueTools'
import music from '@renderer/utils/musicSdk'
import { restoreCachedList } from '@renderer/store/listCache'
import { sortInsert, similar } from '@common/utils/common'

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
}


/**
 * 按搜索关键词重新排序列表
 * @param list 歌曲列表
 * @param keyword 搜索关键词
 * @returns 排序后的列表
 */
const handleSortList = (list: ListInfoItem[], keyword: string) => {
  let arr: any[] = []
  for (const item of list) {
    sortInsert(arr, {
      num: similar(keyword, item.name),
      data: item,
    })
  }
  return arr.map(item => item.data).reverse()
}


// 只保留当前聚合查询的分页上限。首次恢复到中间页或来源请求失败时，页数未知。
let pagination: { text: string, limit: number, maxPages: Map<LX.OnlineSource, number> } | undefined

const setLists = (results: SearchResult[], page: number, text: string, maxPages: Map<LX.OnlineSource, number>): ListInfoItem[] => {
  let totals = []
  let limit = 0
  let list = []
  for (const source of results) {
    list.push(...source.list)
    totals.push(source.total)
    if (source.limit > 0 && Number.isFinite(source.total) && source.total >= 0) {
      maxPages.set(source.source, Math.ceil(source.total / source.limit))
    }
    limit = Math.max(source.limit, limit)
  }
  markRawList(list)

  let listInfo = listInfos.all
  const total = Math.max(0, ...totals)
  if (page == 1 || (total && list.length)) listInfo.total = total
  else listInfo.total = limit * page
  listInfo.page = page
  listInfo.list = handleSortList(list, text)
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

export const resetListInfo = (sourceId: LX.OnlineSource | 'all'): [] => {
  let listInfo = listInfos[sourceId]
  if (!listInfo) return []
  if (sourceId === 'all') pagination = undefined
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

let requestSequence = 0
const latestRequest: Partial<Record<LX.OnlineSource | 'all', number>> = {}

export const searchWithOutcome = async(
  text: string,
  page: number,
  sourceId: LX.OnlineSource | 'all',
  options: SearchRequestOptions = {},
): Promise<SearchOutcome> => {
  const listInfo = listInfos[sourceId]!
  const requestId = ++requestSequence
  latestRequest[sourceId] = requestId
  if (!text) return { status: 'success', list: resetListInfo(sourceId) }
  const key = `${page}__${sourceId}__${text}`
  const force = !!options.force
  if (sourceId == 'all') {
    if (!force) listInfo.noItemLabel = window.i18n.t('list__loading')
    const limit = listInfo.limit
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
          const data = await music[source]?.songList.search(text, page, limit)
          if (!data || !Array.isArray(data.list)) throw new Error('invalid search result: ' + source)
          return { source, ok: true, data: { ...data, source } }
        } catch (error) {
          console.log(error)
          return { source, ok: false }
        }
      })())
    }
    const results = await Promise.all(task)
    if (latestRequest[sourceId] !== requestId) return { status: 'stale', list: [] }
    const success = results.filter(item => item.ok).map(item => item.data!)
    const failedSources = results.filter(item => !item.ok).map(item => item.source)
    const hasResult = success.some(item => item.list.length > 0)
    if (failedSources.length && !hasResult) return failRequest(sourceId, force)
    const list = setLists(success, page, text, maxPages)
    listInfo.key = key
    if (failedSources.length) return { status: 'partial', list, failedSources }
    return { status: 'success', list }
  } else {
    if (!force && restoreCachedList(listInfo, key)) return { status: 'success', list: listInfo.list }
    if (!force) listInfo.noItemLabel = window.i18n.t('list__loading')
    try {
      const data = await music[sourceId]?.songList.search(text, page, listInfo.limit)
      if (!data || !Array.isArray(data.list)) throw new Error('invalid search result: ' + sourceId)
      if (latestRequest[sourceId] !== requestId) return { status: 'stale', list: [] }
      const list = setList({ ...data, source: sourceId }, page, text)
      listInfo.key = key
      return { status: 'success', list }
    } catch (error) {
      if (latestRequest[sourceId] !== requestId) return { status: 'stale', list: [] }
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
