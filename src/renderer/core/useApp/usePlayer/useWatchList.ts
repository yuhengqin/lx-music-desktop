import { onBeforeUnmount } from '@common/utils/vueTools'

import { isVirtualPlay, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { setPlayMusicInfo, updatePlayIndex } from '@renderer/store/player/action'
import { throttle } from '@common/utils'
import { playNext, stop } from '@renderer/core/player'

const changedListIds = new Set<string | null>()

export default () => {
  const throttleListChange = throttle(() => {
    const isSkip = playMusicInfo.listId && !changedListIds.has(playInfo.playerListId) && !changedListIds.has(playMusicInfo.listId)
    changedListIds.clear()
    if (isSkip || !playMusicInfo.musicInfo) return
    if (isVirtualPlay(playMusicInfo)) {
      // 插播期间仍需校正原列表位置，但列表变化不能打断插播或心动歌曲。
      if (playMusicInfo.isTempPlay) updatePlayIndex()
      return
    }

    const { playIndex } = updatePlayIndex()
    if (playIndex < 0) { // 歌曲被移除
      if (window.lx.isPlayedStop) {
        stop()
        setPlayMusicInfo(null, null)
      } else {
        console.log('current music removed')
        void playNext(true)
      }
    }
  })

  const handleListChange = (listIds: string[]) => {
    for (const id of listIds) {
      changedListIds.add(id)
    }
    throttleListChange()
  }

  const handleDownloadListChange = () => {
    handleListChange(['download'])
  }

  window.app_event.on('myListUpdate', handleListChange)
  window.app_event.on('downloadListUpdate', handleDownloadListChange)

  onBeforeUnmount(() => {
    window.app_event.off('myListUpdate', handleListChange)
    window.app_event.off('downloadListUpdate', handleDownloadListChange)
  })
}
