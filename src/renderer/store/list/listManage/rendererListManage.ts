import { toRaw } from '@common/utils/vueTools'
import { rendererInvoke, rendererOff, rendererOn } from '@common/rendererIpc'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import {
  userListCreate,
  listDataOverwrite,
  userListsRemove,
  userListsUpdate,
  userListsUpdatePosition,
  listMusicAdd,
  listMusicMove,
  listMusicRemove,
  listMusicOverwrite,
  listMusicUpdateInfo,
  listMusicUpdatePosition,
  setMusicList,
  setUserLists,
  listMusicClear,
} from './action'
import { pinListCache, touchListCache } from './cache'
import { allMusicList } from './state'
import { createCacheWrites } from '../cacheWrites'

const writes = createCacheWrites()

const withPinnedLists = async<T>(ids: string[], write: () => Promise<T>) => {
  const releases = ids.map(pinListCache)
  try {
    return await write()
  } finally {
    for (const release of releases) release()
  }
}

/**
 * 获取用户列表
 * @returns 所有用户列表
 */
export const getUserLists = async() => {
  const lists = await rendererInvoke<LX.List.UserListInfo[]>(PLAYER_EVENT_NAME.list_get)
  return setUserLists(lists)
}

/**
 * 添加用户列表
 * @param data
 */
export const createUserList = async(data: LX.List.ListActionAdd) => {
  data.listInfos = data.listInfos.map(info => toRaw(info))
  await rendererInvoke<LX.List.ListActionAdd>(PLAYER_EVENT_NAME.list_add, data)
}

/**
 * 移除用户列表及列表内歌曲
 * @param data
 */
export const removeUserList = async(data: LX.List.ListActionRemove) => {
  await rendererInvoke<LX.List.ListActionRemove>(PLAYER_EVENT_NAME.list_remove, data)
}

/**
 * 更新用户列表
 * @param data
 */
export const updateUserList = async(data: LX.List.ListActionUpdate) => {
  data = data.map(info => toRaw(info))
  await rendererInvoke<LX.List.ListActionUpdate>(PLAYER_EVENT_NAME.list_update, data)
}

/**
 * 批量移动用户列表位置
 * @param data
 */
export const updateUserListPosition = async(data: LX.List.ListActionUpdatePosition) => {
  await rendererInvoke<LX.List.ListActionUpdatePosition>(PLAYER_EVENT_NAME.list_update_position, data)
}

/**
 * 获取列表内的歌曲
 * @param listId
 */
export const getListMusics = async(listId: string | null): Promise<LX.Music.MusicInfo[]> => {
  if (!listId) return []
  if (allMusicList.has(listId)) {
    touchListCache(listId)
    return allMusicList.get(listId)!
  }
  const list = await rendererInvoke<string, LX.Music.MusicInfo[]>(PLAYER_EVENT_NAME.list_music_get, listId)
  // 读取期间可能已收到覆盖通知或另一份读取结果，不能替换正在使用的数组。
  return allMusicList.get(listId) ?? setMusicList(listId, list)
}

/**
 * 批量添加歌曲到列表
 * @param data
 */
export const addListMusics = async(data: LX.List.ListActionMusicAdd) => {
  return withPinnedLists([data.id], async() => writes.invoke(PLAYER_EVENT_NAME.list_music_add, data))
}

/**
 * 跨列表批量移动歌曲
 * @param data
 */
export const moveListMusics = async(data: LX.List.ListActionMusicMove) => {
  return withPinnedLists([data.fromId, data.toId], async() => rendererInvoke<LX.List.ListActionMusicMove>(PLAYER_EVENT_NAME.list_music_move, data))
}

export const replaceListMusic = async(data: LX.List.ListActionMusicReplace) => {
  return withPinnedLists([data.listId], async() => writes.invoke(PLAYER_EVENT_NAME.list_music_replace, { ...data, musicInfo: toRaw(data.musicInfo) }))
}

/**
 * 批量删除列表内歌曲
 * @param data
 */
export const removeListMusics = async(data: LX.List.ListActionMusicRemove) => {
  return withPinnedLists([data.listId], async() => writes.invoke(PLAYER_EVENT_NAME.list_music_remove, data))
}

/**
 * 批量更新列表内歌曲
 * @param data
 */
export const updateListMusics = async(data: LX.List.ListActionMusicUpdate) => {
  await rendererInvoke<LX.List.ListActionMusicUpdate>(PLAYER_EVENT_NAME.list_music_update, data)
}

/**
 * 批量移动列表内歌曲的位置
 * @param data
 */
export const updateListMusicsPosition = async(data: LX.List.ListActionMusicUpdatePosition) => {
  return withPinnedLists([data.listId], async() => writes.invoke(PLAYER_EVENT_NAME.list_music_update_position, data))
}

/**
 * 覆盖列表内的歌曲
 * @param data
 */
export const overwriteListMusics = async(data: LX.List.ListActionMusicOverwrite, onApplied?: () => void) => {
  return withPinnedLists([data.listId], async() => writes.invoke(PLAYER_EVENT_NAME.list_music_overwrite, data, onApplied))
}

export const updateSourceListMusics = async(data: LX.List.SourceListUpdate) => {
  return withPinnedLists([data.listId], async() => rendererInvoke<LX.List.SourceListUpdate, number>(PLAYER_EVENT_NAME.list_source_update, data))
}

export const uncollectSourceList = async(data: LX.List.SourceListUncollect) => {
  return withPinnedLists([data.listId], async() => rendererInvoke<LX.List.SourceListUncollect, boolean>(PLAYER_EVENT_NAME.list_source_uncollect, data))
}

export const getSourceListData = async(listId: string) => {
  return rendererInvoke<string, { musicInfos: LX.Music.MusicInfo[], sourceSyncState?: LX.List.SourceListSyncState }>(PLAYER_EVENT_NAME.list_source_data_get, listId)
}

export const isLegacySourceList = async(listId: string) => {
  return rendererInvoke<string, boolean>(PLAYER_EVENT_NAME.list_source_is_legacy, listId)
}

/**
 * 清空列表内的歌曲
 * @param ids
 */
export const clearListMusics = async(ids: LX.List.ListActionMusicClear) => {
  await rendererInvoke<LX.List.ListActionMusicClear>(PLAYER_EVENT_NAME.list_music_clear, ids)
}

/**
 * 覆盖全部列表数据
 * @param data
 */
export const overwriteListFull = async(data: LX.List.ListActionDataOverwrite) => {
  data.defaultList = toRaw(data.defaultList)
  data.loveList = toRaw(data.loveList)
  if (data.tempList) {
    data.tempList = toRaw(data.tempList)
  }
  data.userList = data.userList.map(info => {
    return {
      ...info,
      list: toRaw(info.list),
    }
  })

  await rendererInvoke<LX.List.ListActionDataOverwrite>(PLAYER_EVENT_NAME.list_data_overwire, data)
}

/**
 * 检查音乐是否存在列表中
 * @param listId
 * @param musicInfoId
 */
export const checkListExistMusic = async(listId: string, musicInfoId: string): Promise<boolean> => {
  return rendererInvoke<LX.List.ListActionCheckMusicExistList, boolean>(PLAYER_EVENT_NAME.list_music_check_exist, { listId, musicInfoId })
}

/**
 * 获取所有存在该音乐的列表id
 * @param musicInfoId
 */
export const getMusicExistListIds = async(musicInfoId: string): Promise<string[]> => {
  return rendererInvoke<string, string[]>(PLAYER_EVENT_NAME.list_music_get_list_ids, musicInfoId)
}


const noop = () => {}


export const registerListAction = (appSetting: LX.AppSetting, onListChanged: (listIds: string[]) => void = noop) => {
  const notify = (ids: string[]) => {
    if (ids.length) onListChanged(ids)
  }
  const list_data_overwrite = ({ params: datas }: LX.IpcRendererEventParams<LX.List.ListActionDataOverwrite>) => {
    notify(listDataOverwrite(datas))
  }
  const list_create = ({ params: { position, listInfos } }: LX.IpcRendererEventParams<LX.List.ListActionAdd>) => {
    for (const list of listInfos) {
      userListCreate({ ...list, position })
    }
  }
  const list_remove = ({ params: ids }: LX.IpcRendererEventParams<LX.List.ListActionRemove>) => {
    notify(userListsRemove(ids))
  }
  const list_update = ({ params: listInfos }: LX.IpcRendererEventParams<LX.List.ListActionUpdate>) => {
    userListsUpdate(listInfos)
  }
  const list_update_position = ({ params: { position, ids, locationUpdateTime } }: LX.IpcRendererEventParams<Required<LX.List.ListActionUpdatePosition>>) => {
    userListsUpdatePosition(position, ids, locationUpdateTime)
  }
  const list_music_add = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicAdd>>) => {
    const { id, musicInfos, addMusicLocationType } = params
    void writes.apply(params.requestId, () => listMusicAdd(id, musicInfos, addMusicLocationType ?? appSetting['list.addMusicLocationType']), notify)
  }
  const list_music_move = ({ params: { fromId, toId, musicInfos, addMusicLocationType } }: LX.IpcRendererEventParams<LX.List.ListActionMusicMove>) => {
    addMusicLocationType ??= appSetting['list.addMusicLocationType']
    notify(listMusicMove(fromId, toId, musicInfos, addMusicLocationType))
  }
  const list_music_remove = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicRemove>>) => {
    void writes.apply(params.requestId, () => listMusicRemove(params.listId, params.ids), notify)
  }
  const list_music_update = ({ params: musicInfos }: LX.IpcRendererEventParams<LX.List.ListActionMusicUpdate>) => {
    notify(listMusicUpdateInfo(musicInfos))
  }
  const list_music_update_position = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicUpdatePosition>>) => {
    void writes.apply(params.requestId, () => listMusicUpdatePosition(params.listId, params.position, params.ids), notify)
  }
  const list_music_overwrite = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicOverwrite>>) => {
    void writes.apply(params.requestId, () => listMusicOverwrite(params.listId, params.musicInfos), notify)
  }
  const list_music_clear = ({ params: ids }: LX.IpcRendererEventParams<LX.List.ListActionMusicClear>) => {
    notify(listMusicClear(ids))
  }

  rendererOn(PLAYER_EVENT_NAME.list_data_overwire, list_data_overwrite)
  rendererOn(PLAYER_EVENT_NAME.list_add, list_create)
  rendererOn(PLAYER_EVENT_NAME.list_remove, list_remove)
  rendererOn(PLAYER_EVENT_NAME.list_update, list_update)
  rendererOn(PLAYER_EVENT_NAME.list_update_position, list_update_position)
  rendererOn(PLAYER_EVENT_NAME.list_music_add, list_music_add)
  rendererOn(PLAYER_EVENT_NAME.list_music_move, list_music_move)
  rendererOn(PLAYER_EVENT_NAME.list_music_remove, list_music_remove)
  rendererOn(PLAYER_EVENT_NAME.list_music_update, list_music_update)
  rendererOn(PLAYER_EVENT_NAME.list_music_update_position, list_music_update_position)
  rendererOn(PLAYER_EVENT_NAME.list_music_overwrite, list_music_overwrite)
  rendererOn(PLAYER_EVENT_NAME.list_music_clear, list_music_clear)

  return () => {
    writes.close()
    rendererOff(PLAYER_EVENT_NAME.list_data_overwire, list_data_overwrite)
    rendererOff(PLAYER_EVENT_NAME.list_add, list_create)
    rendererOff(PLAYER_EVENT_NAME.list_remove, list_remove)
    rendererOff(PLAYER_EVENT_NAME.list_update, list_update)
    rendererOff(PLAYER_EVENT_NAME.list_update_position, list_update_position)
    rendererOff(PLAYER_EVENT_NAME.list_music_add, list_music_add)
    rendererOff(PLAYER_EVENT_NAME.list_music_move, list_music_move)
    rendererOff(PLAYER_EVENT_NAME.list_music_remove, list_music_remove)
    rendererOff(PLAYER_EVENT_NAME.list_music_update, list_music_update)
    rendererOff(PLAYER_EVENT_NAME.list_music_update_position, list_music_update_position)
    rendererOff(PLAYER_EVENT_NAME.list_music_overwrite, list_music_overwrite)
    rendererOff(PLAYER_EVENT_NAME.list_music_clear, list_music_clear)
  }
}
