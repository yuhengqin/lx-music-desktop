import type { FileHandle } from 'node:fs/promises'
import { EventEmitter } from 'events'
import { performance } from 'perf_hooks'
import { STATUS } from './util'
import type http from 'http'
import { request, type Options as RequestOptions } from './request'
import { getTempVersion, prepareDownloadPaths, saveDownload, type DownloadPaths } from './file'

export interface Options {
  forceResume?: boolean
  timeout?: number
  requestOptions?: RequestOptions
  taskId?: string
  paths?: DownloadPaths
  initialProgress?: Pick<LX.Download.ProgressInfo, 'downloaded' | 'total'>
  skipExisting?: boolean
}

class ResponseError extends Error {
  constructor(public response: http.IncomingMessage) {
    super(response.statusMessage ?? String(response.statusCode))
  }
}

class ResumeMismatch extends Error {}

class Task extends EventEmitter {
  status: typeof STATUS[keyof typeof STATUS] = STATUS.idle
  progress = { total: 0, downloaded: 0, speed: 0, progress: 0 }
  readonly paths: Required<DownloadPaths>
  private controller?: AbortController
  private pending?: Promise<void>
  private retryCleanup?: () => Promise<void>
  private timeout?: NodeJS.Timeout
  private lastUpdate = 0
  private lastBytes = 0

  constructor(private downloadUrl: string, savePath: string, filename: string, private readonly options: Options = {}) {
    super()
    this.paths = prepareDownloadPaths(options.taskId ?? '', savePath, filename, options.paths)
    if (options.initialProgress) Object.assign(this.progress, options.initialProgress)
  }

  private resetTimeout() {
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => {
      this.controller?.abort(new Error('Download timeout'))
    }, this.options.timeout ?? 20_000)
  }

  private async fetch(offset: number, signal: AbortSignal): Promise<http.IncomingMessage> {
    const options = this.options.requestOptions
    const headers = { ...options?.headers, range: `bytes=${offset}-` }
    let url = this.downloadUrl
    for (let redirects = 0; ; redirects++) {
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        request(url, { ...options, headers, signal }, resolve).on('error', reject).end()
      })
      if (response.statusCode === 200 || response.statusCode === 206) return response
      response.destroy()
      if ((response.statusCode !== 301 && response.statusCode !== 302) || !response.headers.location || redirects >= 2) {
        throw new ResponseError(response)
      }
      url = new URL(response.headers.location, url).href
    }
  }

  private async reportProgress(file: FileHandle, downloaded: number) {
    const now = performance.now()
    const { total } = this.progress
    this.progress.downloaded = downloaded
    this.progress.progress = total ? downloaded / total * 100 : 0
    if (this.lastUpdate && now - this.lastUpdate < 1000 && downloaded < total) return
    this.paths.fileIdentity.tempVersion = await getTempVersion(file)
    this.progress.speed = downloaded - this.lastBytes
    this.lastBytes = downloaded
    this.lastUpdate = now
    this.emit('progress', { ...this.progress, writeQueue: 0 })
  }

  private async truncate(file: FileHandle, total = 0) {
    await file.truncate(0)
    // 等待新响应期间也可能暂停或退出，立即同步截断后的字节数与文件版本。
    this.progress.total = total
    this.lastBytes = this.lastUpdate = 0
    await this.reportProgress(file, 0)
  }

  private async transfer(file: FileHandle, size: number, signal: AbortSignal) {
    const offset = Math.max(0, size - 10)
    this.progress.downloaded = size
    let tail = Buffer.alloc(size - offset)
    if (size && (await file.read(tail, 0, tail.length, offset)).bytesRead !== tail.length) throw new ResumeMismatch()
    signal.throwIfAborted()
    this.resetTimeout()
    const response = await this.fetch(offset, signal)
    try {
      this.emit('response', response)
      const length = Number(response.headers['content-length'])
      if (!Number.isSafeInteger(length) || length <= 0) throw new Error('Invalid content length')
      const partial = response.statusCode === 206
      const start = partial ? offset : 0
      const contentRange = response.headers['content-range']
      // 200 即使带 Content-Range，也必须覆盖从零开始的整个文件，校验通过后才允许截断。
      if (partial || contentRange !== undefined) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange ?? '')
        if (!range || Number(range[1]) !== start || Number(range[2]) + 1 !== start + length || Number(range[3]) !== start + length) {
          throw new Error('Invalid Content-Range')
        }
      }
      if (partial) {
        // 刷新地址后可能已经换了文件，重叠的尾块相同也不能跨不同总长度续写。
        if (size && this.progress.total && this.progress.total !== start + length) throw new ResumeMismatch()
      } else if (size) {
        // 服务端忽略 Range，响应是完整文件。
        await this.truncate(file, length)
        size = 0
        tail = Buffer.alloc(0)
      }
      if (size > start + length) throw new ResumeMismatch()
      this.progress.total = start + length
      this.progress.downloaded = size
      this.lastBytes = size
      this.lastUpdate = 0
      let position = size
      for await (let chunk of response as AsyncIterable<Buffer>) {
        signal.throwIfAborted()
        this.resetTimeout()
        if (tail.length) {
          const count = Math.min(chunk.length, tail.length)
          if (!chunk.subarray(0, count).equals(tail.subarray(0, count))) throw new ResumeMismatch()
          tail = tail.subarray(count)
          chunk = chunk.subarray(count)
        }
        // 按实际落盘字节推进，暂停时等本次写入完成后才释放文件。
        while (chunk.length) {
          const { bytesWritten } = await file.write(chunk, 0, chunk.length, position)
          if (!bytesWritten) throw new Error('Failed to write download data')
          position += bytesWritten
          chunk = chunk.subarray(bytesWritten)
        }
        await this.reportProgress(file, position)
      }
      if (tail.length) throw new ResumeMismatch()
      if (!response.complete || position !== this.progress.total) throw new Error('Incomplete download')
    } finally {
      response.destroy()
    }
  }

  private async run(signal: AbortSignal) {
    this.retryCleanup = await saveDownload(this.paths, this.options.skipExisting ?? true, signal, async(file, size) => {
      this.emit('start')
      try {
        await this.transfer(file, size, signal)
      } catch (err) {
        signal.throwIfAborted()
        // 只对已确认归属的临时文件重试一次全量请求，绝不删除目标文件。
        if (!size || !(err instanceof ResumeMismatch || (err instanceof ResponseError && err.response.statusCode === 416))) throw err
        await this.truncate(file)
        await this.transfer(file, 0, signal)
      } finally {
        clearTimeout(this.timeout)
      }
    })
  }

  async start(): Promise<void> {
    if (this.pending) return this.pending
    if (this.status === STATUS.completed) return
    this.status = STATUS.running
    const controller = this.controller = new AbortController()
    this.pending = this.run(controller.signal).then(() => {
      this.pending = undefined
      this.status = STATUS.completed
      this.emit('completed')
    }, error => {
      this.pending = undefined
      if (controller.signal.aborted && controller.signal.reason?.name === 'AbortError') {
        this.status = STATUS.stopped
        this.emit('stop')
      } else if (error instanceof ResponseError) {
        this.status = STATUS.failed
        this.emit('fail', error.response)
      } else {
        this.status = STATUS.error
        this.emit('error', controller.signal.reason ?? error)
      }
    })
    return this.pending
  }

  async stop() {
    if (this.pending) {
      this.controller?.abort()
      await this.pending
    }
    const cleanup = this.retryCleanup
    this.retryCleanup = undefined
    if (cleanup) await cleanup().catch(err => { console.warn('下载已完成，清理临时文件失败', err) })
  }

  refreshUrl(url: string) {
    this.downloadUrl = url
  }
}

export default Task
