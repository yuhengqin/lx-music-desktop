import { defaultList } from '@renderer/store/list/state'
import { addListMusics } from '@renderer/store/list/action'
import { addTempPlayList } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { playbackForRelease, type SourceGroup } from '@renderer/store/search/music/groups'
import { withPlaybackSources } from '@renderer/core/music/playbackSources'
import { playListById, prepareOnlineClick } from '@renderer/core/player'
import { beginTrackPlayback } from '@renderer/core/player/listPlayback'
import { tracePlay } from '@renderer/plugins/player'
import { dialog } from '@renderer/plugins/Dialog'
import { LIST_IDS } from '@common/constants'
import type { Song, SongActions } from '../SongTable/types'

export default function usePlay(props: { list: Song[], sourceGroups?: Map<string, SourceGroup> }, playFromList: (index: number) => void) {
  const playSongs = async(songs: Song[], start: Song, release?: LX.Music.MusicInfoOnline) => {
    const group = props.sourceGroups?.get(start.id)
    const playback = group && release ? playbackForRelease(group, release) : group?.playback
    if (group && !playback?.[0].quality) return
    const trace = tracePlay?.('playStart', 0, playback?.[0].allowSearchFallback ? 'single' : 'online')
    const pending = beginTrackPlayback()
    try {
      // 重复添加由写入端原子去重。拿到提交和缓存应答后只解析最终选中的 ID。
      // 仅有单平台结果时可能还要按已存歌曲跨平台查找，沿用正式点播的换源路径。
      const prepared = !playback?.[0].allowSearchFallback && start.source !== 'local' && start.meta._qualitys && !start.meta.toggleMusicInfo && window.lx.apiInitPromise?.[1]
        ? prepareOnlineClick(start, pending.done, playback?.[0])
        : undefined
      if (trace) tracePlay('addListStart', 0, undefined, trace)
      await addListMusics(defaultList.id, songs)
      if (trace) tracePlay('addListDone', 0, 'success', trace)
      if (pending.isCurrent()) await playListById(defaultList.id, start.id, playback, { pending, prepared })
      else if (trace) tracePlay('outcome', 0, 'cancelled', trace)
    } catch (error) {
      if (trace) tracePlay('outcome', 0, pending.isCurrent() ? 'failed' : 'cancelled', trace)
      if (pending.isCurrent()) {
        console.error('试听列表点播失败', error)
        void dialog(window.i18n.t('list__load_failed'))
      }
    } finally {
      pending.finish()
    }
  }
  const actions: SongActions = {
    play(index) {
      if (!props.sourceGroups && appSetting['list.isClickPlayList']) playFromList(index)
      else {
        const song = props.list[index]
        void playSongs([song], song)
      }
    },
    playMany: (songs, start) => { void playSongs(songs, start) },
    playLater(songs) {
      addTempPlayList(songs.map(song => ({
        listId: LIST_IDS.PLAY_LATER,
        musicInfo: song.source === 'local' ? song : withPlaybackSources(song, props.sourceGroups?.get(song.id)?.playback),
      })))
    },
  }
  return {
    actions,
    playRelease: (release: LX.Music.MusicInfoOnline) => { void playSongs([release], release, release) },
  }
}
