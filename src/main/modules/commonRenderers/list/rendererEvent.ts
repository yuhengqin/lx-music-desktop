import { mainHandle } from '@common/mainIpc'
import { PLAYER_EVENT_NAME, type PlaylistPrewarm, type PlaylistQuery } from '@common/ipcNames'

const queryTypes: Array<LX.Playlist.Query['type']> = ['summary', 'prepareSearch', 'page', 'ids', 'candidate', 'track', 'tracks', 'index', 'search']
const validId = (value: string) => typeof value === 'string' && value.length > 0 && !value.includes('\0')

// 有变更时仍由带 requestId 的缓存通知确认。旧调用不等待通知，保留原来的返回值。
const writeWithReply = async(write: (onUnchanged: () => void) => Promise<void>, replyOnUnchanged = true): Promise<LX.List.WriteReply<void>> => {
  let unchanged = false
  await write(() => { unchanged = true })
  if (replyOnUnchanged && unchanged) return { changed: false, value: undefined }
}

// 列表操作事件（公共，只注册一次）
export default () => {
  mainHandle<{ playing: string | null, display: string | null, search: string | null }>(PLAYER_EVENT_NAME.list_trim, async({ params }) => {
    await global.lx.worker.dbService.trimPlaylistCaches(params.playing, params.display, params.search)
  })
  mainHandle<PlaylistPrewarm>(PLAYER_EVENT_NAME.list_cancel_prepare, async({ params }) => {
    if (!params || !validId(params.listId) || !validId(params.revision) || !validId(params.speculativeToken)) throw new Error('PLAYLIST_INVALID_QUERY')
    await global.lx.worker.dbService.cancelPlaylistPrepare(params)
  })
  mainHandle<PlaylistQuery, LX.Playlist.Result>(PLAYER_EVENT_NAME.list_query, async({ params }) => {
    if (!params || !queryTypes.includes(params.type) || !validId(params.listId) ||
      (params.revision !== undefined && !validId(params.revision))) throw new Error('PLAYLIST_INVALID_QUERY')
    if ('speculativeToken' in params && (params.type !== 'prepareSearch' || !params.revision || !validId(params.speculativeToken))) throw new Error('PLAYLIST_INVALID_QUERY')
    if (params.type === 'candidate' && (!validId(params.anchorId) ||
      (params.direction !== 'next' && params.direction !== 'prev') || typeof params.wrap !== 'boolean' ||
      (params.rules !== undefined && typeof params.rules !== 'string'))) throw new Error('PLAYLIST_INVALID_QUERY')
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
    return writeWithReply(onUnchanged => global.lx.event_list.list_music_add(id, musicInfos, addMusicLocationType, false, undefined, requestId, onUnchanged))
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicMove>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_move, async({ params: { fromId, toId, musicInfos, addMusicLocationType, requestId, expectedRevision } }) => {
    return writeWithReply(onUnchanged => global.lx.event_list.list_music_move(fromId, toId, musicInfos, addMusicLocationType, false, undefined, requestId, expectedRevision, onUnchanged), !!requestId || fromId === toId)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicReplace>>(PLAYER_EVENT_NAME.list_music_replace, async({ params: { requestId, expectedRevision, ...data } }) => {
    await global.lx.event_list.list_music_replace(data, requestId, expectedRevision)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicRemove>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_remove, async({ params: { listId, ids, requestId, expectedRevision } }) => {
    return writeWithReply(onUnchanged => global.lx.event_list.list_music_remove(listId, ids, false, undefined, requestId, expectedRevision, onUnchanged), !!requestId)
  })
  mainHandle<LX.List.RendererItems<LX.List.ListActionMusicUpdate>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_update, async({ params }) => {
    const { items, requestId } = Array.isArray(params) ? { items: params, requestId: undefined } : params
    return writeWithReply(onUnchanged => global.lx.event_list.list_music_update(items, false, requestId, onUnchanged), !!requestId)
  })
  mainHandle<LX.List.RendererWrite<LX.List.ListActionMusicUpdatePosition>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_update_position, async({ params: { listId, position, ids, requestId, expectedRevision } }) => {
    return writeWithReply(onUnchanged => global.lx.event_list.list_music_update_position(listId, position, ids, false, requestId, expectedRevision, onUnchanged), !!requestId)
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
  mainHandle<LX.List.RendererItems<LX.List.ListActionMusicClear>, LX.List.WriteReply<void>>(PLAYER_EVENT_NAME.list_music_clear, async({ params }) => {
    const { items, requestId } = Array.isArray(params) ? { items: params, requestId: undefined } : params
    return writeWithReply(onUnchanged => global.lx.event_list.list_music_clear(items, false, undefined, requestId, onUnchanged), !!requestId)
  })
  mainHandle<LX.List.ListActionCheckMusicExistList, boolean>(PLAYER_EVENT_NAME.list_music_check_exist, async({ params: { listId, musicInfoId } }) => {
    return global.lx.worker.dbService.checkListExistMusic(listId, musicInfoId)
  })
  mainHandle<string, string[]>(PLAYER_EVENT_NAME.list_music_get_list_ids, async({ params: musicInfoId }) => {
    return global.lx.worker.dbService.getMusicExistListIds(musicInfoId)
  })
}
