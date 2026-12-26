import * as Comlink from 'comlink'

export type MainTypes = Comlink.Remote<LX.WorkerMainTypes>
export type DownloadTypes = Comlink.Remote<LX.WorkerDownloadTypes>

// 只检查已经启动的实例，回收后原代理和解构过的方法仍能按需重连。
const releases = new WeakMap<object, () => Promise<boolean>>()
export const releaseIdleWorker = async(worker: object) => releases.get(worker)?.() ?? false

// 两个 Worker 只暴露方法。读取方法、框架探测和解构均不启动线程。
const lazyWorker = <T extends object>(name: string, create: () => Worker, idle?: (remote: Comlink.Remote<T>) => Promise<boolean>): Comlink.Remote<T> => {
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
    let busy = 0
    let lastUsed = Date.now()
    let generation = 0
    const release = async() => {
      if (busy || Date.now() - lastUsed < 60_000) return false
      const before = generation
      // startTask 返回后仍有下载回调。等待线程核对任务期间，新调用优先。
      if (idle && !await idle(remote)) return false
      if (before !== generation || releases.get(proxy) !== release) return false
      releases.delete(proxy)
      invoke = undefined
      worker.terminate()
      return true
    }
    releases.set(proxy, release)
    // 脚本加载失败不会产生 Comlink 响应，首条响应后交给 Comlink 处理业务异常。
    let startup: PromiseWithResolvers<never> | undefined = Promise.withResolvers<never>()
    const onError = (event: ErrorEvent) => {
      invoke = undefined
      releases.delete(proxy)
      worker.terminate()
      startup?.reject(startupError(event.error ?? event.message))
    }
    worker.addEventListener('error', onError, { once: true })
    worker.addEventListener('message', () => {
      worker.removeEventListener('error', onError)
      startup = undefined
    }, { once: true })
    return async(key: string | symbol, args: unknown[]) => {
      if (key === Comlink.createEndpoint || key === Comlink.releaseProxy) releases.delete(proxy)
      generation++
      busy++
      try {
        const method = Reflect.get(remote, key) as (...args: unknown[]) => Promise<unknown>
        const result = method(...args)
        return await (startup ? Promise.race([result, startup.promise]) : result)
      } finally {
        busy--
        lastUsed = Date.now()
      }
    }
  }
  const proxy = new Proxy({}, {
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
  return proxy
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
)), async remote => remote.isIdle())

export const proxyCallback = <Args extends any[]>(callback: (...T: Args) => void) => {
  return Comlink.proxy(callback)
}
