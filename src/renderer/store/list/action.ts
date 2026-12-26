// import {  } from '@renderer/utils/ipc'

import { appSetting } from '@renderer/store/setting'
import { fetchingListStatus, listUpdateTimes, allMusicList, userLists, tempListMeta } from './state'
import {
  touchListCache,
  registerListAction,
  createUserList as createUserListAction,
  addListMusics as addListMusicsAction,
  moveListMusics as moveListMusicsAction,
  getListMusics,
  getSourceListData,
  overwriteListMusics,
} from '@renderer/store/list/listManage'
import { listMusicOverwrite } from './listManage/action'
import { CacheWriteInterrupted, withQuitSignal } from './cacheWrites'
import { toRaw } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import { rendererInvoke } from '@common/rendererIpc'

export { setActiveDisplayListId, pinListCache, registerProtectedListIdsProvider } from './listManage'

let notifyListChanged: ((ids: string[]) => void) | undefined
export const registerAction = (onListChanged: (listIds: string[]) => void) => {
  const unregister = registerListAction(appSetting, onListChanged)
  notifyListChanged = onListChanged
  return () => {
    if (notifyListChanged === onListChanged) notifyListChanged = undefined
    unregister()
  }
}

/**
 * 从缓存获取列表内歌曲，前提是知道列表之前已被获取过，否则返回空数组
 * @param listId 列表ID
 * @returns
 */
export const getListMusicsFromCache = (listId: string | null): LX.Music.MusicInfo[] => {
  if (!listId) return []
  if (allMusicList.has(listId)) {
    touchListCache(listId)
    return allMusicList.get(listId)!
  }
  return []
}

export const setFetchingListStatus = (id: string, status: boolean) => {
  fetchingListStatus[id] = status
}

export const setUpdateTime = (id: string, time: string) => {
  listUpdateTimes[id] = time
}

export const addListMusics = async(id: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType?: LX.AddMusicLocationType) => {
  return addListMusicsAction({
    id,
    musicInfos: toRaw(musicInfos),
    addMusicLocationType: addMusicLocationType ?? appSetting['list.addMusicLocationType'],
  })
}

export const moveListMusics = async(fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType?: LX.AddMusicLocationType, expectedRevision?: string) => {
  return moveListMusicsAction({
    fromId,
    toId,
    expectedRevision,
    musicInfos: toRaw(musicInfos),
    addMusicLocationType: addMusicLocationType ?? appSetting['list.addMusicLocationType'],
  })
}

export const createUserList = async({ name, id = `userlist_${Date.now()}`, list = [], source, sourceListId, position = -1 }: {
  name?: string
  id?: string
  list?: LX.Music.MusicInfo[]
  source?: LX.OnlineSource
  sourceListId?: string
  position?: number
}) => {
  await createUserListAction({
    position: position < 0 ? userLists.length : position,
    listInfos: [
      {
        id,
        name: name ?? 'list',
        source,
        sourceListId,
        locationUpdateTime: position < 0 ? null : Date.now(),
      },
    ],
  })
  if (list?.length) await addListMusics(id, list)
}


interface TempSelection {
  index: number
  isCurrent: () => boolean
  cancelled: Promise<void>
  start: () => void
}

interface TempRestore {
  original: LX.Music.MusicInfo[]
  replaced: LX.Music.MusicInfo[]
}
let failedRestore: TempRestore | undefined

const sameQueue = (actual: LX.Music.MusicInfo[], expected: LX.Music.MusicInfo[]) =>
  actual.length === expected.length && actual.every((song, i) => song.id === expected[i].id)

const restoreTempList = async(restore: TempRestore, confirmed: boolean) => {
  const listId = LIST_IDS.TEMP
  const { original, replaced } = restore
  try {
    if (!confirmed) {
      // 缺少通知或重试时，先绕过渲染端缓存核对，不覆盖其他来源写入的队列。
      const { musicInfos } = await getSourceListData(listId)
      if (!sameQueue(musicInfos, replaced)) {
        // 恢复本身可能已落库，仅应答失败。
        if (sameQueue(musicInfos, original)) failedRestore = undefined
        return
      }
    }
    // 缓存一直保留原队列，恢复只需确认落库。独立请求号不登记缓存更新，迟到的通知也不会重放原队列。
    await rendererInvoke<LX.List.RendererWrite<LX.List.ListActionMusicOverwrite>>(PLAYER_EVENT_NAME.list_music_overwrite, {
      listId, musicInfos: original, requestId: crypto.randomUUID(),
    })
    failedRestore = undefined
  } catch (err) {
    failedRestore = restore
    throw err
  }
}

const writeTempList = async(list: LX.Music.MusicInfo[], setSource: () => void, quit: Promise<void>, selection?: TempSelection) => {
  const listId = LIST_IDS.TEMP
  if (!selection) {
    // 已起播的分页不回滚。退出打断等待时，只有读回的队列与补页一致才补发变更。
    try {
      await overwriteListMusics({ listId, musicInfos: list }, withQuitSignal(quit, setSource))
    } catch (err) {
      if (!(err instanceof CacheWriteInterrupted)) throw err
      const { musicInfos } = await getSourceListData(listId)
      if (!sameQueue(musicInfos, list)) throw err
      if (!err.received) {
        const ids = listMusicOverwrite(listId, musicInfos)
        setSource()
        if (ids.length) notifyListChanged?.(ids)
      }
    }
    return true
  }
  if (!selection.isCurrent()) return false
  const current = await getListMusics(listId)
  if (!selection.isCurrent()) return false
  const original = current.slice()
  const applied = Promise.withResolvers<undefined>()
  let received: LX.Music.MusicInfo[] | undefined
  const write = overwriteListMusics({ listId, musicInfos: list }, withQuitSignal(quit, () => {
    // 缓存通知会原地替换数组。应答前仍让切歌、进度保存和心动模式读取原队列及其下载映射。
    received = current.slice()
    listMusicOverwrite(listId, original)
    applied.resolve(undefined)
  })).catch((err: unknown) => {
    // 已取消且通知已到，恢复写入的应答即可确认原队列，无需再等被取消的请求。
    if (!(err instanceof CacheWriteInterrupted && received && !selection.isCurrent())) throw err
  })
  const restore = { original, replaced: list }
  try {
    // 收到通知即能确认原写入已提交。暂停后无需等迟到的应答即可发起恢复。
    await Promise.race([write, Promise.all([applied.promise, selection.cancelled])])
    if (!received) throw new Error('Missing cache update for temporary list')
  } catch (err) {
    // 写入报错时即使用户没有暂停，数据库也可能已提交未起播的队列。
    try {
      await restoreTempList(restore, !!received && !(err instanceof CacheWriteInterrupted))
    } catch (restoreError) {
      throw new AggregateError([err, restoreError], `${String(err)}，恢复临时列表失败`)
    }
    throw err
  }
  if (!selection.isCurrent() || received[selection.index]?.id !== list[selection.index].id) {
    await restoreTempList(restore, true)
    await write
    return false
  }
  listMusicOverwrite(listId, received)
  setSource()
  selection.start()
  return true
}

// 全部点播入口共用一个临时列表，取消后的恢复写入也必须排在后一次点播之前。
export let pendingTempWrite: Promise<boolean> | undefined
export let tempWriteRevision = 0
let quitRequest: PromiseWithResolvers<undefined>
const queueTempWrite = async(write: (quit: Promise<void>) => Promise<boolean>) => {
  const previous = pendingTempWrite
  const lock = Promise.withResolvers<boolean>()
  if (!previous) quitRequest = Promise.withResolvers<undefined>()
  pendingTempWrite = lock.promise
  const previousOk = await previous
  let ok = false
  try {
    const applied = await write(quitRequest.promise)
    ok = true
    return applied
  } finally {
    if (pendingTempWrite === lock.promise) pendingTempWrite = undefined
    // 退出可能只等到队尾，后续点播成功或取消都不能抹掉本批已有的失败。
    lock.resolve(ok && previousOk !== false)
  }
}

export const setTempList = async(id: string, list: LX.Music.MusicInfo[], downloads = new Map<string, LX.Download.ListItem>(), selection?: TempSelection) => {
  tempWriteRevision++
  return queueTempWrite(async quit => writeTempList(list, () => {
    failedRestore = undefined
    tempListMeta.id = id
    tempListMeta.downloads = downloads
  }, quit, selection))
}

export const flushTempWrites = async(): Promise<boolean> => {
  let ok = true
  let writing = pendingTempWrite
  while (writing) {
    quitRequest.resolve(undefined)
    if (!await writing) ok = false
    writing = pendingTempWrite
  }
  // 失败可能早于退出请求。和后续点播串行重试一次，仍向本次退出报告失败。
  const restore = failedRestore
  if (!restore) return ok
  await queueTempWrite(async() => {
    await restoreTempList(restore, false)
    return true
  })
  return false
}

export {
  addListMusicsAction,
  moveListMusicsAction,
}

export {
  getUserLists,
  removeUserList,
  updateUserList,
  updateUserListPosition,
  getListMusics,
  replaceListMusic,
  removeListMusics,
  updateListMusics,
  updateListMusicsPosition,
  overwriteListMusics,
  updateSourceListMusics,
  uncollectSourceList,
  getSourceListData,
  isLegacySourceList,
  clearListMusics,
  overwriteListFull,
  checkListExistMusic,
  getMusicExistListIds,
} from '@renderer/store/list/listManage'
