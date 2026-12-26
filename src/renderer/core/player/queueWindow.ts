import { computed, markRaw, onBeforeUnmount, ref, shallowRef, watch } from '@common/utils/vueTools'
import { session } from '@renderer/store/heartMode/state'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { queryPlaylist, isStalePlaylistError } from '@renderer/store/list/playlistQuery'
import { cachedTrack, ensureSequence, readTrack, sequence } from '@renderer/store/player/sequence'
import { unwrapMusicInfo } from '@renderer/utils/musicSdk/wy/heartMode'
import { queueOpen, queueView, syncQueuePosition } from './playQueue'

type View = ReturnType<typeof queueView>
type Source = typeof sequence.value
type Songs = Map<string, LX.Music.MusicInfoBase>

// 普通顺序用一页摘要覆盖窗口。随机、拖动等离散窗口只批读可见 ID，不保留整单对象。
const readWindow = async(source: Source, ids: string[]): Promise<Songs> => {
  const { listId, revision, positions } = source
  if (!listId || !revision || !ids.length) return new Map()
  const indices = ids.map(id => positions.get(id)!)
  const offset = Math.min(...indices)
  const limit = Math.max(...indices) - offset + 1
  if (limit <= 500 && limit <= ids.length * 2) {
    const { rows } = await queryPlaylist({ type: 'page', listId, revision, offset, limit })
    return new Map(rows.map(({ id, source, name, singer, interval, ...meta }) => [id, { id, source, name, singer, interval, meta }]))
  }
  const { tracks } = await queryPlaylist({ type: 'tracks', listId, revision, ids })
  const songs: Songs = new Map()
  for (const song of tracks) {
    if (song) songs.set(song.id, song)
  }
  return songs
}

export const useQueueWindow = () => {
  const view = computed(queueView)
  const loading = ref(false)
  const failed = ref(false)
  const ready = computed(() => !!session.value || sequence.value.ready)
  const windowSongs = shallowRef<Songs>(new Map())
  const retryToken = ref(0)
  let generation = 0
  let stale = false

  const fail = (error: unknown) => {
    if (isStalePlaylistError(error) && !stale) {
      stale = true
      syncQueuePosition()
      return
    }
    console.error('播放队列加载失败', error)
    failed.value = true
  }
  const retry = () => {
    stale = false
    retryToken.value++
  }
  watch([queueOpen, session, sequence, () => dislikeInfo.rules, retryToken], ([open, heart], _, cleanup) => {
    let valid = true
    cleanup(() => { valid = false })
    generation++
    windowSongs.value = new Map()
    failed.value = loading.value = false
    if (!open || heart) return
    const pending = ensureSequence()
    if (!pending) return
    loading.value = true
    void pending.catch((error: unknown) => {
      if (valid) fail(error)
    }).finally(() => {
      if (valid) loading.value = false
    })
  }, { immediate: true })

  const loadRange = async(plan: View, source: Source, start: number, end: number) => {
    const token = ++generation
    const valid = () => token === generation && queueOpen.value && source === sequence.value && view.value === plan
    const ids: string[] = []
    const songs: Songs = new Map()
    for (let i = start; i < end; i++) {
      const key = plan.keyAt(i)
      if (!key || plan.items.has(key)) continue
      const id = key.slice(5)
      const song = windowSongs.value.get(id)
      if (song) songs.set(id, song)
      else ids.push(id)
    }
    loading.value = !!ids.length
    failed.value = false
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500)
        const data = await readWindow(source, batch)
        if (!valid()) return
        for (const id of batch) {
          const song = data.get(id)
          if (!song) throw new Error('PLAYLIST_STALE')
          songs.set(id, song)
        }
      }
      if (valid()) {
        stale = false
        windowSongs.value = songs
      }
    } catch (error) {
      if (valid()) fail(error)
    } finally {
      if (valid()) loading.value = false
    }
  }
  // 当前列表更新后重新读取顺序时维持滚动高度，避免浏览位置被压回第一行。
  const size = computed((previous?: number) => {
    if (!queueOpen.value) return 0
    return ready.value ? view.value.total : previous ?? 0
  })
  const pages = computed(() => {
    void retryToken.value
    const plan = view.value
    const source = sequence.value
    return {
      total: size.value,
      get(index: number) {
        if (!ready.value || source !== sequence.value || plan !== view.value) return
        const key = plan.keyAt(index)
        if (!key) return
        const row = plan.items.get(key)
        const id = key.slice(5)
        const music = row?.item.musicInfo ?? (source.local ? cachedTrack(id) : null)
        const song = music ? unwrapMusicInfo(music) : windowSongs.value.get(id)
        if (song) return markRaw({ key, song, current: index === plan.currentIndex })
      },
      range(start: number, end: number) {
        if (session.value || !source.revision || !source.ready || source !== sequence.value || plan !== view.value) return
        void loadRange(plan, source, start, end)
      },
    }
  })
  const resolveSong = async(key: string) => {
    const plan = view.value
    if (!queueOpen.value || plan.indexOf(key) < 0) return
    try {
      const music = plan.items.get(key)?.item.musicInfo ?? await readTrack(key.slice(5))
      if (plan === view.value && queueOpen.value && music) return unwrapMusicInfo(music)
    } catch (error) {
      if (plan === view.value && queueOpen.value) fail(error)
    }
  }
  onBeforeUnmount(() => { generation++ })
  return { pages, view, resolveSong, loading, ready, failed, retry }
}
