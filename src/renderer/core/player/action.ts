import { watch } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { playProgress, savePlayProgress } from '@renderer/store/player/playProgress'
import { activateStandbyResource, releaseStandbyResource, getCurrentTime, isEmpty, setPause, setPlay, setResource, setStop, tracePlay, type PreloadMiss } from '@renderer/plugins/player'
import { attempts, clearRecoveryTimer, MAX_FAULT_REFRESHES, recovery, scheduleRecovery, isVirtualPlay, canPause, playInfo, playMusicInfo, tempPlayList, musicInfo as _musicInfo } from '@renderer/store/player/state'
import {
  getList,
  clearPlayedList,
  clearTempPlayeList,
  setPlayMusicInfo,
  setMusicInfo,
  setAllStatus,
  removeTempPlayList,
  setPlayListId,
} from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { withPlaybackSources, type PlaybackSource } from '../music/playbackSources'
import { getCurrentUrlProvider, type UrlExpiryListener } from '../music/urlCache'
import { getMusicUrl, getPicPath, getLyricInfo } from '../music/index'
import { acceptCandidate, adjacentQuery, heartNext, insertionAfter, jumpOrdinary, listItem, ordinaryCandidate, originalMusicId, queueView, queueRevision, recordOrdinary, resetQueue, syncQueuePosition } from './playQueue'
import { cachedTrack, ensureSequence, locateTrack, playlistRemoved, readCandidate, readTrack, sequence, specialList, type Located } from '@renderer/store/player/sequence'
import { isStalePlaylistError, queryPlaylist } from '@renderer/store/list/playlistQuery'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { requestMsg } from '@renderer/utils/message'
import { getRandom } from '@renderer/utils/index'
import { addListMusics, removeListMusics } from '@renderer/store/list/action'
import { loveList, tempListMeta } from '@renderer/store/list/state'
import { addDislikeInfo, hasDislike } from '@renderer/core/dislikeList'
import { session, exiting, preparing } from '@renderer/store/heartMode/state'
import { allowed, cancelPreparation, exitHeart, replenish } from './heartMode'
import { peekNext, consumeNext, failed, previous, type Selection, type Session, type Track } from './heartQueue'
import { beginListPlayback, beginTrackPlayback, captureListPlayback, cancelPendingListPlayback, listPlaybackRevision, pendingPlayback, pendingTempPages, retainListPlaybackOnRetry } from './listPlayback'
import type { PreparedClick } from './prepareClick'

const URL_TIMEOUT = 100000
let preparingUrl: PreparedClick | undefined
let gettingUrlId = ''
const createGettingUrlId = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem) => {
  const tInfo = 'progress' in musicInfo ? musicInfo.metadata.musicInfo.meta.toggleMusicInfo : musicInfo.meta.toggleMusicInfo
  return `${musicInfo.id}_${tInfo?.id ?? ''}`
}

/**
 * 检查音乐信息是否已更改
 */
const diffCurrentMusicInfo = (curMusicInfo: LX.Music.MusicInfo | LX.Download.ListItem): boolean => {
  return gettingUrlId != createGettingUrlId(curMusicInfo) || curMusicInfo.id != playMusicInfo.musicInfo?.id
}

const getMusicPlayUrl = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh: boolean, isCurrent: () => boolean, onExpiresAt: UrlExpiryListener) => {
  const toggleMusicInfo = ('progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo).meta.toggleMusicInfo
  if (toggleMusicInfo) {
    try {
      return await getMusicUrl({ onExpiresAt, musicInfo: toggleMusicInfo, isRefresh, allowToggleSource: false })
    } catch {
      // 指定来源不可用时，沿用原曲的换源规则。
      if (!isCurrent()) return null
      tracePlay?.('urlSourceToggle', attempts.current, 'direct')
    }
  }
  return getMusicUrl({
    musicInfo,
    isRefresh,
    onExpiresAt,
    onToggleSource(next) {
      if (isCurrent()) {
        // 查找备用源时只提示，选中具体歌曲才算一次换源。
        if (next) tracePlay?.('urlSourceToggle', attempts.current, 'direct')
        setAllStatus(window.i18n.t('toggle_source_try'))
      }
    },
  })
}

type PreloadConsumer = (music: LX.Player.PlayMusicInfo['musicInfo'], manual: boolean, onMiss?: (reason: PreloadMiss) => void) => { url: string } | { prepared: PreparedClick } | null
let consumeReadyPreload: PreloadConsumer | undefined
let cancelPreload: (() => void) | undefined
export const registerPreloadConsumer = (consume?: PreloadConsumer, cancel?: () => void) => {
  consumeReadyPreload = consume
  cancelPreload = cancel
}

// 仅同步提交已选曲目的过程允许保留预载，异步选曲期间仍按原规则失效。
export let selectingPreload = false
const selectTrack = <T>(usePreload: boolean, select: () => T): T => {
  selectingPreload = usePreload
  try {
    return select()
  } finally {
    selectingPreload = false
  }
}

export const setMusicUrl = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false, options?: { usePreload?: boolean | 'manual', prepared?: PreparedClick }) => {
  if (recovery.paused || (!isRefresh && !diffCurrentMusicInfo(musicInfo))) return
  clearRecoveryTimer()
  preparingUrl?.cancel()
  preparingUrl = options?.prepared
  const previous = attempts.current
  const attempt = ++attempts.current
  const trace = tracePlay?.('selectionDone', attempt, isRefresh ? 'refresh' : options?.usePreload ? 'standby' : 'direct')
  if (isRefresh) {
    retainListPlaybackOnRetry(previous)
    recovery.restorePlayTime ??= recovery.stalledAt ?? (isEmpty() ? playProgress.nowPlayTime : getCurrentTime())
    recovery.stalledAt = null
    if (!isEmpty()) setStop()
  }
  const pending = session.value?.pending
  if (pending && playMusicInfo.playSource === 'heart') pending.attempt = attempt
  gettingUrlId = createGettingUrlId(musicInfo)
  const isCurrent = () => attempt === attempts.current && !recovery.paused && !window.lx.isPlayedStop
  const isFetching = () => isCurrent() && !diffCurrentMusicInfo(musicInfo)
  const handleFailure = () => {
    gettingUrlId = ''
    window.app_event.error()
    window.app_event.playerError(undefined, attempt)
    if (trace && attempt === attempts.current) tracePlay('outcome', attempt, 'failed', trace)
  }
  setAllStatus(window.i18n.t('player__getting_url'))
  if (appSetting['player.autoSkipOnError']) scheduleRecovery(URL_TIMEOUT, handleFailure)
  let expiresAt: number | null = null
  const onExpiresAt: UrlExpiryListener = deadline => { expiresAt = deadline }
  const load = async() => {
    let click = options?.prepared
    if (options?.usePreload && !isRefresh) {
      const onMiss = trace && ((reason: PreloadMiss) => {
        if (isFetching()) tracePlay('preloadMiss', attempt, reason, trace)
      })
      try {
        const manual = options.usePreload === 'manual'
        const matched = consumeReadyPreload?.(musicInfo, manual, onMiss)
        if (matched && 'prepared' in matched) {
          if (trace) tracePlay('preloadActivate', attempt, 'fetching', trace)
          click = preparingUrl = matched.prepared
        } else if (matched && await activateStandbyResource(matched.url, attempt, isCurrent, manual, onMiss)) return null
        else if (trace) tracePlay('preloadState', attempt, 'none', trace)
      } catch {
        onMiss?.('media_failed')
        if (isFetching()) console.warn('Standby playback failed')
      }
      if (!isFetching()) return null
      releaseStandbyResource()
      setStop()
    }
    if (click) {
      try {
        const url = await click.consume(musicInfo, isFetching, next => {
          if (!isFetching()) return
          if (trace && next) tracePlay('urlSourceToggle', attempt, 'prepared', trace)
          setAllStatus(window.i18n.t('toggle_source_try'))
        }, onExpiresAt)
        if (!isFetching() || url) return url
      } finally {
        click.cancel()
        if (preparingUrl === click) preparingUrl = undefined
      }
    }
    if (trace) tracePlay('urlStart', attempt, isRefresh ? 'refresh' : 'direct', trace)
    return getMusicPlayUrl(musicInfo, isRefresh, isFetching, onExpiresAt)
  }
  void load().then((url) => {
    if (!isFetching()) return
    gettingUrlId = ''
    clearRecoveryTimer()
    if (!url) return
    if (trace) tracePlay('urlDone', attempt, 'success', trace)
    void setResource(url, attempt, isCurrent, expiresAt).then(status => {
      if (status === 'expired' && isCurrent()) handleFailure()
    }, () => {
      if (!isCurrent()) return
      if (trace) tracePlay('outcome', attempt, 'failed', trace)
      // 输出设备不可用时保留选择，避免从默认设备播放或触发音源跳过。
      setAllStatus(window.i18n.t('media_device__output_failed'))
      window.app_event.error()
    })
  }).catch((err: any) => {
    if (!isFetching()) return
    if (trace) tracePlay('urlDone', attempt, err.message === requestMsg.cancelRequest ? 'cancelled' : 'failed', trace)
    clearRecoveryTimer()
    gettingUrlId = ''
    // 暂停、换曲等过期请求已被 isFetching 排除。当前取址因切源被取消时沿用有限的刷新预算。
    if (err.message == requestMsg.cancelRequest) {
      handleFailure()
      if (isCurrent() && !appSetting['player.autoSkipOnError']) setAllStatus(window.i18n.t('heart_noSource'))
      return
    }
    if (err.message == requestMsg.tooManyRequests && recovery.refreshes < MAX_FAULT_REFRESHES) {
      const time = getRandom(2, 6)
      setAllStatus(window.i18n.t('player__getting_url_delay_retry', { time }))
      scheduleRecovery(time * 1000, handleFailure)
      return
    }
    handleFailure()
    if (isCurrent()) setAllStatus(err.message === 'source init failed' ? window.i18n.t('heart_noSource') : err.message)
  })
}

type ResumeProgress = Pick<LX.Player.SavedPlayInfo, 'time' | 'maxTime'>

// 同一首歌可以反复选中。刷新地址会改变播放尝试编号，但仍需接收本次选曲的歌词和封面。
let selectionRevision = 0

// 恢复时只装载歌曲、进度和媒体信息，是否开始取源由启动播放设置决定。
const handlePlay = (resume?: ResumeProgress, usePreload: boolean | 'manual' = false, prepared?: PreparedClick) => {
  window.lx.isPlayedStop &&= false

  recovery.paused = false
  attempts.current++
  gettingUrlId = ''
  const musicInfo = playMusicInfo.musicInfo

  if (!musicInfo) return
  const revision = ++selectionRevision
  const isCurrent = () => revision === selectionRevision && musicInfo.id === playMusicInfo.musicInfo?.id

  if (resume) window.app_event.setProgress(appSetting['player.isSavePlayTime'] ? resume.time : 0, resume.maxTime)
  else if (!usePreload) setStop()
  window.app_event.pause()

  if (appSetting['player.togglePlayMethod'] == 'random' && !isVirtualPlay(playMusicInfo)) recordOrdinary({ ...(playMusicInfo as LX.Player.PlayMusicInfo) })

  if (!resume) setMusicUrl(musicInfo, false, { usePreload, prepared })
  queueRevision.value++

  void getPicPath({ musicInfo, listId: playMusicInfo.listId, isCurrent }).then((url: string) => {
    if (!isCurrent() || url == _musicInfo.pic) return
    setMusicInfo({ pic: url })
    window.app_event.picUpdated()
  }).catch(_ => _)

  void getLyricInfo({ musicInfo, isCurrent }).then((lyricInfo) => {
    if (!isCurrent()) return
    setMusicInfo({
      lrc: lyricInfo.lyric,
      tlrc: lyricInfo.tlyric,
      lxlrc: lyricInfo.lxlyric,
      rlrc: lyricInfo.rlyric,
      rawlrc: lyricInfo.rawlrcInfo.lyric,
    })
    window.app_event.lyricUpdated()
  }).catch((err) => {
    if (!isCurrent()) return
    console.log(err)
    setAllStatus(window.i18n.t('lyric__load_error'))
  })
}

// 不同在线歌单共用 TEMP，按上次实际起播的来源隔离随机历史。
let playingTempId = ''
const selectListMusic = (listId: string, music: LX.Player.PlayMusicInfo['musicInfo'], resume?: ResumeProgress, sources?: PlaybackSource[], located?: Located, prepared?: PreparedClick) => {
  if (listId === LIST_IDS.DOWNLOAD && 'progress' in music && !music.isComplate) return
  if (!resume) exitHeart(true)
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  const tempId = listId === LIST_IDS.TEMP ? tempListMeta.id : ''
  const keepHistory = !appSetting['player.isAutoCleanPlayedList'] && prevListId === listId && playingTempId === tempId
  if (!keepHistory) clearPlayedList()
  playingTempId = tempId
  clearTempPlayeList()
  resetQueue(music, located, keepHistory)
  const current = sources && !('progress' in music) && music.source !== 'local' ? withPlaybackSources(music, sources) : music
  setPlayMusicInfo(listId, current)
  handlePlay(resume, false, prepared)
}

const listReadFailed = (error: unknown) => {
  console.error('读取播放列表失败', error)
  setAllStatus(window.i18n.t('list__load_failed'))
}

interface OnlineSelection {
  pending: ReturnType<typeof beginTrackPlayback>
  prepared?: PreparedClick
}

// 启动恢复沿用启动时的意图，只有主动点播才接管正在等待的选曲。
export const playStoredTrack = async(listId: string, target: string | number, options: {
  resume?: ResumeProgress
  sources?: PlaybackSource[]
  clamp?: boolean
  online?: OnlineSelection
} = {}) => {
  const { resume, sources, clamp, online } = options
  const pending = resume ? null : online?.pending ?? beginTrackPlayback()
  const valid = pending?.isCurrent ?? captureListPlayback()
  const trace = !resume && (online ? window.__lxPlayTrace : tracePlay?.('playStart', 0, 'playlist'))
  try {
    if (trace) tracePlay('locateStart', 0, undefined, trace)
    const located = await locateTrack(listId, target, valid, clamp)
    if (trace) tracePlay('locateDone', 0, located?.track && located.index >= 0 ? 'success' : 'failed', trace)
    if (!valid() || !located?.track || located.index < 0) {
      if (trace) tracePlay('outcome', 0, valid() ? 'failed' : 'cancelled', trace)
      return false
    }
    selectListMusic(listId, located.track, resume, sources, located, online?.prepared)
    return true
  } catch (error) {
    if (trace) tracePlay('outcome', 0, valid() ? 'failed' : 'cancelled', trace)
    if (valid() && (!resume || !playlistRemoved(error))) listReadFailed(error)
    return false
  } finally {
    pending?.finish()
  }
}

export const playListById = async(listId: string, id: string, sources?: PlaybackSource[], online?: OnlineSelection) => {
  if (!specialList(listId)) return playStoredTrack(listId, id, { sources, online })
  const music = getList(listId).find(m => m.id === id || (listId === LIST_IDS.TEMP && 'progress' in m && m.metadata.musicInfo.id === id))
  if (music) {
    beginListPlayback()
    selectListMusic(listId, music, undefined, sources)
  }
}

export const playList = (listId: string, index: number, resume?: ResumeProgress, sources?: PlaybackSource[]): undefined | Promise<boolean> => {
  const music = getList(listId)[index]
  if (music) {
    if (!resume && listId !== LIST_IDS.TEMP) beginListPlayback()
    selectListMusic(listId, music, resume, sources)
  } else if (!specialList(listId)) return playStoredTrack(listId, index, { resume, sources })
}

export const restoreHeartMusic = (item: LX.Player.PlayMusicInfo, progress: ResumeProgress) => {
  setPlayMusicInfo(item.listId, item.musicInfo, item.isTempPlay, item.playSource)
  handlePlay(progress)
}

const handleToggleStop = () => {
  stop()
  clearPlayedList()
  setPlayMusicInfo(null, null)
  resetQueue(null)
}

export const clearPlayQueue = () => {
  if (session.value) return
  clearTempPlayeList()
  handleToggleStop()
  savePlayProgress(null)
}

const candidateIsValid = (music: LX.Player.PlayMusicInfo['musicInfo']) =>
  'progress' in music ? music.isComplate : !dislikeInfo.rules || !hasDislike(music)

// 插播入队和解析源重新加载不一定推进队列版本，需单独复核。
const captureSelection = () => {
  const current = captureListPlayback()
  const version = queueRevision.value
  const attempt = attempts.current
  const anchor = originalMusicId()
  const listId = playInfo.playerListId
  const mode = appSetting['player.togglePlayMethod']
  const rules = dislikeInfo.rules
  const provider = getCurrentUrlProvider()
  const first = tempPlayList[0]
  const count = tempPlayList.length
  return () => current() && version === queueRevision.value && attempt === attempts.current &&
    anchor === originalMusicId() && listId === playInfo.playerListId && mode === appSetting['player.togglePlayMethod'] &&
    rules === dislikeInfo.rules && provider === getCurrentUrlProvider() && first === tempPlayList[0] && count === tempPlayList.length
}

interface Adjacent {
  source: typeof sequence.value
  result: ReturnType<typeof ordinaryCandidate>
  anchor?: LX.Playlist.PlaybackAnchor
  music?: LX.Player.PlayMusicInfo['musicInfo']
}

// 只查询和缓存，不接管媒体、不改变锚点。完整顺序仍负责插播、随机轮次及队列编辑。
const findAdjacent = async(next: boolean, automatic: boolean, valid: () => boolean, verify = false): Promise<Adjacent | undefined> => {
  const request = adjacentQuery(next, automatic)
  if (request) {
    const source = sequence.value
    const candidate = await readCandidate(request, queueRevision.value, valid, verify)
    if (!candidate || !valid() || source !== sequence.value || source.loading) return
    if (candidate.status === 'found') return { source, result: { id: candidate.track.id }, music: candidate.track, anchor: candidate.anchor }
    return { source, result: candidate.status === 'all_blocked' ? { stop: true } : { id: undefined, end: true } }
  }
  const loading = ensureSequence()
  if (loading) await loading
  const source = sequence.value
  if (!valid() || !source.ready) return
  const result = ordinaryCandidate(next, automatic)
  // 判定到尾或停播前也要核对版本，变更通知可能晚于追加歌曲。已删除的锚点无法再按 ID 读取。
  const checkVersion = verify && !source.local
  const id = result.id ?? (checkVersion && !result.item ? originalMusicId() : null)
  if (!id || (!result.id && !source.positions.has(id))) {
    if (checkVersion && !result.item && source.listId && source.revision) {
      await queryPlaylist({ type: 'summary', listId: source.listId, revision: source.revision }, true)
    }
    return { source, result }
  }
  const music = checkVersion ? await readTrack(id, true) : cachedTrack(id) ?? await readTrack(id)
  if (!valid() || source !== sequence.value || ordinaryCandidate(next, automatic).id !== result.id) return
  if (!music) throw new Error('PLAYLIST_STALE')
  return { source, result, music: result.id ? music : undefined }
}

export const getNextPlayMusicInfo = async(): Promise<LX.Player.PlayMusicInfo | null> => {
  tracePlay?.('preloadStart')
  const valid = captureSelection()
  await Promise.resolve()
  if (!valid()) return null
  if (session.value) return heartNext()
  if (tempPlayList[0] && !insertionAfter(tempPlayList[0])) return tempPlayList[0]
  try {
    const adjacent = await findAdjacent(true, true, valid)
    if (!valid() || !adjacent || adjacent.source !== sequence.value || session.value) return null
    const { result, music } = adjacent
    if (result.stop) cancelPreload?.()
    return result.item ?? (music && candidateIsValid(music) ? listItem(music) : null)
  } catch (error) {
    if (valid() && isStalePlaylistError(error)) syncQueuePosition()
    else if (valid()) console.warn('预览下一首失败', error)
    return null
  }
}

export const playHeart = (selection: Selection, refilled = false, usePreload = false) => {
  const s = session.value
  if (!s) return
  s.pending = { ...selection, attempt: -1 }
  setPlayMusicInfo(null, selection.track.musicInfo, false, 'heart')
  handlePlay(undefined, usePreload)
  if (!refilled && !selection.isSeed && !selection.track.replay && selection.historyIndex == null) void replenish()
}

export const jumpHeart = (track: Track) => {
  if (!session.value) return
  cancelPreparation()
  const selection = consumeNext(session.value, allowed, track)
  if (selection) playHeart(selection)
}

export const jumpQueue = async(key: string) => {
  const view = queueView()
  const { items, currentIndex } = view
  const index = view.indexOf(key)
  if (index < 0) return
  if (index === currentIndex) {
    beginListPlayback()
    play()
    return
  }
  const row = items.get(key)
  if (row?.track) {
    beginListPlayback()
    jumpHeart(row.track)
    return
  }
  if (row?.item.isTempPlay) {
    beginListPlayback()
    cancelPreparation()
    const remaining = view.keys.slice(index + 1).flatMap(k => {
      const item = items.get(k)?.item
      return item?.isTempPlay ? [item] : []
    })
    tempPlayList.splice(0, tempPlayList.length, ...remaining)
    if (session.value) session.value.pending = null
    setPlayMusicInfo(row.item.listId, row.item.musicInfo, true)
    handlePlay()
    return
  }
  const pending = beginTrackPlayback()
  const version = queueRevision.value
  const id = key.slice(5)
  try {
    const music = sequence.value.local ? cachedTrack(id) : await readTrack(id, true)
    if (!pending.isCurrent() || version !== queueRevision.value || !music || !candidateIsValid(music)) return
    cancelPreparation()
    exiting.value = null
    jumpOrdinary(music)
    setPlayMusicInfo(playInfo.playerListId, music)
    handlePlay()
  } catch (error) {
    if (pending.isCurrent() && version === queueRevision.value) {
      if (isStalePlaylistError(error)) syncQueuePosition()
      else listReadFailed(error)
    }
  } finally {
    pending.finish()
  }
}

const waitForHeartChange = async(s?: Session) => new Promise<void>(resolve => {
  const unwatch = watch([() => !!s?.loading, preparing], () => {
    unwatch()
    resolve()
  })
})

let changeId = 0
let manualSelection: (() => boolean) | undefined
const toggleTrack = async(next: boolean, automatic: boolean, usePreload = false): Promise<void> => {
  if (automatic && manualSelection?.()) return
  const manual = automatic ? undefined : beginListPlayback()
  if (manual) manualSelection = manual
  try {
    await selectAdjacent(next, automatic, usePreload, manual)
  } finally {
    if (manualSelection === manual) manualSelection = undefined
  }
}

const selectAdjacent = async(next: boolean, automatic: boolean, usePreload: boolean, manual?: () => boolean): Promise<void> => {
  const change = ++changeId
  const attempt = attempts.current
  // 自动切歌可能先于点播开始，此时等待推荐结束后播放编号还没变。
  const revision = listPlaybackRevision
  const superseded = () => change !== changeId || attempt !== attempts.current || (manual ? !manual() : revision !== listPlaybackRevision)
  const pendingList = () => automatic && pendingPlayback?.isCurrent() ? pendingPlayback : null
  // 原曲自然结束或出错时，等正在扫码或选种的操作结束。手动切歌仍可立即取消准备。
  if (automatic) {
    while (preparing.value || pendingList()) {
      await (pendingList()?.done ?? waitForHeartChange())
      if (superseded() || window.lx.isPlayedStop) return
    }
  }
  cancelPreparation()
  const insert = (item: LX.Player.PlayMusicInfo) => {
    selectTrack(usePreload, () => {
      removeTempPlayList(tempPlayList.indexOf(item))
      if (session.value) session.value.pending = null
      setPlayMusicInfo(item.listId, item.musicInfo, true)
      handlePlay(undefined, usePreload)
    })
  }
  const s = session.value
  if (s) {
    const insertion = next && tempPlayList.length ? heartNext() : null
    if (insertion?.isTempPlay) {
      insert(insertion)
      return
    }
    if (!next) {
      const selection = previous(s, playMusicInfo.isTempPlay, allowed)
      if (selection) playHeart(selection)
      return
    }
    // 不喜欢规则可能在入队后发生变化。有效候选耗尽时先补充，消费后不立即再开一轮。
    const empty = !peekNext(s, allowed)
    if (empty) {
      if (!s.loading) void replenish()
      // 换批、退出、重新选种都会取消原补充。等最新准备结束，再决定这次切歌的去向。
      const request = s.request
      while (s.loading || preparing.value || pendingList()) {
        await (pendingList()?.done ?? waitForHeartChange(s))
        if (superseded() || window.lx.isPlayedStop) return
        if (preparing.value || pendingList()) continue
        if (session.value !== s) {
          if (exiting.value === s.original || session.value?.original === s.original) return toggleTrack(true, automatic, usePreload)
          return
        }
        if (tempPlayList.length) return toggleTrack(true, automatic, usePreload)
      }
      // 选种失败或取消，原会话仍有效，刚才被取消的补充需要重启一次。
      if (s.request !== request && s.status === 'active' && !peekNext(s, allowed)) return toggleTrack(true, automatic, usePreload)
    }
    const selected = selectTrack(usePreload, () => {
      const selection = consumeNext(s, allowed)
      if (selection) playHeart(selection, empty, usePreload)
      return selection
    })
    if (selected) return
    exitHeart()
  }
  const original = exiting.value
  const handoff = next && !automatic ? 'manual' : usePreload
  // 同一事件中可能紧接着点播、编辑队列或切换模式。提交前读取最新顺序。
  await Promise.resolve()
  let refreshed = false
  const cancelled = () => superseded() || original !== exiting.value || session.value || preparing.value || (automatic && window.lx.isPlayedStop)
  while (!cancelled()) {
    const pending = pendingList()
    if (pending) {
      await pending.done
      continue
    }
    if (next && tempPlayList[0] && !insertionAfter(tempPlayList[0])) {
      insert(tempPlayList[0])
      return
    }
    const current = captureSelection()
    const valid = () => current() && !cancelled() && !pendingList()
    try {
      const adjacent = await findAdjacent(next, automatic, valid, true)
      if (!valid() || !adjacent || adjacent.source !== sequence.value) continue
      const { result, music } = adjacent
      if (result.item) {
        insert(result.item)
        return
      }
      // 首页耗尽后再等补页，避免插播结束时提前停播或回绕。
      const mode = appSetting['player.togglePlayMethod']
      const autoAdvance = automatic && next && mode !== 'none' && mode !== 'singleLoop'
      if (autoAdvance && playInfo.playerListId === LIST_IDS.TEMP && (result.end ?? result.stop) && pendingTempPages) {
        await pendingTempPages.promise
        continue
      }
      if (!music) {
        exiting.value = null
        if (original || result.stop) handleToggleStop()
        return
      }
      if (!candidateIsValid(music)) {
        if (refreshed) return
        refreshed = true
        syncQueuePosition()
        continue
      }
      exiting.value = null
      selectTrack(!!handoff, () => {
        acceptCandidate(result, music, adjacent.anchor)
        setPlayMusicInfo(playInfo.playerListId, music)
        handlePlay(undefined, handoff)
      })
      return
    } catch (error) {
      if (!valid()) continue
      if (!refreshed && isStalePlaylistError(error)) {
        refreshed = true
        syncQueuePosition()
        continue
      }
      listReadFailed(error)
      return
    }
  }
}

export const playNext = async(isAutoToggle = false, options: { errorAttempt?: number, naturalEnd?: boolean } = {}): Promise<void> => {
  const attempt = options.errorAttempt
  if (!isAutoToggle || options.naturalEnd) tracePlay?.('playStart', 0, isAutoToggle ? 'natural' : 'manual')
  if (attempt != null) {
    // 错误计数也要等点播结果。自然结束由 toggleTrack 统一等待最新请求。
    const pending = pendingPlayback
    if (isAutoToggle && pending?.isCurrent()) {
      await pending.done
      if (!pending.isCurrent()) return
    }
    if (attempts.current !== attempt || recovery.paused || window.lx.isPlayedStop || !appSetting['player.autoSkipOnError']) return
    if (session.value && !failed(session.value, attempt)) {
      if (session.value.failures >= 3) {
        attempts.current++
        gettingUrlId = ''
        setStop()
        clearRecoveryTimer()
        setAllStatus(window.i18n.t('heart_source'))
        window.app_event.error()
      }
      return
    }
  }
  await toggleTrack(true, isAutoToggle, isAutoToggle && options.naturalEnd === true && attempt == null)
}

export const playPrev = async(isAutoToggle = false) => toggleTrack(false, isAutoToggle)

/**
 * 恢复播放
 */
export const play = () => {
  window.lx.isPlayedStop &&= false
  if (playMusicInfo.musicInfo == null) return
  recovery.paused = false
  if (isEmpty()) {
    if (createGettingUrlId(playMusicInfo.musicInfo) != gettingUrlId) {
      recovery.refreshes = 0
      setMusicUrl(playMusicInfo.musicInfo)
    }
    return
  }
  setPlay()
}

const cancelRecovery = () => {
  tracePlay?.('outcome', attempts.current, 'cancelled')
  preparingUrl?.cancel()
  preparingUrl = undefined
  recovery.paused = true
  recovery.buffering = false
  recovery.stalledAt = null
  recovery.refreshes = 0
  gettingUrlId = ''
  changeId++
  clearRecoveryTimer()
  setAllStatus('')
}

/**
 * 暂停播放
 */
export const pause = () => {
  const wasBuffering = recovery.buffering
  cancelPendingListPlayback()
  cancelRecovery()
  setPause()
  // 取源期间可能已卸载媒体元素，不会再收到原生 pause 事件。
  if (wasBuffering && isEmpty()) window.app_event.pause()
}

/**
 * 停止播放
 */
export const stop = () => {
  cancelPendingListPlayback()
  exitHeart(true)
  const attempt = ++attempts.current
  cancelRecovery()
  recovery.restorePlayTime = null
  setStop()
  setTimeout(() => {
    if (attempt === attempts.current) window.app_event.stop()
  })
}

/**
 * 播放、暂停播放切换
 */
export const togglePlay = () => {
  window.lx.isPlayedStop &&= false
  if (canPause.value) {
    pause()
  } else {
    play()
  }
}

/**
 * 收藏当前播放的歌曲
 */
export const collectMusic = () => {
  if (!playMusicInfo.musicInfo) return
  void addListMusics(loveList.id, ['progress' in playMusicInfo.musicInfo ? playMusicInfo.musicInfo.metadata.musicInfo : playMusicInfo.musicInfo])
}

/**
 * 取消收藏当前播放的歌曲
 */
export const uncollectMusic = () => {
  if (!playMusicInfo.musicInfo) return
  void removeListMusics({ listId: loveList.id, ids: ['progress' in playMusicInfo.musicInfo ? playMusicInfo.musicInfo.metadata.musicInfo.id : playMusicInfo.musicInfo.id] })
}

/**
 * 不喜欢当前播放的歌曲
 */
export const dislikeMusic = async() => {
  const music = playMusicInfo.musicInfo
  if (!music) return
  const current = captureListPlayback()
  const attempt = attempts.current
  const minfo = 'progress' in music ? music.metadata.musicInfo : music
  await addDislikeInfo([{ name: minfo.name, singer: minfo.singer }])
  if (!current() || attempt !== attempts.current || music !== playMusicInfo.musicInfo) return
  await playNext(true)
}
