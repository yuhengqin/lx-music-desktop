import { LIST_IDS } from '@common/constants'
import { onBeforeUnmount, ref, toRaw } from '@common/utils/vueTools'
import { tempListMeta } from '@renderer/store/list/state'
import { recordRecentPlay } from '@renderer/utils/ipc'

export const RECENT_VIEW = 'recent-plays'
export const recentRevision = ref(0)
export const recentWriteFailed = ref(false)

// 空数组也标记队列来自最近播放。只存原曲与下载任务的对应关系，不依赖可能已清空的历史。
export const saveRecentSource = (listId: string | null) => {
  if (listId !== LIST_IDS.TEMP || tempListMeta.id !== RECENT_VIEW) return {}
  return { recentDownloads: Array.from(tempListMeta.downloads, ([id, task]): [string, string] => [id, task.id]) }
}

export const matchRecentDownloads = (pairs: Array<[string, string]>, tasks: LX.Download.ListItem[]) => {
  const available = new Map<string, LX.Download.ListItem>()
  if (!pairs.length) return available
  const byId = new Map(tasks.map(task => [task.id, task]))
  for (const pair of pairs) {
    if (!Array.isArray(pair)) continue
    const [musicId, downloadId] = pair
    const task = byId.get(downloadId)
    if (task?.isComplate && task.metadata.musicInfo.id === musicId) available.set(musicId, toRaw(task))
  }
  return available
}

export const restoreRecentSource = (pairs: Array<[string, string]>, tasks: LX.Download.ListItem[]) => {
  tempListMeta.id = RECENT_VIEW
  tempListMeta.downloads = matchRecentDownloads(pairs, tasks)
}

export const useRecentPlays = () => {
  const record = (start: LX.Player.PlaybackStart) => {
    void recordRecentPlay(start).then(() => {
      recentWriteFailed.value = false
      recentRevision.value++
    }).catch(error => {
      console.error('Failed to save recent play', error)
      recentWriteFailed.value = true
    })
  }
  window.app_event.on('playbackStarted', record)
  onBeforeUnmount(() => { window.app_event.off('playbackStarted', record) })
}
