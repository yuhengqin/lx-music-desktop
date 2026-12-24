import { markRaw } from '@common/utils/vueTools'
import music from '@renderer/utils/musicSdk'
import { PlatformLruCache, runDedupedRequest, validatePage } from '../platformCache'
import { deduplicationList, toNewMusicInfo } from '@renderer/utils'
import { sortInsert, similar } from '@common/utils/common'

import { indexLikeMatches } from '@renderer/store/heartMode/likeMatch'
import { groupSongs, type VersionInfo } from './groups'
import { sources, maxPages, listInfos } from './state'

interface SearchHit extends VersionInfo {
  name: string
  singer: string
  source: LX.OnlineSource
  songmid: string | number
}

interface SearchResult {
  list: SearchHit[]
  allPage: number
  limit: number
  total: number
  source: LX.OnlineSource
}

export type SearchOutcomeStatus = 'success' | 'partial' | 'failed' | 'stale'

export interface SearchOutcome {
  status: SearchOutcomeStatus
  list: LX.Music.MusicInfo[]
  failedSources?: LX.OnlineSource[]
}

export interface SearchRequestOptions {
  /** 强制刷新：不使用同条件缓存，也不在开始时覆盖可见列表。 */
  force?: boolean
  signal?: AbortSignal
}


/**
 * 按搜索关键词重新排序列表
 * @param list 歌曲列表
 * @param keyword 搜索关键词
 * @returns 排序后的列表
 */
const handleSortList = (list: LX.Music.MusicInfo[], keyword: string) => {
  let arr: any[] = []
  for (const item of list) {
    sortInsert(arr, {
      num: similar(keyword, `${item.name} ${item.singer}`),
      data: item,
    })
  }
  return arr.map(item => item.data).reverse()
}


const convertResults = (list: SearchHit[]) => {
  const versions = new Map<string, VersionInfo | null>()
  const songs = deduplicationList(list.map(raw => {
    const song = markRaw(toNewMusicInfo(raw))
    // 同一 ID 重复出现时仍按原逻辑去重，但不让后一条的版本信息覆盖前一条。
    versions.set(song.id, versions.has(song.id) ? null : raw)
    return song
  }))
  indexLikeMatches(songs, versions)
  return { songs, versions }
}

const setLists = (results: SearchResult[], page: number, text: string): LX.Music.MusicInfo[] => {
  let pages = []
  let totals = []
  let limit = 0
  let list = []
  for (const source of results) {
    maxPages[source.source] = source.allPage
    limit = Math.max(source.limit, limit)
    if (source.allPage < page) continue
    list.push(...source.list)
    pages.push(source.allPage)
    totals.push(source.total)
  }
  const { songs, versions } = convertResults(list)
  let listInfo = listInfos.all
  listInfo.maxPage = Math.max(0, ...pages)
  const total = Math.max(0, ...totals)
  if (page == 1 || (total && list.length)) listInfo.total = total
  else listInfo.total = limit * page
  // listInfo.limit = limit
  listInfo.page = page
  const grouped = groupSongs(handleSortList(songs, text), versions)
  listInfo.groups = markRaw(grouped.groups)
  listInfo.list = grouped.list
  if (text && !list.length) listInfo.noItemLabel = window.i18n.t('no_item')
  else listInfo.noItemLabel = ''
  return listInfo.list
}

const setList = (datas: SearchResult, page: number, text: string): LX.Music.MusicInfo[] => {
  // console.log(datas.source, datas.list)
  let listInfo = listInfos[datas.source]!
  listInfo.list = convertResults(datas.list).songs
  if (page == 1 || (datas.total && datas.list.length)) listInfo.total = datas.total
  else listInfo.total = datas.limit * page
  listInfo.maxPage = datas.allPage
  listInfo.page = page
  listInfo.limit = datas.limit
  if (text && !datas.list.length) listInfo.noItemLabel = window.i18n.t('no_item')
  else listInfo.noItemLabel = ''
  return listInfo.list
}

const cache = new PlatformLruCache<SearchResult>(300_000, 100)
const active = new Map<LX.OnlineSource | 'all', AbortController>()

export const resetListInfo = (sourceId: LX.OnlineSource | 'all'): [] => {
  active.get(sourceId)?.abort()
  active.delete(sourceId)
  let listInfo = listInfos[sourceId]
  if (!listInfo) return []
  listInfo.groups = undefined
  listInfo.list = []
  listInfo.key = null
  listInfo.page = 0
  listInfo.maxPage = 0
  listInfo.total = 0
  listInfo.noItemLabel = ''
  return []
}

const failRequest = (sourceId: LX.OnlineSource | 'all', force: boolean): SearchOutcome => {
  const listInfo = listInfos[sourceId]!
  if (force) {
    // 刷新失败时保留同一查询的旧列表与分页；原本没有可用数据才显示加载失败。
    if (!listInfo.list.length) {
      listInfo.groups = undefined
      listInfo.noItemLabel = window.i18n.t('list__load_failed')
    }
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
  const key = `${page}__${text}`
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
  const limit = listInfo.limit
  const load = async(source: LX.OnlineSource) => runDedupedRequest(
    JSON.stringify(['music', source, text, page, limit]),
    async signal => {
      const data: SearchResult = await music[source].musicSearch.search(text, page, limit, { signal })
      validatePage(data)
      if (data.list.some(item => item.songmid == null || typeof item.name !== 'string')) throw new Error('invalid song')
      if (!Number.isSafeInteger(data.allPage) || data.allPage < 0) throw new Error('invalid search page count')
      return { ...data, source }
    },
    { cache, force, signal, canCommit: data => data.limit === limit },
  )
  if (sourceId == 'all') {
    if (!force) listInfo.noItemLabel = window.i18n.t('list__loading')
    interface SourceTask { source: LX.OnlineSource, ok: boolean, data?: SearchResult }
    const task: Array<Promise<SourceTask>> = []
    for (const source of sources) {
      if (source == 'all') continue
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
    const list = setLists(success, page, text)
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
): Promise<LX.Music.MusicInfo[]> => {
  return (await searchWithOutcome(text, page, sourceId, options)).list
}
