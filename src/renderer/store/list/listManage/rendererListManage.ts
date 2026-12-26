import { toRaw } from '@common/utils/vueTools'
import { rendererInvoke, rendererOff, rendererOn } from '@common/rendererIpc'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import {
  userListCreate,
  listDataOverwrite,
  userListsRemove,
  userListsUpdate,
  trackSourceUncollect,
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
  resetPlaylists,
} from './action'
import { pinListCache, touchListCache } from './cache'
import { allMusicList, userLists, loveList, defaultList, tempList } from './state'
import { invalidatePlaylistReads, isStalePlaylistError, readPlaylistOnce } from '../playlistQuery'
import { createCacheWrites } from '../cacheWrites'

const writes = createCacheWrites()
let onListChanged: ((ids: string[]) => void) | undefined

const notify = (ids: string[]) => {
  invalidatePlaylistReads(ids)
  if (ids.length) onListChanged?.([...new Set(ids)])
}

const invokeListWrite = async<T extends object, R = void>(name: string, data: T, ids: string[], options?: {
  pin?: boolean
  onApplied?: () => void
  uncollect?: ReturnType<typeof trackSourceUncollect>
}) => {
  const releases = options?.pin === false ? [] : ids.map(pinListCache)
  const uncollect = options?.uncollect
  try {
    return await writes.invoke<T, R>(name, data, options?.onApplied, {
      isCurrent: uncollect?.isCurrent,
      invalidate() {
        // TEMP 的点播交接和回滚依赖原数组。普通歌单按大批量写入的路径重新读取。
        const affected = ids.filter(id => id !== tempList.id)
        if (!affected.length) return
        resetPlaylists({ ids: affected })
        if (uncollect?.isCurrent()) uncollect.onTimeout()
        notify(affected)
      },
    })
  } finally {
    uncollect?.release()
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
  const load = async() => readPlaylistOnce(listId, 'full', async() =>
    rendererInvoke<string, LX.Music.MusicInfo[]>(PLAYER_EVENT_NAME.list_music_get, listId))
  let list
  try {
    list = await load()
  } catch (error) {
    if (!isStalePlaylistError(error)) throw error
    // 覆盖已提供新数组，只有增量通知时再查询一次。
    const current = allMusicList.get(listId)
    if (current) return current
    list = await load()
  }
  return allMusicList.get(listId) ?? setMusicList(listId, list)
}

/**
 * 批量添加歌曲到列表
 * @param data
 */
export const addListMusics = async(data: LX.List.ListActionMusicAdd) => {
  return invokeListWrite(PLAYER_EVENT_NAME.list_music_add, data, [data.id])
}

/**
 * 跨列表批量移动歌曲
 * @param data
 */
export const moveListMusics = async(data: LX.List.Versioned<LX.List.ListActionMusicMove>) => {
  return invokeListWrite(PLAYER_EVENT_NAME.list_music_move, data, [data.fromId, data.toId])
}

export const replaceListMusic = async(data: LX.List.Versioned<LX.List.ListActionMusicReplace>) => {
  return invokeListWrite(PLAYER_EVENT_NAME.list_music_replace, { ...data, musicInfo: toRaw(data.musicInfo) }, [data.listId])
}

/**
 * 批量删除列表内歌曲
 * @param data
 */
export const removeListMusics = async(data: LX.List.Versioned<LX.List.ListActionMusicRemove>) => {
  return invokeListWrite(PLAYER_EVENT_NAME.list_music_remove, data, [data.listId])
}

/**
 * 批量更新列表内歌曲
 * @param data
 */
export const updateListMusics = async(data: LX.List.ListActionMusicUpdate) => {
  await invokeListWrite(PLAYER_EVENT_NAME.list_music_update, { items: data }, [...new Set(data.map(item => item.id))], { pin: false })
}

/**
 * 批量移动列表内歌曲的位置
 * @param data
 */
export const updateListMusicsPosition = async(data: LX.List.Versioned<LX.List.ListActionMusicUpdatePosition>) => {
  return invokeListWrite(PLAYER_EVENT_NAME.list_music_update_position, data, [data.listId])
}

/**
 * 覆盖列表内的歌曲
 * @param data
 */
export const overwriteListMusics = async(data: LX.List.Versioned<LX.List.ListActionMusicOverwrite>, onApplied?: () => void) => {
  return invokeListWrite(PLAYER_EVENT_NAME.list_music_overwrite, data, [data.listId], { onApplied })
}

export const updateSourceListMusics = async(data: LX.List.SourceListUpdate) => {
  return invokeListWrite<LX.List.SourceListUpdate, number>(PLAYER_EVENT_NAME.list_source_update, data, [data.listId])
}

export const uncollectSourceList = async(data: LX.List.SourceListUncollect) => {
  return invokeListWrite<LX.List.SourceListUncollect, boolean>(PLAYER_EVENT_NAME.list_source_uncollect, data, [data.listId], {
    uncollect: trackSourceUncollect(data),
  })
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
  await invokeListWrite(PLAYER_EVENT_NAME.list_music_clear, { items: ids }, [...ids], { pin: false })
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


const unwrapItems = <T extends unknown[]>(params: LX.List.RendererItems<T>) =>
  Array.isArray(params) ? { items: params, requestId: undefined } : params


export const registerListAction = (appSetting: LX.AppSetting, listener?: (listIds: string[]) => void) => {
  onListChanged = listener
  const list_reset = ({ params }: LX.IpcRendererEventParams<LX.Playlist.Reset>) => {
    void writes.apply(params.requestId, () => {
      if (params.directory) invalidatePlaylistReads()
      return resetPlaylists(params)
    }, notify)
  }
  const list_data_overwrite = ({ params: datas }: LX.IpcRendererEventParams<LX.List.ListActionDataOverwrite>) => {
    const previous = userLists.map(item => item.id)
    listDataOverwrite(datas)
    invalidatePlaylistReads()
    notify([defaultList.id, loveList.id, ...previous, ...datas.userList.map(item => item.id), ...(datas.tempList ? [tempList.id] : [])])
  }
  const list_create = ({ params: { position, listInfos } }: LX.IpcRendererEventParams<LX.List.ListActionAdd>) => {
    for (const list of listInfos) {
      userListCreate({ ...list, position })
    }
  }
  const list_remove = ({ params }: LX.IpcRendererEventParams<LX.List.RendererItems<LX.List.ListActionRemove>>) => {
    const { items, requestId } = unwrapItems(params)
    void writes.apply(requestId, () => userListsRemove(items), () => { notify(items) })
  }
  const list_update = ({ params }: LX.IpcRendererEventParams<LX.List.RendererItems<LX.List.ListActionUpdate>>) => {
    const { items, requestId } = unwrapItems(params)
    void writes.apply(requestId, () => { userListsUpdate(items) }, () => { notify(items.map(item => item.id)) })
  }
  const list_update_position = ({ params: { position, ids, locationUpdateTime } }: LX.IpcRendererEventParams<Required<LX.List.ListActionUpdatePosition>>) => {
    userListsUpdatePosition(position, ids, locationUpdateTime)
  }
  const list_music_add = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicAdd>>) => {
    const { id, musicInfos, addMusicLocationType } = params
    void writes.apply(params.requestId, () => listMusicAdd(id, musicInfos, addMusicLocationType ?? appSetting['list.addMusicLocationType']), () => { notify([id]) })
  }
  const list_music_move = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicMove>>) => {
    const { fromId, toId, musicInfos, addMusicLocationType } = params
    void writes.apply(params.requestId, () => listMusicMove(fromId, toId, musicInfos, addMusicLocationType ?? appSetting['list.addMusicLocationType']), () => { notify([fromId, toId]) })
  }
  const list_music_remove = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicRemove>>) => {
    void writes.apply(params.requestId, () => listMusicRemove(params.listId, params.ids), () => { notify([params.listId]) })
  }
  const list_music_update = ({ params }: LX.IpcRendererEventParams<LX.List.RendererItems<LX.List.ListActionMusicUpdate>>) => {
    const { items, requestId } = unwrapItems(params)
    void writes.apply(requestId, () => listMusicUpdateInfo(items), () => { notify(items.map(item => item.id)) })
  }
  const list_music_update_position = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicUpdatePosition>>) => {
    void writes.apply(params.requestId, () => listMusicUpdatePosition(params.listId, params.position, params.ids), () => { notify([params.listId]) })
  }
  const list_music_overwrite = ({ params }: LX.IpcRendererEventParams<LX.List.RendererWrite<LX.List.ListActionMusicOverwrite>>) => {
    void writes.apply(params.requestId, () => listMusicOverwrite(params.listId, params.musicInfos), () => { notify([params.listId]) })
  }
  const list_music_clear = ({ params }: LX.IpcRendererEventParams<LX.List.RendererItems<LX.List.ListActionMusicClear>>) => {
    const { items, requestId } = unwrapItems(params)
    void writes.apply(requestId, () => listMusicClear(items), () => { notify(items) })
  }

  rendererOn(PLAYER_EVENT_NAME.list_reset, list_reset)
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
    if (onListChanged === listener) onListChanged = undefined
    writes.close()
    invalidatePlaylistReads()
    rendererOff(PLAYER_EVENT_NAME.list_reset, list_reset)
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
