import { clearHeartResume, getHeartQueue, getPlayInfo } from '@renderer/utils/ipc'
import music from '@renderer/utils/musicSdk'
import { log } from '@common/utils'
import { getListMusics, getUserLists, registerAction } from '@renderer/store/list/action'
import { LIST_IDS } from '@common/constants'
import { getDownloadList } from '@renderer/store/download/action'
import useInitUserApi from './useInitUserApi'
import { play, playList, playStoredTrack } from '@renderer/core/player'
import { captureListPlayback, pendingPlayback } from '@renderer/core/player/listPlayback'
import { onBeforeUnmount } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { attempts, playMusicInfo, recovery } from '@renderer/store/player/state'
import { restoreRecentSource } from '@renderer/store/player/recentPlays'
import { preparing, session } from '@renderer/store/heartMode/state'
import { restoreHeart } from '@renderer/core/player/heartResume'
import { initDislikeInfo, registerRemoteDislikeAction } from '@renderer/core/dislikeList'

const initPrevPlayInfo = async() => {
  const isCurrent = captureListPlayback()
  const interrupted = () => !isCurrent() || !!pendingPlayback || attempts.current !== 0 || preparing.value || !!session.value
  const saved = await getHeartQueue().catch(err => { log.error(err) })
  if (interrupted()) {
    if (saved && !session.value && attempts.current) clearHeartResume()
    return
  }
  const restore = async() => {
    if (!saved || !await restoreHeart(saved).catch(err => { log.error(err) })) {
      if (interrupted()) return
      const info = await getPlayInfo()
      if (!info?.listId || interrupted()) return
      // 有 ID 时绝不把进度套到同一位置的另一首。普通歌单只读单曲和下标。
      if (info.listId !== LIST_IDS.TEMP && info.listId !== LIST_IDS.DOWNLOAD) {
        if (!await playStoredTrack(info.listId, info.musicId ?? info.index, { resume: info })) return
      } else {
        const list = info.listId === LIST_IDS.DOWNLOAD ? await getDownloadList() : await getListMusics(LIST_IDS.TEMP)
        if (interrupted()) return
        if (info.listId === LIST_IDS.TEMP && Array.isArray(info.recentDownloads)) {
          const tasks = info.recentDownloads.length ? await getDownloadList() : []
          if (interrupted()) return
          restoreRecentSource(info.recentDownloads, tasks)
        }
        const index = info.musicId == null ? info.index : list.findIndex(item => item.id === info.musicId)
        if (!list[index]) return
        void playList(info.listId, index, info)
      }
    }
    if (appSetting['player.startupAutoPlay'] && playMusicInfo.musicInfo && !pendingPlayback && !recovery.paused && attempts.current === 1) {
      const canStart = captureListPlayback()
      setTimeout(() => {
        if (canStart()) play()
      })
    }
  }
  // 有心动记录时要等账号校验，不能因此阻塞启动参数、外部点播和窗口初始化。
  if (saved) void restore().catch(err => { log.error(err) })
  else await restore()
}

export default () => {
  const initUserApi = useInitUserApi()

  let unregister: null | (() => void) = null
  let unregisterDislikeEvent: null | (() => void) = null

  onBeforeUnmount(() => {
    if (unregister) unregister()
    if (unregisterDislikeEvent) unregisterDislikeEvent()
  })

  return async() => {
    await Promise.all([
      initUserApi(), // 自定义API
    ]).catch(err => {
      log.error(err)
    })
    void music.init() // 初始化音乐sdk
    unregister = registerAction((ids) => {
      window.app_event.myListUpdate(ids)
    })
    window.lxData.userLists = await getUserLists() // 获取用户列表
    unregisterDislikeEvent = registerRemoteDislikeAction()
    await initDislikeInfo() // 获取不喜欢列表
    await initPrevPlayInfo().catch(err => {
      log.error(err)
    }) // 初始化上次的歌曲播放信息
  }
}
