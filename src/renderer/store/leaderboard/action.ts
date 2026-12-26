// import { getLeaderboardSetting } from '@renderer/utils/data'
import { deduplicationList, toNewMusicInfo } from '@renderer/utils'
import musicSdk from '@renderer/utils/musicSdk'
import { PlatformLruCache, runDedupedRequest, validatePage } from '@renderer/store/search/platformCache'
import { loadCompleteSourceList } from '@renderer/store/list/loadCompleteSourceList'
import { markRaw, markRawList } from '@common/utils/vueTools'
import { boards, type Board, listDetailInfo, type ListDetailInfo } from './state'

type BoardPage = ListDetailInfo & { requestId?: number }
const cache = new PlatformLruCache<BoardPage>(600_000, 50)
let nextRequestId = 0

// QQ 一次返回整榜，路由中的不同页码应共用同一份数据。
const resolveBoardPage = (id: string, requestedPage: number) => {
  const [source, bangId] = id.split('__') as [LX.OnlineSource, string]
  const page = source === 'tx' ? 1 : requestedPage
  return { source, bangId, page, key: `${id}__${page}` }
}

// 刷新和收藏各自去重，按发起顺序复用同榜已成功的新结果。
const newerPage = (key: string, result: BoardPage) => {
  if (result.requestId == null) return
  const cached = cache.get(key)
  if (cached?.requestId != null && cached.requestId > result.requestId) return cached
}

export const setBoard = (board: Board, source: LX.OnlineSource) => {
  boards[source] = markRaw(board)
}

export const setListDetail = (result: BoardPage, id: string, requestedPage: number) => {
  const { page, key } = resolveBoardPage(id, requestedPage)
  result = newerPage(key, result) ?? result
  listDetailInfo.list = markRaw([...result.list])
  listDetailInfo.key = key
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
  requestedPage: number,
  isRefresh = false,
  canCommit: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<BoardPage> => {
  const { source, bangId, page, key } = resolveBoardPage(id, requestedPage)
  const requestId = ++nextRequestId
  const result = await runDedupedRequest<BoardPage>(key, async signal => {
    const data: ListDetailInfo = await musicSdk[source].leaderboard.getList(bangId, page, { signal, force: isRefresh })
    validatePage(data)
    const list = markRawList(deduplicationList(data.list.map(m => toNewMusicInfo(m)) as LX.Music.MusicInfoOnline[]))
    return source === 'tx' ? { ...data, list, requestId } : { ...data, list }
  }, { cache, force: isRefresh, canCommit: detail => canCommit() && !newerPage(key, detail), signal, timeoutMs: 10_000 })
  return newerPage(key, result) ?? result
}


/**
 * 获取排行榜内全部歌曲
 * @param id 排行榜id  {souce}__{id}
 * @param isRefresh 是否跳过缓存
 * @returns
 */
export const getListDetailAll = async(id: string, isRefresh = false, requireComplete = false): Promise<LX.Music.MusicInfoOnline[]> => {
  if (requireComplete) {
    const { source, bangId, key } = resolveBoardPage(id, 1)
    const requestId = ++nextRequestId
    return runDedupedRequest(JSON.stringify(['complete-board', id]), async signal => {
      let first: ListDetailInfo | undefined
      const list = await loadCompleteSourceList(async page => {
        const result: ListDetailInfo = await musicSdk[source].leaderboard.getList(bangId, page, { signal, force: true })
        if (page === 1) first = result
        return result
      })
      if (source === 'tx' && first && first.list.length === list.length && !signal.aborted) {
        const result = { ...first, list: markRawList([...list]), requestId }
        if (!newerPage(key, result)) cache.set(key, result)
      }
      return list
    }, { force: isRefresh, timeoutMs: 10_000 })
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
