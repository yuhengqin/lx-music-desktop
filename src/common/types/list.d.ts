declare namespace LX {
  namespace List {
    interface UserListInfo {
      id: string
      name: string
      // list: LX.Music.MusicInfo[]
      source?: LX.OnlineSource
      sourceListId?: string
      // position?: number
      locationUpdateTime: number | null
    }

    interface MyDefaultListInfo {
      id: 'default'
      name: 'list__name_default'
      // name: '试听列表'
      // list: LX.Music.MusicInfo[]
    }

    interface MyLoveListInfo {
      id: 'love'
      name: 'list__name_love'
      // name: '我的收藏'
      // list: LX.Music.MusicInfo[]
    }

    interface MyTempListInfo {
      id: 'temp'
      name: '临时列表'
      // list: LX.Music.MusicInfo[]
      // TODO: save default lists info
      meta: {
        id?: string
      }
    }

    type MyListInfo = MyDefaultListInfo | MyLoveListInfo | UserListInfo

    interface MyAllList {
      defaultList: MyDefaultListInfo
      loveList: MyLoveListInfo
      userList: UserListInfo[]
      tempList: MyTempListInfo
    }


    type SearchHistoryList = string[]
    type ListPositionInfo = Record<string, number>
    type ListUpdateInfo = Record<string, {
      updateTime: number
      isAutoUpdate: boolean
    }>

    type SourceListUpdateMode = 'merge' | 'overwrite'

    interface SourceListSnapshot {
      remoteIds: string[]
      appliedIds: string[]
      localAddedIds: string[]
      localRemovedIds: string[]
      preserveLocalOrder: boolean
      hasRemoteSnapshot?: boolean
      resetId?: string
    }

    interface SourceListSyncState extends SourceListSnapshot {
      source: LX.OnlineSource
      sourceListId: string
      updatedAt: number
    }

    type ListSaveType = 'myList' | 'downloadList'
    type ListSaveInfo = {
      type: 'myList'
      data: Partial<MyAllList>
    } | {
      type: 'downloadList'
      data: LX.Download.ListItem[]
    }


    interface BackupImport {
      lists: UserListInfoFull[]
      part?: { position: number, expectedName: string | null }
    }

    type ListActionDataOverwrite = MakeOptional<LX.List.ListDataFull, 'tempList'>
    interface ListActionAdd {
      position: number
      listInfos: UserListInfo[]
    }
    type ListActionRemove = string[]
    type ListActionUpdate = UserListInfo[]
    interface ListActionUpdatePosition {
      /**
       * 列表id
       */
      ids: string[]
      /**
       * 位置
       */
      position: number
      // 旧端移动事件没有时间戳。新版由发起端生成一次并随操作传递。
      locationUpdateTime?: number
    }

    // 只在本机 IPC 中关联写入与对应的缓存更新，不写入数据库或同步协议。
    type Versioned<T> = T & { expectedRevision?: string }
    type RendererWrite<T> = Versioned<T> & { requestId?: string }
    type RendererItems<T> = T | RendererWrite<{ items: T }>
    type WriteReply<T> = T | { changed: false, value: T }

    interface ListActionMusicAdd {
      id: string
      musicInfos: LX.Music.MusicInfo[]
      addMusicLocationType: LX.AddMusicLocationType
    }

    interface ListActionMusicMove {
      fromId: string
      toId: string
      musicInfos: LX.Music.MusicInfo[]
      addMusicLocationType: LX.AddMusicLocationType
    }

    interface ListActionMusicReplace {
      listId: string
      oldId: string
      musicInfo: LX.Music.MusicInfo
      replaceDuplicate: boolean
    }

    interface ListActionCheckMusicExistList {
      listId: string
      musicInfoId: string
    }

    interface ListActionMusicRemove {
      listId: string
      ids: string[]
    }

    type ListActionMusicUpdate = Array<{
      id: string
      musicInfo: LX.Music.MusicInfo
    }>

    interface ListActionMusicUpdatePosition {
      listId: string
      position: number
      ids: string[]
    }

    interface ListActionMusicOverwrite {
      listId: string
      musicInfos: LX.Music.MusicInfo[]
      sourceSyncState?: SourceListSyncState | null
      sourceMerge?: SourceListMergeBase & { mode: SourceListUpdateMode }
    }

    interface SourceListMergeBase {
      ids: string[]
      state?: SourceListSyncState
    }

    interface SourceListOrder {
      listId: string
      source: LX.OnlineSource
      sourceListId: string
      ids: string[]
      preserveLocalOrder: boolean
    }

    interface SourceListManualEdit {
      listId: string
      source: LX.OnlineSource
      sourceListId: string
      addedIds: string[]
      removedIds: string[]
    }

    interface SourceListUpdate {
      listId: string
      source: LX.OnlineSource
      sourceListId: string
      musicInfos: LX.Music.MusicInfoOnline[]
      mode: SourceListUpdateMode
    }

    type SourceListUncollect = {
      listId: string
      name: string
      source: LX.OnlineSource
      sourceListId: string
    } & ({ mode: 'keep' } | { mode: 'remove', expectedMusicIds: string[] })

    type ListActionMusicClear = string[]

    interface MyDefaultListInfoFull extends MyDefaultListInfo {
      list: LX.Music.MusicInfo[]
    }
    interface MyLoveListInfoFull extends MyLoveListInfo {
      list: LX.Music.MusicInfo[]
    }
    interface UserListInfoFull extends UserListInfo {
      list: LX.Music.MusicInfo[]
      sourceSyncState?: SourceListSyncState | null
    }
    interface MyTempListInfoFull extends MyTempListInfo {
      list: LX.Music.MusicInfo[]
    }

    interface ListDataFull {
      defaultList: LX.Music.MusicInfo[]
      loveList: LX.Music.MusicInfo[]
      userList: UserListInfoFull[]
      tempList: LX.Music.MusicInfo[]
    }
  }
}
