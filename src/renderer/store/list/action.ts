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
import { toRaw } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'

export { setActiveDisplayListId, pinListCache, registerProtectedListIdsProvider } from './listManage'

export const registerAction = (onListChanged: (listIds: string[]) => void) => {
  return registerListAction(appSetting, onListChanged)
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

export const moveListMusics = async(fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType?: LX.AddMusicLocationType) => {
  return moveListMusicsAction({
    fromId,
    toId,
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

const writeTempList = async(list: LX.Music.MusicInfo[], setSource: () => void, selection?: TempSelection) => {
  const listId = LIST_IDS.TEMP
  if (!selection) {
    // 已起播歌单的分页补全仍按正常的列表变更通知更新位置。
    await overwriteListMusics({ listId, musicInfos: list }, setSource)
    return true
  }
  if (!selection.isCurrent()) return false
  const current = await getListMusics(listId)
  if (!selection.isCurrent()) return false
  const original = current.slice()
  const applied = Promise.withResolvers<undefined>()
  let received: LX.Music.MusicInfo[] | undefined
  const write = overwriteListMusics({ listId, musicInfos: list }, () => {
    // 缓存通知会原地替换数组。应答前仍让切歌、进度保存和心动模式读取原队列及其下载映射。
    received = current.slice()
    listMusicOverwrite(listId, original)
    applied.resolve(undefined)
  })
  let accepted = false
  try {
    // 收到通知即能确认原写入已提交。暂停后无需等迟到的应答即可发起恢复。
    await Promise.race([write, Promise.all([applied.promise, selection.cancelled])])
    accepted = selection.isCurrent() && received?.[selection.index]?.id === list[selection.index].id
  } finally {
    let restore = !!received && !accepted
    if (!received && !selection.isCurrent()) {
      // 通知丢失时绕过渲染端缓存，确认库中仍是已取消的队列才回写。
      const { musicInfos } = await getSourceListData(listId)
      restore = musicInfos.length === list.length && musicInfos.every((song, index) => song.id === list[index].id)
    }
    if (restore) {
      await overwriteListMusics({ listId, musicInfos: original })
      await write
    }
  }
  if (!accepted || !received) return false
  listMusicOverwrite(listId, received)
  setSource()
  selection.start()
  return true
}

// 全部点播入口共用一个临时列表，取消后的恢复写入也必须排在后一次点播之前。
export let pendingTempWrite: Promise<boolean> | undefined
export const setTempList = async(id: string, list: LX.Music.MusicInfo[], downloads = new Map<string, LX.Download.ListItem>(), selection?: TempSelection) => {
  const previous = pendingTempWrite
  const lock = Promise.withResolvers<boolean>()
  pendingTempWrite = lock.promise
  await previous
  let ok = false
  try {
    const applied = await writeTempList(list, () => {
      tempListMeta.id = id
      tempListMeta.downloads = downloads
    }, selection)
    ok = true
    return applied
  } finally {
    if (pendingTempWrite === lock.promise) pendingTempWrite = undefined
    lock.resolve(ok)
  }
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
