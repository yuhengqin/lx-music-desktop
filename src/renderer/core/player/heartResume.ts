import { LIST_IDS } from '@common/constants'
import { heartId } from '@common/utils/heartId'
import { computed, markRaw, ref, shallowReactive, toRaw, watch } from '@common/utils/vueTools'
import { account, accountError, checkAccount, loginOpen } from '@renderer/store/heartMode/account'
import { session, preparing, exiting, restoring, deferredOwner } from '@renderer/store/heartMode/state'
import { getListMusics } from '@renderer/store/list/action'
import { locateTrack, playlistRemoved, specialList } from '@renderer/store/player/sequence'
import { getDownloadList } from '@renderer/store/download/action'
import { isPlay, playMusicInfo, tempPlayList } from '@renderer/store/player/state'
import { playProgress } from '@renderer/store/player/playProgress'
import { restoreRecentSource, saveRecentSource } from '@renderer/store/player/recentPlays'
import { appSetting } from '@renderer/store/setting'
import { clearHeartResume, commitHeartProgress, getHeartProgress, saveHeartProgress, saveHeartQueue } from '@renderer/utils/ipc'
import { seedId, unwrapMusicInfo, type Music } from '@renderer/utils/musicSdk/wy/heartMode'
import { restoreHeartMusic } from './action'
import { captureListPlayback } from './listPlayback'
import { createQueue, type Original, type Track } from './heartQueue'
import { insertionAfter, queueRevision, restoreInsertions, restoreOriginal } from './playQueue'

interface SavedMusic {
  musicInfo: LX.Music.MusicInfo
  downloadId?: string
}
interface SavedTrack extends SavedMusic {
  id: string | null
  replay?: boolean
  recommended?: boolean
  alg?: string
}
interface Insertion extends SavedMusic {
  listId: string | null
  after: string
}
export interface SavedHeartQueue {
  version: 1
  owner: string
  key: string
  original: Original
  recentDownloads?: LX.Player.SavedPlayInfo['recentDownloads']
  seed: SavedTrack
  history: SavedTrack[]
  historyIndex: number
  queue: SavedTrack[]
  seen: string[]
  pending: { track: SavedTrack, historyIndex?: number } | null
  currentTemp: Insertion | null
  insertions: Insertion[]
}
export interface SavedHeartProgress {
  key: string
  time: number
  maxTime: number
}

// 下载任务只记 ID 和原曲。重启后从下载列表重新取得路径，不保存临时音频地址。
const saveMusic = (music: Music): SavedMusic => ({
  musicInfo: toRaw(unwrapMusicInfo(music)),
  downloadId: 'progress' in music ? music.id : undefined,
})
const saveTrack = ({ musicInfo, ...track }: Track): SavedTrack => ({ ...track, ...saveMusic(musicInfo) })

const key = ref('')
export const heartProgress = computed(() => {
  if (!key.value || !session.value) return
  const time = appSetting['player.isSavePlayTime'] ? playProgress.nowPlayTime : 0
  return { key: key.value, time, maxTime: playProgress.maxPlayTime }
})

export const flushHeartProgress = async(): Promise<boolean> => {
  const progress = heartProgress.value
  if (!progress) return true
  try {
    return await commitHeartProgress(progress)
  } catch (err) {
    console.error('退出前提交心动进度失败', err)
    return false
  }
}

export const watchHeartResume = () => {
  const saveProgress = () => {
    const progress = heartProgress.value
    if (progress) saveHeartProgress(progress)
  }
  // 等本次切歌、历史提交和插播调整全部完成，再一次性保存。请求、播放编号和失败计数只在本进程有效。
  const stopQueue = watch([
    session, () => session.value?.queue, () => session.value?.history, () => session.value?.historyIndex,
    () => session.value?.pending, () => account.value.resumeKey, () => account.value.persistent,
    () => session.value && queueRevision.value, () => session.value && tempPlayList.length,
    () => !!deferredOwner.value && isPlay.value,
  ], () => {
    const s = session.value
    const { resumeKey, persistent, revision } = account.value
    const music = playMusicInfo.musicInfo
    if (deferredOwner.value && (isPlay.value || (resumeKey && resumeKey !== deferredOwner.value))) {
      deferredOwner.value = undefined
      clearHeartResume()
    }
    if (!s || !music || !resumeKey || !persistent || s.owner !== revision) {
      if (key.value) clearHeartResume()
      key.value = ''
      return
    }
    key.value = crypto.randomUUID()
    saveHeartQueue({
      version: 1,
      key: key.value,
      owner: resumeKey,
      original: s.original,
      ...saveRecentSource(s.original.listId),
      seed: saveTrack(s.seed),
      history: s.history.map(saveTrack),
      historyIndex: s.historyIndex,
      queue: s.queue.map(saveTrack),
      seen: [...s.seen],
      pending: s.pending ? { track: saveTrack(s.pending.track), historyIndex: s.pending.historyIndex } : null,
      currentTemp: playMusicInfo.isTempPlay ? { ...saveMusic(music), listId: playMusicInfo.listId, after: '' } : null,
      insertions: tempPlayList.map(item => ({ ...saveMusic(item.musicInfo), listId: item.listId, after: insertionAfter(item) })),
    })
  })
  const stopProgress = watch([
    key,
    () => {
      if (!session.value || !appSetting['player.isSavePlayTime']) return 0
      return isPlay.value ? Math.floor(playProgress.nowPlayTime / 2) : playProgress.nowPlayTime
    },
    isPlay, () => playProgress.maxPlayTime, () => appSetting['player.isSavePlayTime'],
  ], saveProgress)
  return () => {
    stopQueue()
    stopProgress()
    key.value = ''
  }
}

const nullableId = (id: unknown) => id === null || (typeof id === 'string' && !!id)
const validMusic = (item: SavedMusic) => {
  const song = item?.musicInfo
  return !!song && typeof song.id === 'string' && !!song.id && typeof song.name === 'string' &&
    typeof song.singer === 'string' && !!song.meta && !('progress' in song) &&
    (song.source === 'local' ? typeof song.meta.filePath === 'string' : ['wy', 'kw', 'kg', 'tx', 'mg'].includes(song.source)) &&
    (item.downloadId === undefined || typeof item.downloadId === 'string')
}
const validInsertion = (item: Insertion) => validMusic(item) && nullableId(item.listId) && typeof item.after === 'string'
const validQueue = (data: SavedHeartQueue) => {
  if (data?.version !== 1 || !data.key || typeof data.key !== 'string' || !data.owner || !data.original) return false
  const { original, history, historyIndex, queue, pending, currentTemp } = data
  if (!nullableId(original.listId) || !nullableId(original.musicId) || !Number.isInteger(original.index) || original.index < -1 ||
    !['list', 'listLoop', 'random', 'singleLoop', 'none'].includes(original.playMethod) ||
    !Array.isArray(history) || !Number.isInteger(historyIndex) || historyIndex < -1 || historyIndex >= history.length ||
    !Array.isArray(queue) || !Array.isArray(data.seen) || !data.seen.every(id => typeof id === 'string' && heartId(id) === id) ||
    !Array.isArray(data.insertions) || !data.insertions.every(validInsertion)) return false
  const seen = new Set(data.seen)
  const validTrack = (t: SavedTrack) => validMusic(t) && t.id !== null && seedId(t.musicInfo) === t.id && seen.has(t.id)
  // 无网易云 ID 的原曲只能出现在历史起点或该曲的待提交记录中。
  const validHistory = (t: SavedTrack, index: number) => validTrack(t) ||
    (index === 0 && validMusic(t) && t.id === null && !seedId(t.musicInfo))
  if (!validTrack(data.seed) || !history.every(validHistory) || !queue.every(validTrack)) return false
  if (currentTemp !== null) return pending === null && validInsertion(currentTemp)
  if (pending === null) return historyIndex >= 0
  return !!pending && validHistory(pending.track, pending.historyIndex ?? history.length) && (pending.historyIndex === undefined ||
    (Number.isInteger(pending.historyIndex) && history[pending.historyIndex]?.id === pending.track.id))
}

export const restoreHeart = async(data: SavedHeartQueue) => {
  if (session.value || preparing.value || loginOpen.value || playMusicInfo.musicInfo) return false
  if (!validQueue(data)) {
    clearHeartResume()
    return false
  }
  restoring.value = true
  try {
    return await restoreQueue(data)
  } finally {
    restoring.value = false
  }
}

const restoreQueue = async(data: SavedHeartQueue) => {
  const isCurrent = captureListPlayback()
  const interrupted = () => {
    if (!restoring.value || loginOpen.value) return true
    if (isCurrent()) return false
    // 新歌单可能仍在加载。保留旧记录直到点播成功，暂停本身不清除断点。
    deferredOwner.value = data.owner
    return true
  }
  if (!account.value.resumeKey && !accountError.value) await checkAccount()
  if (interrupted()) return false
  if (account.value.resumeKey !== data.owner || !account.value.persistent) {
    // 临时无法验证身份时保留记录，直到主动点播、开始其他播放、换号或退出。
    if (account.value.resumeKey || !accountError.value || accountError.value === 'login') clearHeartResume()
    else deferredOwner.value = data.owner
    return false
  }
  const { original, pending, currentTemp } = data
  const recent = original.listId === LIST_IDS.TEMP && Array.isArray(data.recentDownloads) ? data.recentDownloads : null
  const downloads = !!recent?.length || original.listId === LIST_IDS.DOWNLOAD || !!data.seed.downloadId || !!currentTemp?.downloadId ||
    !!data.history[0]?.downloadId || !!pending?.track.downloadId || data.insertions.some(item => item.downloadId)
  const originalId = original.listId
  const owner = account.value.revision
  const locateOriginal = async() => {
    if (!originalId || specialList(originalId) || !original.musicId) return
    try {
      return await locateTrack(originalId, original.musicId, isCurrent)
    } catch (error) {
      // 原歌单整张删除不影响独立保存的心动队列。旧版本和读取失败不能视为删除。
      if (!playlistRemoved(error)) throw error
      return null
    }
  }
  const [progress, tasks, located] = await Promise.all([
    getHeartProgress(),
    downloads ? getDownloadList() : [],
    locateOriginal(),
    originalId === LIST_IDS.TEMP ? getListMusics(originalId) : null,
  ])
  if (interrupted() || account.value.resumeKey !== data.owner || !account.value.persistent || owner !== account.value.revision) return false
  const music = ({ musicInfo, downloadId }: SavedMusic) => {
    const task = downloadId && tasks.find(d => d.id === downloadId && d.isComplate && d.metadata.musicInfo.id === musicInfo.id)
    return task ? toRaw(task) : markRaw(musicInfo)
  }
  const track = (item: SavedTrack): Track => ({
    id: item.id, musicInfo: music(item), replay: item.replay, recommended: item.recommended, alg: item.alg,
  })
  const temporary = (item: Insertion): LX.Player.PlayMusicInfo => ({
    musicInfo: music(item), listId: item.listId, isTempPlay: true, playSource: 'temp',
  })
  const source = located === null ? { ...original, listId: null, musicId: null, index: -1 } : original
  const s = createQueue(track(data.seed), data.queue.map(track), source, null, account.value.revision)
  s.seen = new Set(data.seen)
  s.history = data.history.map(track)
  s.historyIndex = data.historyIndex
  if (pending) {
    const { historyIndex } = pending
    s.pending = { historyIndex, track: historyIndex == null ? track(pending.track) : s.history[historyIndex], attempt: -1 }
  }
  const current: LX.Player.PlayMusicInfo = currentTemp ? temporary(currentTemp) : {
    musicInfo: (s.pending?.track ?? s.history[s.historyIndex]).musicInfo, listId: null, isTempPlay: false, playSource: 'heart',
  }
  // 进度与队列分开写入，异常退出时不能把上一首的进度套到新歌。
  const maxTime = progress?.key === data.key && Number.isFinite(progress.maxTime) && progress.maxTime > 0 ? progress.maxTime : 0
  const time = progress && Number.isFinite(progress.time) && progress.time > 0 && progress.time < maxTime ? progress.time : 0
  if (recent) restoreRecentSource(recent, tasks)
  restoreOriginal(source, located ?? undefined)
  deferredOwner.value = undefined
  exiting.value = null
  session.value = shallowReactive(s)
  restoreInsertions(data.insertions.map(item => ({ item: temporary(item), after: item.after })))
  restoreHeartMusic(current, { time, maxTime })
  return true
}
