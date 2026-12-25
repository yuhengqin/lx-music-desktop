import { pinListCache } from '@renderer/store/list/listManage/cache'
import { defaultList } from '@renderer/store/list/state'
import { getListMusics, addListMusics } from '@renderer/store/list/action'
import { addTempPlayList } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { playbackForRelease, type SourceGroup } from '@renderer/store/search/music/groups'
import { withPlaybackSources } from '@renderer/core/music/playbackSources'
import { playList } from '@renderer/core/player'
import { beginListPlayback } from '@renderer/core/player/listPlayback'
import { LIST_IDS } from '@common/constants'
import type { Song, SongActions } from '../SongTable/types'

export default function usePlay(props: { list: Song[], sourceGroups?: Map<string, SourceGroup> }, playFromList: (index: number) => void) {
  const playSongs = async(songs: Song[], start: Song, release?: LX.Music.MusicInfoOnline) => {
    const group = props.sourceGroups?.get(start.id)
    const playback = group && release ? playbackForRelease(group, release) : group?.playback
    if (group && !playback?.[0].quality) return
    const isCurrent = beginListPlayback()
    // 写入确认后播放器还要按索引读取同一份缓存，接管前不能淘汰。
    const releaseList = pinListCache(defaultList.id)
    try {
      const list = await getListMusics(defaultList.id)
      await addListMusics(defaultList.id, songs)
      if (!isCurrent()) return
      const index = list.findIndex(song => song.id === start.id)
      if (index >= 0) playList(defaultList.id, index, undefined, playback)
    } finally {
      releaseList()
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
