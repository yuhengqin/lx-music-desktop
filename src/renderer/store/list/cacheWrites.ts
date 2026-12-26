import { rendererInvoke } from '@common/rendererIpc'

export class CacheWriteInterrupted extends Error {
  constructor(name: string, readonly received: boolean) {
    super(`Missing ${received ? 'IPC reply' : 'cache update'} for ${name} before quit`)
  }
}

// 退出信号随本次写入的回调传递，不进入 IPC 数据，也不取消共用监听器的其他请求。
type CacheWriteCallback = (() => void) & { quit?: Promise<void> }
export const withQuitSignal = (quit: Promise<void>, onApplied: () => void): CacheWriteCallback => Object.assign(onApplied, { quit })

// invoke 的响应和变更通知走不同的 IPC 路径。两者都成功后，调用方才能读取缓存。
// 只关联本窗口发起的写入，来自其他设备的通知仍然正常更新缓存。
export const createCacheWrites = () => {
  const pending = new Map<string, PromiseWithResolvers<undefined> & {
    onApplied?: () => void
    received: boolean
    timeout?: ReturnType<typeof setTimeout>
  }>()

  const invoke = async<T extends object, R = void>(name: string, data: T, onApplied?: CacheWriteCallback): Promise<R> => {
    const requestId = crypto.randomUUID()
    const applied = Promise.withResolvers<undefined>()
    pending.set(requestId, { ...applied, onApplied, received: false })
    try {
      const confirmed = Promise.all([
        rendererInvoke<LX.List.RendererWrite<T>, LX.List.WriteReply<R>>(name, { ...data, requestId }).then(reply => {
          // 没有实际变更时主进程不会广播，仍需以本次请求的明确应答完成确认。
          if (typeof reply === 'object' && reply !== null && 'changed' in reply && reply.changed === false && 'value' in reply) {
            applied.resolve(undefined)
            return reply.value as R
          }
          // 写入已提交但通知丢失时明确失败，避免阻塞后续点播。超时不能当作缓存已就绪。
          const write = pending.get(requestId)
          if (write && !write.received) {
            write.timeout = setTimeout(() => {
              applied.reject(new Error(`Missing cache update for ${name}`))
            }, 10_000)
          }
          return reply as R
        }),
        applied.promise,
      ])
      const interrupted = onApplied?.quit?.then(() => {
        throw new CacheWriteInterrupted(name, pending.get(requestId)?.received === true)
      })
      const [result] = await (interrupted ? Promise.race([confirmed, interrupted]) : confirmed)
      return result
    } finally {
      clearTimeout(pending.get(requestId)?.timeout)
      pending.delete(requestId)
    }
  }

  const apply = async<T>(requestId: string | undefined, update: () => T | Promise<T>, notify?: (result: T) => void) => {
    const write = requestId ? pending.get(requestId) : undefined
    // 已取消、已超时或重复的本机回执不能覆盖后续队列。
    if (requestId && (!write || write.received)) return
    if (write) {
      write.received = true
      clearTimeout(write.timeout)
    }
    try {
      const result = update()
      const value = result instanceof Promise ? await result : result
      write?.onApplied?.()
      notify?.(value)
      write?.resolve(undefined)
    } catch (error) {
      if (!write) throw error
      write.reject(error)
    }
  }

  const close = () => {
    for (const write of pending.values()) write.reject(new Error('List listener closed'))
    pending.clear()
  }
  return { invoke, apply, close }
}
