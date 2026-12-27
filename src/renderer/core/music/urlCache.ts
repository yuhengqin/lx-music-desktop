import type { MusicUrlCacheEntry, MusicUrlCacheKey } from '@common/ipcNames'
import { appSetting } from '@renderer/store/setting'
import { getMusicUrlCache, saveMusicUrl, saveMusicUrlCache } from '@renderer/utils/ipc'
import { requestMsg } from '@renderer/utils/message'
import { checkCancelled, waitForRequest } from './cancellation'

const SOURCE_INIT_TIMEOUT = 20_000
type Provider = Pick<MusicUrlCacheKey, 'providerId' | 'providerRevision'>
let provider: Provider | undefined
let providerGeneration = 0
let requestSeq = 0
interface CachedUrl extends MusicUrlCacheEntry {
  release?: string
  invalidated?: boolean
}
const cache = new Map<string, CachedUrl>()

// 封面可能在取址期间补全，手动换源由选曲方单独核对。发行信息只留在渲染进程。
export const musicRelease = (song: LX.Music.MusicInfo) => {
  const { picUrl, toggleMusicInfo, ...meta } = song.meta ?? {}
  return JSON.stringify([song.id, song.source, song.name, song.singer, song.interval, meta])
}

// 磁盘按脚本内容复用地址。即使脚本相同，每次加载也要隔离上一个实例的在途请求。
export const bumpProviderRevision = (providerId = appSetting['common.apiSource'], scriptRevision?: string) => {
  providerGeneration++
  provider = { providerId, providerRevision: scriptRevision ?? `${Date.now()}-${providerGeneration}` }
  cache.clear()
}

export const getCurrentUrlProvider = (): Provider => {
  const id = appSetting['common.apiSource']
  provider ??= { providerId: id, providerRevision: '0' }
  if (provider.providerId !== id) bumpProviderRevision(id)
  return provider
}

export const nextUrlRequestSeq = () => ++requestSeq
export const clearUrlCache = () => {
  provider = { ...getCurrentUrlProvider() }
  cache.clear()
  return requestSeq
}

const cacheKey = ({ musicId, source, quality, providerId, providerRevision }: MusicUrlCacheKey) =>
  `${musicId}|${source}|${quality}|${providerId}|${providerRevision}`

const isActive = (key: Provider) => {
  const current = getCurrentUrlProvider()
  return key.providerId === current.providerId && key.providerRevision === current.providerRevision
}

const remember = (id: string, entry: CachedUrl) => {
  cache.delete(id)
  cache.set(id, entry)
  if (cache.size > 200) {
    const [oldest, evicted] = cache.entries().next().value!
    evicted.invalidated = true
    cache.delete(oldest)
  }
}

const readUrlCacheEntry = async(key: MusicUrlCacheKey, release?: string): Promise<CachedUrl | null> => {
  const snapshot = getCurrentUrlProvider()
  if (!isActive(key)) return null
  const id = cacheKey(key)
  let entry: CachedUrl | null | undefined = cache.get(id)
  if (!entry) {
    const stored = await getMusicUrlCache?.(key)
    if (snapshot !== getCurrentUrlProvider()) return null
    // 查询期间可能已有刷新写入。磁盘记录的序号也可能来自上次启动。
    entry = cache.get(id) ?? (stored && cacheKey(stored) === id ? { ...stored, requestSeq: 0 } : null)
  }
  if (!entry?.url || (entry.expiresAt != null && entry.expiresAt <= Date.now())) return null
  if (release && entry.release && release !== entry.release) return null
  // 磁盘键不含发行，首次按歌曲读取时绑定，后续同 ID 更换发行不能再复用。
  entry.release ??= release
  remember(id, entry)
  return entry
}

export const readUrlCache = async(key: MusicUrlCacheKey): Promise<string | null> =>
  (await readUrlCacheEntry(key))?.url ?? null

export const writeUrlCache = async(entry: MusicUrlCacheEntry, signal?: AbortSignal, release?: string): Promise<boolean> => {
  const id = cacheKey(entry)
  const snapshot = getCurrentUrlProvider()
  const canWrite = () => !signal?.aborted && snapshot === getCurrentUrlProvider() && isActive(entry) && (cache.get(id)?.requestSeq ?? -1) < entry.requestSeq
  if (!canWrite()) return false
  // 直接写入也可能带有更大的序号，发出 IPC 前就要将它计入清理范围。
  requestSeq = Math.max(requestSeq, entry.requestSeq)
  if (saveMusicUrlCache && !await saveMusicUrlCache(entry)) return false
  if (!canWrite()) return false
  const previous = cache.get(id)
  if (previous) previous.invalidated = true
  remember(id, { ...entry, release })
  return true
}

// 首次启动时，等音源完成初始化后再固定版本，否则读不到上次启动写入的缓存。
export const startUrlRequest = async(isRefresh: boolean, signal?: AbortSignal) => {
  checkCancelled(signal)
  const [init, initialized] = window.lx.apiInitPromise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // 初始化没有主进程取址请求的超时保护。只结束本次等待，保留迟到的初始化供手动重试。
    const promise = initialized ? init : Promise.race([init, new Promise<boolean>(resolve => {
      timer = setTimeout(() => { resolve(false) }, SOURCE_INIT_TIMEOUT)
    })])
    const ready = await waitForRequest({ promise }, signal)
    checkCancelled(signal)
    if (init !== window.lx.apiInitPromise[0]) throw new Error(requestMsg.cancelRequest)
    if (!ready) throw new Error('source init failed')
    return createUrlRequest(isRefresh, signal)
  } finally {
    clearTimeout(timer)
  }
}

// 同一次解析的所有换源尝试共用发起时的版本和序号。
export const createUrlRequest = (isRefresh: boolean, signal?: AbortSignal) => {
  const snapshot = getCurrentUrlProvider()
  const generation = providerGeneration
  const seq = nextUrlRequestSeq()
  let lookup: { song: LX.Music.MusicInfo, release: string, hit: CachedUrl | null } | undefined
  // 使用发起本次查找时的发行。取址或保存等待期间同一个对象可能被原地修改。
  const releaseFor = (song: LX.Music.MusicInfo) => lookup?.song === song ? lookup.release : musicRelease(song)
  const key = ({ id, source }: LX.Music.MusicInfo, quality: LX.Quality) => ({ ...snapshot, musicId: id, source, quality })
  // 普通清缓存只更换缓存快照，不中止当前实例的播放。
  const checkProvider = () => {
    if (!isActive(snapshot) || generation !== providerGeneration) throw new Error(requestMsg.cancelRequest)
  }
  return {
    provider: snapshot,
    releaseFor,
    // 换源工具沿用字符串接口。命中条目只跟随这一次串行解析，保留实际键和有效期。
    get hit(): Readonly<CachedUrl> | null { return lookup?.hit ?? null },
    async read(song: LX.Music.MusicInfo, quality: LX.Quality) {
      checkProvider()
      if (snapshot !== getCurrentUrlProvider()) return null
      const release = musicRelease(song)
      const hit = isRefresh ? null : await readUrlCacheEntry(key(song, quality), release)
      checkCancelled(signal)
      checkProvider()
      lookup = { song, release, hit }
      return hit?.url ?? null
    },
    finish: async({ musicInfo, quality, url, expiresAt, isFromCache }: {
      musicInfo: LX.Music.MusicInfo
      quality: LX.Quality
      url: string
      expiresAt?: number
      isFromCache: boolean
    }) => {
      checkProvider()
      if (isFromCache || snapshot !== getCurrentUrlProvider() || signal?.aborted) return url
      if (!saveMusicUrlCache && saveMusicUrl) {
        // 旧 IPC 仅保留写入通知，不复用缺少解析源信息的地址。
        await saveMusicUrl(musicInfo, quality, url)
      } else {
        const now = Date.now()
        await writeUrlCache({
          ...key(musicInfo, quality),
          url,
          requestSeq: seq,
          resolvedAt: now,
          lastUsedAt: now,
          expiresAt: typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null,
        }, signal, releaseFor(musicInfo)).catch((error: unknown) => {
          // 缓存写入失败不影响已解析成功的播放地址。
          console.error('Failed to cache music URL', error)
        })
      }
      checkProvider()
      return url
    },
  }
}
