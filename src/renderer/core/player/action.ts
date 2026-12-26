import { watch } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { playProgress, savePlayProgress } from '@renderer/store/player/playProgress'
import { activateStandbyResource, releaseStandbyResource, getCurrentTime, isEmpty, setPause, setPlay, setResource, setStop } from '@renderer/plugins/player'
import { attempts, clearRecoveryTimer, MAX_FAULT_REFRESHES, recovery, scheduleRecovery, isVirtualPlay, canPause, playInfo, playMusicInfo, tempPlayList, musicInfo as _musicInfo } from '@renderer/store/player/state'
import {
  getList,
  clearPlayedList,
  clearTempPlayeList,
  setPlayMusicInfo,
  addPlayedList,
  setMusicInfo,
  setAllStatus,
  removeTempPlayList,
  setPlayListId,
} from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { withPlaybackSources, type PlaybackSource } from '../music/playbackSources'
import { getMusicUrl, getPicPath, getLyricInfo } from '../music/index'
import { acceptCandidate, jumpOrdinary, ordinaryCandidate, queuePlan, queueRevision, resetQueue } from './playQueue'
import { requestMsg } from '@renderer/utils/message'
import { getRandom } from '@renderer/utils/index'
import { addListMusics, removeListMusics } from '@renderer/store/list/action'
import { loveList, tempListMeta } from '@renderer/store/list/state'
import { addDislikeInfo } from '@renderer/core/dislikeList'
import { session, exiting, preparing } from '@renderer/store/heartMode/state'
import { allowed, cancelPreparation, exitHeart, replenish } from './heartMode'
import { peekNext, consumeNext, failed, previous, type Selection, type Session, type Track } from './heartQueue'
import { cancelPendingListPlayback, listPlaybackRevision, pendingPlayback, pendingTempPages, retainListPlaybackOnRetry } from './listPlayback'

const URL_TIMEOUT = 100000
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

const getMusicPlayUrl = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh: boolean, isCurrent: () => boolean) => {
  const toggleMusicInfo = ('progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo).meta.toggleMusicInfo
  if (toggleMusicInfo) {
    try {
      return await getMusicUrl({ musicInfo: toggleMusicInfo, isRefresh, allowToggleSource: false })
    } catch {
      // 指定来源不可用时，沿用原曲的换源规则。
      if (!isCurrent()) return null
    }
  }
  return getMusicUrl({
    musicInfo,
    isRefresh,
    onToggleSource() {
      if (isCurrent()) setAllStatus(window.i18n.t('toggle_source_try'))
    },
  })
}

type PreloadConsumer = (music: LX.Player.PlayMusicInfo['musicInfo']) => { url: string } | null
let consumeReadyPreload: PreloadConsumer | undefined
export const registerPreloadConsumer = (consume?: PreloadConsumer) => { consumeReadyPreload = consume }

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

export const setMusicUrl = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false, options?: { usePreload?: boolean }) => {
  if (recovery.paused || (!isRefresh && !diffCurrentMusicInfo(musicInfo))) return
  clearRecoveryTimer()
  const previous = attempts.current
  const attempt = ++attempts.current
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
  }
  setAllStatus(window.i18n.t('player__getting_url'))
  if (appSetting['player.autoSkipOnError']) scheduleRecovery(URL_TIMEOUT, handleFailure)
  const load = async() => {
    if (options?.usePreload && !isRefresh) {
      try {
        const matched = consumeReadyPreload?.(musicInfo)
        if (matched && await activateStandbyResource(matched.url, attempt, isCurrent)) return null
      } catch (err) {
        if (isFetching()) console.warn('Standby playback failed', err)
      }
      if (!isFetching()) return null
      releaseStandbyResource()
      setStop()
    }
    return getMusicPlayUrl(musicInfo, isRefresh, isFetching)
  }
  void load().then((url) => {
    if (!isFetching()) return
    gettingUrlId = ''
    clearRecoveryTimer()
    if (!url) return
    void setResource(url, attempt, isCurrent).catch(() => {
      if (!isCurrent()) return
      // 输出设备不可用时保留选择，避免从默认设备播放或触发音源跳过。
      setAllStatus(window.i18n.t('media_device__output_failed'))
      window.app_event.error()
    })
  }).catch((err: any) => {
    if (!isFetching()) return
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
const handlePlay = (resume?: ResumeProgress, usePreload = false) => {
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

  if (appSetting['player.togglePlayMethod'] == 'random' && !isVirtualPlay(playMusicInfo)) addPlayedList({ ...(playMusicInfo as LX.Player.PlayMusicInfo) })

  if (!resume) setMusicUrl(musicInfo, false, { usePreload })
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

/**
 * 播放列表内歌曲
 * @param listId 列表id
 * @param id 歌曲id
 */
export const playListById = (listId: string, id: string) => {
  const index = getList(listId).findIndex(m => m.id === id)
  if (index >= 0) playList(listId, index)
}

// 不同在线歌单共用 TEMP，按上次实际起播的来源隔离随机历史。
let playingTempId = ''
export const playList = (listId: string, index: number, resume?: ResumeProgress, sources?: PlaybackSource[]) => {
  const music = getList(listId)[index]
  if (!music) return
  if (!resume) exitHeart(true)
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  const tempId = listId === LIST_IDS.TEMP ? tempListMeta.id : ''
  if (appSetting['player.isAutoCleanPlayedList'] || prevListId !== listId || playingTempId !== tempId) clearPlayedList()
  playingTempId = tempId
  clearTempPlayeList()
  resetQueue(music)
  const current = sources && !('progress' in music) && music.source !== 'local' ? withPlaybackSources(music, sources) : music
  setPlayMusicInfo(listId, current)
  handlePlay(resume)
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

export const getNextPlayMusicInfo = async(): Promise<LX.Player.PlayMusicInfo | null> => {
  const version = queueRevision.value
  await Promise.resolve()
  return version === queueRevision.value ? queuePlan().next : null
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

export const jumpQueue = (key: string) => {
  const { rows } = queuePlan()
  const index = rows.findIndex(r => r.key === key)
  if (index < 0) return
  const row = rows[index]
  if (row.current) {
    play()
    return
  }
  if (row.track) {
    jumpHeart(row.track)
    return
  }
  cancelPreparation()
  const { item } = row
  if (item.isTempPlay) {
    // 拖动后再插播，加入顺序可能与面板顺序不同。只跳过目标之前的插播。
    const remaining = rows.slice(index + 1).filter(r => r.item.isTempPlay).map(r => r.item)
    tempPlayList.splice(0, tempPlayList.length, ...remaining)
    if (session.value) session.value.pending = null
  } else {
    exiting.value = null
    jumpOrdinary(item.musicInfo)
  }
  setPlayMusicInfo(item.listId, item.musicInfo, item.isTempPlay)
  handlePlay()
}

const waitForHeartChange = async(s?: Session) => new Promise<void>(resolve => {
  const unwatch = watch([() => !!s?.loading, preparing], () => {
    unwatch()
    resolve()
  })
})

let changeId = 0
const toggleTrack = async(next: boolean, automatic: boolean, usePreload = false) => {
  const change = ++changeId
  const attempt = attempts.current
  // 自动切歌可能先于点播开始，此时等待推荐结束后播放编号还没变。
  const revision = listPlaybackRevision
  const superseded = () => change !== changeId || attempt !== attempts.current || (automatic && revision !== listPlaybackRevision)
  const pendingList = () => automatic && pendingPlayback?.isCurrent() ? pendingPlayback : null
  // 原曲自然结束或出错时，等正在扫码或选种的操作结束。手动切歌仍可立即取消准备。
  if (automatic) {
    while (preparing.value || pendingList()) {
      await (pendingList()?.done ?? waitForHeartChange())
      if (superseded() || window.lx.isPlayedStop) return
    }
  }
  cancelPreparation()
  const insertion = next && tempPlayList.length ? queuePlan().next : null
  if (insertion?.isTempPlay) {
    const item = insertion
    selectTrack(usePreload, () => {
      removeTempPlayList(tempPlayList.indexOf(item))
      if (session.value) session.value.pending = null
      setPlayMusicInfo(item.listId, item.musicInfo, true)
      handlePlay(undefined, usePreload)
    })
    return
  }
  const s = session.value
  if (s) {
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
  // 同一事件中可能紧接着点播、编辑队列或切换模式。提交前读取最新顺序。
  await Promise.resolve()
  let result
  while (true) {
    if (superseded() || original !== exiting.value || session.value || preparing.value || (automatic && window.lx.isPlayedStop)) return
    const pending = pendingList()
    if (pending) {
      await pending.done
      continue
    }
    result = ordinaryCandidate(next, automatic)
    // 首页耗尽后再等补页，避免插播结束时提前停播或回绕。等待期间仍可暂停、换歌或重新点播。
    const mode = appSetting['player.togglePlayMethod']
    const autoAdvance = automatic && next && mode !== 'none' && mode !== 'singleLoop'
    const atPageEnd = playInfo.playerListId === LIST_IDS.TEMP && !result.plan.pending.length
    if (!autoAdvance || !atPageEnd || !pendingTempPages) break
    await pendingTempPages.promise
  }
  if (result.item?.isTempPlay) return toggleTrack(next, automatic, usePreload)
  exiting.value = null
  if (!result.item) {
    if (original || result.stop) handleToggleStop()
    return
  }
  const { item } = result
  selectTrack(usePreload, () => {
    acceptCandidate(result, item.musicInfo)
    setPlayListId(item.listId)
    setPlayMusicInfo(item.listId, item.musicInfo, item.isTempPlay)
    handlePlay(undefined, usePreload)
  })
}

export const playNext = async(isAutoToggle = false, options: { errorAttempt?: number, naturalEnd?: boolean } = {}): Promise<void> => {
  const attempt = options.errorAttempt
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
  if (!playMusicInfo.musicInfo) return
  const minfo = 'progress' in playMusicInfo.musicInfo ? playMusicInfo.musicInfo.metadata.musicInfo : playMusicInfo.musicInfo
  await addDislikeInfo([{ name: minfo.name, singer: minfo.singer }])
  await playNext(true)
}
