import { watch } from '@common/utils/vueTools'
import { isEmpty, setPause, setPlay, setResource, setStop } from '@renderer/plugins/player'
import { attempts, isVirtualPlay, isPlay, playInfo, playMusicInfo, tempPlayList, musicInfo as _musicInfo } from '@renderer/store/player/state'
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
import { getMusicUrl, getPicPath, getLyricInfo } from '../music/index'
import { acceptCandidate, jumpOrdinary, ordinaryCandidate, queuePlan, queueRevision, resetQueue } from './playQueue'
import { requestMsg } from '@renderer/utils/message'
import { getRandom } from '@renderer/utils/index'
import { addListMusics, removeListMusics } from '@renderer/store/list/action'
import { loveList } from '@renderer/store/list/state'
import { addDislikeInfo } from '@renderer/core/dislikeList'
import { session, exiting, preparing } from '@renderer/store/heartMode/state'
import { allowed, cancelPreparation, exitHeart, replenish } from './heartMode'
import { peekNext, consumeNext, failed, previous, type Selection, type Track } from './heartQueue'

let gettingUrlId = ''
const createGettingUrlId = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem) => {
  const tInfo = 'progress' in musicInfo ? musicInfo.metadata.musicInfo.meta.toggleMusicInfo : musicInfo.meta.toggleMusicInfo
  return `${musicInfo.id}_${tInfo?.id ?? ''}`
}
const createDelayNextTimeout = (delay: number) => {
  let timeout: NodeJS.Timeout | null
  const clearDelayNextTimeout = () => {
    // console.log(this.timeout)
    if (timeout) {
      clearTimeout(timeout)
      timeout = null
    }
  }

  const addDelayNextTimeout = () => {
    clearDelayNextTimeout()
    const attempt = attempts.current
    timeout = setTimeout(() => {
      timeout = null
      if (window.lx.isPlayedStop) return
      console.warn('delay next timeout timeout', delay)
      void playNext(true, { errorAttempt: attempt })
    }, delay)
  }

  return {
    clearDelayNextTimeout,
    addDelayNextTimeout,
  }
}
const { addDelayNextTimeout, clearDelayNextTimeout } = createDelayNextTimeout(5000)
const { addDelayNextTimeout: addLoadTimeout, clearDelayNextTimeout: clearLoadTimeout } = createDelayNextTimeout(100000)

/**
 * 检查音乐信息是否已更改
 */
const diffCurrentMusicInfo = (curMusicInfo: LX.Music.MusicInfo | LX.Download.ListItem): boolean => {
  // return curMusicInfo !== playMusicInfo.musicInfo || isPlay.value
  return gettingUrlId != createGettingUrlId(curMusicInfo) || curMusicInfo.id != playMusicInfo.musicInfo?.id || isPlay.value
}

let cancelDelayRetry: (() => void) | null = null
const delayRetry = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false): Promise<string | null> => {
  const attempt = attempts.current
  return new Promise<string | null>((resolve, reject) => {
    const time = getRandom(2, 6)
    setAllStatus(window.i18n.t('player__getting_url_delay_retry', { time }))
    const tiemout = setTimeout(() => {
      if (attempt !== attempts.current || window.lx.isPlayedStop) { resolve(null); return }
      cancelDelayRetry = null
      getMusicPlayUrl(musicInfo, isRefresh, true).then(resolve, reject)
    }, time * 1000)
    cancelDelayRetry = () => {
      clearTimeout(tiemout)
      cancelDelayRetry = null
      resolve(null)
    }
  })
}
const getMusicPlayUrl = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false, isRetryed = false): Promise<string | null> => {
  const attempt = attempts.current
  setAllStatus(window.i18n.t('player__getting_url'))
  if (appSetting['player.autoSkipOnError']) addLoadTimeout()

  // const type = getPlayType(appSetting['player.highQuality'], musicInfo)
  let toggleMusicInfo = ('progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo).meta.toggleMusicInfo

  return (toggleMusicInfo ? getMusicUrl({
    musicInfo: toggleMusicInfo,
    isRefresh,
    allowToggleSource: false,
  }) : Promise.reject(new Error('not found'))).catch(async() => {
    if (attempt !== attempts.current) return null
    return getMusicUrl({
      musicInfo,
      isRefresh,
      onToggleSource(mInfo) {
        if (attempt !== attempts.current || diffCurrentMusicInfo(musicInfo)) return
        setAllStatus(window.i18n.t('toggle_source_try'))
      },
    })
  }).then(url => {
    if (window.lx.isPlayedStop || attempt !== attempts.current || diffCurrentMusicInfo(musicInfo)) return null

    return url
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch(err => {
    // console.log('err', err.message)
    if (window.lx.isPlayedStop ||
      attempt !== attempts.current || diffCurrentMusicInfo(musicInfo) ||
      err.message == requestMsg.cancelRequest) return null

    if (err.message == requestMsg.tooManyRequests) return delayRetry(musicInfo, isRefresh)

    if (!isRetryed) return getMusicPlayUrl(musicInfo, isRefresh, true)

    throw err
  })
}

export const setMusicUrl = (musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh?: boolean) => {
  // if (appSetting['player.autoSkipOnError']) addLoadTimeout()
  if (!isRefresh && !diffCurrentMusicInfo(musicInfo)) return
  const attempt = ++attempts.current
  if (isRefresh && !isEmpty()) setStop()
  const pending = session.value?.pending
  if (pending && playMusicInfo.playSource === 'heart') pending.attempt = attempt
  clearDelayNextTimeout()
  if (cancelDelayRetry) cancelDelayRetry()
  gettingUrlId = createGettingUrlId(musicInfo)
  void getMusicPlayUrl(musicInfo, isRefresh).then((url) => {
    const isCurrent = () => attempt === attempts.current && !window.lx.isPlayedStop
    if (!url || !isCurrent()) return
    void setResource(url, attempt, isCurrent).catch(() => {
      if (!isCurrent()) return
      // 输出设备不可用时保留选择，避免从默认设备播放或触发音源跳过。
      setAllStatus(window.i18n.t('media_device__output_failed'))
      window.app_event.error()
    })
  }).catch((err: any) => {
    if (attempt !== attempts.current || window.lx.isPlayedStop) return
    setAllStatus(session.value && err.message === 'source init failed' ? window.i18n.t('heart_noSource') : err.message)
    window.app_event.error()
    if (appSetting['player.autoSkipOnError']) addDelayNextTimeout()
  }).finally(() => {
    if (attempt === attempts.current) {
      gettingUrlId = ''
      clearLoadTimeout()
    }
  })
}

// 恢复上次播放的状态
const handleRestorePlay = async(restorePlayInfo: LX.Player.SavedPlayInfo) => {
  const musicInfo = playMusicInfo.musicInfo
  if (!musicInfo) return

  setImmediate(() => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    window.app_event.setProgress(appSetting['player.isSavePlayTime'] ? restorePlayInfo.time : 0, restorePlayInfo.maxTime)
    window.app_event.pause()
  })


  void getPicPath({ musicInfo, listId: playMusicInfo.listId }).then((url: string) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id || url == _musicInfo.pic) return
    setMusicInfo({ pic: url })
    window.app_event.picUpdated()
  }).catch(_ => _)

  void getLyricInfo({ musicInfo }).then((lyricInfo) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setMusicInfo({
      lrc: lyricInfo.lyric,
      tlrc: lyricInfo.tlyric,
      lxlrc: lyricInfo.lxlyric,
      rlrc: lyricInfo.rlyric,
      rawlrc: lyricInfo.rawlrcInfo.lyric,
    })
    window.app_event.lyricUpdated()
  }).catch((err) => {
    console.log(err)
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setAllStatus(window.i18n.t('lyric__load_error'))
  })

  if (appSetting['player.togglePlayMethod'] == 'random' && !isVirtualPlay(playMusicInfo)) addPlayedList({ ...playMusicInfo as LX.Player.PlayMusicInfo })
}


// 处理音乐播放
const handlePlay = () => {
  window.lx.isPlayedStop &&= false

  queueRevision.value++
  attempts.current++
  gettingUrlId = ''
  if (window.lx.restorePlayInfo) {
    void handleRestorePlay(window.lx.restorePlayInfo)
    window.lx.restorePlayInfo = null
    return
  }
  const musicInfo = playMusicInfo.musicInfo

  if (!musicInfo) return

  setStop()
  window.app_event.pause()

  clearDelayNextTimeout()
  clearLoadTimeout()


  if (appSetting['player.togglePlayMethod'] == 'random' && !isVirtualPlay(playMusicInfo)) addPlayedList({ ...(playMusicInfo as LX.Player.PlayMusicInfo) })

  setMusicUrl(musicInfo)

  void getPicPath({ musicInfo, listId: playMusicInfo.listId }).then((url: string) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id || url == _musicInfo.pic) return
    setMusicInfo({ pic: url })
    window.app_event.picUpdated()
  }).catch(_ => _)

  void getLyricInfo({ musicInfo }).then((lyricInfo) => {
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
    setMusicInfo({
      lrc: lyricInfo.lyric,
      tlrc: lyricInfo.tlyric,
      lxlrc: lyricInfo.lxlyric,
      rlrc: lyricInfo.rlyric,
      rawlrc: lyricInfo.rawlrcInfo.lyric,
    })
    window.app_event.lyricUpdated()
  }).catch((err) => {
    console.log(err)
    if (musicInfo.id != playMusicInfo.musicInfo?.id) return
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

export const playList = (listId: string, index: number) => {
  const music = getList(listId)[index]
  if (!music) return
  exitHeart(true)
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  if (appSetting['player.isAutoCleanPlayedList'] || prevListId !== listId) clearPlayedList()
  clearTempPlayeList()
  resetQueue(music)
  setPlayMusicInfo(listId, music)
  handlePlay()
}

const handleToggleStop = () => {
  stop()
  clearPlayedList()
  setPlayMusicInfo(null, null)
  resetQueue(null)
}

export const getNextPlayMusicInfo = async(): Promise<LX.Player.PlayMusicInfo | null> => {
  const version = queueRevision.value
  await Promise.resolve()
  return version === queueRevision.value ? queuePlan().next : null
}

export const playHeart = (selection: Selection, refilled = false) => {
  const s = session.value
  if (!s) return
  s.pending = { ...selection, attempt: -1 }
  setPlayMusicInfo(null, selection.track.musicInfo, false, 'heart')
  handlePlay()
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

let changeId = 0
const toggleTrack = async(next: boolean, automatic: boolean) => {
  cancelPreparation()
  const change = ++changeId
  const attempt = attempts.current
  const insertion = next && tempPlayList.length ? queuePlan().next : null
  if (insertion?.isTempPlay) {
    const item = insertion
    removeTempPlayList(tempPlayList.indexOf(item))
    if (session.value) session.value.pending = null
    setPlayMusicInfo(item.listId, item.musicInfo, true)
    handlePlay()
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
      while (s.loading || preparing.value) {
        await new Promise<void>(resolve => {
          const unwatch = watch([() => s.loading, preparing], () => {
            unwatch()
            resolve()
          })
        })
        if (change !== changeId || attempt !== attempts.current || window.lx.isPlayedStop) return
        if (preparing.value) continue
        if (session.value !== s) {
          if (exiting.value === s.original || session.value?.original === s.original) return toggleTrack(true, automatic)
          return
        }
        if (tempPlayList.length) return toggleTrack(true, automatic)
      }
      // 选种失败或取消，原会话仍有效，刚才被取消的补充需要重启一次。
      if (s.request !== request && s.status === 'active' && !peekNext(s, allowed)) return toggleTrack(true, automatic)
    }
    const selection = consumeNext(s, allowed)
    if (selection) {
      playHeart(selection, empty)
      return
    }
    exitHeart()
  }
  const original = exiting.value
  // 同一事件中可能紧接着点播、编辑队列或切换模式。提交前读取最新顺序。
  await Promise.resolve()
  if (change !== changeId || attempt !== attempts.current || original !== exiting.value || session.value || preparing.value || (automatic && window.lx.isPlayedStop)) return
  const result = ordinaryCandidate(next, automatic)
  if (result.item?.isTempPlay) return toggleTrack(next, automatic)
  exiting.value = null
  if (!result.item) {
    if (original || result.stop) handleToggleStop()
    return
  }
  acceptCandidate(result, result.item.musicInfo)
  setPlayListId(result.item.listId)
  setPlayMusicInfo(result.item.listId, result.item.musicInfo, result.item.isTempPlay)
  handlePlay()
}

export const playNext = async(isAutoToggle = false, options: { errorAttempt?: number } = {}): Promise<void> => {
  const attempt = options.errorAttempt
  if (attempt != null) {
    if (attempts.current !== attempt || window.lx.isPlayedStop || !appSetting['player.autoSkipOnError']) return
    if (session.value && !failed(session.value, attempt)) {
      if (session.value.failures >= 3) {
        attempts.current++
        gettingUrlId = ''
        setStop()
        clearDelayNextTimeout()
        clearLoadTimeout()
        setAllStatus(window.i18n.t('heart_source'))
        window.app_event.error()
      }
      return
    }
  }
  await toggleTrack(true, isAutoToggle)
}

export const playPrev = async(isAutoToggle = false) => toggleTrack(false, isAutoToggle)

/**
 * 恢复播放
 */
export const play = () => {
  window.lx.isPlayedStop &&= false
  if (playMusicInfo.musicInfo == null) return
  if (isEmpty()) {
    if (createGettingUrlId(playMusicInfo.musicInfo) != gettingUrlId) setMusicUrl(playMusicInfo.musicInfo)
    return
  }
  setPlay()
}

/**
 * 暂停播放
 */
export const pause = () => {
  setPause()
}

/**
 * 停止播放
 */
export const stop = () => {
  exitHeart(true)
  const attempt = ++attempts.current
  gettingUrlId = ''
  cancelDelayRetry?.()
  clearLoadTimeout()
  clearDelayNextTimeout()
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
  if (isPlay.value) {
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
