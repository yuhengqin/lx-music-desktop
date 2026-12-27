import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { throttle } from '@common/utils'
import { isVirtualPlay, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { setPlayMusicInfo, updatePlayIndex } from '@renderer/store/player/action'
import { ensureSequence, playlistRemoved, sequence } from '@renderer/store/player/sequence'
import { isStalePlaylistError, queryPlaylist } from '@renderer/store/list/playlistQuery'
import { appSetting } from '@renderer/store/setting'
import { session } from '@renderer/store/heartMode/state'
import { changeQueueMode, syncQueuePosition, refreshSourceOrder, originalMusicId, resetQueue, resetInsertions } from '@renderer/core/player/playQueue'
import { playNext, stop } from '@renderer/core/player'
import { pendingTempList } from '@renderer/core/player/listPlayback'

const locateAnchor = async(listId: string, id: string, valid: () => boolean) => {
  const source = sequence.value
  // 失效后的 total 为 0，index 查询也不含总数。按同一版本的位置和总数决定是否补齐顺序。
  const { index, revision, total, anchor } = await queryPlaylist({ type: 'track', listId, id })
  if (!valid() || source !== sequence.value) return
  if (index < 0) {
    source.positions.delete(id)
    return
  }
  let ids: string[] = []
  if (total > 0 && total <= 500) {
    // 展开中的队列共享现有读取。仅定位时按版本保存原始顺序，不展开播放队列。
    if (source.loading) {
      await ensureSequence()
      if (!valid() || source !== sequence.value) return
    }
    ids = (await queryPlaylist({ type: 'ids', listId, revision })).ids
    if (!valid() || source !== sequence.value) return
  }
  source.revision = revision
  source.total = total
  source.anchor = anchor
  source.positions.set(id, index)
  refreshSourceOrder(id, ids)
}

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
    const source = sequence.value
    if (!source.ready) {
      const valid = () => request === generation && music === playMusicInfo.musicInfo && listId === playInfo.playerListId &&
        virtual === isVirtualPlay(playMusicInfo) && (!virtual || originalMusicId() === id)
      try {
        await locateAnchor(listId, id, valid)
      } catch (error) {
        if (!valid()) return
        if (!playlistRemoved(error)) {
          if (!isStalePlaylistError(error)) console.error('读取播放位置失败', error)
          return
        }
        source.positions.delete(id)
      }
      if (!valid() || (source !== sequence.value && !sequence.value.ready)) return
    }
    if (sequence.value.ready) refreshSourceOrder(id, sequence.value.ids)
    if (virtual) {
      const index = sequence.value.positions.get(id) ?? -1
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
