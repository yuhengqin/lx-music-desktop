import { ref, shallowReactive, toRaw } from '@common/utils/vueTools'
import { hasDislike } from '@renderer/core/dislikeList'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { exiting, session } from '@renderer/store/heartMode/state'
import { addPlayedList, clearPlayedList, clearTempPlayeList, getList } from '@renderer/store/player/action'
import { playedList, playInfo, playMusicInfo, tempPlayList } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'
import { getRandom } from '@renderer/utils/index'
import { moveHeart, upcoming, type Original, type Track } from './heartQueue'

type Item = LX.Player.PlayMusicInfo
type Music = Item['musicInfo']
export interface QueueRow {
  key: string
  item: Item
  track?: Track
  current?: boolean
}

export const queueOpen = ref(false)
export const queueRevision = ref(0)
// 只保存本次播放的 ID 顺序。原列表仍负责歌曲信息、定位和持久化。
const ordinary = shallowReactive({
  anchor: null as string | null,
  order: [] as string[],
  sourceOrder: [] as string[],
  removed: new Set<string>(),
  shuffled: [] as string[],
  nextRound: [] as string[],
  lastRound: [] as string[],
  cleared: false,
})
export const originalMusicId = () => ordinary.anchor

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

const listItem = (musicInfo: Music): Item => ({
  musicInfo: toRaw(musicInfo), listId: playInfo.playerListId, playSource: 'list', isTempPlay: false,
})
const prepareRounds = () => {
  ordinary.lastRound = []
  ordinary.shuffled = []
  ordinary.nextRound = []
  if (appSetting['player.togglePlayMethod'] === 'random') {
    const ids = getList(playInfo.playerListId).map(m => m.id)
    ordinary.shuffled = shuffle(ids.filter(id => id !== ordinary.anchor))
    ordinary.nextRound = shuffle(ids)
  }
}

export const changeQueueMode = (mode: LX.AppSetting['player.togglePlayMethod'], previous: LX.AppSetting['player.togglePlayMethod']) => {
  if (mode !== 'random' && previous !== 'random') return
  clearPlayedList()
  if (mode === 'random') {
    // 插播或退出心动后仍以原普通歌曲为起点，不把临时输出加入随机历史。
    const anchor = getList(playInfo.playerListId).find(m => m.id === ordinary.anchor)
    if (anchor) addPlayedList(listItem(anchor))
  }
  prepareRounds()
  resetInsertions()
}

export const resetQueue = (music: Music | null) => {
  ordinary.anchor = music?.id ?? null
  ordinary.sourceOrder = music ? getList(playInfo.playerListId).map(m => m.id) : []
  ordinary.order = []
  ordinary.removed = new Set()
  ordinary.cleared = false
  prepareRounds()
  resetInsertions()
}

export const restoreOriginal = (original: Original) => {
  playInfo.playerListId = original.listId
  const list = getList(original.listId)
  const index = list.findIndex(m => m.id === original.musicId)
  playInfo.playerPlayIndex = index < 0 ? original.index : index
  clearPlayedList()
  resetQueue(list[index] ?? null)
  if (index >= 0) {
    if (appSetting['player.togglePlayMethod'] === 'random') addPlayedList(listItem(list[index]))
    original.index = index
  } else if (original.musicId && original.index >= 0) {
    // 原曲已删除，保留旧位置，让下一首从原位置的后继开始。
    ordinary.anchor = original.musicId
    ordinary.sourceOrder = list.map(m => m.id)
    ordinary.sourceOrder.splice(original.index, 0, original.musicId)
  }
}

// 同一首歌可以插播多次，每个请求按对象身份区分。默认紧跟当前曲目，拖动后才有前置曲目。
const tempKeys = new WeakMap<Item, string>()
let sequence = 0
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
const insertTemps = (songs: QueueRow[]) => {
  if (!tempPlayList.length) return songs
  const pending = new Set(songs.map(row => row.key))
  const groups = new Map<string, QueueRow[]>()
  for (const item of tempPlayList) {
    if (!tempKeys.has(item)) tempKeys.set(item, 'temp:' + ++sequence)
    const key = after.get(item) ?? ''
    const group = pending.has(key) ? key : ''
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push({ key: tempKeys.get(item)!, item })
  }
  const rows = groups.get('') ?? []
  for (const row of songs) {
    rows.push(row)
    const group = groups.get(row.key)
    if (group) for (const temp of group) rows.push(temp)
  }
  return rows
}

const listRow = (music: Music): QueueRow => ({ key: 'list:' + music.id, item: listItem(music) })
const heartRow = (track: Track): QueueRow => ({
  key: 'heart:' + track.id,
  item: { listId: null, musicInfo: track.musicInfo, isTempPlay: false, playSource: 'heart' },
  track,
})
const currentRow = (): QueueRow[] => playMusicInfo.musicInfo
  ? [{ key: (playMusicInfo.isTempPlay ? 'playing:' : playMusicInfo.playSource + ':') + playMusicInfo.musicInfo.id, item: { ...playMusicInfo, musicInfo: playMusicInfo.musicInfo }, current: true }]
  : []

// 在旧顺序中跳过已删除项，把来源中新出现的歌曲接到末尾。
const inOrder = (ids: string[], source: Music[]) => {
  if (!ids.length) return source
  const remaining = new Map(source.map(m => [m.id, m]))
  const result: Music[] = []
  for (const id of ids) {
    const music = remaining.get(id)
    if (!music) continue
    result.push(music)
    remaining.delete(id)
  }
  return result.concat([...remaining.values()])
}

const ordinaryPlan = () => {
  const mode = appSetting['player.togglePlayMethod']
  const original = exiting.value
  const anchor = ordinary.anchor
  const list = getList(playInfo.playerListId)
  const source = list.filter(m => !ordinary.removed.has(m.id) && (!ordinary.cleared || m.id === anchor))
  const playable = (m: Music) => 'progress' in m ? m.isComplate : !dislikeInfo.rules || !hasDislike(m)
  const available = source.filter(playable)
  const ids = new Set(available.map(m => m.id))
  const history = playedList.filter(p => ids.has(p.musicInfo.id))
  const random = mode === 'random'
  const path = random ? playedList.map(p => p.musicInfo.id).concat(ordinary.shuffled) : ordinary.order
  const ordered = inOrder(path, source)
  const index = ordered.findIndex(m => m.id === anchor)
  // 即使锚点已被删除，也按原位置两侧的有效曲目继续，避免旧下标跳过后继。
  let split = index
  if (index < 0) {
    const previous = path.length ? path : ordinary.sourceOrder
    const oldIndex = previous.indexOf(anchor ?? '')
    const remaining = new Set(source.map(m => m.id))
    split = oldIndex < 0 ? 0 : new Set(previous.slice(0, oldIndex).filter(id => remaining.has(id))).size
  }
  const before = ordered.slice(0, split).filter(m => ids.has(m.id))
  const rest = ordered.slice(index < 0 ? split : index + 1).filter(m => ids.has(m.id))
  const current = index >= 0 && ids.has(ordered[index].id) ? ordered[index] : null
  const virtual = playMusicInfo.isTempPlay || (original && playMusicInfo.musicInfo?.id !== anchor)
  const past = before.map(listRow)
  if (virtual && current && !ordinary.cleared) past.push(listRow(current))
  const pending = insertTemps(rest.map(listRow))
  const round = random && !rest.length ? inOrder(ordinary.nextRound, available) : []
  if (round.length > 1 && round[0].id === anchor) round.push(round.shift()!)
  const choose = (next: boolean, automatic: boolean) => {
    if (next && pending[0]?.item.isTempPlay) return { item: pending[0].item }
    if (!available.length || ordinary.cleared) return { item: null, stop: !ordinary.cleared }
    if (automatic && mode === 'none') return { item: null }
    // 心动退出时原曲和旧位置均已失效，只能沿已有历史恢复，不能把随机待播当成历史。
    if (random && original && index < 0 && anchor === original.musicId && !list[original.index]) {
      const adjacent = next ? rest[0] : before.at(-1)
      if (!adjacent || !history.some(p => p.musicInfo.id === adjacent.id)) return { item: null, stop: true }
      return { item: listItem(adjacent) }
    }
    if (original && index < 0 && split >= ordered.length && !random) return { item: null, stop: true }
    if (automatic && mode === 'singleLoop' && current) return { item: listItem(current) }
    if (!next) {
      if (playMusicInfo.isTempPlay && !original) {
        if (!random && current) return { item: listItem(current) }
        if (random && !before.length) {
          const seen = new Set(history.map(p => p.musicInfo.id))
          const resume = available.find(m => !seen.has(m.id))
          if (resume) return { item: listItem(resume) }
        }
      }
      if (random && !before.length && ordinary.lastRound.length) {
        const previous = inOrder(ordinary.lastRound, available).at(-1)!
        return { item: listItem(previous), rewind: true }
      }
      return { item: listItem(before.at(-1) ?? rest.at(-1) ?? current!) }
    }
    if (rest.length) return { item: listItem(rest[0]) }
    if (random) return { item: listItem(round[0]), rollover: true }
    if (automatic && mode === 'list') return { item: null }
    return { item: listItem(before[0] ?? current!) }
  }
  return { past, pending, choose, history, ordered, round }
}

export const queuePlan = () => {
  // 列表缓存和插播定位表不是响应式对象，由变更事件使视图失效。
  void queueRevision.value
  const s = session.value
  if (s) {
    const pending = insertTemps(upcoming(s, t => !dislikeInfo.rules || !hasDislike(t.musicInfo)).map(heartRow))
    return { rows: currentRow().concat(pending), pending, next: pending[0]?.item ?? null }
  }
  const { past, pending, choose } = ordinaryPlan()
  return { rows: past.concat(currentRow(), pending), pending, next: choose(true, true).item }
}

export const ordinaryCandidate = (next: boolean, automatic: boolean) => {
  const plan = ordinaryPlan()
  return { ...plan.choose(next, automatic), plan }
}

export const syncQueuePosition = () => {
  const list = getList(playInfo.playerListId)
  if (list.some(m => m.id === ordinary.anchor)) ordinary.sourceOrder = list.map(m => m.id)
  queueRevision.value++
}

export const acceptCandidate = ({ plan, rollover, rewind }: ReturnType<typeof ordinaryCandidate>, music: Music) => {
  ordinary.anchor = music.id
  if (rollover) {
    ordinary.lastRound = plan.ordered.map(m => m.id)
    ordinary.shuffled = plan.round.map(m => m.id)
    ordinary.nextRound = shuffle(ordinary.shuffled)
    clearPlayedList()
  } else if (rewind) {
    ordinary.nextRound = plan.ordered.map(m => m.id)
    ordinary.shuffled = ordinary.lastRound
    ordinary.lastRound = []
    clearPlayedList()
    for (const item of inOrder(ordinary.shuffled, plan.ordered)) playedList.push(listItem(item))
  } else if (plan.history.length !== playedList.length) {
    playedList.splice(0, playedList.length, ...plan.history)
  }
}
export const jumpOrdinary = (music: Music) => {
  ordinary.anchor = music.id
  ordinary.cleared = false
}

export const clearPending = () => {
  if (session.value) return
  clearTempPlayeList()
  ordinary.cleared = true
  if (playMusicInfo.isTempPlay || exiting.value) ordinary.anchor = null
  exiting.value = null
  resetInsertions()
}

const arrangeInsertions = (pending: QueueRow[]) => {
  if (!tempPlayList.length) return
  const temps: Item[] = []
  let predecessor = ''
  for (const row of pending) {
    if (row.item.isTempPlay) {
      temps.push(row.item)
      after.set(row.item, predecessor)
    } else predecessor = row.key
  }
  tempPlayList.splice(0, tempPlayList.length, ...temps)
}

export const removeQueueRow = (key: string) => {
  const { rows, pending } = queuePlan()
  const row = rows.find(r => r.key === key)
  if (!row || row.current) return
  arrangeInsertions(pending.filter(r => r !== row))
  const s = session.value
  if (s && row.track) {
    s.queue = s.queue.filter(t => t !== row.track)
    const index = s.history.findIndex(t => t === row.track)
    if (index >= 0) {
      s.history = s.history.filter(t => t !== row.track)
      if (s.historyIndex >= index) s.historyIndex--
    }
  } else if (!row.item.isTempPlay) ordinary.removed = new Set(ordinary.removed).add(row.item.musicInfo.id)
  queueRevision.value++
}

const moveOrdinary = (row: QueueRow, following?: QueueRow) => {
  const { ordered, past } = ordinaryPlan()
  const moved = row.item.musicInfo.id
  // 插播期间可把原曲本身移到下一首，此时播放位置落在它前一首之后。
  if (ordinary.anchor === moved) ordinary.anchor = past.at(-2)?.item.musicInfo.id ?? null
  const ids = ordered.map(m => m.id).filter(id => id !== moved)
  const position = following ? ids.indexOf(following.item.musicInfo.id) : ids.length
  ids.splice(position, 0, moved)
  if (appSetting['player.togglePlayMethod'] === 'random') {
    ordinary.shuffled = ids
    const cursor = playedList.findIndex(p => p.musicInfo.id === ordinary.anchor)
    playedList.splice(cursor + 1)
    const old = playedList.findIndex(p => p.musicInfo.id === moved)
    if (old >= 0) playedList.splice(old, 1)
  } else ordinary.order = ids
}

// 先调整可见条目，再把各来源的顺序和插播位置分别提交。未播放的曲目不写入历史。
export const moveQueueRow = (key: string, target?: string, below = false) => {
  const { rows, pending } = queuePlan()
  const row = rows.find(r => r.key === key)
  if (key === target || !row || row.current) return
  const future = pending.filter(r => r !== row)
  const index = target ? future.findIndex(r => r.key === target) : 0
  if (index < 0) return
  future.splice(index + Number(below), 0, row)
  arrangeInsertions(future)
  const following = future.slice(future.indexOf(row) + 1).find(r => !r.item.isTempPlay)
  if (session.value && row.track) moveHeart(session.value, row.track, following?.track)
  else if (!row.item.isTempPlay) moveOrdinary(row, following)
  queueRevision.value++
}
