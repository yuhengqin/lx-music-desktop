import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createDownload, type DownloaderType } from '@common/utils/download'
import getFileVersion from '@common/utils/musicMeta/fileVersion'
import { prepareDownloadPaths, removeDownloadTemp, type DownloadPaths } from '@common/utils/download/file'
import { createDownloadInfo } from './utils'
import { DOWNLOAD_STATUS } from '@common/constants'

type Action = LX.Download.DownloadTaskActions
type TaskError = Extract<Action, { action: 'error' }>['data']
interface Task {
  info: LX.Download.ListItem
  callback: (action: Action) => void
  previous: Promise<PauseResult | undefined>
  downloader?: DownloaderType
  target?: string
  retries: number
  timer?: NodeJS.Timeout
  stopped?: boolean
  cleanup?: Promise<void>
  fileVersion?: string
}

interface PauseResult {
  completed: boolean
  downloaded: number
  total: number
  fileIdentity?: LX.Download.FileIdentity
  fileVersion?: string
}

const tasks = new Map<string, Task>()
const active = (task: Task) => !task.stopped && tasks.get(task.info.id) === task

export const checkList = (list: LX.Download.ListItem[], musicInfo: LX.Music.MusicInfo, quality: LX.Quality, ext: string): boolean => {
  return list.some(s => s.id === musicInfo.id && (s.metadata.quality === quality || s.metadata.ext === ext))
}

export const createDownloadTasks = (
  list: LX.Music.MusicInfoOnline[],
  quality: LX.Quality,
  fileNameFormat: string,
  qualityList: LX.QualityList,
  listId?: string,
): LX.Download.ListItem[] => {
  return list.map(musicInfo => createDownloadInfo(musicInfo, quality, fileNameFormat, qualityList, listId))
}

const fail = (task: Task, data: TaskError) => {
  if (!active(task)) return
  const { info } = task
  task.cleanup = removeDownloadTemp(info.id, info.metadata).catch((err: Error) => {
    data = { error: 'download_status_error_write', message: err.message }
  }).then(() => {
    if (!active(task)) return
    tasks.delete(info.id)
    task.callback({ action: 'error', data })
  })
}

const download = (task: Task, paths: Required<DownloadPaths>, skipExistFile: boolean, proxy?: { host: string, port: number }) => {
  const { info, callback } = task
  const retry = (error: TaskError, refresh: boolean, delay: number) => {
    if (!active(task)) return
    if (++task.retries > 2) {
      fail(task, error)
      return
    }
    if (refresh) {
      callback({ action: 'refreshUrl' })
      return
    }
    task.timer = setTimeout(() => {
      if (active(task)) void task.downloader?.start()
    }, delay)
  }
  task.downloader = createDownload({
    url: info.metadata.url ?? '',
    path: path.dirname(paths.filePath),
    fileName: info.metadata.fileName,
    taskId: info.id,
    paths,
    initialProgress: { downloaded: info.downloaded, total: info.total },
    skipExisting: skipExistFile,
    proxy,
    onCompleted() {
      info.isComplate = true
      info.status = DOWNLOAD_STATUS.COMPLETED
      // 取封面和歌词可能耗时。只允许给此刻的成品补写标签，读取失败不影响已完成的下载。
      try {
        task.fileVersion = getFileVersion(paths.filePath) ?? undefined
      } catch (err) {
        console.warn('Skipping download tags', err)
      }
      if (active(task)) callback({ action: 'complete', fileVersion: task.fileVersion })
    },
    onError(err: NodeJS.ErrnoException) {
      if (err.code === 'EEXIST') {
        fail(task, { error: 'download_status_error_check_path_exist' })
        return
      }
      if (['EPERM', 'EACCES', 'ENOSPC', 'EROFS'].includes(err.code ?? '')) {
        fail(task, { error: 'download_status_error_write', message: err.message })
        return
      }
      retry({ message: err.message }, err.code === 'ENOTFOUND', 1000)
    },
    onFail(response) {
      const status = response.statusCode
      retry(status ? { error: 'download_status_error_response', message: String(status) } : {}, status === 401 || status === 403 || status === 410, 0)
    },
    onStart() {
      if (active(task)) callback({ action: 'start', data: { ...paths.fileIdentity } })
    },
    onProgress(status) {
      Object.assign(info, status)
      if (active(task)) callback({ action: 'progress', data: { ...status, fileIdentity: { ...paths.fileIdentity } } })
    },
  })
}

export const updateUrl = (id: string, url: string) => {
  const task = tasks.get(id)
  if (!task || !active(task) || !task.downloader) return
  if (!url) {
    fail(task, { error: 'download_status_error_url_failed' })
    return
  }
  task.info.metadata.url = url
  task.downloader.refreshUrl(url)
  void task.downloader.start()
}

export const startTask = async(info: LX.Download.ListItem, savePath: string, skipExistFile: boolean, callback: Task['callback'], proxy?: { host: string, port: number }) => {
  const task: Task = { info, callback, previous: pauseTask(info.id), retries: 0 }
  tasks.set(info.id, task)
  await task.previous
  if (!active(task)) return
  try {
    const paths = prepareDownloadPaths(info.id, savePath, info.metadata.fileName, info.metadata)
    Object.assign(info.metadata, paths)
    const dir = path.dirname(paths.filePath)
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(await fs.realpath(dir), info.metadata.fileName)
    if (!active(task)) return

    // 从首次检查到重试结束，同一目标只允许一个写入者，包括允许覆盖的任务。
    const key = process.platform === 'linux' ? target : target.normalize().toLowerCase()
    for (const other of tasks.values()) {
      if (other.target === key && !other.info.isComplate) {
        fail(task, { error: 'download_status_error_check_path_exist' })
        return
      }
    }
    task.target = key
    download(task, paths, skipExistFile, proxy)
  } catch (err) {
    fail(task, { error: 'download_status_error_check_path' })
  }
}

export const pauseTask = async(id: string): Promise<PauseResult | undefined> => {
  const task = tasks.get(id)
  if (!task) return
  task.stopped = true
  clearTimeout(task.timer)
  await task.previous
  await task.downloader?.stop()
  await task.cleanup
  if (tasks.get(id) === task) tasks.delete(id)
  const { downloaded, total } = task.downloader?.progress ?? task.info
  const { fileIdentity } = task.info.metadata
  return {
    completed: task.info.isComplate,
    downloaded,
    total,
    ...(task.fileVersion ? { fileVersion: task.fileVersion } : {}),
    ...(!task.info.isComplate && fileIdentity?.temp ? { fileIdentity } : {}),
  }
}

export const removeTask = async(id: string, paths?: DownloadPaths) => {
  const task = tasks.get(id)
  const result = await pauseTask(id)
  const partial = task?.info.metadata ?? paths
  if (partial && !result?.completed) await removeDownloadTemp(id, partial)
}
