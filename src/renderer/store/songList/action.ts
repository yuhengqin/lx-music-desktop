// import { getSongListSetting } from '@renderer/utils/data'
import { deduplicationList, toNewMusicInfo } from '@renderer/utils'
import musicSdk from '@renderer/utils/musicSdk'
import { PlatformLruCache, runDedupedRequest, validatePage } from '@renderer/store/search/platformCache'
import { loadCompleteSourceList } from '@renderer/store/list/loadCompleteSourceList'
import { markRaw, markRawList } from '@common/utils/vueTools'
import {
  tags,
  listInfo,
  listDetailInfo,
  selectListInfo,
  openSongListInputInfo,
} from './state'
import type {
  ListDetailInfo,
  ListInfoItem,
  ListInfo,
  TagInfo,
} from './state'

const cache = new PlatformLruCache<ListDetailInfo>(300_000, 50)
const listCache = new PlatformLruCache<ListInfo>(300_000, 50)

export const setTags = (tagInfo: TagInfo, source: LX.OnlineSource) => {
  tags[source] = markRaw(tagInfo)
}

export const clearList = () => {
  listRequest?.abort()
  listInfo.list = []
  listInfo.total = 0
  listInfo.noItemLabel = ''
  listInfo.page = 1
  listInfo.key = ''
}

export const setList = (result: ListInfo, tagId: string, sortId: string, page: number) => {
  listInfo.list = markRaw([...result.list])
  if (page == 1 || (result.total && result.list.length)) listInfo.total = result.total
  else listInfo.total = result.limit * page
  listInfo.limit = result.limit
  listInfo.page = page
  listInfo.source = result.source
  listInfo.tagId = tagId
  listInfo.sortId = sortId
  if (result.list.length) listInfo.noItemLabel = ''
  else listInfo.noItemLabel = window.i18n.t('no_item')
}
export const setListDetail = (result: ListDetailInfo, id: string, page: number) => {
  listDetailInfo.list = markRaw([...result.list])
  listDetailInfo.id = id
  listDetailInfo.source = result.source
  if (page == 1 || (result.total && result.list.length)) listDetailInfo.total = result.total
  else listDetailInfo.total = result.limit * page
  listDetailInfo.limit = result.limit
  listDetailInfo.page = page
  listDetailInfo.info = markRaw({ ...result.info })
  if (result.list.length) listDetailInfo.noItemLabel = ''
  else listDetailInfo.noItemLabel = window.i18n.t('no_item')
}

export const setSelectListInfo = (info: ListInfoItem) => {
  selectListInfo.author = info.author
  selectListInfo.desc = info.desc
  selectListInfo.id = info.id
  selectListInfo.img = info.img
  selectListInfo.name = info.name
  selectListInfo.play_count = info.play_count
  selectListInfo.source = info.source
}
export const clearListDetail = () => {
  detailRequest?.abort()
  listDetailInfo.list = []
  listDetailInfo.id = ''
  listDetailInfo.source = 'kw'
  listDetailInfo.total = 0
  listDetailInfo.limit = 30
  listDetailInfo.page = 1
  listDetailInfo.key = null
  listDetailInfo.info = {}
  listDetailInfo.noItemLabel = ''
}

export const getTags = async<T extends LX.OnlineSource>(source: T) => {
  return musicSdk[source]?.songList.getTags() as Promise<TagInfo<T>>
}


let listRequest: AbortController | undefined
let detailRequest: AbortController | undefined

/**
 * 获取歌单列表
 * @param source 歌单源
 * @param tabId 类型id
 * @param sortId 排序
 * @param page 页数
 * @param isRefresh 是否跳过缓存并以刷新方式保留旧数据
 * @returns
 */
export const getAndSetList = async(
  source: LX.OnlineSource,
  tabId: string,
  sortId: string,
  page: number,
  isRefresh = false,
): Promise<'success' | 'stale' | 'failed'> => {
  // let source = rootState.setting.songList.source
  // let tabId = rootState.setting.songList.tagInfo.id
  // let sortId = rootState.setting.songList.sortId
  // console.log(sortId)
  let key = `slist__${source}__${sortId}__${tabId}__${page}`
  listRequest?.abort()
  const controller = new AbortController()
  listRequest = controller
  if (!isRefresh) listInfo.noItemLabel = window.i18n.t('list__loading')
  try {
    const result = await runDedupedRequest<ListInfo>(key, async signal => {
      return validatePage(await musicSdk[source].songList.getList(sortId, tabId, page, { signal }))
    }, { cache: listCache, force: isRefresh, signal: controller.signal })
    if (controller.signal.aborted) return 'stale'
    setList(result, tabId, sortId, page)
    listInfo.key = key
    return 'success'
  } catch (error) {
    if (controller.signal.aborted) return 'stale'
    console.log(error)
    if (isRefresh) {
      if (!listInfo.list.length) listInfo.noItemLabel = window.i18n.t('list__load_failed')
    } else {
      clearList()
      listInfo.noItemLabel = window.i18n.t('list__load_failed')
    }
    return 'failed'
  }
}

/**
 * 获取歌单内单页歌曲
 * @param id 歌单id
 * @param source 歌单源
 * @param isRefresh 是否跳过缓存
 * @returns
 */
export const getListDetail = async(
  id: string,
  source: LX.OnlineSource,
  page: number,
  isRefresh = false,
  canCommit: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<ListDetailInfo> => {
  let key = `sdetail__${source}__${id}__${page}`
  return runDedupedRequest(key, async signal => {
    const result: ListDetailInfo = await musicSdk[source].songList.getListDetail(id, page, { signal })
    validatePage(result)
    const list = markRawList(deduplicationList(result.list.map(m => toNewMusicInfo(m)) as LX.Music.MusicInfoOnline[]))
    return { ...result, list }
  }, { cache, force: isRefresh, canCommit, signal, timeoutMs: 10_000 })
}

/**
 * 获取歌单内全部歌曲
 * @param id 歌单id
 * @param source 歌单源
 * @param isRefresh 是否跳过缓存
 * @returns
 */
export const getListDetailAll = async(id: string, source: LX.OnlineSource, isRefresh = false, requireComplete = false): Promise<LX.Music.MusicInfoOnline[]> => {
  if (requireComplete) {
    return runDedupedRequest(JSON.stringify(['complete-list', source, id]), async signal =>
      loadCompleteSourceList(async page => musicSdk[source].songList.getListDetail(id, page, { signal })),
    { force: isRefresh, timeoutMs: 10_000 })
  }
  const loadData = async(page: number) => getListDetail(id, source, page, isRefresh)
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  return loadData(1).then((result: ListDetailInfo) => {
    if (result.total <= result.limit) return result.list

    let maxPage = Math.ceil(result.total / result.limit)
    // eslint-disable-next-line @typescript-eslint/promise-function-async
    const loadDetail = (loadPage = 2): Promise<ListDetailInfo['list']> => {
      return loadPage == maxPage
        ? loadData(loadPage).then((result: ListDetailInfo) => result.list)
        // eslint-disable-next-line @typescript-eslint/promise-function-async
        : loadData(loadPage).then((result1: ListDetailInfo) => loadDetail(++loadPage).then((result2: ListDetailInfo['list']) => [...result1.list, ...result2]))
    }
    return loadDetail().then(result2 => [...result.list, ...result2])
  }).then((list: ListDetailInfo['list']) => deduplicationList(list))
}


/**
 * 获取并设置歌单内单页歌曲
 * @param id 歌单id
 * @param source 歌单源
 * @param isRefresh 是否以刷新方式跳过缓存并保留旧数据
 * @param force 是否在普通加载中也跳过缓存（导入歌单后的首次取数）
 * @returns
 */
export const getAndSetListDetail = async(
  id: string,
  source: LX.OnlineSource,
  page: number,
  isRefresh = false,
  force = false,
): Promise<'success' | 'stale' | 'failed'> => {
  let key = `sdetail__${source}__${id}__${page}`
  detailRequest?.abort()
  const controller = new AbortController()
  detailRequest = controller

  if (!isRefresh) listDetailInfo.noItemLabel = window.i18n.t('list__loading')

  try {
    const result = await getListDetail(id, source, page, isRefresh || force, undefined, controller.signal)
    if (controller.signal.aborted) return 'stale'
    setListDetail(result, id, page)
    listDetailInfo.key = key
    return 'success'
  } catch (error) {
    if (controller.signal.aborted) return 'stale'
    console.log(error)
    if (isRefresh) {
      if (!listDetailInfo.list.length) listDetailInfo.noItemLabel = window.i18n.t('list__load_failed')
    } else {
      clearListDetail()
      listDetailInfo.noItemLabel = window.i18n.t('list__load_failed')
    }
    return 'failed'
  }
}

export const setOpenSongListInputInfo = (text: string, source: string) => {
  openSongListInputInfo.text = text
  openSongListInputInfo.source = source
}
