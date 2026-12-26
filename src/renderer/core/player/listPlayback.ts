import { LIST_IDS } from '@common/constants'
import { setTempList } from '@renderer/store/list/action'
import { attempts } from '@renderer/store/player/state'
import { playList } from './action'

interface PendingPlayback {
  isCurrent: () => boolean
  finish: () => void
  done: Promise<void>
}

// 主动选曲时推进版本，撤销先发的自动切歌。
export let listPlaybackRevision = 0
let intent: { attempt: number } | undefined
// 后发的自动切歌等待点播结果，列表监听只在实际覆盖缓存时忽略变更通知。
export let pendingPlayback: PendingPlayback | null = null
export let pendingTempList: PendingPlayback | null = null
export let pendingTempPages: PromiseWithResolvers<undefined> | undefined

// 暂停只撤销尚未起播的点播，已起播的歌单仍需补齐后续页。
export const cancelPendingListPlayback = () => {
  intent = undefined
  pendingPlayback?.finish()
}

// 同曲自动重试只替换媒体资源。已经被切歌、停止或暂停撤销的点播不能重新生效。
export const retainListPlaybackOnRetry = (previous: number) => {
  if (intent?.attempt === previous) intent.attempt = attempts.current
}

// 网络请求和本机写入都可能晚于下一次点播。同一歌单连续点两首也要区分。
export const captureListPlayback = () => {
  if (intent?.attempt !== attempts.current) intent = { attempt: attempts.current }
  const request = intent
  return () => request === intent && request.attempt === attempts.current
}

const replacePlayback = () => {
  cancelPendingListPlayback()
  return captureListPlayback()
}

export const beginListPlayback = () => {
  listPlaybackRevision++
  return replacePlayback()
}

const createPending = (isCurrent: () => boolean): PendingPlayback => {
  const done = Promise.withResolvers<undefined>()
  const pending = pendingPlayback = {
    isCurrent,
    finish: () => {
      if (pendingPlayback === pending) pendingPlayback = null
      done.resolve(undefined)
    },
    done: done.promise,
  }
  return pending
}

// 明确点播单曲立即撤销之前的自动切歌。搜索和临时歌单加载失败时，原队列仍需继续。
export const beginTrackPlayback = () => createPending(beginListPlayback())
export const beginPendingPlayback = () => createPending(replacePlayback())

interface TempPlayback {
  id: string
  list: LX.Music.MusicInfo[] | Promise<LX.Music.MusicInfo[]>
  index: number
  downloads?: Map<string, LX.Download.ListItem>
  canPlay?: () => boolean
  loadAll?: () => Promise<LX.Music.MusicInfo[]>
}

export const playTempList = async({ id, list, index, downloads, canPlay, loadAll }: TempPlayback) => {
  const pending = beginPendingPlayback()
  const valid = () => pending.isCurrent() && (canPlay?.() ?? true)
  let pages: PromiseWithResolvers<undefined> | undefined
  try {
    let songs = Array.isArray(list) ? list : await list
    if (!valid()) return
    // 外部点播可能指定了首页以外的位置，等完整列表再定位。
    if (!songs[index] && loadAll) {
      songs = await loadAll()
      if (!valid()) return
      index = Math.min(index, songs.length - 1)
      loadAll = undefined
    }
    if (!songs[index]) return
    if (loadAll) pages = Promise.withResolvers<undefined>()
    pendingTempList = pending
    const started = await setTempList(id, [...songs], downloads, {
      index,
      isCurrent: valid,
      // 写入返回前只有取消点播会结束等待。
      cancelled: pending.done,
      start: () => {
        // 仅在新队列实际接手时释放旧队列的等待，插播、空列表和写入失败都保留原补页。
        void playList(LIST_IDS.TEMP, index)
        pendingTempPages?.resolve(undefined)
        pendingTempPages = pages
      },
    })
    if (!started) return
  } finally {
    if (pendingTempList === pending) pendingTempList = null
    pending.finish()
  }

  const ownsQueue = () => pendingTempPages === pages
  if (!loadAll || !pages || !ownsQueue()) return
  try {
    const full = await loadAll()
    if (!full.length) return
    // 新首页可能已经排队写入，等交接结果确定后再决定是否提交旧补页。
    while (ownsQueue() && pendingTempList?.isCurrent()) await pendingTempList.done
    if (ownsQueue()) await setTempList(id, [...full], downloads)
  } finally {
    if (ownsQueue()) pendingTempPages = undefined
    pages.resolve(undefined)
  }
}
