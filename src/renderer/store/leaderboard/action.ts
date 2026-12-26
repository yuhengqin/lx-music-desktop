// import { getLeaderboardSetting } from '@renderer/utils/data'
import { deduplicationList, toNewMusicInfo } from '@renderer/utils'
import musicSdk from '@renderer/utils/musicSdk'
import { PlatformLruCache, runDedupedRequest, validatePage } from '@renderer/store/search/platformCache'
import { loadCompleteSourceList } from '@renderer/store/list/loadCompleteSourceList'
import { markRaw, markRawList } from '@common/utils/vueTools'
import { boards, type Board, listDetailInfo, type ListDetailInfo } from './state'

const cache = new PlatformLruCache<ListDetailInfo>(600_000, 50)

export const setBoard = (board: Board, source: LX.OnlineSource) => {
  boards[source] = markRaw(board)
}

export const setListDetail = (result: ListDetailInfo, id: string, page: number) => {
  listDetailInfo.list = markRaw([...result.list])
  listDetailInfo.key = `${id}__${page}`
  listDetailInfo.id = id
  listDetailInfo.source = result.source
  if (page == 1 || (result.total && result.list.length)) listDetailInfo.total = result.total
  else listDetailInfo.total = result.limit * page
  listDetailInfo.limit = result.limit
  listDetailInfo.page = page

  if (result.list.length) listDetailInfo.noItemLabel = ''
  else listDetailInfo.noItemLabel = window.i18n.t('no_item')
}
export const clearListDetail = () => {
  detailRequest?.abort()
  listDetailInfo.list = []
  listDetailInfo.id = ''
  listDetailInfo.source = null
  listDetailInfo.total = 0
  listDetailInfo.limit = 30
  listDetailInfo.page = 1
  listDetailInfo.key = null
  listDetailInfo.noItemLabel = ''
}

export const getBoardsList = async(source: LX.OnlineSource) => {
  // const source = (await getLeaderboardSetting()).source as LX.OnlineSource
  return musicSdk[source]?.leaderboard.getBoards() as Promise<Board>
}

/**
 * 获取排行榜内单页歌曲
 * @param id 排行榜id  {souce}__{id}
 * @param isRefresh 是否跳过缓存
 * @returns
 */
export const getListDetail = async(
  id: string,
  page: number,
  isRefresh = false,
  canCommit: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<ListDetailInfo> => {
  // let [source, bangId] = tabId.split('__')
  // if (!bangId) return
  let key = `${id}__${page}`

  const [source, bangId] = id.split('__') as [LX.OnlineSource, string]
  return runDedupedRequest(key, async signal => {
    const result: ListDetailInfo = await musicSdk[source].leaderboard.getList(bangId, page, { signal, force: isRefresh })
    validatePage(result)
    const list = markRawList(deduplicationList(result.list.map(m => toNewMusicInfo(m)) as LX.Music.MusicInfoOnline[]))
    return { ...result, list }
  }, { cache, force: isRefresh, canCommit, signal, timeoutMs: 10_000 })
}


/**
 * 获取排行榜内全部歌曲
 * @param id 排行榜id  {souce}__{id}
 * @param isRefresh 是否跳过缓存
 * @returns
 */
export const getListDetailAll = async(id: string, isRefresh = false, requireComplete = false): Promise<LX.Music.MusicInfoOnline[]> => {
  const [source, bangId] = id.split('__') as [LX.OnlineSource, string]
  if (requireComplete) {
    return runDedupedRequest(JSON.stringify(['complete-board', id]), async signal =>
      loadCompleteSourceList(async page => musicSdk[source].leaderboard.getList(bangId, page, { signal, force: true })),
    { force: isRefresh, timeoutMs: 10_000 })
  }
  const loadData = async(page: number) => getListDetail(id, page, isRefresh)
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


let detailRequest: AbortController | undefined

/**
 * 获取并设置排行榜内单页歌曲
 * @param id 排行榜id  {souce}__{id}
 * @param isRefresh 是否跳过缓存
 * @returns
 */
export const getAndSetListDetail = async(id: string, page: number, isRefresh = false) => {
  detailRequest?.abort()
  const controller = new AbortController()
  detailRequest = controller

  if (!isRefresh) listDetailInfo.noItemLabel = window.i18n.t('list__loading')

  try {
    const result = await getListDetail(id, page, isRefresh, undefined, controller.signal)
    if (controller.signal.aborted) return false
    setListDetail(result, id, page)
    return true
  } catch (error) {
    if (controller.signal.aborted) return false
    console.log(error)
    if (isRefresh) {
      if (!listDetailInfo.list.length) listDetailInfo.noItemLabel = window.i18n.t('list__load_failed')
    } else {
      clearListDetail()
      listDetailInfo.noItemLabel = window.i18n.t('list__load_failed')
    }
    return false
  }
}
