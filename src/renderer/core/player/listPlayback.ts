import { LIST_IDS } from '@common/constants'
import { getListMusicsFromCache, setTempList } from '@renderer/store/list/action'
import { attempts } from '@renderer/store/player/state'
import { playList } from './action'

let latest = 0
let cancellations = 0
export let pendingTempList: { isCurrent: () => boolean, done: Promise<void> } | null = null
// 暂停只撤销尚未起播的点播，已起播的歌单仍需补齐后续页。
export const cancelPendingListPlayback = () => { cancellations++ }

// 网络请求和本机写入都可能晚于下一次点播。同一歌单连续点两首也要区分。
export const captureListPlayback = () => {
  const request = latest
  const cancelled = cancellations
  const attempt = attempts.current
  return () => request === latest && cancelled === cancellations && attempt === attempts.current
}

export const beginListPlayback = () => {
  latest++
  return captureListPlayback()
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
  const isCurrent = beginListPlayback()
  const valid = () => isCurrent() && (canPlay?.() ?? true)
  let songs = Array.isArray(list) ? list : await list
  if (!valid()) return
  // 外部点播可能指定了首页以外的位置，等完整列表再定位。
  if (!songs[index] && loadAll) {
    songs = await loadAll()
    if (!valid()) return
    index = Math.min(index, songs.length - 1)
    loadAll = undefined
  }
  const target = songs[index]
  if (!target) return
  // setTempList 串行写入。播放器只需等待最后一次点播，失败时可继续原队列。
  const done = Promise.withResolvers<undefined>()
  pendingTempList = { isCurrent, done: done.promise }
  try {
    await setTempList(id, [...songs], downloads)
    if (!valid() || getListMusicsFromCache(LIST_IDS.TEMP)[index]?.id !== target.id) return
    playList(LIST_IDS.TEMP, index)
  } finally {
    if (pendingTempList?.done === done.promise) pendingTempList = null
    done.resolve(undefined)
  }

  // 翻页补全只更新本次队列，不重新起播。
  if (!loadAll) return
  const request = latest
  const full = await loadAll()
  if (request === latest && full.length) await setTempList(id, [...full])
}
