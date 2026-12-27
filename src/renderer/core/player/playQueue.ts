import { ref, toRaw } from '@common/utils/vueTools'
import { hasDislike } from '@renderer/core/dislikeList'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { exiting, session } from '@renderer/store/heartMode/state'
import { addPlayedList, clearPlayedList, clearTempPlayeList } from '@renderer/store/player/action'
import { playedList, playInfo, playMusicInfo, tempPlayList } from '@renderer/store/player/state'
import { cachedTrack, invalidateSequence, resetSequence, sequence, specialList, type Located } from '@renderer/store/player/sequence'
import { appSetting } from '@renderer/store/setting'
import { getRandom } from '@renderer/utils/index'
import { moveHeart, upcoming, type Original, type Track } from './heartQueue'

type Item = LX.Player.PlayMusicInfo
type Music = Item['musicInfo']
interface QueueRow {
  key: string
  item: Item
  track?: Track
  current?: boolean
}

export const queueOpen = ref(false)
export const queueRevision = ref(0)
const ordinary = {
  anchor: null as string | null,
  originalIndex: -1,
  order: [] as string[],
  sourceOrder: [] as string[],
  removed: new Set<string>(),
  shuffled: [] as string[],
  nextRound: [] as string[],
  lastRound: [] as string[],
  history: new Set<string>(),
}
export const originalMusicId = () => ordinary.anchor

// 未展开的歌单由位置查询按同一版本补齐顺序。锚点已删时保留删除前的快照。
export const refreshSourceOrder = (id: string, ids: string[]) => {
  if (ordinary.anchor !== id) return
  const position = sequence.value.positions.get(id)
  if (position != null && position >= 0) {
    ordinary.originalIndex = position
    ordinary.sourceOrder = ids
  }
}

const shuffle = (ids: string[]) => {
  const result = ids.slice()
  for (let i = 0; i < result.length - 1; i++) {
    const j = i + getRandom(0, result.length - i)
    const value = result[i]
    result[i] = result[j]
    result[j] = value
  }
  return result
}

export const listItem = (musicInfo: Music): Item => ({
  musicInfo: toRaw(musicInfo), listId: playInfo.playerListId, playSource: 'list', isTempPlay: false,
})

const prepareRounds = () => {
  orderCache = undefined
  ordinary.lastRound = []
  ordinary.shuffled = []
  ordinary.nextRound = []
  if (appSetting['player.togglePlayMethod'] === 'random' && sequence.value.ready) {
    const ids = sequence.value.ids
    ordinary.shuffled = shuffle(ids.filter(id => id !== ordinary.anchor))
    ordinary.nextRound = shuffle(ids)
  }
}

// 分页歌单只保留随机历史 ID。已有内存列表继续兼容 playedList 的同步访问。
export const recordOrdinary = (item: Item) => {
  const id = item.musicInfo.id
  if (sequence.value.local) addPlayedList(item)
  else ordinary.history.add(id)
}

export const changeQueueMode = (mode: LX.AppSetting['player.togglePlayMethod'], previous: LX.AppSetting['player.togglePlayMethod']) => {
  queueRevision.value++
  if (mode !== 'random' && previous !== 'random') return
  clearPlayedList()
  ordinary.history.clear()
  if (mode === 'random' && ordinary.anchor) {
    const anchor = cachedTrack(ordinary.anchor)
    if (anchor) recordOrdinary(listItem(anchor))
    else ordinary.history.add(ordinary.anchor)
  }
  prepareRounds()
  resetInsertions()
}

const resetOrder = (anchor: string | null, index: number, keepHistory: boolean) => {
  ordinary.anchor = anchor
  ordinary.originalIndex = index
  ordinary.sourceOrder = sequence.value.ids
  ordinary.order = []
  ordinary.removed.clear()
  if (!keepHistory) ordinary.history.clear()
  prepareRounds()
  resetInsertions()
}

export const resetQueue = (music: Music | null, located?: Located, keepHistory = false) => {
  resetSequence(music ? playInfo.playerListId : null, located)
  resetOrder(music?.id ?? null, located?.index ?? -1, keepHistory)
}

export const restoreOriginal = (original: Original, located?: Located) => {
  playInfo.playerListId = original.listId
  clearPlayedList()
  resetSequence(original.listId, located)
  const music = original.musicId ? cachedTrack(original.musicId) : undefined
  if (music) original.index = sequence.value.positions.get(music.id)!
  playInfo.playerPlayIndex = original.index
  resetOrder(original.musicId, original.index, false)
  if (music && appSetting['player.togglePlayMethod'] === 'random') recordOrdinary(listItem(music))
}

// 同一首歌可以插播多次，每个请求按对象身份区分。
const tempKeys = new WeakMap<Item, string>()
let serial = 0
let after = new WeakMap<Item, string>()
export const resetInsertions = () => {
  after = new WeakMap()
  queueRevision.value++
}
export const insertionAfter = (item: Item) => after.get(item) ?? ''
export const restoreInsertions = (insertions: Array<{ item: Item, after: string }>) => {
  clearTempPlayeList()
  for (const entry of insertions) {
    tempPlayList.push(entry.item)
    after.set(entry.item, entry.after)
  }
  queueRevision.value++
}

const heartRow = (track: Track): QueueRow => ({
  key: 'heart:' + track.id,
  item: { listId: null, musicInfo: track.musicInfo, isTempPlay: false, playSource: 'heart' },
  track,
})

const inOrder = (ids: string[], source: string[]) => {
  if (!ids.length) return source
  const remaining = new Set(source)
  const result: string[] = []
  for (const id of ids) {
    if (remaining.delete(id)) result.push(id)
  }
  return result.concat([...remaining])
}

// 同一版本只计算一次有效顺序和下标。切歌只改变锚点，随机跳播或跨轮才重新排列。
const buildOrder = () => {
  const source = sequence.value
  const random = appSetting['player.togglePlayMethod'] === 'random'
  if (random && source.ids.length && !ordinary.nextRound.length) prepareRounds()
  const history = !random ? [] : source.local ? playedList.map(item => item.musicInfo.id) : [...ordinary.history]
  const path = random ? history.concat(ordinary.shuffled) : ordinary.order
  const ids = ordinary.removed.size ? source.ids.filter(id => !ordinary.removed.has(id)) : source.ids
  const ordered = inOrder(path, ids)
  const available = source.blocked.size ? ordered.filter(id => !source.blocked.has(id)) : ordered
  const positions = available === source.ids ? source.positions : new Map(available.map((id, i) => [id, i]))
  const anchor = ordinary.anchor
  let split = 0
  if (anchor != null && !positions.has(anchor)) {
    // 同时删除当前曲和相邻曲时，按旧位置左侧仍存在的条目数找后继。
    const previous = ordered.includes(anchor) ? ordered : path.includes(anchor) ? path : ordinary.sourceOrder
    const index = previous.indexOf(anchor)
    if (index >= 0) split = new Set(previous.slice(0, index).filter(id => positions.has(id))).size
    else if (!random && !path.length) {
      // 分页播放时还没有旧顺序。原下标包含屏蔽项，需换算成可播队列的位置。
      const boundary = source.anchor?.id === anchor ? source.removedIndex ?? ordinary.originalIndex : ordinary.originalIndex
      split = Math.max(0, Math.min(boundary, ordered.length))
      if (source.blocked.size) {
        for (let i = 0; i < boundary && i < ordered.length; i++) {
          if (!positions.has(ordered[i])) split--
        }
      }
    } else split = Math.max(0, ordinary.originalIndex)
  }
  if (anchor && source.ready) refreshSourceOrder(anchor, source.ids)
  return { source, random, ordered, available, positions, split, history: new Set(history), historySize: history.length, pruneHistory: history.some(id => !positions.has(id)) }
}
let orderCache: ReturnType<typeof buildOrder> | undefined
const getOrder = () => {
  if (sequence.value.rules !== dislikeInfo.rules) invalidateSequence()
  if (!orderCache || orderCache.source !== sequence.value ||
    orderCache.random !== (appSetting['player.togglePlayMethod'] === 'random') ||
    (orderCache.random && sequence.value.local && orderCache.historySize !== playedList.length)) orderCache = buildOrder()
  return orderCache
}

const cursor = () => {
  const order = getOrder()
  const index = order.positions.get(ordinary.anchor ?? '') ?? -1
  return { order, index, start: index < 0 ? order.split : index + 1 }
}

const insertion = (pending: (key: string) => boolean) => tempPlayList.find(item => !pending(insertionAfter(item)))

const ordinaryInsertion = (order: ReturnType<typeof buildOrder>, start: number) =>
  insertion(key => key.startsWith('list:') && (order.positions.get(key.slice(5)) ?? -1) >= start)

// 小歌单保留完整 ID 顺序，批量删除当前曲和前序歌曲后仍能定位后继。
export const adjacentQuery = (next: boolean, automatic: boolean): LX.Playlist.CandidateQuery | undefined => {
  if (sequence.value.rules !== dislikeInfo.rules) invalidateSequence()
  const source = sequence.value
  const mode = appSetting['player.togglePlayMethod']
  const anchorId = ordinary.anchor
  const { listId, revision, rules } = source
  if (!listId || specialList(listId) || !anchorId || source.ready || source.loading || source.total <= 500 ||
    !revision || !source.positions.has(anchorId) || exiting.value || session.value || playMusicInfo.isTempPlay ||
    tempPlayList.length || ordinary.order.length || ordinary.removed.size || (mode !== 'list' && mode !== 'listLoop')) return
  const wrap = !next || !automatic || mode === 'listLoop'
  return { type: 'candidate', listId, revision, anchorId, rules, direction: next ? 'next' : 'prev', wrap }
}

export const ordinaryCandidate = (next: boolean, automatic: boolean) => {
  const mode = appSetting['player.togglePlayMethod']
  const original = exiting.value
  const { order, index, start } = cursor()
  const { available, random, history, source } = order
  const anchor = ordinary.anchor
  const current = available[index]
  const following = available[start]
  const before = available[(index < 0 ? start : index) - 1]
  const item = next && tempPlayList.length ? ordinaryInsertion(order, start) : undefined
  if (item) return { item }
  if (!available.length) return { stop: true }
  if (automatic && mode === 'none') return {}
  if (original && anchor && !source.positions.has(anchor)) {
    if (random && anchor === original.musicId && !source.ids[original.index]) {
      const adjacent = next ? following : before
      if (!adjacent || !history.has(adjacent)) return { stop: true }
      return { id: adjacent }
    }
    if (!random && start >= available.length) return { stop: true }
  }
  if (automatic && mode === 'singleLoop' && current) return { id: current }
  if (!next) {
    if (playMusicInfo.isTempPlay && !original) {
      if (!random && current) return { id: current }
      if (random && !before) {
        const resume = source.ids.find(id => order.positions.has(id) && !history.has(id))
        if (resume) return { id: resume }
      }
    }
    if (random && !before && ordinary.lastRound.length) return { id: inOrder(ordinary.lastRound, available).at(-1), rewind: true }
    return { id: before ?? available.at(-1) }
  }
  if (following) return { id: following }
  if (random) {
    const round = inOrder(ordinary.nextRound, available)
    if (round.length > 1 && round[0] === anchor) round.push(round.shift()!)
    return { id: round[0], round, end: true }
  }
  return { id: automatic && mode === 'list' ? undefined : available[0], end: true }
}

export const syncQueuePosition = () => {
  if (ordinary.anchor && sequence.value.ready) refreshSourceOrder(ordinary.anchor, sequence.value.ids)
  invalidateSequence('playlist')
  queueRevision.value++
}

export const acceptCandidate = ({ round, rewind }: ReturnType<typeof ordinaryCandidate>, music: Music, anchor?: LX.Playlist.PlaybackAnchor) => {
  if (!sequence.value.ready) {
    sequence.value.anchor = anchor
    jumpOrdinary(music)
    return
  }
  const order = getOrder()
  const { random, history, positions, ordered } = order
  const id = music.id
  ordinary.anchor = id
  if (!random) return
  if (round ?? rewind) {
    clearPlayedList()
    ordinary.history.clear()
    if (round) {
      ordinary.lastRound = ordered
      ordinary.shuffled = round
      ordinary.nextRound = shuffle(round)
    } else {
      ordinary.nextRound = ordered
      ordinary.shuffled = ordinary.lastRound
      ordinary.lastRound = []
      for (const key of ordinary.shuffled) {
        if (!positions.has(key)) continue
        if (sequence.value.local) playedList.push(listItem(cachedTrack(key)!))
        else ordinary.history.add(key)
      }
    }
    orderCache = undefined
  } else {
    if (order.pruneHistory) {
      const valid = [...history].filter(key => positions.has(key))
      if (sequence.value.local) playedList.splice(0, playedList.length, ...playedList.filter(p => positions.has(p.musicInfo.id)))
      else ordinary.history = new Set(valid)
      orderCache = undefined
    }
    if (!history.has(id)) {
      if (positions.get(id) !== history.size) orderCache = undefined
      history.add(id)
      order.historySize++
    }
  }
}
export const jumpOrdinary = (music: Music) => {
  ordinary.anchor = music.id
  // 展开队列可能先于变更通知读到新版，届时当前 ID 已经不存在。
  ordinary.originalIndex = sequence.value.positions.get(music.id)!
  orderCache = undefined
}

export const heartNext = () => {
  const s = session.value
  if (!s) return null
  const tracks = upcoming(s, t => !dislikeInfo.rules || !hasDislike(t.musicInfo))
  const temp = insertion(key => tracks.some(t => 'heart:' + t.id === key))
  return temp ?? (tracks.length ? heartRow(tracks[0]).item : null)
}

// 只为当前曲、插播和心动条目建行。普通歌曲由虚拟列表按下标访问，编辑时才展开键序列。
export const queueView = () => {
  void queueRevision.value
  const s = session.value
  const items = new Map<string, QueueRow>()
  const future: string[] = []
  const regular = !s && sequence.value.ready ? cursor() : null
  const past = regular ? Math.min(regular.start, regular.order.available.length) : 0
  const virtual = playMusicInfo.isTempPlay || (exiting.value && playMusicInfo.musicInfo?.id !== ordinary.anchor)
  const split = regular && regular.index >= 0 && !virtual ? regular.index : past
  const currentIndex = playMusicInfo.musicInfo ? split : -1
  let currentKey = ''
  if (playMusicInfo.musicInfo) {
    currentKey = (playMusicInfo.isTempPlay ? 'playing:' : playMusicInfo.playSource + ':') + playMusicInfo.musicInfo.id
    items.set(currentKey, { key: currentKey, current: true, item: { ...playMusicInfo, musicInfo: playMusicInfo.musicInfo } })
  }
  if (s) {
    for (const track of upcoming(s, t => !dislikeInfo.rules || !hasDislike(t.musicInfo))) {
      const row = heartRow(track)
      future.push(row.key)
      items.set(row.key, row)
    }
  }
  const first = split + Number(!!currentKey)
  const pendingIndex = (key: string) => {
    if (!regular) return future.indexOf(key)
    if (!key.startsWith('list:')) return -1
    return (regular.order.positions.get(key.slice(5)) ?? -1) - past
  }
  const inserts = tempPlayList.map(item => {
    if (!tempKeys.has(item)) tempKeys.set(item, 'temp:' + ++serial)
    const key = tempKeys.get(item)!
    items.set(key, { key, item })
    return { key, offset: Math.max(0, pendingIndex(insertionAfter(item)) + 1) }
  }).sort((a, b) => a.offset - b.offset)
  const total = first + inserts.length + (regular ? regular.order.available.length - past : future.length)
  const keyAt = (index: number) => {
    if (index < 0 || index >= total) return
    if (index === currentIndex) return currentKey
    if (regular && index < split) return 'list:' + regular.order.available[index]
    let offset = index - first
    for (const entry of inserts) {
      if (entry.offset > offset) break
      if (entry.offset === offset) return entry.key
      offset--
    }
    return regular ? 'list:' + regular.order.available[past + offset] : future[offset]
  }
  const indexOf = (key: string) => {
    if (key === currentKey) return currentIndex
    if (key.startsWith('temp:')) {
      const index = inserts.findIndex(entry => entry.key === key)
      return index < 0 ? -1 : first + index + inserts[index].offset
    }
    if (regular && key.startsWith('list:')) {
      const index = regular.order.positions.get(key.slice(5))
      if (index != null && index < split) return index
    }
    const offset = pendingIndex(key)
    if (offset < 0) return -1
    let index = first + offset
    for (const entry of inserts) {
      if (entry.offset > offset) break
      index++
    }
    return index
  }
  return { items, currentIndex, total, keyAt, indexOf, get keys() { return Array.from({ length: total }, (_, i) => keyAt(i)!) } }
}

// 心动、插播和已有本地歌曲保留同步条目。切歌和预载不经过面板。
export const queuePlan = () => {
  const { keys, items, currentIndex } = queueView()
  const rows = keys.map(key => {
    const row = items.get(key)
    if (row) return row
    const music = cachedTrack(key.slice(5))
    return { key, item: music && listItem(music) }
  })
  const candidate = session.value ? null : ordinaryCandidate(true, true)
  const music = candidate?.id && cachedTrack(candidate.id)
  return { rows, pending: rows.slice(currentIndex + 1), next: session.value ? heartNext() : candidate?.item ?? (music ? listItem(music) : null) }
}

const arrangeInsertions = (pending: string[], items: Map<string, QueueRow>) => {
  if (!tempPlayList.length) return
  const temps: Item[] = []
  let predecessor = ''
  for (const key of pending) {
    const item = items.get(key)?.item
    if (item?.isTempPlay) {
      temps.push(item)
      after.set(item, predecessor)
    } else predecessor = key
  }
  tempPlayList.splice(0, tempPlayList.length, ...temps)
}

export const removeQueueRow = (key: string) => {
  const { keys, items, currentIndex } = queueView()
  const index = keys.indexOf(key)
  if (index < 0 || index === currentIndex) return
  arrangeInsertions(keys.slice(currentIndex + 1).filter(k => k !== key), items)
  const s = session.value
  const track = items.get(key)?.track
  if (s && track) {
    s.queue = s.queue.filter(t => t !== track)
    const index = s.history.indexOf(track)
    if (index >= 0) {
      s.history = s.history.filter(t => t !== track)
      if (s.historyIndex >= index) s.historyIndex--
    }
  } else if (key.startsWith('list:')) {
    ordinary.removed.add(key.slice(5))
    orderCache = undefined
  }
  queueRevision.value++
}

const moveOrdinary = (moved: string, following: string | undefined, previous: string | undefined) => {
  const { ordered } = getOrder()
  if (ordinary.anchor === moved) ordinary.anchor = previous?.slice(5) ?? null
  const ids = ordered.filter(id => id !== moved)
  const position = following ? ids.indexOf(following.slice(5)) : ids.length
  ids.splice(position, 0, moved)
  if (appSetting['player.togglePlayMethod'] === 'random') {
    ordinary.shuffled = ids
    const cursor = playedList.findIndex(p => p.musicInfo.id === ordinary.anchor)
    playedList.splice(cursor + 1)
    const old = playedList.findIndex(p => p.musicInfo.id === moved)
    if (old >= 0) playedList.splice(old, 1)
    const history = [...ordinary.history]
    ordinary.history = new Set(history.slice(0, history.indexOf(ordinary.anchor ?? '') + 1))
    ordinary.history.delete(moved)
  } else ordinary.order = ids
  orderCache = undefined
}

export const moveQueueRow = (key: string, target?: string, below = false) => {
  const { keys, items, currentIndex } = queueView()
  const from = keys.indexOf(key)
  if (key === target || from < 0 || from === currentIndex) return
  const future = keys.slice(currentIndex + 1).filter(k => k !== key)
  const index = target ? future.indexOf(target) : 0
  if (index < 0) return
  future.splice(index + Number(below), 0, key)
  arrangeInsertions(future, items)
  const following = future.slice(future.indexOf(key) + 1).find(k => !items.get(k)?.item.isTempPlay)
  const track = items.get(key)?.track
  if (session.value && track) moveHeart(session.value, track, following ? items.get(following)?.track : undefined)
  else if (key.startsWith('list:')) moveOrdinary(key.slice(5), following, keys[from - 1])
  queueRevision.value++
}
