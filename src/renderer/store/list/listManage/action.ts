import { evictListCache, touchListCache } from './cache'
import { markRaw, markRawList } from '@common/utils/vueTools'
import {
  allMusicList,
  defaultList,
  loveList,
  tempList,
  userLists,
  userListsReady,
} from './state'
import { overwriteListPosition, overwriteListUpdateInfo, removeListPosition, removeListUpdateInfo } from '@renderer/utils/data'
import { LIST_IDS } from '@common/constants'
import { arrPush, arrUnshift } from '@common/utils/common'
import { moveListItems } from '@common/utils/listOrder'

export const setUserLists = (lists: LX.List.UserListInfo[]) => {
  userLists.splice(0, userLists.length, ...lists)
  userListsReady.value = true
  return userLists
}

export const setMusicList = (listId: string, musicList: LX.Music.MusicInfo[]) => {
  const list = markRawList(musicList)
  allMusicList.set(listId, list)
  touchListCache(listId)
  evictListCache([listId])
  return list
}

const overwriteMusicList = (id: string, list: LX.Music.MusicInfo[]) => {
  // console.log(id, list)
  markRawList(list)
  let targetList = allMusicList.get(id)
  if (targetList) {
    targetList.splice(0, targetList.length)
    arrPush(targetList, list)
  } else {
    allMusicList.set(id, list)
  }
  touchListCache(id)
  evictListCache([id])
}
const removeMusicList = (id: string) => {
  allMusicList.delete(id)
}

// 解除关联期间目录项可能被原地更新，甚至重新关联到同一来源。只在原目录项未变时补齐已提交的操作。
const uncollecting = new WeakMap<LX.List.UserListInfo, { count: number, removing: number }>()
export const trackSourceUncollect = ({ listId, name, source, sourceListId, mode }: LX.List.SourceListUncollect) => {
  const target = userLists.find(list => list.id === listId)
  if (!target || target.name !== name || target.source !== source || target.sourceListId !== sourceListId) return
  const pending = uncollecting.get(target) ?? { count: 0, removing: 0 }
  pending.count++
  if (mode === 'remove') pending.removing++
  uncollecting.set(target, pending)
  return {
    isCurrent: () => uncollecting.get(target) === pending && userLists.includes(target),
    onTimeout() {
      if (mode === 'remove') userListsRemove([listId])
      else updateList({ ...target, source: undefined, sourceListId: undefined })
    },
    release() {
      pending.count--
      if (mode === 'remove') pending.removing--
      if (!pending.count && uncollecting.get(target) === pending) uncollecting.delete(target)
    },
  }
}

const createUserList = ({
  name,
  id,
  source,
  sourceListId,
  locationUpdateTime,
}: LX.List.UserListInfo, position: number) => {
  if (position < 0 || position >= userLists.length) {
    userLists.push({
      name,
      id,
      source,
      sourceListId,
      locationUpdateTime,
    })
  } else {
    userLists.splice(position, 0, {
      name,
      id,
      source,
      sourceListId,
      locationUpdateTime,
    })
  }
}

const updateList = ({
  name,
  id,
  source,
  sourceListId,
  meta,
  locationUpdateTime,
}: LX.List.UserListInfo & { meta?: { id?: string } }) => {
  let targetList
  switch (id) {
    case defaultList.id:
    case loveList.id:
      break
    case tempList.id:
      tempList.meta = meta ?? {}
      break
    default:
      targetList = userLists.find(l => l.id == id)
      if (!targetList) return
      uncollecting.delete(targetList)
      if (targetList.sourceListId && !sourceListId) void removeListUpdateInfo(id)
      targetList.name = name
      targetList.source = source
      targetList.sourceListId = sourceListId
      targetList.locationUpdateTime = locationUpdateTime
      break
  }
}

const removeUserList = (id: string) => {
  const index = userLists.findIndex(l => l.id == id)
  if (index < 0) return
  userLists.splice(index, 1)
  // removeMusicList(id)
}

const overwriteUserList = (lists: LX.List.UserListInfo[]) => {
  userLists.splice(0, userLists.length, ...lists)
}

export const resetPlaylists = ({ ids, directory, tempList }: LX.Playlist.Reset) => {
  if (!directory) {
    for (const id of ids) allMusicList.delete(id)
    return ids
  }
  const affected = new Set([...ids, ...userLists.map(list => list.id)])
  for (const id of allMusicList.keys()) {
    if (id !== LIST_IDS.TEMP) allMusicList.delete(id)
  }
  overwriteUserList(directory)
  if (tempList) {
    if (allMusicList.has(LIST_IDS.TEMP)) overwriteMusicList(LIST_IDS.TEMP, tempList)
    affected.add(LIST_IDS.TEMP)
  }
  void overwriteListPosition(tempList ? [...ids, LIST_IDS.TEMP] : ids)
  void overwriteListUpdateInfo(directory.filter(list => list.source && list.sourceListId).map(list => list.id))
  return [...affected]
}


// const sendMyListUpdateEvent = (ids: string[]) => {
//   window.app_event.myListUpdate(ids)
// }


export const listDataOverwrite = ({ defaultList, loveList, userList, tempList }: MakeOptional<LX.List.ListDataFull, 'tempList'>): string[] => {
  const updatedListIds: string[] = []
  const newUserIds: string[] = []
  const newUserListInfos = userList.map(({ list, ...listInfo }) => {
    delete listInfo.sourceSyncState
    newUserIds.push(listInfo.id)
    if (allMusicList.has(listInfo.id)) {
      overwriteMusicList(listInfo.id, list)
      updatedListIds.push(listInfo.id)
    }
    return listInfo
  })
  for (const list of userLists) {
    if (!allMusicList.has(list.id) || newUserIds.includes(list.id)) continue
    removeMusicList(list.id)
    updatedListIds.push(list.id)
  }
  overwriteUserList(newUserListInfos)

  if (allMusicList.has(LIST_IDS.DEFAULT)) {
    overwriteMusicList(LIST_IDS.DEFAULT, defaultList)
    updatedListIds.push(LIST_IDS.DEFAULT)
  }

  overwriteMusicList(LIST_IDS.LOVE, loveList)
  updatedListIds.push(LIST_IDS.LOVE)

  if (tempList && allMusicList.has(LIST_IDS.TEMP)) {
    overwriteMusicList(LIST_IDS.TEMP, tempList)
    updatedListIds.push(LIST_IDS.TEMP)
  }
  const newIds = [LIST_IDS.DEFAULT, LIST_IDS.LOVE, ...userList.map(l => l.id)]
  if (tempList) newIds.push(LIST_IDS.TEMP)
  void overwriteListPosition(newIds)
  void overwriteListUpdateInfo(userList.filter(list => list.source && list.sourceListId).map(list => list.id))
  evictListCache()
  return updatedListIds
}

export const userListCreate = ({ name, id, source, sourceListId, position, locationUpdateTime }: {
  name: string
  id: string
  source?: LX.OnlineSource
  sourceListId?: string
  position: number
  locationUpdateTime: number | null
}) => {
  const previous = userLists.find(item => item.id == id)
  if (previous) {
    // 删除通知尚未到达，新建同 ID 的歌单已经落库。
    if (!uncollecting.get(previous)?.removing) return
    userListsRemove([id])
  }
  const newList: LX.List.UserListInfo = {
    name,
    id,
    source,
    sourceListId,
    locationUpdateTime,
  }
  createUserList(newList, position)
}

export const userListsRemove = (ids: string[]) => {
  const changedIds = []
  for (const id of ids) {
    removeUserList(id)
    void removeListPosition(id)
    void removeListUpdateInfo(id)
    if (!allMusicList.has(id)) continue
    removeMusicList(id)
    changedIds.push(id)
  }

  return changedIds
}

export const userListsUpdate = (listInfos: LX.List.UserListInfo[]) => {
  for (const info of listInfos) {
    updateList(info)
  }
}

export const userListsUpdatePosition = (position: number, ids: string[], locationUpdateTime: number) => {
  const moved = new Set(ids)
  const newUserLists = moveListItems(userLists, position, ids)
  for (const list of newUserLists) {
    if (moved.has(list.id)) list.locationUpdateTime = locationUpdateTime
  }
  setUserLists(newUserLists)
}

export const listMusicOverwrite = (listId: string, musicInfos: LX.Music.MusicInfo[]): string[] => {
  const isExist = allMusicList.has(listId)
  overwriteMusicList(listId, musicInfos)
  return isExist || listId == loveList.id ? [listId] : []
}

export const listMusicClear = (ids: string[]): string[] => {
  const changedIds: string[] = []
  for (const id of ids) {
    const list = allMusicList.get(id)
    if (!list?.length) continue
    overwriteMusicList(id, [])
    changedIds.push(id)
  }
  return changedIds
}

export const listMusicAdd = (id: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType): string[] => {
  const targetList = allMusicList.get(id)
  if (!targetList) return id == loveList.id ? [id] : []

  touchListCache(id)
  const listSet = new Set<string>()
  for (const item of targetList) listSet.add(item.id)
  musicInfos = musicInfos.filter(item => {
    if (listSet.has(item.id)) return false
    markRaw(item)
    listSet.add(item.id)
    return true
  })
  switch (addMusicLocationType) {
    case 'top':
      arrUnshift(targetList, musicInfos)
      break
    case 'bottom':
    default:
      arrPush(targetList, musicInfos)
      break
  }

  evictListCache()
  return [id]
}

export const listMusicMove = (fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType): string[] => {
  return [
    ...listMusicRemove(fromId, musicInfos.map(musicInfo => musicInfo.id)),
    ...listMusicAdd(toId, musicInfos, addMusicLocationType),
  ]
}

export const listMusicRemove = (listId: string, ids: string[]): string[] => {
  let targetList = allMusicList.get(listId)
  if (!targetList) return listId == loveList.id ? [listId] : []

  touchListCache(listId)
  const idsSet = new Set<string>(ids)
  const newList = targetList.filter(mInfo => !idsSet.has(mInfo.id))
  targetList.splice(0, targetList.length)
  arrPush(targetList, newList)

  return [listId]
}

export const listMusicUpdateInfo = (musicInfos: LX.List.ListActionMusicUpdate): string[] => {
  const updateListIds = new Set<string>()
  for (const { id, musicInfo } of musicInfos) {
    const targetList = allMusicList.get(id)
    if (!targetList) continue
    const index = targetList.findIndex(l => l.id == musicInfo.id)
    if (index < 0) continue
    const info: LX.Music.MusicInfo = { ...targetList[index] }
    Object.assign(info, {
      name: musicInfo.name,
      singer: musicInfo.singer,
      source: musicInfo.source,
      interval: musicInfo.interval,
      meta: musicInfo.meta,
    })
    targetList.splice(index, 1, markRaw(info))
    touchListCache(id)
    updateListIds.add(id)
  }
  return Array.from(updateListIds)
}

export const listMusicUpdatePosition = (listId: string, position: number, ids: string[]): string[] => {
  const targetList = allMusicList.get(listId)
  if (!targetList) return listId == loveList.id ? [listId] : []

  // 排序规则已由数据库确定。按通知顺序同步移动引用，避免异步整表回写覆盖后续增删。
  const list = moveListItems(targetList, position, ids)
  targetList.length = 0
  arrPush(targetList, list)
  touchListCache(listId)
  return [listId]
}
