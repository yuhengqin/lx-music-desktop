import { arrPush, arrUnshift } from '@common/utils/common'
import { getDownloadProgress } from '@common/utils/download/progress'
import {
  queryDownloadList,
  insertDownloadList,
  updateDownloadList,
  deleteDownloadList,
  clearDownloadList,
} from './dbHelper'

let list: LX.Download.ListItem[]

// 沿用旧库的歌曲 JSON 顶层结构，下载专有字段仅在读写数据库时装拆。
type StoredMusicInfo = LX.Music.MusicInfoOnline & {
  __lxDownload?: Pick<LX.Download.ListItem['metadata'], 'listId' | 'tempPath' | 'fileIdentity'>
}

const restorePartial = (stored: StoredMusicInfo['__lxDownload']) => {
  if (typeof stored?.tempPath !== 'string') return {}
  const { tempPath, fileIdentity } = stored
  if (typeof fileIdentity?.temp !== 'string' || (fileIdentity.target !== null && typeof fileIdentity.target !== 'string') ||
    (fileIdentity.tempVersion !== undefined && typeof fileIdentity.tempVersion !== 'string')) return { tempPath }
  return { tempPath, fileIdentity }
}

const toDBDownloadInfo = (musicInfos: LX.Download.ListItem[]): LX.DBService.DownloadMusicInfo[] => {
  return musicInfos.map((info, index) => {
    const { musicInfo, listId } = info.metadata
    const tempPath = info.isComplate ? undefined : info.metadata.tempPath
    const stored: StoredMusicInfo = {
      ...musicInfo,
      __lxDownload: listId != null || tempPath ? { listId, tempPath, fileIdentity: tempPath ? info.metadata.fileIdentity : undefined } : undefined,
    }
    return {
      id: info.id,
      isComplate: info.isComplate ? 1 : 0,
      status: info.status,
      statusText: info.statusText,
      progress_downloaded: info.downloaded,
      progress_total: info.total,
      url: info.metadata.url,
      quality: info.metadata.quality,
      ext: info.metadata.ext,
      fileName: info.metadata.fileName,
      filePath: info.metadata.filePath,
      musicInfo: JSON.stringify(stored),
      position: index,
    }
  })
}

const initDownloadList = () => {
  list = queryDownloadList().map(item => {
    const { __lxDownload, ...musicInfo } = JSON.parse(item.musicInfo) as StoredMusicInfo
    const isComplate = item.isComplate === 1
    return {
      id: item.id,
      isComplate,
      status: item.status,
      statusText: item.statusText,
      downloaded: item.progress_downloaded,
      total: item.progress_total,
      progress: getDownloadProgress(item.progress_downloaded, item.progress_total, isComplate),
      speed: '',
      writeQueue: 0,
      metadata: {
        musicInfo,
        url: item.url,
        quality: item.quality,
        ext: item.ext,
        fileName: item.fileName,
        filePath: item.filePath,
        ...(typeof __lxDownload?.listId === 'string' ? { listId: __lxDownload.listId } : {}),
        ...(!isComplate ? restorePartial(__lxDownload) : {}),
      },
    }
  })
}

/**
 * 获取下载列表
 * @returns 下载列表
 */
export const getDownloadList = (): LX.Download.ListItem[] => {
  if (!list) initDownloadList()
  return list
}

/**
 * 添加下载歌曲信息
 * @param downloadInfos url信息
 */
export const downloadInfoSave = (downloadInfos: LX.Download.ListItem[], addMusicLocationType: LX.AddMusicLocationType) => {
  if (!list) initDownloadList()
  if (!downloadInfos.length) return
  insertDownloadList(toDBDownloadInfo(downloadInfos), addMusicLocationType)
  if (addMusicLocationType === 'top') arrUnshift(list, downloadInfos)
  else arrPush(list, downloadInfos)
}

/**
 * 批量更新列表信息
 * @param lists 列表信息
 */
export const downloadInfoUpdate = (lists: LX.Download.ListItem[]) => {
  updateDownloadList(toDBDownloadInfo(lists))
  if (list) {
    for (const item of lists) {
      const index = list.findIndex(info => info.id === item.id)
      if (index < 0) continue
      list.splice(index, 1, item)
    }
  }
}


/**
 * 删除下载列表
 * @param ids 歌曲id
 */
export const downloadInfoRemove = (ids: string[]) => {
  deleteDownloadList(ids)
  if (list) {
    const idSet = new Set<string>(ids)
    list = list.filter(task => !idSet.has(task.id))
  }
}

/**
 * 清空下载列表
 */
export const downloadInfoClear = () => {
  clearDownloadList()
  list = []
}

