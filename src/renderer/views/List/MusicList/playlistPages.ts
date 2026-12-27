import { shallowReactive, toRaw } from '@common/utils/vueTools'
import { isStalePlaylistError, prewarmPlaylistSearch, queryPlaylist } from '@renderer/store/list/playlistQuery'
import type { Song, SongPages } from '@renderer/components/material/SongTable/types'

const pageSize = 100
const maxPages = 8
const pageOffset = (index: number) => Math.floor(index / pageSize) * pageSize

// 只给表格展示、红心匹配和排序用。需要歌曲实体的操作必须重新按 ID 读取。
export const displaySong = ({ id, source, name, singer, interval, ...meta }: LX.Playlist.Summary) =>
  ({ id, source, name, singer, interval, meta })

const checkPage = (page: LX.Playlist.Page, offset: number, limit: number) => {
  if (page.offset !== offset || !Number.isSafeInteger(page.total) || page.total < 0 ||
    page.rows.length !== Math.min(limit, Math.max(0, page.total - offset))) throw new Error('Invalid playlist page')
}

type ErrorHandler = (error: unknown) => void
interface Page { rows: LX.Music.MusicInfoBase[], next?: LX.Playlist.Cursor, bytes: number }
interface FirstPage { listId: string, revision: string, total: number, page: Page }
export interface PlaylistPages extends SongPages {
  readonly ready: boolean
  firstPage: () => FirstPage | undefined
  load: () => Promise<void>
  index: (id: string) => Promise<number>
  prepareSearch: (signal?: AbortSignal) => Promise<void>
  search: (text: string) => PlaylistPages
  dispose: () => void
}

export function createPlaylistPages(listId: string, onStale: () => void, onError: ErrorHandler, search?: { text: string, revision: string }, initial?: FirstPage): PlaylistPages {
  const cache = shallowReactive(new Map<number, Page>())
  const pending = new Map<number, Promise<void>>()
  const state = shallowReactive({
    total: 0,
    revision: search?.revision,
    ready: false,
    failed: false,
    loading: true,
  })
  let disposed = false
  let bytes = 0
  if (!search && initial?.listId === listId) {
    cache.set(0, initial.page)
    bytes = initial.page.bytes
    state.total = initial.total
    state.revision = initial.revision
    state.ready = true
    state.loading = false
  }
  let first = 0
  let last = 0
  let direction = 1
  let prefetch: ReturnType<typeof setTimeout> | undefined
  const inView = (offset: number) => offset >= first && offset <= last
  const get = (index: number) => cache.get(pageOffset(index))?.rows[index % pageSize]
  const store = (offset: number, page: LX.Playlist.Page) => {
    const rows = page.rows.map(displaySong)
    const size = JSON.stringify(rows).length * 2
    cache.set(offset, { rows, next: page.next, bytes: size })
    bytes += size
    for (const [start, entry] of cache) {
      if (cache.size <= maxPages && bytes <= 8 * 1024 * 1024) break
      if (inView(start)) continue
      cache.delete(start)
      bytes -= entry.bytes
    }
  }
  const request = () => {
    if (disposed || !state.ready || !state.revision) throw new Error('PLAYLIST_STALE')
    return { listId, revision: state.revision }
  }
  const fail = (error: unknown) => {
    if (disposed) return
    if (isStalePlaylistError(error)) onStale()
    else onError(error)
  }
  const load = async(offset: number) => {
    const cursor = cache.get(offset - pageSize)?.next
    const query = { listId, revision: state.revision, offset, limit: pageSize }
    const page = search
      ? await queryPlaylist({ ...query, type: 'search', text: search.text })
      : await queryPlaylist({ ...query, type: 'page', cursor })
    if (disposed || offset < first - 2 * pageSize || offset > last + 2 * pageSize) return
    checkPage(page, offset, pageSize)
    if (state.ready && state.total !== page.total) throw new Error('PLAYLIST_STALE')
    state.revision = page.revision
    state.total = page.total
    state.ready = true
    store(offset, page)
  }
  const ensure = async(offset: number) => {
    if (cache.has(offset)) return
    let task = pending.get(offset)
    if (!task) {
      task = load(offset).finally(() => { pending.delete(offset) })
      pending.set(offset, task)
    }
    await task
  }
  let generation = 0
  const update = async() => {
    const token = ++generation
    clearTimeout(prefetch)
    const visible = []
    for (let offset = first; offset <= last; offset += pageSize) {
      const hit = cache.get(offset)
      if (hit) {
        // 访问顺序只影响淘汰，不能让缓存命中触发整个视口重新渲染。
        const order = toRaw(cache)
        order.delete(offset)
        order.set(offset, hit)
      } else visible.push(ensure(offset))
    }
    state.loading = !!visible.length
    state.failed = false
    try {
      await Promise.all(visible)
    } catch (error) {
      if (disposed || token !== generation) return
      state.failed = true
      if (isStalePlaylistError(error)) onStale()
      else console.warn('读取歌单分页失败', error)
      return
    } finally {
      if (!disposed && token === generation) state.loading = false
    }
    if (disposed || token !== generation) return
    // 停留后再预取，顺序读取复用上一页的游标。快速拖动时跳过旧方向的剩余请求。
    schedulePrefetch(token)
  }
  const schedulePrefetch = (token: number) => {
    prefetch = setTimeout(() => {
      const fill = async() => {
        for (const step of [direction, 2 * direction, -direction]) {
          const offset = (step > 0 ? last : first) + step * pageSize
          if (disposed || token !== generation) return
          if (offset >= 0 && offset < state.total) await ensure(offset)
        }
      }
      void fill().catch(error => {
        if (disposed || token !== generation) return
        if (isStalePlaylistError(error)) onStale()
        else console.warn('歌单预取失败，将在滚动至该页时重试', error)
      })
    }, 60)
  }
  const range = (start: number, end: number) => {
    const nextFirst = pageOffset(start)
    const nextLast = pageOffset(Math.max(start, end - 1))
    if (nextFirst === first && nextLast === last) return
    direction = nextFirst === first ? Math.sign(nextLast - last) : Math.sign(nextFirst - first)
    first = nextFirst
    last = nextLast
    void update()
  }
  const check = async() => {
    await queryPlaylist({ ...request(), type: 'summary' })
    return !disposed
  }
  const index = async(id: string) => {
    const result = await queryPlaylist({ ...request(), type: 'index', id })
    return disposed ? -1 : result.index
  }
  const ids = async() => {
    const result = await queryPlaylist({ ...request(), type: 'ids' })
    if (disposed || result.ids.length !== state.total) throw new Error('PLAYLIST_STALE')
    return result.ids
  }
  const tracks = async(ids: string[]) => {
    const result: Song[] = []
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500)
      const response = await queryPlaylist({ ...request(), type: 'tracks', ids: batch })
      if (disposed || response.tracks.length !== batch.length) throw new Error('PLAYLIST_STALE')
      for (const [j, song] of response.tracks.entries()) {
        if (!song || song.id !== batch[j]) throw new Error('PLAYLIST_STALE')
        result.push(song)
      }
    }
    return result
  }
  return {
    listId,
    get total() { return state.total },
    get revision() { return state.revision },
    get ready() { return state.ready },
    get failed() { return state.failed },
    get loading() { return state.loading },
    get active() { return !disposed },
    firstPage() {
      const page = cache.get(0)
      if (disposed || search != null || !page || page.bytes > 256 * 1024 || state.failed || !state.revision) return
      return { listId, revision: state.revision, total: state.total, page }
    },
    get,
    range,
    load: update,
    check,
    index,
    ids,
    tracks,
    fail,
    async prepareSearch(signal) {
      try {
        if (signal) await prewarmPlaylistSearch(request(), signal)
        else await queryPlaylist({ ...request(), type: 'prepareSearch' })
      } catch (error) {
        // 预热失败不改变歌单页面，用户正式输入时由结果页提供重试。
        if (!signal && !disposed && !isStalePlaylistError(error)) console.warn('歌单搜索预热失败', error)
      }
    },
    search(text: string): PlaylistPages {
      return createPlaylistPages(listId, onStale, onError, { text, revision: request().revision })
    },
    dispose() {
      disposed = true
      clearTimeout(prefetch)
      cache.clear()
    },
  }
}

// 排序、查重必须在同一版本读完摘要。中途关闭弹窗时不再申请下一页。
export const readPlaylistSummaries = async(listId: string, current: () => boolean) => {
  const list: LX.Music.MusicInfoBase[] = []
  let page = await queryPlaylist({ type: 'page', listId, offset: 0, limit: 500 })
  const { revision, total } = page
  while (current()) {
    checkPage(page, list.length, 500)
    if (page.total !== total) throw new Error('PLAYLIST_STALE')
    list.push(...page.rows.map(displaySong))
    if (list.length === total) break
    const query = { listId, revision, offset: list.length, cursor: page.next, limit: 500 }
    page = await queryPlaylist({ ...query, type: 'page' })
  }
  // 这两个既有 Worker 方法的类型要求完整歌曲，实际只读取上面的展示字段。
  return { list: list as Song[], revision }
}
