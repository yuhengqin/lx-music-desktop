import * as Comlink from 'comlink'

export type MainTypes = Comlink.Remote<LX.WorkerMainTypes>
export type DownloadTypes = Comlink.Remote<LX.WorkerDownloadTypes>

// 两个 Worker 只暴露方法。读取方法、框架探测和解构均不启动线程。
const lazyWorker = <T extends object>(name: string, create: () => Worker): Comlink.Remote<T> => {
  let invoke: ReturnType<typeof connect> | undefined
  const startupError = (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause)
    return new Error(`Failed to start ${name} worker: ${message}`, { cause })
  }
  const connect = () => {
    let worker: Worker
    try {
      worker = create()
    } catch (cause) {
      // 同一轮并发调用共享构造异常，下一轮允许重试。
      const error = startupError(cause)
      queueMicrotask(() => { invoke = undefined })
      return async() => { throw error }
    }
    const remote = Comlink.wrap<T>(worker)
    // 脚本加载失败不会产生 Comlink 响应。首条响应后只由 Comlink 处理业务异常，
    // 不按调用返回或空闲时间释放线程，下载任务仍可能通过代理回调。
    let startup: PromiseWithResolvers<never> | undefined = Promise.withResolvers<never>()
    const onError = (event: ErrorEvent) => {
      invoke = undefined
      worker.terminate()
      startup?.reject(startupError(event.error ?? event.message))
    }
    worker.addEventListener('error', onError, { once: true })
    worker.addEventListener('message', () => {
      worker.removeEventListener('error', onError)
      startup = undefined
    }, { once: true })
    return async(key: string | symbol, args: unknown[]) => {
      const method = Reflect.get(remote, key) as (...args: unknown[]) => Promise<unknown>
      const result = method(...args)
      return startup ? Promise.race([result, startup.promise]) : result
    }
  }
  return new Proxy({}, {
    get(target, key) {
      if (key === 'then' || key === 'toJSON' || (typeof key === 'string' && key.startsWith('__v_'))) return
      if (Reflect.has(target, key)) return Reflect.get(target, key)
      if (typeof key === 'symbol' && key !== Comlink.createEndpoint && key !== Comlink.releaseProxy) return
      return async(...args: unknown[]) => {
        if (key === Comlink.releaseProxy && !invoke) return
        // Comlink 在调用当下复制参数，不能等到下一个微任务才读取可变的任务路径。
        invoke ??= connect()
        return invoke(key, args)
      }
    },
  }) as Comlink.Remote<T>
}

export const createMainWorker = (): MainTypes => lazyWorker<LX.WorkerMainTypes>('main', () => new Worker(new URL(
  /* webpackChunkName: 'renderer.main.worker' */
  '../main',
  import.meta.url,
)))

export const createDownloadWorker = (): DownloadTypes => lazyWorker<LX.WorkerDownloadTypes>('download', () => new Worker(new URL(
  /* webpackChunkName: 'renderer.download.worker' */
  '../download',
  import.meta.url,
)))

export const proxyCallback = <Args extends any[]>(callback: (...T: Args) => void) => {
  return Comlink.proxy(callback)
}
