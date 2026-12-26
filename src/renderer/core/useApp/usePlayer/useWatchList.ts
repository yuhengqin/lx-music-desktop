import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { throttle } from '@common/utils'
import { isVirtualPlay, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { setPlayMusicInfo, updatePlayIndex } from '@renderer/store/player/action'
import { playlistRemoved, sequence } from '@renderer/store/player/sequence'
import { isStalePlaylistError, queryPlaylist } from '@renderer/store/list/playlistQuery'
import { appSetting } from '@renderer/store/setting'
import { session } from '@renderer/store/heartMode/state'
import { changeQueueMode, syncQueuePosition, originalMusicId, resetQueue, resetInsertions } from '@renderer/core/player/playQueue'
import { playNext, stop } from '@renderer/core/player'
import { pendingTempList } from '@renderer/core/player/listPlayback'

export default () => {
  watch(session, resetInsertions, { flush: 'sync' })
  watch(() => appSetting['player.togglePlayMethod'], changeQueueMode, { flush: 'sync' })
  let generation = 0
  const checkPosition = async(request: number, changed: string) => {
    const listId = playInfo.playerListId
    const music = playMusicInfo.musicInfo
    if (changed !== listId || request !== generation || !music || (listId === LIST_IDS.TEMP && pendingTempList)) return
    const virtual = isVirtualPlay(playMusicInfo)
    const id = virtual ? originalMusicId() : music.id
    if (!id) return
    let index = sequence.value.positions.get(id) ?? -1
    if (!sequence.value.ready) {
      // 封面、时长和重排也会触发通知，只有确认当前 ID 已不存在才自动切歌。
      try {
        index = (await queryPlaylist({ type: 'index', listId, id })).index
      } catch (error) {
        if (!playlistRemoved(error)) {
          if (!isStalePlaylistError(error)) console.error('读取播放位置失败', error)
          return
        }
        index = -1
      }
      if (request !== generation || music !== playMusicInfo.musicInfo || listId !== playInfo.playerListId || virtual !== isVirtualPlay(playMusicInfo)) return
      if (index < 0) sequence.value.positions.delete(id)
      else sequence.value.positions.set(id, index)
    }
    if (virtual) {
      if (playMusicInfo.isTempPlay) updatePlayIndex()
      if (index >= 0) playInfo.playerPlayIndex = index
      return
    }
    if (updatePlayIndex().playIndex >= 0) return
    if (window.lx.isPlayedStop) {
      stop()
      setPlayMusicInfo(null, null)
      resetQueue(null)
    } else void playNext(true)
  }
  const throttleListChange = throttle(checkPosition)
  const handleListChange = (listIds: string[]) => {
    const id = playInfo.playerListId
    if (!id || !listIds.includes(id) || (id === LIST_IDS.TEMP && pendingTempList?.isCurrent())) return
    generation++
    syncQueuePosition()
    throttleListChange(generation, id)
  }
  const handleDownloadListChange = () => {
    handleListChange([LIST_IDS.DOWNLOAD])
  }
  window.app_event.on('myListUpdate', handleListChange)
  window.app_event.on('downloadListUpdate', handleDownloadListChange)

  onBeforeUnmount(() => {
    generation++
    window.app_event.off('myListUpdate', handleListChange)
    window.app_event.off('downloadListUpdate', handleDownloadListChange)
  })
}
