import { requestMsg } from '@renderer/utils/message'

export class PlatformLruCache<T> {
  private static readonly active = new Set<PlatformLruCache<unknown>>()

  static trimExpired() {
    const now = Date.now()
    for (const cache of this.active) {
      for (const [key, entry] of cache.entries) {
        if (entry.expires <= now) cache.entries.delete(key)
      }
      if (!cache.entries.size) this.active.delete(cache)
    }
  }

  private readonly entries = new Map<string, { value: T, expires: number }>()

  constructor(private readonly ttlMs: number, private readonly maxEntries: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    if (entry.expires <= Date.now()) return
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: T): void {
    if (value === undefined || value instanceof Error) return
    this.entries.delete(key)
    PlatformLruCache.active.add(this)
    this.entries.set(key, { value, expires: Date.now() + this.ttlMs })
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!)
  }

  delete(key: string) {
    return this.entries.delete(key)
  }

  clear() {
    this.entries.clear()
    PlatformLruCache.active.delete(this)
  }
}

export const suggestionCache = new PlatformLruCache<string[]>(120_000, 100)
export const hotSearchCache = new PlatformLruCache<string[]>(1_800_000, 20)

interface RequestOptions<T> {
  signal?: AbortSignal
  force?: boolean
  timeoutMs?: number
  cache?: PlatformLruCache<T>
  canCommit?: (value: T) => boolean
}

interface Flight<T> {
  generation: number
  controller: AbortController
  consumers: number
  promise: Promise<T>
}

const pending = new Map<string, Flight<unknown>>()
let generation = 0

const transient = (error: any) => {
  if (error?.name === 'AbortError' || error?.message === requestMsg.cancelRequest ||
      error?.retryAfterMs != null || error?.headers?.['retry-after'] != null) return false
  const status = error?.statusCode ?? error?.status
  if (status != null) return [502, 503, 504].includes(status)
  return ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE'].includes(error?.code) ||
    error?.message === requestMsg.timeout || error?.message === requestMsg.unachievable
}

type Loader<T> = (signal: AbortSignal) => Promise<T>

const loadWithinBudget = async<T>(load: Loader<T>, controller: AbortController, timeoutMs: number) => {
  const { signal } = controller
  const deadline = Date.now() + timeoutMs
  const timeout = setTimeout(() => { controller.abort(new Error(requestMsg.timeout)) }, timeoutMs)
  const aborted = Promise.withResolvers<never>()
  const onAbort = () => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  const attempt = async() => {
    // Promise.all 中一个子请求失败后，先释放同次尝试的其余请求，再决定是否重试。
    const local = new AbortController()
    try {
      return await Promise.race([load(AbortSignal.any([signal, local.signal])), aborted.promise])
    } catch (error) {
      local.abort(error)
      throw error
    }
  }
  try {
    try {
      return await attempt()
    } catch (error) {
      if (signal.aborted || Date.now() >= deadline || !transient(error)) throw error
      return await attempt()
    }
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', onAbort)
  }
}

export const runDedupedRequest = async<T>(key: string, load: Loader<T>, {
  signal, force, cache, timeoutMs = 8000, canCommit,
}: RequestOptions<T> = {}): Promise<T> => {
  if (signal?.aborted) throw new Error(requestMsg.cancelRequest)
  if (timeoutMs <= 0) throw new Error(requestMsg.timeout)
  if (force) cache?.delete(key)
  const cached = cache?.get(key)
  if (cached !== undefined) return cached

  let flight = pending.get(key) as Flight<T> | undefined
  if (force === true || !flight || flight.controller.signal.aborted) {
    const controller = new AbortController()
    flight = {
      generation: ++generation,
      controller,
      consumers: 0,
      promise: loadWithinBudget(load, controller, timeoutMs),
    }
    pending.set(key, flight)
  }

  const current = flight
  current.consumers++
  const isLatest = () => pending.get(key)?.generation === current.generation
  const cancelled = Promise.withResolvers<never>()
  const release = () => {
    if (--current.consumers === 0 && isLatest()) pending.delete(key)
  }
  const cancel = () => {
    release()
    const error = new Error(requestMsg.cancelRequest)
    cancelled.reject(error)
    if (!current.consumers) current.controller.abort(error)
  }
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    const value = await Promise.race([current.promise, cancelled.promise])
    if (signal?.aborted) throw new Error(requestMsg.cancelRequest)
    if (isLatest() && (!canCommit || canCommit(value))) cache?.set(key, value)
    return value
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (!signal?.aborted) release()
  }
}

const validCount = (value: unknown) =>
  (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) &&
  Number.isSafeInteger(Number(value)) && Number(value) >= 0

export const validatePage = <T extends { list: unknown[], total: number, limit: number }>(data: T): T => {
  if (!Array.isArray(data?.list) || data.list.some(item => !item || typeof item !== 'object' || item instanceof Error) ||
      !validCount(data.total) || !validCount(data.limit) || Number(data.limit) === 0) {
    throw new Error('invalid platform page')
  }
  return data
}
