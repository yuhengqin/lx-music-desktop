import { mainHandle } from '@common/mainIpc'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'

// 列表操作事件（公共，只注册一次）
export default () => {
  mainHandle<LX.Playlist.Query, LX.Playlist.Result>(PLAYER_EVENT_NAME.list_query, async({ params }) => {
    return global.lx.worker.dbService.queryPlaylist(params)
  })
  mainHandle<LX.List.UserListInfo[]>(PLAYER_EVENT_NAME.list_get, async() => {
    return global.lx.worker.dbService.getAllUserList()
  })
  mainHandle<LX.Sync.List.ListData>(PLAYER_EVENT_NAME.list_backup_get, async() => {
    return global.lx.worker.dbService.getListDataForSync(true)
  })
  mainHandle<LX.List.BackupImport>(PLAYER_EVENT_NAME.list_backup_import, async({ params }) => {
    await global.lx.event_list.list_backup_import(params)
  })
  mainHandle<LX.List.ListActionDataOverwrite>(PLAYER_EVENT_NAME.list_data_overwire, async({ params: listData }) => {
    await global.lx.event_list.list_data_overwrite(listData, false)
  })
  mainHandle<LX.List.ListActionAdd>(PLAYER_EVENT_NAME.list_add, async({ params: { position, listInfos } }) => {
    await global.lx.event_list.list_create(position, listInfos, false)
  })
  mainHandle<LX.List.ListActionRemove>(PLAYER_EVENT_NAME.list_remove, async({ params: ids }) => {
    await global.lx.event_list.list_remove(ids, false)
  })
  mainHandle<LX.List.ListActionUpdate>(PLAYER_EVENT_NAME.list_update, async({ params: listInfos }) => {
    await global.lx.event_list.list_update(listInfos, false)
  })
  mainHandle<LX.List.ListActionUpdatePosition>(PLAYER_EVENT_NAME.list_update_position, async({ params: { position, ids } }) => {
    await global.lx.event_list.list_update_position(position, ids, false)
  })
  mainHandle<string, LX.Music.MusicInfo[]>(PLAYER_EVENT_NAME.list_music_get, async({ params: listId }) => {
    return global.lx.worker.dbService.getListMusics(listId)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicAdd>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_add, async({ params: { id, musicInfos, addMusicLocationType, requestId } }) => {
    let unchanged = false
    await global.lx.event_list.list_music_add(id, musicInfos, addMusicLocationType, false, undefined, requestId, () => { unchanged = true })
    if (unchanged) return { changed: false, value: undefined }
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicMove>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_move, async({ params: { fromId, toId, musicInfos, addMusicLocationType, requestId, expectedRevision } }) => {
    if (fromId === toId) return { changed: false, value: undefined }
    await global.lx.event_list.list_music_move(fromId, toId, musicInfos, addMusicLocationType, false, undefined, requestId, expectedRevision)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicReplace>>(PLAYER_EVENT_NAME.list_music_replace, async({ params: { requestId, expectedRevision, ...data } }) => {
    await global.lx.event_list.list_music_replace(data, requestId, expectedRevision)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicRemove>>(PLAYER_EVENT_NAME.list_music_remove, async({ params: { listId, ids, requestId, expectedRevision } }) => {
    await global.lx.event_list.list_music_remove(listId, ids, false, undefined, requestId, expectedRevision)
  })
  mainHandle<LX.List.RendererItems<LX.List.ListActionMusicUpdate>>(PLAYER_EVENT_NAME.list_music_update, async({ params }) => {
    const { items, requestId } = Array.isArray(params) ? { items: params, requestId: undefined } : params
    await global.lx.event_list.list_music_update(items, false, requestId)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicUpdatePosition>>(PLAYER_EVENT_NAME.list_music_update_position, async({ params: { listId, position, ids, requestId, expectedRevision } }) => {
    await global.lx.event_list.list_music_update_position(listId, position, ids, false, requestId, expectedRevision)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicOverwrite>>(PLAYER_EVENT_NAME.list_music_overwrite, async({ params: { listId, musicInfos, sourceSyncState, requestId, expectedRevision } }) => {
    await global.lx.event_list.list_music_overwrite(listId, musicInfos, false, sourceSyncState, undefined, requestId, undefined, expectedRevision)
  })
  mainHandle<LX.List.RendererWrite<LX.List.SourceListUpdate>, number>(PLAYER_EVENT_NAME.list_source_update, async({ params: { requestId, ...data } }) => {
    return global.lx.event_list.list_source_update(data, requestId)
  })
  mainHandle<LX.List.RendererWrite<LX.List.SourceListUncollect>, LX.List.WriteReply<boolean>>(PLAYER_EVENT_NAME.list_source_uncollect, async({ params: { requestId, ...data } }) => {
    const changed = await global.lx.event_list.list_source_uncollect(data, requestId)
    return requestId && !changed ? { changed: false, value: false } : changed
  })
  mainHandle<string, { musicInfos: LX.Music.MusicInfo[], sourceSyncState?: LX.List.SourceListSyncState }>(PLAYER_EVENT_NAME.list_source_data_get, async({ params: listId }) => {
    return global.lx.worker.dbService.getSourceListData(listId)
  })
  mainHandle<string, boolean>(PLAYER_EVENT_NAME.list_source_is_legacy, async({ params: listId }) => {
    return global.lx.worker.dbService.isLegacySourceList(listId)
  })
  mainHandle<LX.List.RendererItems<LX.List.ListActionMusicClear>>(PLAYER_EVENT_NAME.list_music_clear, async({ params }) => {
    const { items, requestId } = Array.isArray(params) ? { items: params, requestId: undefined } : params
    await global.lx.event_list.list_music_clear(items, false, undefined, requestId)
  })
  mainHandle<LX.List.ListActionCheckMusicExistList, boolean>(PLAYER_EVENT_NAME.list_music_check_exist, async({ params: { listId, musicInfoId } }) => {
    return global.lx.worker.dbService.checkListExistMusic(listId, musicInfoId)
  })
  mainHandle<string, string[]>(PLAYER_EVENT_NAME.list_music_get_list_ids, async({ params: musicInfoId }) => {
    return global.lx.worker.dbService.getMusicExistListIds(musicInfoId)
  })
}
