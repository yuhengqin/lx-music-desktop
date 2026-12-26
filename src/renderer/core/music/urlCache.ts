import type { MusicUrlCacheEntry, MusicUrlCacheKey } from '@common/ipcNames'
import { appSetting } from '@renderer/store/setting'
import { getMusicUrlCache, saveMusicUrl, saveMusicUrlCache } from '@renderer/utils/ipc'
import { checkCancelled, waitForRequest } from './cancellation'

type Provider = Pick<MusicUrlCacheKey, 'providerId' | 'providerRevision'>
let provider: Provider | undefined
let revision = 0
let requestSeq = 0
const cache = new Map<string, MusicUrlCacheEntry>()

// 磁盘用脚本内容版本，运行中用对象身份隔离重载前的请求。未知版本仅在本次加载内复用。
export const bumpProviderRevision = (providerId = appSetting['common.apiSource'], scriptRevision?: string) => {
  provider = { providerId, providerRevision: scriptRevision ?? `${Date.now()}-${++revision}` }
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

const remember = (id: string, entry: MusicUrlCacheEntry) => {
  cache.delete(id)
  cache.set(id, entry)
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
}

export const readUrlCache = async(key: MusicUrlCacheKey): Promise<string | null> => {
  const snapshot = getCurrentUrlProvider()
  if (!isActive(key)) return null
  const id = cacheKey(key)
  let entry: MusicUrlCacheEntry | null | undefined = cache.get(id)
  if (!entry) {
    const stored = await getMusicUrlCache?.(key)
    if (snapshot !== getCurrentUrlProvider()) return null
    // 查询期间可能已有刷新写入。磁盘记录的序号也可能来自上次启动。
    entry = cache.get(id) ?? (stored && { ...stored, requestSeq: 0 })
  }
  if (!entry || (entry.expiresAt != null && entry.expiresAt <= Date.now())) return null
  remember(id, entry)
  return entry.url
}

export const writeUrlCache = async(entry: MusicUrlCacheEntry, signal?: AbortSignal): Promise<boolean> => {
  const id = cacheKey(entry)
  const snapshot = getCurrentUrlProvider()
  const canWrite = () => !signal?.aborted && snapshot === getCurrentUrlProvider() && isActive(entry) && (cache.get(id)?.requestSeq ?? -1) < entry.requestSeq
  if (!canWrite()) return false
  // 直接写入也可能带有更大的序号，发出 IPC 前就要将它计入清理范围。
  requestSeq = Math.max(requestSeq, entry.requestSeq)
  if (saveMusicUrlCache && !await saveMusicUrlCache(entry)) return false
  if (!canWrite()) return false
  remember(id, entry)
  return true
}

// 首次启动时，等音源完成初始化后再固定版本，否则读不到上次启动写入的缓存。
export const startUrlRequest = async(isRefresh: boolean, signal?: AbortSignal) => {
  checkCancelled(signal)
  if (!await waitForRequest({ promise: window.lx.apiInitPromise[0] }, signal)) throw new Error('source init failed')
  checkCancelled(signal)
  return createUrlRequest(isRefresh, signal)
}

// 同一次解析的所有换源尝试共用发起时的版本和序号。
export const createUrlRequest = (isRefresh: boolean, signal?: AbortSignal) => {
  const snapshot = getCurrentUrlProvider()
  const seq = nextUrlRequestSeq()
  const key = ({ id, source }: LX.Music.MusicInfo, quality: LX.Quality) => ({ ...snapshot, musicId: id, source, quality })
  return {
    async read(song: LX.Music.MusicInfo, quality: LX.Quality) {
      if (snapshot !== getCurrentUrlProvider()) return null
      const url = isRefresh ? null : await readUrlCache(key(song, quality))
      checkCancelled(signal)
      return url
    },
    finish: async({ musicInfo, quality, url, expiresAt, isFromCache }: {
      musicInfo: LX.Music.MusicInfo
      quality: LX.Quality
      url: string
      expiresAt?: number
      isFromCache: boolean
    }) => {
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
        }, signal).catch((error: unknown) => {
          // 缓存写入失败不影响已解析成功的播放地址。
          console.error('Failed to cache music URL', error)
        })
      }
      return url
    },
  }
}
