// import { useCommit } from '@common/utils/vueTools'
import { defaultList } from '@renderer/store/list/state'
import { getListMusics, addListMusics } from '@renderer/store/list/action'
import { addTempPlayList } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { type Ref } from '@common/utils/vueTools'
import { playbackForRelease, type SourceGroup } from '@renderer/store/search/music/groups'
import { withPlaybackSources } from '@renderer/core/music/playbackSources'
import { playList } from '@renderer/core/player'
import { LIST_IDS } from '@common/constants'

export default ({ selectedList, props, removeAllSelect, emit }: {
  selectedList: Ref<LX.Music.MusicInfoOnline[]>
  props: {
    list: LX.Music.MusicInfoOnline[]
    sourceGroups?: Map<string, SourceGroup>
  }
  removeAllSelect: () => void
  emit: (event: 'show-menu' | 'play-list' | 'togglePage', ...args: any[]) => void
}) => {
  let clickTime = 0
  let clickIndex = -1

  const handlePlayMusic = async(index: number, single: boolean, release?: LX.Music.MusicInfoOnline) => {
    const group = props.sourceGroups?.get(props.list[index].id)
    const playback = group && release ? playbackForRelease(group, release) : group?.playback
    if (group && !playback?.[0].quality) return
    const targetSong = release ?? props.list[index]
    const defaultListMusics = await getListMusics(defaultList.id)
    if (selectedList.value.length && !single) {
      await addListMusics(defaultList.id, [...selectedList.value])
      removeAllSelect()
    } else {
      await addListMusics(defaultList.id, [targetSong])
    }
    let targetIndex = defaultListMusics.findIndex(s => s.id === targetSong.id)
    if (targetIndex > -1) {
      playList(defaultList.id, targetIndex, undefined, playback)
    }
  }

  const handlePlayMusicLater = (index: number, single: boolean) => {
    const multiple = selectedList.value.length && !single
    const songs = multiple ? selectedList.value : [props.list[index]]
    const items = songs.flatMap(song => {
      const group = props.sourceGroups?.get(song.id)
      if (group && !group.selected.quality) return []
      return [{ listId: LIST_IDS.PLAY_LATER, musicInfo: withPlaybackSources(song, group?.playback) }]
    })
    if (items.length) addTempPlayList(items)
    if (multiple) removeAllSelect()
  }

  const playRow = (index: number) => {
    if (!props.sourceGroups && appSetting['list.isClickPlayList']) {
      emit('play-list', index)
    } else {
      void handlePlayMusic(index, true)
    }
  }

  const doubleClickPlay = (index: number) => {
    if (
      window.performance.now() - clickTime > 400 ||
      clickIndex !== index
    ) {
      clickTime = window.performance.now()
      clickIndex = index
      return
    }
    playRow(index)
    clickTime = 0
    clickIndex = -1
  }

  return {
    handlePlayMusic,
    handlePlayMusicLater,
    playRow,
    doubleClickPlay,
  }
}
