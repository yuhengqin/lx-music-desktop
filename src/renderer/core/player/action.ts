import { watch } from '@common/utils/vueTools'
import { isEmpty, setPause, setPlay, setResource, setStop } from '@renderer/plugins/player'
import { attempts, isVirtualPlay, isPlay, playedList, playInfo, playMusicInfo, tempPlayList, musicInfo as _musicInfo } from '@renderer/store/player/state'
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
import { filterList } from './utils'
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

  resetRandomNextMusicInfo()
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
  exitHeart(true)
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  // pause()
  const musicInfo = getList(listId).find(m => m.id == id)
  if (!musicInfo) return
  setPlayMusicInfo(listId, musicInfo)
  if (appSetting['player.isAutoCleanPlayedList'] || prevListId != listId) clearPlayedList()
  clearTempPlayeList()
  handlePlay()
}

/**
 * 播放列表内歌曲
 * @param listId 列表id
 * @param index 播放的歌曲位置
 */
export const playList = (listId: string, index: number) => {
  exitHeart(true)
  const prevListId = playInfo.playerListId
  setPlayListId(listId)
  // pause()
  setPlayMusicInfo(listId, getList(listId)[index])
  if (appSetting['player.isAutoCleanPlayedList'] || prevListId != listId) clearPlayedList()
  clearTempPlayeList()
  handlePlay()
}

const handleToggleStop = () => {
  stop()
  clearPlayedList()
  setPlayMusicInfo(null, null)
}

let randomNext: LX.Player.PlayMusicInfo | null = null
let candidateVersion = 0
export const resetRandomNextMusicInfo = () => {
  // 切出再切回同一模式时，旧请求拿到的历史也已经失效。
  candidateVersion++
  randomNext = null
}

const ordinaryCandidate = async(next: boolean, automatic: boolean) => {
  const original = exiting.value
  const listId = original ? original.listId : playInfo.playerListId
  if (!listId) return null
  const list = getList(listId)
  if (!list.length) return null
  let index = original ? list.findIndex(m => m.id === original.musicId) : playInfo.playerPlayIndex
  const removed = original && index < 0
  if (removed) index = original.index
  let mode = appSetting['player.togglePlayMethod']
  if (!automatic && mode !== 'random') mode = 'listLoop'
  const current = list[index]
  // 预览和实际切歌使用同一份候选逻辑。历史清理只作用于副本，切歌时再提交。
  const available = new Set(list.map(m => m.id))
  const isAvailable = (item: LX.Player.PlayMusicInfo) => item.listId !== listId || available.has(item.musicInfo.id)
  const history = playedList.filter(isAvailable)
  if (mode === 'random') {
    // 心动退出时保留已删原曲作为历史定位点，跳过其余失效项，再检查原下标能否兜底。
    const currentId = original?.musicId ?? (isVirtualPlay(playMusicInfo) ? current?.id : playMusicInfo.musicInfo?.id)
    const path = removed
      ? playedList.filter(m => m.musicInfo.id === currentId || isAvailable(m))
      : currentId && !available.has(currentId) ? playedList : history
    const cursor = path.findIndex(m => m.musicInfo.id === currentId)
    if (cursor >= 0) {
      const item = path[cursor + (next ? 1 : -1)]
      if (item && isAvailable(item)) return { item, history }
    }
  }
  if (removed && !current) return null
  const { filteredList, playerIndex } = await filterList({
    listId, list, playedList: history, playerMusicInfo: current, isNext: next,
  })
  if (!filteredList.length) return null
  // 普通播放自然结束时保留当前曲目，只有列表无可播放项时才清空。
  if (mode === 'none') return { item: null, history }
  let position = Math.max(0, playerIndex)
  // 普通插播没有更早的历史可退时，沿用过滤后的位置，不再随机抽取。
  const resumeFromTemp = !next && !original && playMusicInfo.isTempPlay
  if (mode === 'random' && !resumeFromTemp) {
    const cached = next && randomNext?.listId === listId ? filteredList.findIndex(m => m.id === randomNext?.musicInfo.id) : -1
    position = cached < 0 ? getRandom(0, filteredList.length) : cached
  } else if (mode !== 'singleLoop' && !(next && removed) && !resumeFromTemp) {
    position += next ? 1 : -1
    if (position === filteredList.length && mode === 'list') return { item: null, history }
    position = (position + filteredList.length) % filteredList.length
  }
  const item: LX.Player.PlayMusicInfo = { musicInfo: filteredList[position], listId, isTempPlay: false, playSource: 'list' }
  return { item, history }
}

export const getNextPlayMusicInfo = async(): Promise<LX.Player.PlayMusicInfo | null> => {
  if (tempPlayList.length) return tempPlayList[0]
  if (session.value) {
    const track = peekNext(session.value, allowed)
    return track ? { listId: null, musicInfo: track.musicInfo, playSource: 'heart', isTempPlay: false } : null
  }
  if (!exiting.value && !playMusicInfo.musicInfo) return null
  const attempt = attempts.current
  const original = exiting.value
  const version = candidateVersion
  const mode = appSetting['player.togglePlayMethod']
  const result = await ordinaryCandidate(true, true)
  if (!result?.item || attempt !== attempts.current || original !== exiting.value || session.value || version !== candidateVersion || mode !== appSetting['player.togglePlayMethod']) return null
  if (mode === 'random') randomNext = result.item
  return result.item
}

export const playHeart = (selection: Selection, refilled = false) => {
  const s = session.value
  if (!s) return
  s.pending = { ...selection, attempt: -1 }
  setPlayMusicInfo(null, selection.track.musicInfo, false, 'heart')
  handlePlay()
  if (!refilled && !selection.isSeed && selection.historyIndex == null) void replenish()
}

export const jumpHeart = (track: Track) => {
  if (!session.value) return
  cancelPreparation()
  const selection = consumeNext(session.value, allowed, track)
  if (selection) playHeart(selection)
}

let changeId = 0
const toggleTrack = async(next: boolean, automatic: boolean) => {
  cancelPreparation()
  const change = ++changeId
  const attempt = attempts.current
  if (next && tempPlayList.length) {
    const item = tempPlayList[0]
    removeTempPlayList(0)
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
  const version = candidateVersion
  const mode = appSetting['player.togglePlayMethod']
  const result = await ordinaryCandidate(next, automatic)
  if (change !== changeId || attempt !== attempts.current || original !== exiting.value || session.value || preparing.value || (automatic && window.lx.isPlayedStop)) return
  if (version !== candidateVersion || mode !== appSetting['player.togglePlayMethod'] || (next && tempPlayList.length)) return toggleTrack(next, automatic)
  exiting.value = null
  if (!result?.item) {
    if (original || !result) handleToggleStop()
    return
  }
  if (playedList.length !== result.history.length) playedList.splice(0, playedList.length, ...result.history)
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
