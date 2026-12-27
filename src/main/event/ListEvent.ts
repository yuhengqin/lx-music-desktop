import { EventEmitter } from 'events'
import { storedId, storedListData } from '@common/utils/playlistId'
// import {
//   // getAllUserList as getAllUserListByDB,
//   createUserLists,
//   removeUserLists,
//   updateUserLists,
//   updateUserListsPosition,
//   musicsAdd,
//   musicsMove,
//   musicsRemove,
//   musicsUpdate,
//   musicsClear,
//   musicsPositionUpdate,
//   musicOverwrite,
// } from '@main/workers/dbService/modules/list'

// 兼容v2.3.0之前版本插入数字类型的ID导致其意外在末尾追加 .0 的问题，确保所有ID都是字符串类型
const fixListIdType = (lists: LX.List.UserListInfo[] | LX.List.UserListInfoFull[]) => {
  for (const list of lists) {
    if (typeof list.sourceListId == 'number') {
      list.sourceListId = String(list.sourceListId)
      if (typeof list.id == 'number') {
        list.id = String(list.id)
      }
    }
  }
}

export class Event extends EventEmitter {
  list_changed() {
    this.emit('list_changed')
  }

  /**
   * 覆盖整个列表数据
   * @param listData 列表数据
   * @param isRemote 是否属于远程操作
   */
  async list_data_overwrite(listData: MakeOptional<LX.List.ListDataFull, 'tempList'>, isRemote: boolean = false, expectedMD5?: string) {
    fixListIdType(listData.userList)
    if (isRemote) listData = { ...listData, ...storedListData(listData) }
    await global.lx.worker.dbService.listDataOverwrite(listData, expectedMD5)
    this.emit('list_data_overwrite', listData, isRemote)
    this.list_changed()
  }

  async list_backup_import(params: LX.List.BackupImport) {
    const writes = await global.lx.worker.dbService.importListBackup(params)
    for (const { id, info, position, list, sourceSyncState, backupList } of writes) {
      if (info) {
        if (position == null) this.emit('list_update', [info], false)
        else this.emit('list_create', position, [info], false, backupList)
      }
      this.emit('list_music_overwrite', id, list, false, sourceSyncState, undefined, undefined, backupList)
    }
    this.list_changed()
  }

  async list_remote_backup(listId: string, musicInfos: LX.Music.MusicInfo[], backup: LX.Sync.List.BackupList) {
    const result = await global.lx.worker.dbService.applyRemoteListBackup(listId, musicInfos, backup)
    if (result.created) this.emit('list_create', result.position, [result.info], true)
    this.emit('list_music_overwrite', listId, musicInfos, true)
    this.list_changed()
    return result
  }

  async list_align_position(expected: number, times: Array<{ id: string, index: number, time: number }>) {
    const changed = await global.lx.worker.dbService.alignListPositionTimes(expected, times)
    if (!changed.length) return false
    this.emit('list_update', changed, true)
    this.list_changed()
    return true
  }

  async list_backup_reply(sent: LX.Sync.List.BackupList, reply: LX.Sync.List.BackupList) {
    const result = await global.lx.worker.dbService.applyBackupListReply(sent, reply)
    if (!result) return false
    const { info, position, moved } = result
    if (moved) this.emit('list_update_position', position, [info.id], true, info.locationUpdateTime)
    this.emit('list_update', [info], true)
    this.list_changed()
    return true
  }

  /**
   * 批量创建列表
   * @param position 列表位置
   * @param lists 列表信息
   * @param isRemote 是否属于远程操作
   */
  async list_create(position: number, lists: LX.List.UserListInfo[], isRemote: boolean = false) {
    fixListIdType(lists)
    if (isRemote) lists = lists.map(list => ({ ...list, id: storedId(list.id) }))
    await global.lx.worker.dbService.createUserLists(position, lists)
    this.emit('list_create', position, lists, isRemote)
    this.list_changed()
  }

  /**
   * 批量删除列表及列表内歌曲
   * @param ids 列表ids
   * @param isRemote 是否属于远程操作
   */
  async list_remove(ids: string[], isRemote: boolean = false) {
    await global.lx.worker.dbService.removeUserLists(ids)
    this.emit('list_remove', ids, isRemote)
    this.list_changed()
  }

  /**
   * 批量更新列表信息
   * @param lists 列表信息
   * @param isRemote 是否属于远程操作
   */
  async list_update(lists: LX.List.UserListInfo[], isRemote: boolean = false) {
    await global.lx.worker.dbService.updateUserLists(lists)
    this.emit('list_update', lists, isRemote)
    this.list_changed()
  }

  /**
   * 批量更新列表位置
   * @param position 列表位置
   * @param ids 列表ids
   * @param isRemote 是否属于远程操作
   */
  async list_update_position(position: number, ids: string[], isRemote: boolean = false, locationUpdateTime: number = Date.now()) {
    await global.lx.worker.dbService.updateUserListsPosition(position, ids, locationUpdateTime)
    this.emit('list_update_position', position, ids, isRemote, locationUpdateTime)
    this.list_changed()
  }

  /**
   * 覆盖列表内歌曲
   * @param listId 列表id
   * @param musicInfos 音乐信息
   * @param isRemote 是否属于远程操作
   */
  async list_music_overwrite(listId: string, musicInfos: LX.Music.MusicInfo[], isRemote: boolean = false, sourceSyncState?: LX.List.SourceListSyncState | null, sourceMerge?: LX.List.ListActionMusicOverwrite['sourceMerge'], requestId?: string, backupList?: LX.Sync.List.BackupList, expectedRevision?: string) {
    await global.lx.worker.dbService.musicOverwrite(listId, musicInfos, sourceSyncState, expectedRevision)
    this.emit('list_music_overwrite', listId, musicInfos, isRemote, sourceSyncState, sourceMerge, requestId, backupList)
    this.list_changed()
  }

  async list_source_update(data: LX.List.SourceListUpdate, requestId?: string) {
    const { listId, musicInfos, sourceSyncState, sourceMerge } = await global.lx.worker.dbService.updateSourceList(data, global.lx.appSetting['list.addMusicLocationType'])
    this.emit('list_music_overwrite', listId, musicInfos, false, sourceSyncState, sourceMerge, requestId)
    this.list_changed()
    return sourceSyncState.updatedAt
  }

  async list_source_uncollect(data: LX.List.SourceListUncollect, requestId?: string) {
    const result = await global.lx.worker.dbService.uncollectSourceList(data)
    if (!result) return false
    if (result === 'removed') this.emit('list_remove', [data.listId], false, requestId)
    else this.emit('list_update', [result], false, requestId)
    this.list_changed()
    return true
  }

  async list_remote_source_update(data: LX.List.ListActionMusicOverwrite, preferIncoming: boolean) {
    const result = await global.lx.worker.dbService.applyRemoteSourceListUpdate(data, global.lx.appSetting['list.addMusicLocationType'], preferIncoming)
    if (!result) return
    this.emit('list_music_overwrite', result.listId, result.musicInfos, true, result.sourceSyncState)
    this.list_changed()
    return result
  }

  async list_remote_source_order(order: LX.List.SourceListOrder) {
    const result = await global.lx.worker.dbService.applySourceListOrder(order, global.lx.appSetting['list.addMusicLocationType'])
    if (!result) return
    this.emit('list_music_overwrite', order.listId, result.musicInfos, true, result.sourceSyncState)
    this.list_changed()
  }

  /**
   * 批量添加歌曲到列表
   * @param listId 列表id
   * @param musicInfos 添加的歌曲信息
   * @param addMusicLocationType 添加在到列表的位置
   * @param isRemote 是否属于远程操作
   */
  async list_music_add(listId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, isRemote: boolean = false, remoteEdit?: LX.List.SourceListManualEdit, requestId?: string, onUnchanged?: () => void) {
    const { changed, edit } = await global.lx.worker.dbService.musicsAddWithResult(listId, musicInfos, addMusicLocationType, remoteEdit)
    if (!changed) {
      onUnchanged?.()
      return
    }
    if (remoteEdit) {
      const ids = new Set(edit?.addedIds)
      musicInfos = musicInfos.filter(music => ids.has(music.id))
    }
    this.emit('list_music_add', listId, musicInfos, addMusicLocationType, isRemote, edit, requestId)
    this.list_changed()
  }

  /**
   * 批量移动歌曲
   * @param fromId 源列表id
   * @param toId 目标列表id
   * @param musicInfos 移动的歌曲信息
   * @param addMusicLocationType 添加在到列表的位置
   * @param isRemote 是否属于远程操作
   */
  async list_music_move(fromId: string, toId: string, musicInfos: LX.Music.MusicInfo[], addMusicLocationType: LX.AddMusicLocationType, isRemote: boolean = false, remoteEdits?: LX.List.SourceListManualEdit[], requestId?: string, expectedRevision?: string, onUnchanged?: () => void) {
    const { changed, edits } = await global.lx.worker.dbService.musicsMoveWithResult(fromId, toId, musicInfos, addMusicLocationType, remoteEdits, expectedRevision)
    if (!changed) return onUnchanged?.()
    if (remoteEdits?.length) {
      const from = remoteEdits.find(edit => edit.listId === fromId)
      const to = remoteEdits.find(edit => edit.listId === toId)
      const removed = from ? edits?.find(edit => edit.listId === fromId)?.removedIds ?? [] : musicInfos.map(music => music.id)
      const added = to ? new Set(edits?.find(edit => edit.listId === toId)?.addedIds) : undefined
      this.emit('list_music_remove', fromId, removed, true)
      this.emit('list_music_add', toId, added ? musicInfos.filter(music => added.has(music.id)) : musicInfos, addMusicLocationType, true)
    } else this.emit('list_music_move', fromId, toId, musicInfos, addMusicLocationType, isRemote, edits, requestId)
    this.list_changed()
  }

  async list_music_replace(data: LX.List.ListActionMusicReplace, requestId?: string, expectedRevision?: string) {
    const { listId, oldId, musicInfo } = data
    const { position, existing, removeEdit, addEdit } = await global.lx.worker.dbService.musicReplace(data, expectedRevision)
    // 断线重连会把暂时缺失的已有曲目判为删除。原地更新它，最后用定位事件确认缓存就绪。
    this.emit('list_music_remove', listId, [oldId], false, removeEdit)
    if (existing) this.emit('list_music_update', [{ id: listId, musicInfo }], false)
    else this.emit('list_music_add', listId, [musicInfo], 'bottom', false, addEdit)
    this.emit('list_music_update_position', listId, position, [musicInfo.id], false, requestId)
    this.list_changed()
  }

  /**
   * 批量移除歌曲
   * @param listId
   * @param listId 列表Id
   * @param ids 要删除歌曲的id
   * @param isRemote 是否属于远程操作
   */
  async list_music_remove(listId: string, ids: string[], isRemote: boolean = false, remoteEdit?: LX.List.SourceListManualEdit, requestId?: string, expectedRevision?: string, onUnchanged?: () => void) {
    const { changed, edit } = await global.lx.worker.dbService.musicsRemoveWithResult(listId, ids, remoteEdit, expectedRevision)
    if (!changed) return onUnchanged?.()
    this.emit('list_music_remove', listId, remoteEdit ? edit?.removedIds ?? [] : ids, isRemote, edit, requestId)
    this.list_changed()
  }

  /**
   * 批量更新歌曲信息
   * @param musicInfos 歌曲&列表信息
   * @param isRemote 是否属于远程操作
   */
  async list_music_update(musicInfos: LX.List.ListActionMusicUpdate, isRemote: boolean = false, requestId?: string, onUnchanged?: () => void) {
    const { changed } = await global.lx.worker.dbService.musicsUpdateWithResult(musicInfos)
    if (!changed) return onUnchanged?.()
    this.emit('list_music_update', musicInfos, isRemote, requestId)
    this.list_changed()
  }

  /**
   * 清空列表内的歌曲
   * @param ids 列表Id
   * @param isRemote 是否属于远程操作
   */
  async list_music_clear(ids: string[], isRemote: boolean = false, remoteEdits?: LX.List.SourceListManualEdit[], requestId?: string, onUnchanged?: () => void) {
    const { changed, edits } = await global.lx.worker.dbService.musicsClearWithResult(ids, remoteEdits)
    if (!changed) return onUnchanged?.()
    if (remoteEdits?.length) {
      const scopedIds = new Set(remoteEdits.map(edit => edit.listId))
      for (const edit of edits) if (scopedIds.has(edit.listId)) this.emit('list_music_remove', edit.listId, edit.removedIds, true)
      const fullIds = ids.filter(id => !scopedIds.has(id))
      if (fullIds.length) this.emit('list_music_clear', fullIds, true)
    } else this.emit('list_music_clear', ids, isRemote, edits, requestId)
    this.list_changed()
  }

  /**
   * 批量更新歌曲位置
   * @param listId 列表ID
   * @param position 新位置
   * @param ids 歌曲id
   * @param isRemote 是否属于远程操作
   */
  async list_music_update_position(listId: string, position: number, ids: string[], isRemote: boolean = false, requestId?: string, expectedRevision?: string, onUnchanged?: () => void) {
    const { changed } = await global.lx.worker.dbService.musicsPositionUpdateWithResult(listId, position, ids, expectedRevision)
    if (!changed) return onUnchanged?.()
    this.emit('list_music_update_position', listId, position, ids, isRemote, requestId)
    this.list_changed()
  }
}


type EventMethods = Omit<EventType, keyof EventEmitter>
declare class EventType extends Event {
  on<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
  once<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
  off<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
}
export type Type = Omit<EventType, keyof Omit<EventEmitter, 'on' | 'off' | 'once'>>
