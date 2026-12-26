declare namespace LX {

  namespace Sync {
    namespace List {
      interface ListInfo {
        lastSyncDate?: number
        snapshotKey: string
      }

      // SQLite 读出的空来源是 null，旧版设备的更新语句要求两个命名参数都存在。
      type UpdatedList = Omit<LX.List.UserListInfo, 'source' | 'sourceListId'> & {
        source?: LX.OnlineSource | null
        sourceListId?: string | null
      }

      // 批量恢复普通歌单时，仅缺单的一端采用另一端的现有信息。
      interface BackupList {
        info: LX.List.UserListInfo
        position: number
        created: boolean
      }

      type ActionList = (LX.Sync.SyncAction<'list_data_overwrite', LX.List.ListActionDataOverwrite>
      | SyncAction<'list_create', LX.List.ListActionAdd & { legacyBackup?: true }>
      | SyncAction<'list_remove', LX.List.ListActionRemove>
      | SyncAction<'list_update', UpdatedList[]>
      | SyncAction<'list_update_position', LX.List.ListActionUpdatePosition>
      | SyncAction<'list_music_add', LX.List.ListActionMusicAdd>
      | SyncAction<'list_music_move', LX.List.ListActionMusicMove>
      | SyncAction<'list_music_remove', LX.List.ListActionMusicRemove>
      | SyncAction<'list_music_update', LX.List.ListActionMusicUpdate>
      | SyncAction<'list_music_update_position', LX.List.ListActionMusicUpdatePosition>
      | SyncAction<'list_music_overwrite', LX.List.ListActionMusicOverwrite & { backupList?: BackupList }>
      | SyncAction<'list_music_clear', LX.List.ListActionMusicClear>) & {
        sourceEdits?: LX.List.SourceListManualEdit[]
        sourceOrders?: LX.List.SourceListOrder[]
      }

      type ListData = Omit<LX.List.ListDataFull, 'tempList'>
      type SyncMode = 'merge_local_remote'
      | 'merge_remote_local'
      | 'overwrite_local_remote'
      | 'overwrite_remote_local'
      | 'overwrite_local_remote_full'
      | 'overwrite_remote_local_full'
      // | 'none'
      | 'cancel'
    }
  }
}
