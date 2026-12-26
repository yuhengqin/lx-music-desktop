import {
  downloadTasksGet,
  // downloadListClear,
  downloadTasksCreate,
  downloadTasksRemove,
  downloadTasksUpdate,
} from '@renderer/utils/ipc'
import {
  downloadList,
} from './state'
import { markRaw, toRaw } from '@common/utils/vueTools'
import { getMusicUrl, getPicUrl, getLyricInfo } from '@renderer/core/music/online'
import { appSetting } from '../setting'
import { qualityList } from '..'
import { proxyCallback } from '@renderer/worker/utils'
import { arrPush, arrUnshift } from '@renderer/utils'
import { prepareDownloadPaths } from '@common/utils/download/file'
import { getDownloadProgress } from '@common/utils/download/progress'
import { DOWNLOAD_STATUS } from '@common/constants'
import { proxy } from '../index'
import { buildSavePath } from './utils'
import { clearCompletion, readCompletion, recordCompletion, recordDiskCompletion } from './completion'

const waitingUpdateTasks = new Map<string, LX.Download.ListItem>()
let timer: NodeJS.Timeout | null = null
const flushUpdates = () => {
  if (timer) clearTimeout(timer)
  timer = null
  if (!waitingUpdateTasks.size) return
  const updates = Array.from(waitingUpdateTasks.values())
  waitingUpdateTasks.clear()
  return downloadTasksUpdate(updates)
}

const flushInBackground = () => {
  void flushUpdates()?.catch(err => { console.error('保存下载任务失败', err) })
}

const throttleUpdateTask = (tasks: LX.Download.ListItem[]) => {
  for (const task of tasks) waitingUpdateTasks.set(task.id, toRaw(task))
  timer ??= setTimeout(flushInBackground, 100)
}

const runningTasks = new Map<string, symbol>()
const pausingTasks = new Set<LX.Download.ListItem>()

const saveCompletion = async(task: LX.Download.ListItem, fileVersion?: string | Promise<string | undefined>, recovered = false) => {
  const { tempPath } = task.metadata
  const local = !recovered && recordCompletion(task)
  // 释放任务重试删除硬链接后 ctime 可能改变。写库不等待清理，凭据与标签共用清理后的版本。
  const version = Promise.resolve(fileVersion).catch(err => {
    console.warn('无法核实下载成品版本', task.id, err)
    return undefined
  })
  const writeTags = () => {
    void version.then(value => {
      if (value) saveMeta(task, value)
    }).catch(err => { console.warn('Skipping download tags', err) })
  }
  waitingUpdateTasks.delete(task.id)
  task.isComplate = true
  task.progress = 100
  task.status = DOWNLOAD_STATUS.COMPLETED
  task.statusText = window.i18n.t('download___status_completed')
  delete task.metadata.tempPath
  delete task.metadata.fileIdentity

  // 写标签会替换成品。依靠下载盘恢复时，等完成状态入库后再写，避免凭据失效。
  if (local) writeTags()
  // 完成记录单独提交，出错只补写记录，绝不重启文件下载。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await downloadTasksUpdate([toRaw(task)])
      if (downloadList.includes(task)) {
        void clearCompletion(task)
        if (!local) writeTags()
      }
      return
    } catch (err) {
      console.error('保存下载完成状态失败', task.id, err)
      if (!downloadList.includes(task)) return
    }
  }
  if (!local && !recovered) {
    const confirmed = await version
    if (!downloadList.includes(task)) return
    await recordDiskCompletion(task, tempPath, confirmed)
  }
  task.statusText = window.i18n.t('download___status_completed_unsaved')
}

const initDownloadList = async() => {
  const list = await downloadTasksGet()
  const receipts = await Promise.all(list.map(readCompletion))
  for (const [index, downloadInfo] of list.entries()) {
    markRaw(downloadInfo.metadata)
    const receipt = receipts[index]
    if (receipt) {
      downloadInfo.total = downloadInfo.downloaded = receipt.downloaded
    } else if (downloadInfo.status === DOWNLOAD_STATUS.RUN || downloadInfo.status === DOWNLOAD_STATUS.WAITING) {
      downloadInfo.status = DOWNLOAD_STATUS.PAUSE
      downloadInfo.statusText = window.i18n.t('download___status_paused')
    }
  }
  arrPush(downloadList, list)
  for (const [index, receipt] of receipts.entries()) {
    if (receipt) void saveCompletion(downloadList[index], receipt.fileVersion, true)
  }
  return downloadList
}

// 恢复播放、首次添加和下载页共享初始化结果，空列表也只装载一次。
let initialList: Promise<LX.Download.ListItem[]> | undefined
export const getDownloadList = async() => {
  return initialList ??= initDownloadList().catch(err => {
    initialList = undefined
    throw err
  })
}

const addTasks = async(list: LX.Download.ListItem[]) => {
  const addMusicLocationType = appSetting['list.addMusicLocationType']

  await downloadTasksCreate(list.map(i => toRaw(i)), addMusicLocationType)

  if (addMusicLocationType === 'top') {
    arrUnshift(downloadList, list)
  } else {
    arrPush(downloadList, list)
  }
  window.app_event.downloadListUpdate()
}

const setStatusText = (downloadInfo: LX.Download.ListItem, text: string) => { // 设置状态文本
  downloadInfo.statusText = text
  throttleUpdateTask([downloadInfo])
}

const setUrl = (downloadInfo: LX.Download.ListItem, url: string) => {
  downloadInfo.metadata.url = url
  throttleUpdateTask([downloadInfo])
}

const setProgress = (downloadInfo: LX.Download.ListItem, progress: Omit<LX.Download.ProgressInfo, 'progress'>) => {
  downloadInfo.total = progress.total
  downloadInfo.downloaded = progress.downloaded
  downloadInfo.writeQueue = progress.writeQueue
  downloadInfo.progress = getDownloadProgress(progress.downloaded, progress.total)
  if (downloadInfo.status === DOWNLOAD_STATUS.RUN && progress.total > 0 && progress.downloaded === progress.total) {
    downloadInfo.speed = ''
    downloadInfo.statusText = window.i18n.t('download_status_write_queue', { num: progress.writeQueue })
  } else {
    downloadInfo.speed = progress.speed
  }
  throttleUpdateTask([downloadInfo])
}

const setStatus = (downloadInfo: LX.Download.ListItem, status: Exclude<LX.Download.DownloadTaskStatus, 'completed'>, statusText?: string) => { // 设置状态及状态文本
  if (statusText == null) {
    switch (status) {
      case DOWNLOAD_STATUS.RUN:
        statusText = window.i18n.t('download___status_running')
        break
      case DOWNLOAD_STATUS.WAITING:
        statusText = window.i18n.t('download___status_waiting')
        break
      case DOWNLOAD_STATUS.PAUSE:
        statusText = window.i18n.t('download___status_paused')
        break
      case DOWNLOAD_STATUS.ERROR:
        statusText = window.i18n.t('download___status_error')
        break
      default:
        statusText = ''
        break
    }
  }

  if (downloadInfo.statusText == statusText && downloadInfo.status == status) return

  downloadInfo.statusText = statusText
  downloadInfo.status = status
  throttleUpdateTask([downloadInfo])
}

// 修复 1.1.x版本 酷狗源歌词格式
const fixKgLyric = (lrc: string) => /\[00:\d\d:\d\d.\d+\]/.test(lrc) ? lrc.replace(/(?:\[00:(\d\d:\d\d.\d+\]))/gm, '[$1') : lrc

const getProxy = () => {
  return proxy.enable && proxy.host ? {
    host: proxy.host,
    port: parseInt(proxy.port || '80'),
  } : proxy.envProxy ? {
    host: proxy.envProxy.host,
    port: parseInt(proxy.envProxy.port || '80'),
  } : undefined
}
/**
 * 设置歌曲meta信息
 * @param downloadInfo 下载任务信息
 */
const saveMeta = (downloadInfo: LX.Download.ListItem, fileVersion: string) => {
  if (downloadInfo.metadata.quality === 'ape') return
  const { filePath } = downloadInfo.metadata
  const isUseOtherSource = appSetting['download.isUseOtherSource']
  const tasks: [Promise<string | null>, Promise<LX.Player.LyricInfo | null>] = [
    appSetting['download.isEmbedPic']
      ? downloadInfo.metadata.musicInfo.meta.picUrl
        ? Promise.resolve(downloadInfo.metadata.musicInfo.meta.picUrl)
        : getPicUrl({ musicInfo: downloadInfo.metadata.musicInfo, isRefresh: false, allowToggleSource: isUseOtherSource }).catch(err => {
          console.log(err)
          return null
        })
      : Promise.resolve(null),
    appSetting['download.isEmbedLyric']
      ? getLyricInfo({ musicInfo: downloadInfo.metadata.musicInfo, isRefresh: false, allowToggleSource: isUseOtherSource }).catch(err => {
        console.log(err)
        return null
      })
      : Promise.resolve(null),
  ]
  void Promise.all(tasks).then(([imgUrl, lyrics]) => {
    const info = {
      filePath,
      fileVersion,
      isEmbedLyricLx: appSetting['download.isEmbedLyricLx'],
      isEmbedLyricT: appSetting['download.isEmbedLyricT'],
      isEmbedLyricR: appSetting['download.isEmbedLyricR'],
      title: downloadInfo.metadata.musicInfo.name,
      artist: downloadInfo.metadata.musicInfo.singer?.replaceAll('、', ';'),
      album: downloadInfo.metadata.musicInfo.meta.albumName,
      APIC: imgUrl,
    }
    return window.lx.worker.download.writeMeta(info, lyrics ?? { lyric: '' }, getProxy())
  }).catch(err => { console.warn('Skipping download tags', err) })
}

/**
 * 保存歌词文件
 * @param downloadInfo 下载任务信息
 */
const downloadLyric = (downloadInfo: LX.Download.ListItem) => {
  if (!appSetting['download.isDownloadLrc']) return
  void getLyricInfo({
    musicInfo: downloadInfo.metadata.musicInfo,
    isRefresh: false,
    allowToggleSource: appSetting['download.isUseOtherSource'],
  }).then(lrcs => {
    if (lrcs.lyric) {
      lrcs.lyric = fixKgLyric(lrcs.lyric)
      const info = {
        filePath: downloadInfo.metadata.filePath.substring(0, downloadInfo.metadata.filePath.lastIndexOf('.')) + '.lrc',
        format: appSetting['download.lrcFormat'],
        downloadLxlrc: appSetting['download.isDownloadLxLrc'],
        downloadTlrc: appSetting['download.isDownloadTLrc'],
        downloadRlrc: appSetting['download.isDownloadRLrc'],
      }
      void window.lx.worker.download.saveLrc(lrcs, info)
    }
  })
}

const getUrl = async(downloadInfo: LX.Download.ListItem, isRefresh: boolean = false) => {
  let toggleMusicInfo = downloadInfo.metadata.musicInfo.meta.toggleMusicInfo
  return (toggleMusicInfo ? getMusicUrl({
    musicInfo: toggleMusicInfo,
    isRefresh,
    quality: downloadInfo.metadata.quality,
    allowToggleSource: false,
  }) : Promise.reject(new Error('not found'))).catch(() => {
    return getMusicUrl({
      musicInfo: downloadInfo.metadata.musicInfo,
      isRefresh,
      quality: downloadInfo.metadata.quality,
      allowToggleSource: appSetting['download.isUseOtherSource'],
    })
  }).catch(() => '')
}
const handleRefreshUrl = async(downloadInfo: LX.Download.ListItem, isCurrent: () => boolean) => {
  setStatusText(downloadInfo, window.i18n.t('download_status_error_refresh_url'))
  const url = await getUrl(downloadInfo, true)
  if (!isCurrent()) return
  setUrl(downloadInfo, url)
  await window.lx.worker.download.updateUrl(downloadInfo.id, url)
}

const handleError = (downloadInfo: LX.Download.ListItem, message?: string) => {
  setStatus(downloadInfo, DOWNLOAD_STATUS.ERROR, message)
  flushInBackground()
  runningTasks.delete(downloadInfo.id)
  void checkStartTask()
}

const handleComplete = (downloadInfo: LX.Download.ListItem, fileVersion?: string | Promise<string | undefined>) => {
  runningTasks.delete(downloadInfo.id)
  void saveCompletion(downloadInfo, fileVersion)
  downloadLyric(downloadInfo)
  void checkStartTask()
}

const handleStartTask = async(downloadInfo: LX.Download.ListItem, isCurrent: () => boolean) => {
  if (!downloadInfo.metadata.url) {
    setStatusText(downloadInfo, window.i18n.t('download_status_url_getting'))
    const url = await getUrl(downloadInfo)
    if (!isCurrent()) return
    if (!url) {
      handleError(downloadInfo, window.i18n.t('download_status_error_url_failed'))
      return
    }
    setUrl(downloadInfo, url)
  }

  const savePath = buildSavePath(downloadInfo)
  const { metadata } = downloadInfo
  const paths = prepareDownloadPaths(downloadInfo.id, savePath, metadata.fileName, metadata)
  if (paths.tempPath !== metadata.tempPath) {
    downloadInfo.downloaded = downloadInfo.progress = downloadInfo.total = 0
    Object.assign(metadata, paths)
  }

  setStatusText(downloadInfo, window.i18n.t('download_status_start'))
  // 先保存任务路径，工作线程打开临时文件后再回传实际文件身份。
  await flushUpdates()
  if (!isCurrent()) return

  await window.lx.worker.download.startTask(toRaw(downloadInfo), savePath, appSetting['download.skipExistFile'], proxyCallback((event: LX.Download.DownloadTaskActions) => {
    if (!isCurrent()) return
    switch (event.action) {
      case 'start':
        metadata.fileIdentity = event.data
        setStatus(downloadInfo, DOWNLOAD_STATUS.RUN)
        throttleUpdateTask([downloadInfo])
        flushInBackground()
        break
      case 'complete':
        handleComplete(downloadInfo, window.lx.worker.download.removeTask(downloadInfo.id))
        break
      case 'refreshUrl':
        void handleRefreshUrl(downloadInfo, isCurrent).catch((err: Error) => {
          if (!isCurrent()) return
          void window.lx.worker.download.pauseTask(downloadInfo.id)
          handleError(downloadInfo, err.message)
        })
        break
      case 'statusText':
        setStatusText(downloadInfo, event.data)
        break
      case 'progress':
        metadata.fileIdentity = event.data.fileIdentity
        setProgress(downloadInfo, event.data)
        // 工作线程已限制进度上报频率，收到后即提交同一批字节数和版本，避免退出时只留下打开时的版本。
        flushInBackground()
        break
      case 'error':
        delete metadata.tempPath
        delete metadata.fileIdentity
        downloadInfo.downloaded = downloadInfo.progress = 0
        handleError(downloadInfo, event.data.error
          ? window.i18n.t(event.data.error) + (event.data.message ?? '')
          : event.data.message,
        )
        break
      default:
        break
    }
  }), getProxy())
}
const startTask = async(downloadInfo: LX.Download.ListItem) => {
  const run = Symbol(downloadInfo.id)
  const isCurrent = () => runningTasks.get(downloadInfo.id) === run
  runningTasks.set(downloadInfo.id, run)
  setStatus(downloadInfo, DOWNLOAD_STATUS.RUN)
  void handleStartTask(downloadInfo, isCurrent).catch((err: Error) => {
    if (isCurrent()) handleError(downloadInfo, err.message)
  })
}

const getStartTask = (list: LX.Download.ListItem[]): LX.Download.ListItem | null => {
  let downloadCount = 0
  const waitList = list.filter(item => {
    if (item.status == DOWNLOAD_STATUS.WAITING) return !pausingTasks.has(toRaw(item))
    if (item.status == DOWNLOAD_STATUS.RUN) ++downloadCount
    return false
  })
  // console.log(downloadCount, waitList)
  return downloadCount < appSetting['download.maxDownloadNum'] ? waitList.shift() ?? null : null
}

const checkStartTask = async() => {
  if (runningTasks.size >= appSetting['download.maxDownloadNum']) return
  let result = getStartTask(downloadList)
  // console.log(result)
  while (result) {
    await startTask(result)
    result = getStartTask(downloadList)
  }
}

/**
 * 过滤重复任务
 * @param list
 */
const filterTask = (list: LX.Download.ListItem[]) => {
  const set = new Set<string>()
  for (const item of downloadList) set.add(item.id)
  return list.filter(item => {
    if (set.has(item.id)) return false
    markRaw(item.metadata)
    set.add(item.id)
    return true
  })
}

let pendingAdd = Promise.resolve()

/**
 * 创建下载任务
 * @param list 要下载的歌曲
 * @param quality 下载音质
 */
export const createDownloadTasks = async(list: LX.Music.MusicInfoOnline[], quality: LX.Quality, listId?: string) => {
  if (!list.length) return
  const tasks = await window.lx.worker.download.createDownloadTasks(list, quality,
    appSetting['download.fileName'],
    toRaw(qualityList.value), listId,
  )

  // 上一批写库并更新列表后再去重，失败也不阻塞后续批次。
  const add = async() => {
    await getDownloadList()
    const fresh = filterTask(tasks)
    if (fresh.length) await addTasks(fresh)
    void checkStartTask()
  }
  pendingAdd = pendingAdd.then(add, add)
  return pendingAdd
}

/**
 * 开始下载任务
 * @param list
 */
export const startDownloadTasks = async(list: LX.Download.ListItem[]) => {
  for (const downloadInfo of list) {
    switch (downloadInfo.status) {
      case DOWNLOAD_STATUS.PAUSE:
      case DOWNLOAD_STATUS.ERROR:
        if (!pausingTasks.has(toRaw(downloadInfo)) && runningTasks.size < appSetting['download.maxDownloadNum']) void startTask(downloadInfo)
        else setStatus(downloadInfo, DOWNLOAD_STATUS.WAITING)
      default:
        break
    }
  }
  void checkStartTask()
}

/**
 * 暂停下载任务
 * @param list
 */
export const pauseDownloadTasks = async(list: LX.Download.ListItem[]) => {
  const pending: Array<Promise<void>> = []
  for (const downloadInfo of list) {
    switch (downloadInfo.status) {
      case DOWNLOAD_STATUS.RUN: {
        runningTasks.delete(downloadInfo.id)
        // 暂停期间点继续只排队，等文件关闭后再决定完成还是续传。
        pausingTasks.add(toRaw(downloadInfo))
        pending.push(window.lx.worker.download.pauseTask(downloadInfo.id).then(result => {
          if (!result || !downloadList.includes(downloadInfo)) return
          // 最后一次写入可能已经提交，按工作线程关闭文件时的实际状态更新。
          if (result.completed) {
            downloadInfo.downloaded = result.downloaded
            downloadInfo.total = result.total
            handleComplete(downloadInfo, result.fileVersion)
            return
          }
          if (result.fileIdentity) downloadInfo.metadata.fileIdentity = result.fileIdentity
          setProgress(downloadInfo, {
            downloaded: result.downloaded,
            total: result.total,
            speed: '',
            writeQueue: 0,
          })
        }).finally(() => { pausingTasks.delete(toRaw(downloadInfo)) }))
      }
      case DOWNLOAD_STATUS.WAITING:
      case DOWNLOAD_STATUS.ERROR:
        setStatus(downloadInfo, DOWNLOAD_STATUS.PAUSE)
      default:
        break
    }
  }
  try {
    await Promise.all(pending)
    await flushUpdates()
  } finally {
    void checkStartTask()
  }
}

/**
 * 移除下载任务
 * @param ids 要移除的任务Id
 */
export const removeDownloadTasks = async(ids: string[]) => {
  await downloadTasksRemove(ids)

  const idsSet = new Set(ids)
  const pending: Array<Promise<unknown>> = []
  const newList = downloadList.filter(task => {
    if (!idsSet.has(task.id)) return true
    pending.push(clearCompletion(task))
    waitingUpdateTasks.delete(task.id)
    const { filePath, tempPath, fileIdentity } = task.metadata
    if (runningTasks.delete(task.id) || (!task.isComplate && tempPath)) {
      pending.push(window.lx.worker.download.removeTask(task.id, { filePath, tempPath, fileIdentity }))
    }
    return false
  })
  downloadList.splice(0, downloadList.length)
  arrPush(downloadList, newList)
  window.app_event.downloadListUpdate()
  try {
    await Promise.all(pending)
  } finally {
    void checkStartTask()
  }
}
