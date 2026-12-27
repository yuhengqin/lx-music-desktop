import type { MusicUrlCacheEntry, MusicUrlCacheKey } from '@common/ipcNames'
import { createHash } from 'node:crypto'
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
}
export type UrlExpiryListener = (expiresAt: number | null) => void
interface UrlResult {
  musicInfo: LX.Music.MusicInfo
  quality: LX.Quality
  url: string
  expiresAt?: number
  isFromCache: boolean
}
const cache = new Map<string, CachedUrl>()

// 每个请求只关注发起后追加的写入。全局只持有末尾，在途请求释放后旧记录即可回收。
// 序号不能跟随 URL 一起被 LRU 淘汰，SQLite 也可能已提交但尚未回复。
interface UrlWrite {
  id: string
  seq: number
  release?: string
  state: 'pending' | 'saved' | 'failed'
  done: Promise<void>
  next?: UrlWrite
}
let lastWrite: { next?: UrlWrite } = {}
const hasNewerWrite = (since: { next?: UrlWrite }, id: string, seq: number, release?: string, pending?: Array<Promise<void>>) => {
  for (let write = since.next; write; write = write.next) {
    if (write.seq <= seq || write.id !== id || (release && write.release && write.release !== release)) continue
    if (write.state === 'saved') return true
    if (write.state === 'pending') pending?.push(write.done)
  }
  return false
}

// 封面可能在取址期间补全，手动换源由选曲方单独核对。发行信息只留在渲染进程。
export const musicRelease = (song: LX.Music.MusicInfo) => {
  const { picUrl, toggleMusicInfo, ...meta } = song.meta ?? {}
  return JSON.stringify([song.id, song.source, song.name, song.singer, song.interval, meta])
}

// SQLite v7 的解析版本列是文本。只在落盘和查盘时细分到发行，旧的无发行地址自然失效。
export const releaseCacheKey = <T extends MusicUrlCacheKey>(key: T, release: string): T => ({
  ...key,
  providerRevision: JSON.stringify([key.providerRevision, createHash('sha256').update(release).digest('hex')]),
})

// 磁盘按脚本内容复用地址。即使脚本相同，每次加载也要隔离上一个实例的在途请求。
export const bumpProviderRevision = (providerId = appSetting['common.apiSource'], scriptRevision?: string) => {
  providerGeneration++
  provider = { providerId, providerRevision: scriptRevision ?? `${Date.now()}-${providerGeneration}` }
  lastWrite = {}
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
  lastWrite = {}
  cache.clear()
  return requestSeq
}

const cacheKey = ({ musicId, source, quality, providerId, providerRevision }: MusicUrlCacheKey) =>
  JSON.stringify([musicId, source, quality, providerId, providerRevision])

const isActive = (key: Provider) => {
  const current = getCurrentUrlProvider()
  return key.providerId === current.providerId && key.providerRevision === current.providerRevision
}

const remember = (id: string, entry: CachedUrl) => {
  cache.delete(id)
  cache.set(id, entry)
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
}

const readUrlCacheEntry = async(key: MusicUrlCacheKey, release?: string): Promise<CachedUrl | null> => {
  const snapshot = getCurrentUrlProvider()
  if (!isActive(key)) return null
  const id = cacheKey(key)
  let entry = cache.get(id)
  if (!entry || (release && entry.release !== release)) {
    const previous = entry
    const diskKey = release ? releaseCacheKey(key, release) : key
    const stored = await getMusicUrlCache?.(diskKey)
    if (snapshot !== getCurrentUrlProvider()) return null
    // 查询期间可能已有刷新写入。
    entry = cache.get(id)
    if (!entry || entry === previous) {
      if (!stored || cacheKey(stored) !== cacheKey(diskKey)) return null
      // 磁盘序号可能来自上次启动，不参与当前会话的写入排序。
      entry = { ...stored, providerRevision: key.providerRevision, requestSeq: 0, release }
    }
  }
  if (!entry.url || (entry.expiresAt != null && entry.expiresAt <= Date.now())) return null
  if (release && release !== entry.release) return null
  remember(id, entry)
  return entry
}

export const readUrlCache = async(key: MusicUrlCacheKey, release?: string): Promise<string | null> =>
  (await readUrlCacheEntry(key, release))?.url ?? null

export const writeUrlCache = async(entry: MusicUrlCacheEntry, signal?: AbortSignal, release?: string): Promise<boolean> => {
  const id = cacheKey(entry)
  const snapshot = getCurrentUrlProvider()
  const canWrite = () => !signal?.aborted && snapshot === getCurrentUrlProvider() && isActive(entry) && (cache.get(id)?.requestSeq ?? -1) < entry.requestSeq
  if (!canWrite()) return false
  // 直接写入也可能带有更大的序号，发出 IPC 前就要将它计入清理范围。
  requestSeq = Math.max(requestSeq, entry.requestSeq)
  const { promise, resolve } = Promise.withResolvers<undefined>()
  const write: UrlWrite = { id, seq: entry.requestSeq, release, state: 'pending', done: promise }
  lastWrite.next = write
  lastWrite = write
  try {
    if (saveMusicUrlCache && !await saveMusicUrlCache(release ? releaseCacheKey(entry, release) : entry)) return false
    write.state = 'saved'
  } finally {
    if (write.state === 'pending') write.state = 'failed'
    resolve(undefined)
  }
  if (!canWrite() || hasNewerWrite(write, id, entry.requestSeq)) return false
  remember(id, { ...entry, release })
  return true
}

// 首次启动时，等音源完成初始化后再固定版本，否则读不到上次启动写入的缓存。
export const startUrlRequest = async(isRefresh: boolean, signal?: AbortSignal, speculative = false) => {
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
    return createUrlRequest(isRefresh, signal, speculative)
  } finally {
    clearTimeout(timer)
  }
}

// 同一次解析的所有换源尝试共用发起时的版本和序号。
export const createUrlRequest = (isRefresh: boolean, signal?: AbortSignal, speculative = false) => {
  const snapshot = getCurrentUrlProvider()
  const generation = providerGeneration
  const seq = nextUrlRequestSeq()
  const since = lastWrite
  let lookup: { song: LX.Music.MusicInfo, release: string, hit: CachedUrl | null } | undefined
  // 使用发起本次查找时的发行。取址或保存等待期间同一个对象可能被原地修改。
  const releaseFor = (song: LX.Music.MusicInfo) => lookup?.song === song ? lookup.release : musicRelease(song)
  const key = ({ id, source }: LX.Music.MusicInfo, quality: LX.Quality) => ({ ...snapshot, musicId: id, source, quality })
  // 普通清缓存只更换缓存快照，不中止当前实例的播放。
  const checkProvider = () => {
    if (!isActive(snapshot) || generation !== providerGeneration) throw new Error(requestMsg.cancelRequest)
  }
  // 只有保存成功的同发行或未知发行刷新才能取代原地址。等待期间可能又有写入或缓存被替换。
  const unchangedRelease = async(song: LX.Music.MusicInfo, quality: LX.Quality, hit?: CachedUrl | null) => {
    const id = cacheKey(key(song, quality))
    const release = releaseFor(song)
    while (snapshot === getCurrentUrlProvider() && !signal?.aborted) {
      if (hit && (hit !== cache.get(id) || hit !== lookup?.hit)) return
      const pending: Array<Promise<void>> = []
      if (hasNewerWrite(since, id, hit?.requestSeq ?? seq, release, pending)) return
      if (!pending.length) return release
      await Promise.all(pending)
    }
  }
  return {
    provider: snapshot,
    // 点播首源失败后，已确认的选曲沿用原请求序号，后续换源按正式播放读取。
    confirmSelection() { speculative = false },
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
    // 准备失败也要等同发行刷新落定，成功才交回正式路径读缓存。
    unchangedRelease,
    async handoffRelease({ musicInfo, quality, url, isFromCache }: UrlResult) {
      const hit = isFromCache ? lookup?.hit : null
      if (isFromCache && (!hit || hit.url !== url || hit.release !== releaseFor(musicInfo))) return
      return unchangedRelease(musicInfo, quality, hit)
    },
    finish: async({ musicInfo, quality, url, expiresAt, isFromCache }: UrlResult, onExpiresAt?: UrlExpiryListener) => {
      // 预载和点播准备由接管方复核时效。正式取址（含换源）过期则使用已有的有限刷新预算。
      const deadline = isFromCache ? lookup?.hit?.expiresAt : expiresAt
      const validUrl = () => {
        checkProvider()
        if (!speculative && deadline != null && deadline <= Date.now()) throw new Error(requestMsg.timeout)
        return url
      }
      validUrl()
      onExpiresAt?.(deadline ?? null)
      if (isFromCache || snapshot !== getCurrentUrlProvider() || signal?.aborted) return url
      const target = key(musicInfo, quality)
      if (hasNewerWrite(since, cacheKey(target), seq)) return url
      if (!saveMusicUrlCache && saveMusicUrl) {
        // 旧 IPC 仅保留写入通知，不复用缺少解析源信息的地址。
        await saveMusicUrl(musicInfo, quality, url)
      } else {
        const now = Date.now()
        await writeUrlCache({
          ...target,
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
      return validUrl()
    },
  }
}
