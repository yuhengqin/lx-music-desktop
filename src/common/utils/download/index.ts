import Downloader, { type Options as DownloaderOptions } from './Downloader'
import { getRequestAgent } from './util'
import { sizeFormate } from '@common/utils'
import type http from 'http'

export interface Options extends Pick<DownloaderOptions, 'taskId' | 'paths' | 'initialProgress' | 'skipExisting'> {
  url: string
  path: string
  fileName: string
  method?: NonNullable<DownloaderOptions['requestOptions']>['method']
  headers?: NonNullable<DownloaderOptions['requestOptions']>['headers']
  forceResume?: boolean
  proxy?: { host: string, port: number }
  onCompleted?: () => void
  onError?: (error: Error) => void
  onFail?: (response: http.IncomingMessage) => void
  onStart?: () => void
  onStop?: () => void
  onProgress?: (progress: LX.Download.ProgressInfo) => void
}
const noop = () => {}
export const createDownload = ({
  url,
  path,
  fileName,
  taskId,
  paths,
  initialProgress,
  skipExisting,
  headers,
  method = 'get',
  forceResume,
  proxy,
  onCompleted = noop,
  onError = noop,
  onFail = noop,
  onStart = noop,
  onStop = noop,
  onProgress = noop,
}: Options) => {
  const dl = new Downloader(url, path, fileName, {
    taskId,
    paths,
    initialProgress,
    skipExisting,
    requestOptions: {
      method,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36',
        ...headers,
      },
      agent: getRequestAgent(url, proxy),
      timeout: 60 * 1000,
    },
    forceResume,
  })

  dl.on('completed', () => {
    onCompleted()
  }).on('error', (err: any) => {
    onError(err)
  }).on('start', () => {
    onStart()
  }).on('progress', (stats) => {
    const speed = sizeFormate(stats.speed)
    onProgress({
      progress: Math.floor(stats.progress * 100) / 100,
      speed,
      downloaded: stats.downloaded,
      total: stats.total,
      writeQueue: stats.writeQueue,
    })
  }).on('stop', () => {
    onStop()
  }).on('fail', resp => {
    onFail(resp)
  })

  void dl.start()

  return dl
}

export type DownloaderType = Downloader
