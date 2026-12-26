import { computed, nextTick, ref, shallowRef, toRaw, watch, type Ref } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { startHeart } from '@renderer/core/player/heartMode'
import { hasDislike } from '@renderer/core/dislikeList'
import { seedId } from '@renderer/utils/musicSdk/wy/heartMode'
import musicSdk from '@renderer/utils/musicSdk'
import { appSetting } from '@renderer/store/setting'
import { PageSelection, type Selection } from './useSelection'
import useMusicActions from './useMusicActions'
import type { Song, SongPages, SongActions, SongRowState, ListManagement, MenuRequest, LikeControl } from './types'

interface Command {
  action: string
  name: string
  run: () => void
  disabled?: boolean
  divider?: boolean
}

interface MenuProps {
  list: Song[]
  pages?: SongPages
  rowKey?: (song: Song) => string
  rowState: (song: Song, index: number) => SongRowState
  actions: SongActions
  management?: ListManagement
  queryToken?: number
}

export default function useSongMenu(props: MenuProps, selected: Ref<Selection>, clear: () => void, inlineDownload: Ref<boolean>) {
  const t = useI18n()
  const { handleSearch, handleCopyName, handleOpenMusicDetail, handleDislikeMusic, handleNoDownloads } = useMusicActions()
  const rowAt = (index: number) => props.pages ? props.pages.get(index) : props.list[index]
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
    if (!rowAt(index)) {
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

  let operation = 0
  watch(() => props.pages, () => {
    operation++
    close()
    adding.value = addingMany.value = downloading.value = downloadingMany.value = false
    addSongs.value = []
    downloadSongs.value = []
  }, { flush: 'sync' })

  // 行按钮和右键菜单共用同一解析入口。弹窗只接收完整对象，不能将摘要写入其他歌单。
  const resolve = (song: Song, apply: (songs: Song[]) => void, selection?: PageSelection) => {
    const pages = props.pages
    if (!pages) {
      apply([song])
      return
    }
    const token = ++operation
    const run = async() => {
      const ids = selection ? await selection.resolve() : [song.id]
      if (!pages.active || token !== operation) return
      const songs = await pages.tracks(ids)
      if (!pages.active || token !== operation || (selection && selection !== selected.value)) return
      const current = songs.find(item => item.id === song.id)
      if (!current || current.source !== song.source || current.meta.songId !== song.meta.songId) throw new Error('PLAYLIST_STALE')
      apply(songs)
    }
    void run().catch(pages.fail)
  }

  const menus = computed(() => {
    if (!target.value) return []
    const { index, origin } = target.value
    // 同步菜单只读取行展示字段。完整对象只从普通数组或 resolve 获得。
    const song = rowAt(index) as Song | undefined
    if (!song) return []
    const { management, actions, pages } = props
    const state = props.rowState(song, index)
    const seed = state.likeTarget ?? song
    const context = origin === 'context'
    const selection = selected.value
    const batch = selection.size > 1 && selection.has(index)
    const range = batch && selection instanceof PageSelection ? selection : undefined
    const indices = batch && !pages ? [...selection].filter(i => props.list[i]) : [index]
    const songs = pages ? [] : indices.map(i => props.list[i])
    const states = songs.map((item, i) => props.rowState(item, indices[i]))
    const playable = songs.filter((_, n) => states[n].playable)
    const downloadable = songs.filter((_, n) => states[n].downloadable)
    const count = (name: string, items: Song[]) => batch ? t('list__batch_action', { name, count: range?.size ?? items.length }) : name
    const withSongs = (items: Song[], apply: (songs: Song[]) => void) => {
      if (pages) resolve(song, apply, range)
      else apply(items)
    }
    const withIds = (apply: (ids: string[]) => void) => {
      if (!pages) {
        apply(songs.map(item => item.id))
        return
      }
      const token = ++operation
      const run = async() => {
        const ids = range ? await range.resolve() : [song.id]
        if (!pages.active || token !== operation || selection !== selected.value) return
        if (!ids.includes(song.id) || new Set(ids).size !== ids.length) throw new Error('PLAYLIST_STALE')
        apply(ids)
      }
      void run().catch(pages.fail)
    }
    const groups: Command[][] = [[], [], [], [], []]
    const [playback, library, manage, details, last] = groups

    if (batch && !pages && actions.playMany) {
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
      disabled: pages ? !state.playable : !playable.length,
      run: () => {
        withSongs(playable, items => {
          actions.playLater(items)
          if (batch) clear()
        })
      },
    })
    if (!batch && state.playable && seedId(seed)) {
      playback.push({ action: 'heart', name: t('heart_start'), run: () => { resolve(seed, ([item]) => { void startHeart(item) }) } })
    }
    const binding = boundLike.value
    if (context && binding && toRaw(binding.song) === toRaw(seed) && binding.control.visible) {
      library.push({ action: 'like', name: binding.control.label, disabled: binding.control.disabled, run: binding.run })
    }
    if (context || batch) {
      library.push({ action: 'addTo', name: count(t('search__add_to_list'), songs), run: () => { withSongs(songs, items => { add(items) }) } })
    }
    const canDownload = pages ? batch || state.downloadable : !!downloadable.length
    if (appSetting['download.enable'] && canDownload && (context || batch || !inlineDownload.value)) {
      library.push({
        action: 'download',
        // 跨页选区的可下载数量要到解析后才知道，确认框显示实际数量。
        name: range ? t('list__download') : count(t('list__download'), downloadable),
        run: () => {
          withSongs(downloadable, items => {
            const available = pages ? items.filter(item => props.rowState(item, index).downloadable) : items
            if (available.length) download(available, batch)
            else void handleNoDownloads()
          })
        },
      })
    }
    if (management) {
      manage.push(
        { action: 'moveTo', name: count(t('list__move_to'), songs), run: () => { withSongs(songs, items => { add(items, true) }) } },
        { action: 'sort', name: count(t('list__sort'), songs), run: () => { withIds(ids => { management.sort([song], ids) }) } },
        { action: 'toggleSource', name: t('list__toggle_source'), run: () => { resolve(song, ([item]) => { management.replace(item) }) } },
      )
    }
    details.push(
      { action: 'search', name: t('list__search'), run: () => { handleSearch(song) } },
      { action: 'copyName', name: t('list__copy_name'), run: () => { handleCopyName(song) } },
    )
    if (song.source !== 'local' && typeof musicSdk[song.source]?.getMusicDetailPageUrl === 'function') {
      details.push({ action: 'sourceDetail', name: t('list__source_detail'), run: () => { resolve(song, ([item]) => { handleOpenMusicDetail(item) }) } })
    }
    last.push({
      action: 'dislike',
      name: t('list__dislike'),
      disabled: hasDislike(song),
      run: () => {
        const task = handleDislikeMusic(song, pages)
        if (pages) void task.catch(pages.fail)
      },
    })
    if (management) last.push({ action: 'remove', name: count(t('list__remove'), songs), run: () => { withIds(ids => { void management.remove(ids) }) } })
    if (actions.removeRecent) last.push({ action: 'removeRecent', name: count(t('recent_remove'), songs), run: () => { actions.removeRecent?.(songs) } })

    return groups.filter(group => group.length).flatMap((group, i) => {
      group[0].divider = i > 0
      return group
    })
  })
  const execute = (command: Command | null) => {
    if (props.pages && command && (!props.pages.active || !menus.value.some(item => item.run === command.run && !item.disabled))) {
      close()
      return
    }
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
    resolve,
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
