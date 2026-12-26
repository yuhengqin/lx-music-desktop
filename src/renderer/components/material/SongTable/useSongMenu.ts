import { computed, nextTick, ref, shallowRef, toRaw, watch, type Ref } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { startHeart } from '@renderer/core/player/heartMode'
import { hasDislike } from '@renderer/core/dislikeList'
import { seedId } from '@renderer/utils/musicSdk/wy/heartMode'
import musicSdk from '@renderer/utils/musicSdk'
import { appSetting } from '@renderer/store/setting'
import useMusicActions from './useMusicActions'
import type { Song, SongActions, SongRowState, ListManagement, MenuRequest, LikeControl } from './types'

interface Command {
  action: string
  name: string
  run: () => void
  disabled?: boolean
  divider?: boolean
}

interface MenuProps {
  list: Song[]
  rowKey?: (song: Song) => string
  rowState: (song: Song, index: number) => SongRowState
  actions: SongActions
  management?: ListManagement
  queryToken?: number
}

export default function useSongMenu(props: MenuProps, selected: Ref<Set<number>>, clear: () => void, inlineDownload: Ref<boolean>) {
  const t = useI18n()
  const { handleSearch, handleCopyName, handleOpenMusicDetail, handleDislikeMusic } = useMusicActions({ props })
  const target = shallowRef<MenuRequest & { index: number }>()
  const boundLike = shallowRef<{ song: Song, control: LikeControl, run: () => void }>()
  const bindLike = (song: Song, control: LikeControl) => {
    // 虚拟行可复用同一个按钮，给每次绑定独立的命令，避免旧菜单操作新目标。
    const binding = { song, control, run: () => { control.activate() } }
    boundLike.value = binding
    return () => {
      if (boundLike.value === binding) boundLike.value = undefined
    }
  }
  let openRequest = 0
  const location = ref({ x: 0, y: 0 })
  const visible = ref(false)
  const close = () => {
    visible.value = false
    target.value = undefined
    openRequest++
  }
  watch(() => props.queryToken, (next, previous) => {
    if (next == null || next === previous) return
    close()
  }, { flush: 'sync' })
  watch(() => props.list, (next, previous) => {
    if (props.queryToken == null) {
      close()
      return
    }
    if (!target.value) return
    const member = previous[target.value.index]
    if (!member) {
      close()
      return
    }
    const keyOf = props.rowKey ?? ((song: Song) => song.id)
    const currentKey = keyOf(member)
    const mapped = next.findIndex(song => keyOf(song) === currentKey)
    if (mapped < 0) close()
    else if (mapped !== target.value.index) target.value = { ...target.value, index: mapped }
  }, { flush: 'sync' })
  const open = async(index: number, request: MenuRequest) => {
    visible.value = false
    if (!props.list[index]) {
      close()
      return
    }
    const current = ++openRequest
    target.value = { ...request, index }
    // 先渲染当前行的菜单项，再按真实尺寸定位和聚焦。
    await nextTick()
    if (current !== openRequest) return
    location.value = { x: request.x, y: request.y }
    visible.value = true
  }

  const adding = ref(false)
  const addingMany = ref(false)
  const moving = ref(false)
  const downloading = ref(false)
  const downloadingMany = ref(false)
  const addSongs = shallowRef<Song[]>([])
  const downloadSongs = shallowRef<Song[]>([])
  const add = (songs: Song[], move = false) => {
    addSongs.value = songs
    moving.value = move
    if (songs.length > 1) addingMany.value = true
    else adding.value = true
  }
  const download = (songs: Song[], multiple = false) => {
    downloadSongs.value = songs
    if (multiple) downloadingMany.value = true
    else downloading.value = true
  }

  const menus = computed(() => {
    if (!target.value) return []
    const { index, origin } = target.value
    const song = props.list[index]
    if (!song) return []
    const { management, actions } = props
    const state = props.rowState(song, index)
    const seed = state.likeTarget ?? song
    const context = origin === 'context'
    // 只有从选区内部打开的菜单才执行批量操作。行内按钮始终只处理所在行。
    const batch = selected.value.size > 1 && selected.value.has(index)
    const indices = batch ? [...selected.value].filter(i => props.list[i]) : [index]
    const songs = indices.map(i => props.list[i])
    const states = indices.map((i, n) => props.rowState(songs[n], i))
    const playable = songs.filter((_, n) => states[n].playable)
    const downloadable = songs.filter((_, n) => states[n].downloadable)
    const count = (name: string, items: Song[]) => batch ? t('list__batch_action', { name, count: items.length }) : name
    const groups: Command[][] = [[], [], [], [], []]
    const [playback, library, manage, details, last] = groups

    if (batch && actions.playMany) {
      const playMany = actions.playMany
      playback.push({
        action: 'play',
        name: count(t('list__play'), playable),
        disabled: !playable.length,
        run: () => {
          playMany(playable, state.playable ? song : playable[0])
          clear()
        },
      })
    } else if (context && state.playable) {
      playback.push({ action: 'play', name: t('list__play'), run: () => { actions.play(index) } })
    }
    playback.push({
      action: 'playLater',
      name: count(t('list__play_later'), playable),
      disabled: !playable.length,
      run: () => {
        actions.playLater(playable)
        if (batch) clear()
      },
    })
    if (!batch && state.playable && seedId(seed)) {
      playback.push({ action: 'heart', name: t('heart_start'), run: () => { void startHeart(seed) } })
    }
    const binding = boundLike.value
    if (context && binding && toRaw(binding.song) === toRaw(seed) && binding.control.visible) {
      library.push({ action: 'like', name: binding.control.label, disabled: binding.control.disabled, run: binding.run })
    }
    if (context || batch) {
      library.push({ action: 'addTo', name: count(t('search__add_to_list'), songs), run: () => { add(songs) } })
    }
    if (appSetting['download.enable'] && downloadable.length && (context || batch || !inlineDownload.value)) {
      library.push({ action: 'download', name: count(t('list__download'), downloadable), run: () => { download(downloadable, batch) } })
    }
    if (management) {
      manage.push(
        { action: 'moveTo', name: count(t('list__move_to'), songs), run: () => { add(songs, true) } },
        { action: 'sort', name: count(t('list__sort'), songs), run: () => { management.sort(songs) } },
        { action: 'toggleSource', name: t('list__toggle_source'), run: () => { management.replace(song) } },
      )
    }
    details.push(
      { action: 'search', name: t('list__search'), run: () => { handleSearch(index) } },
      { action: 'copyName', name: t('list__copy_name'), run: () => { handleCopyName(index) } },
    )
    if (song.source !== 'local' && typeof musicSdk[song.source]?.getMusicDetailPageUrl === 'function') {
      details.push({ action: 'sourceDetail', name: t('list__source_detail'), run: () => { handleOpenMusicDetail(index) } })
    }
    last.push({ action: 'dislike', name: t('list__dislike'), disabled: hasDislike(song), run: () => { void handleDislikeMusic(index) } })
    if (management) last.push({ action: 'remove', name: count(t('list__remove'), songs), run: () => { void management.remove(songs) } })
    if (actions.removeRecent) last.push({ action: 'removeRecent', name: count(t('recent_remove'), songs), run: () => { actions.removeRecent?.(songs) } })

    return groups.filter(group => group.length).flatMap((group, i) => {
      group[0].divider = i > 0
      return group
    })
  })
  const execute = (command: Command | null) => {
    if (command?.action === 'like') {
      const current = menus.value.find(item => item.action === 'like')
      if (!current || current.disabled || current.run !== command.run || current.name !== command.name) {
        close()
        return
      }
    }
    close()
    command?.run()
  }
  return {
    menus,
    location,
    target,
    visible,
    open,
    close,
    execute,
    bindLike,
    adding,
    addingMany,
    moving,
    addSongs,
    add,
    downloading,
    downloadingMany,
    downloadSongs,
    download,
  }
}
