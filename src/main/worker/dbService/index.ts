import { init } from './db'
import { exposeWorker } from '../utils/worker'
import { list, lyric, music_url, music_other_source, download, dislike_list, recentPlay } from './modules/index'
import { getLibraryRevision } from './libraryRevision'
import { cancelPlaylistPrepare, queryPlaylist, trimPlaylistIndexes } from './modules/playlistQueries'

export { getListDataMD5, getVersionedSourceListOrders } from './modules/list'

const common = {
  init,
  queryPlaylist,
  cancelPlaylistPrepare,
  trimPlaylistCaches(playing: string | null, display: string | null, search: string | null) {
    list.trimMusicLists(playing, display)
    list.trimSourceListEdits()
    list.trimSnapshotCache()
    trimPlaylistIndexes(playing, search)
  },
  getLibraryRevision,
  // 同一 Worker 中同步取数，防止版本与数据之间插入另一次提交。
  getVersionedListData: (includeSourceSyncState: boolean) => ({
    revision: getLibraryRevision(),
    data: list.getListDataForSync(includeSourceSyncState),
  }),
}

exposeWorker(Object.assign(common, list, lyric, music_url, music_other_source, download, dislike_list, recentPlay))

export type workerDBSeriveTypes = typeof common
  & typeof list
  & typeof lyric
  & typeof music_url
  & typeof music_other_source
  & typeof download
  & typeof dislike_list
  & typeof recentPlay
