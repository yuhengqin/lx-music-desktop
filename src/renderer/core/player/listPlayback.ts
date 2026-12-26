import { LIST_IDS } from '@common/constants'
import { setTempList } from '@renderer/store/list/action'
import { attempts } from '@renderer/store/player/state'
import { playList } from './action'

interface PendingPlayback {
  isCurrent: () => boolean
  cancel: () => void
  done: Promise<void>
}

// 外部入口自行等待搜索、滚动或本地列表，自动切歌应直接让行。
// 临时歌单有明确的完成信号，自动切歌可以等待并在失败时继续。
export let listPlaybackRevision = 0
let latestTempList = 0
let intent: { attempt: number } | undefined
// 自动切歌从加载首页开始等待，列表监听只在实际覆盖缓存时忽略变更通知。
export let pendingPlayback: PendingPlayback | null = null
export let pendingTempList: PendingPlayback | null = null
// 暂停只撤销尚未起播的点播，已起播的歌单仍需补齐后续页。
export const cancelPendingListPlayback = () => {
  intent = undefined
  pendingPlayback?.cancel()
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

interface TempPlayback {
  id: string
  list: LX.Music.MusicInfo[] | Promise<LX.Music.MusicInfo[]>
  index: number
  downloads?: Map<string, LX.Download.ListItem>
  canPlay?: () => boolean
  loadAll?: () => Promise<LX.Music.MusicInfo[]>
}

export const playTempList = async({ id, list, index, downloads, canPlay, loadAll }: TempPlayback) => {
  // 插播只替换当前曲目，只有新的临时歌单才会取代原队列的分页请求。
  const request = ++latestTempList
  const isCurrent = replacePlayback()
  const valid = () => isCurrent() && (canPlay?.() ?? true)
  const done = Promise.withResolvers<undefined>()
  const cancelled = Promise.withResolvers<undefined>()
  const pending = pendingPlayback = {
    isCurrent,
    cancel: () => {
      cancelled.resolve(undefined)
      done.resolve(undefined)
    },
    done: done.promise,
  }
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
    pendingTempList = pending
    const started = await setTempList(id, [...songs], downloads, {
      index,
      isCurrent: valid,
      cancelled: cancelled.promise,
      start: () => { playList(LIST_IDS.TEMP, index) },
    })
    if (!started) return
  } finally {
    if (pendingTempList === pending) pendingTempList = null
    if (pendingPlayback === pending) pendingPlayback = null
    done.resolve(undefined)
  }

  // 翻页补全只更新本次队列，不重新起播。
  if (!loadAll || request !== latestTempList) return
  const full = await loadAll()
  if (request === latestTempList && full.length) await setTempList(id, [...full], downloads)
}
