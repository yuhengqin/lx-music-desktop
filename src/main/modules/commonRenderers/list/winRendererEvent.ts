import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import { LIST_IDS } from '@common/constants'

// 发送列表操作事件到渲染进程的注册方法
// 哪个渲染进程需要接收则引入此方法注册
export const registerRendererEvents = (sendEvent: <T = any>(name: string, params?: T | undefined) => void) => {
  // 大批量操作已经落库，只失效旧缓存。避免把整张歌单再次复制到窗口。
  const resetLargeWrite = (count: number, ids: string[], requestId?: string) => {
    if (count <= 500 || ids.includes(LIST_IDS.TEMP)) return false
    sendEvent<LX.Playlist.Reset>(PLAYER_EVENT_NAME.list_reset, { ids, requestId })
    return true
  }
  const list_data_overwrite = async(listData: LX.List.ListActionDataOverwrite) => {
    if (listData.userList.reduce((count, row) => count + row.list.length, listData.defaultList.length + listData.loveList.length) > 500) {
      const directory = listData.userList.map(({ list, sourceSyncState, ...info }) => info)
      sendEvent<LX.Playlist.Reset>(PLAYER_EVENT_NAME.list_reset, {
        ids: [LIST_IDS.DEFAULT, LIST_IDS.LOVE, ...directory.map(info => info.id)],
        directory,
        tempList: listData.tempList,
      })
      return
    }
    sendEvent<LX.List.ListActionDataOverwrite>(PLAYER_EVENT_NAME.list_data_overwire, listData)
  }
  const list_create = async(position: number, listInfos: LX.List.UserListInfo[]) => {
    sendEvent<LX.List.ListActionAdd>(PLAYER_EVENT_NAME.list_add, { position, listInfos })
  }
  const list_remove = async(ids: string[], _remote?: boolean, requestId?: string) => {
    sendEvent<LX.List.RendererItems<LX.List.ListActionRemove>>(PLAYER_EVENT_NAME.list_remove, requestId ? { items: ids, requestId } : ids)
  }
  const list_update = async(lists: LX.List.UserListInfo[], _remote?: boolean, requestId?: string) => {
    sendEvent<LX.List.RendererItems<LX.List.ListActionUpdate>>(PLAYER_EVENT_NAME.list_update, requestId ? { items: lists, requestId } : lists)
  }
  const list_update_position: typeof global.lx.event_list.list_update_position = async(position, ids, _remote, locationUpdateTime) => {
    sendEvent<LX.List.ListActionUpdatePosition>(PLAYER_EVENT_NAME.list_update_position, { position, ids, locationUpdateTime })
  }
  const list_music_add: typeof global.lx.event_list.list_music_add = async(id, musicInfos, addMusicLocationType, _remote, _edit, requestId) => {
    if (resetLargeWrite(musicInfos.length, [id], requestId)) return
    sendEvent<LX.List.RendererWrite<LX.List.ListActionMusicAdd>>(PLAYER_EVENT_NAME.list_music_add, { id, musicInfos, addMusicLocationType, requestId })
  }
  const list_music_move: typeof global.lx.event_list.list_music_move = async(fromId, toId, musicInfos, addMusicLocationType, _remote, _edits, requestId) => {
    if (resetLargeWrite(musicInfos.length, [fromId, toId], requestId)) return
    sendEvent<LX.List.RendererWrite<LX.List.ListActionMusicMove>>(PLAYER_EVENT_NAME.list_music_move, { fromId, toId, musicInfos, addMusicLocationType, requestId })
  }
  const list_music_remove: typeof global.lx.event_list.list_music_remove = async(listId, ids, _remote, _edit, requestId) => {
    if (resetLargeWrite(ids.length, [listId], requestId)) return
    sendEvent<LX.List.RendererWrite<LX.List.ListActionMusicRemove>>(PLAYER_EVENT_NAME.list_music_remove, { listId, ids, requestId })
  }
  const list_music_update: typeof global.lx.event_list.list_music_update = async(items, _remote, requestId) => {
    if (items.length > 500 && resetLargeWrite(items.length, [...new Set(items.map(item => item.id))], requestId)) return
    sendEvent<LX.List.RendererItems<LX.List.ListActionMusicUpdate>>(PLAYER_EVENT_NAME.list_music_update, requestId ? { items, requestId } : items)
  }
  const list_music_update_position: typeof global.lx.event_list.list_music_update_position = async(listId, position, ids, _remote, requestId) => {
    if (resetLargeWrite(ids.length, [listId], requestId)) return
    sendEvent<LX.List.RendererWrite<LX.List.ListActionMusicUpdatePosition>>(PLAYER_EVENT_NAME.list_music_update_position, { listId, position, ids, requestId })
  }
  const list_music_overwrite: typeof global.lx.event_list.list_music_overwrite = async(listId, musicInfos, _remote, _state, _merge, requestId) => {
    if (resetLargeWrite(musicInfos.length, [listId], requestId)) return
    sendEvent<LX.List.RendererWrite<LX.List.ListActionMusicOverwrite>>(PLAYER_EVENT_NAME.list_music_overwrite, { listId, musicInfos, requestId })
  }
  const list_music_clear: typeof global.lx.event_list.list_music_clear = async(items, _remote, _edits, requestId) => {
    sendEvent<LX.List.RendererItems<LX.List.ListActionMusicClear>>(PLAYER_EVENT_NAME.list_music_clear, requestId ? { items, requestId } : items)
  }
  global.lx.event_list.on('list_data_overwrite', list_data_overwrite)
  global.lx.event_list.on('list_create', list_create)
  global.lx.event_list.on('list_remove', list_remove)
  global.lx.event_list.on('list_update', list_update)
  global.lx.event_list.on('list_update_position', list_update_position)
  global.lx.event_list.on('list_music_add', list_music_add)
  global.lx.event_list.on('list_music_move', list_music_move)
  global.lx.event_list.on('list_music_remove', list_music_remove)
  global.lx.event_list.on('list_music_update', list_music_update)
  global.lx.event_list.on('list_music_update_position', list_music_update_position)
  global.lx.event_list.on('list_music_overwrite', list_music_overwrite)
  global.lx.event_list.on('list_music_clear', list_music_clear)

  return () => {
    global.lx.event_list.off('list_data_overwrite', list_data_overwrite)
    global.lx.event_list.off('list_create', list_create)
    global.lx.event_list.off('list_remove', list_remove)
    global.lx.event_list.off('list_update', list_update)
    global.lx.event_list.off('list_update_position', list_update_position)
    global.lx.event_list.off('list_music_add', list_music_add)
    global.lx.event_list.off('list_music_move', list_music_move)
    global.lx.event_list.off('list_music_remove', list_music_remove)
    global.lx.event_list.off('list_music_update', list_music_update)
    global.lx.event_list.off('list_music_update_position', list_music_update_position)
    global.lx.event_list.off('list_music_overwrite', list_music_overwrite)
    global.lx.event_list.off('list_music_clear', list_music_clear)
  }
}
