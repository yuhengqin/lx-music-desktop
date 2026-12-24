import type { MusicUrlCacheEntry, MusicUrlCacheKey } from '@common/ipcNames'
import { appSetting } from '@renderer/store/setting'
import { getMusicUrlCache, saveMusicUrl, saveMusicUrlCache } from '@renderer/utils/ipc'
import { checkCancelled } from './cancellation'

type Provider = Pick<MusicUrlCacheKey, 'providerId' | 'providerRevision'>
let provider: Provider | undefined
let revision = 0
let requestSeq = 0
const cache = new Map<string, MusicUrlCacheEntry>()

export const bumpProviderRevision = (providerId = appSetting['common.apiSource']) => {
  provider = { providerId, providerRevision: `${Date.now()}-${++revision}` }
  cache.clear()
}

export const getCurrentUrlProvider = (): Provider => {
  const id = appSetting['common.apiSource']
  provider ??= { providerId: id, providerRevision: '0' }
  if (provider.providerId !== id) bumpProviderRevision(id)
  return provider
}

export const nextUrlRequestSeq = () => ++requestSeq
export const clearUrlCache = () => { bumpProviderRevision() }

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
  if (!isActive(key)) return null
  const id = cacheKey(key)
  let entry: MusicUrlCacheEntry | null | undefined = cache.get(id)
  if (!entry) {
    const stored = await getMusicUrlCache?.(key)
    if (!isActive(key)) return null
    // 查询期间可能已有刷新写入。磁盘记录的序号也可能来自上次启动。
    entry = cache.get(id) ?? (stored && { ...stored, requestSeq: 0 })
  }
  if (!entry || (entry.expiresAt != null && entry.expiresAt <= Date.now())) return null
  remember(id, entry)
  return entry.url
}

export const writeUrlCache = async(entry: MusicUrlCacheEntry, signal?: AbortSignal): Promise<boolean> => {
  const id = cacheKey(entry)
  const canWrite = () => !signal?.aborted && isActive(entry) && (cache.get(id)?.requestSeq ?? -1) < entry.requestSeq
  if (!canWrite()) return false
  if (saveMusicUrlCache && !await saveMusicUrlCache(entry)) return false
  if (!canWrite()) return false
  remember(id, entry)
  return true
}

// 同一次解析的所有换源尝试共用发起时的版本和序号。
export const createUrlRequest = (isRefresh: boolean, signal?: AbortSignal) => {
  const snapshot = getCurrentUrlProvider()
  const seq = nextUrlRequestSeq()
  const key = ({ id, source }: LX.Music.MusicInfo, quality: LX.Quality) => ({ ...snapshot, musicId: id, source, quality })
  return {
    async read(song: LX.Music.MusicInfo, quality: LX.Quality) {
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
      if (isFromCache || !isActive(snapshot) || signal?.aborted) return url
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
