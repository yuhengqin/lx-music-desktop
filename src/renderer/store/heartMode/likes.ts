import type { Command, HeartError, Reply } from '@common/types/heartMode'
import { computed, ref, shallowRef, toRaw, watch } from '@common/utils/vueTools'
import { netease } from '@renderer/utils/ipc'
import { convertTracks, seedId, unwrapMusicInfo, type Music } from '@renderer/utils/musicSdk/wy/heartMode'
import { account, accountBusy, accountError, checkAccount, loginOpen } from './account'

// 只用作「我的列表」的页面标识，不创建 LX 本地歌单。
export const LIKES_VIEW = 'netease-likes'
export const viewingLikes = ref(false)
export const likedIds = shallowRef<ReadonlySet<string>>()
export const likedSongs = shallowRef<LX.Music.MusicInfoOnline[]>()
// 匹配只使用最近同步过版本信息的详情。点亮或取消仅改变喜欢状态，避免同一行立即换目标。
export const syncedLikeDetails = shallowRef<ReadonlyMap<LX.Music.MusicInfoOnline, string[]>>()
export const likesError = ref<HeartError>()
export const loadingLikes = ref(false)
export const savingLike = ref<string>()
export const offline = ref(!(globalThis.navigator?.onLine ?? true))
const owner = computed(() => account.value.ready ? account.value.revision : undefined)
const needsSync = ref(false)
export const cachedLikes = computed(() => !!likedIds.value && (needsSync.value || offline.value || !owner.value))
export const canShowLikes = (searchResult: boolean) => account.value.ready || cachedLikes.value || (searchResult && account.value.nickname != null)
let snapshotOwner: string | undefined
let generation = 0
let reloadAfterSave = false

const applyLikes = (ids: string[], tracks?: Reply['tracks'], restored = false) => {
  const syncedIds = new Set(ids)
  likedIds.value = syncedIds
  // 不喜欢规则只过滤推荐，不能隐藏用户在网易云点过红心的歌曲。
  if (tracks) {
    const versions = new Map<LX.Music.MusicInfoOnline, string[]>()
    const details = new Map(tracks.map(track => [track.id, track.songInfo]))
    likedSongs.value = convertTracks(tracks).map(({ musicInfo }) => {
      const info = details.get(String(musicInfo.meta.songId))
      // 旧快照丢失了副标题，云盘元数据由用户填写。这两类歌曲仅用于展示。
      const hints = info?.alia ?? (restored ? undefined : [])
      if (info && !info.pc && Array.isArray(hints) && hints.every(value => typeof value === 'string')) {
        versions.set(musicInfo, hints)
      }
      return musicInfo
    })
    syncedLikeDetails.value = versions
  } else if (likedSongs.value) {
    const songs = new Map(likedSongs.value.map(song => [seedId(song), song]))
    likedSongs.value = ids.flatMap(id => songs.get(id) ?? [])
    const versions = syncedLikeDetails.value
    if (versions) {
      const retained = new Map([...versions].filter(([song]) => syncedIds.has(String(song.meta.songId))))
      if (retained.size !== versions.size) syncedLikeDetails.value = retained
    }
  }
}

// 账号校验可能需要等到网络超时。只读缓存不参与登录判断，也不覆盖已同步的结果。
export const restoreLikes = async() => {
  const initial = account.value
  const { cachedLikes: saved } = await netease({ op: 'cachedLikes' }).catch((): Reply => {
    console.warn('无法恢复网易云红心缓存，将从云端重新同步')
    return { account: account.value, error: 'storage' }
  })
  if (!saved || likedIds.value || account.value.clearPending) return
  if (account.value.revision && saved.owner !== account.value.resumeKey) return
  if (!account.value.persistent && (account.value !== initial || account.value.revision || accountError.value)) return
  snapshotOwner = saved.owner
  needsSync.value = true
  applyLikes(saved.likedIds, saved.tracks, true)
}

// 红心请求独立于心动模式的取消序号。只有登录态或歌单失效时才回传账号变化。
const request = async(command: Extract<Command, { op: 'likes' | 'setLike' }>, token: number) => {
  const reply = await netease(command).catch((): Reply => ({ account: account.value, error: 'network' }))
  if (token !== generation || command.revision !== owner.value) return
  if (reply.account.revision !== command.revision) return
  if (!reply.account.ready) {
    accountError.value = reply.error
    account.value = reply.account
  }
  return reply
}

export const loadLikes = async() => {
  if (!owner.value || offline.value) return
  if (savingLike.value) {
    reloadAfterSave = true
    return
  }
  const token = ++generation
  const details = viewingLikes.value
  loadingLikes.value = true
  likesError.value = undefined
  try {
    const result = await request({ op: 'likes', revision: owner.value, details }, token)
    if (!result || token !== generation) return
    if (result.error || !result.likedIds || (details && !result.tracks)) {
      likesError.value = result.error && result.error !== 'cancel' ? result.error : 'invalid'
      needsSync.value = true
      return
    }
    snapshotOwner = account.value.resumeKey
    applyLikes(result.likedIds, result.tracks)
    needsSync.value = offline.value
  } finally {
    if (token === generation) loadingLikes.value = false
  }
}

const retryDelays = [2000, 5000, 15000, 30000, 60000, 300000]
export const watchLikes = () => {
  let retry: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let reconnectPending = false
  const stopOwner = watch(account, (current, previous) => {
    // 账号请求也会返回相同的账号信息。初次校验确认未登录时版本仍为 0，必须清掉预读缓存。
    if (previous && current.ready === previous.ready && current.revision === previous.revision &&
        current.resumeKey === previous.resumeKey && (current.ready || current.persistent)) return
    generation++
    failures = 0
    reconnectPending = false
    reloadAfterSave = false
    if (!snapshotOwner || (current.resumeKey ? current.resumeKey !== snapshotOwner : !current.persistent)) {
      snapshotOwner = undefined
      likedIds.value = undefined
      likedSongs.value = undefined
      syncedLikeDetails.value = undefined
    }
    needsSync.value = !!likedIds.value
    likesError.value = undefined
    savingLike.value = undefined
    loadingLikes.value = false
    if (current.ready) void loadLikes()
  }, { immediate: true, flush: 'sync' })

  const sync = () => {
    if (offline.value || loginOpen.value || accountBusy.value) return
    if (owner.value) void loadLikes()
    else if (account.value.persistent || account.value.nickname != null) void checkAccount(true)
  }
  const disconnected = () => {
    offline.value = true
    needsSync.value = true
    clearTimeout(retry)
  }
  const connected = () => {
    if (!offline.value && loadingLikes.value) return
    offline.value = false
    failures = 0
    clearTimeout(retry)
    reconnectPending = loginOpen.value || accountBusy.value
    if (!reconnectPending) sync()
  }
  const stopRetry = watch([owner, accountBusy, accountError, loginOpen, offline, loadingLikes, savingLike, likesError], () => {
    clearTimeout(retry)
    if (offline.value || loginOpen.value || accountBusy.value || loadingLikes.value || savingLike.value) return
    if (reconnectPending) {
      reconnectPending = false
      sync()
      return
    }
    const error = owner.value ? likesError.value : accountError.value
    if (!error || !['network', 'http', 'invalid'].includes(error) ||
        (!owner.value && !account.value.persistent && account.value.nickname == null)) {
      failures = 0
      return
    }
    // 系统可能一直报告在线。网络中断时逐渐降频，协议/响应异常只做有限重试。
    if (error !== 'network' && failures >= 3) return
    retry = setTimeout(sync, retryDelays[Math.min(failures++, retryDelays.length - 1)])
  }, { immediate: true })
  if (typeof window !== 'undefined') {
    window.addEventListener('online', connected)
    window.addEventListener('offline', disconnected)
  }
  return () => {
    stopOwner()
    stopRetry()
    clearTimeout(retry)
    generation++
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', connected)
      window.removeEventListener('offline', disconnected)
    }
  }
}

export const toggleLike = async(music: Music): Promise<HeartError | 'unconfirmed' | undefined> => {
  const song = toRaw(unwrapMusicInfo(music))
  const id = seedId(song)
  if (!owner.value || !id || song.source !== 'wy' || savingLike.value || loadingLikes.value || !likedIds.value || cachedLikes.value) return
  const like = !likedIds.value.has(id)
  const token = ++generation
  savingLike.value = id
  try {
    const result = await request({ op: 'setLike', revision: owner.value, id, like }, token)
    if (!result) return
    if (result.error) {
      // 响应丢失时服务端可能已经写入。保留上次确认的状态，只回读，绝不自动重发写操作。
      if (['network', 'http', 'invalid'].includes(result.error) && token === generation) {
        needsSync.value = true
        reloadAfterSave = true
        return 'unconfirmed'
      }
      return result.error
    }
    if (token !== generation) return
    const ids = new Set(likedIds.value)
    if (like) ids.add(id)
    else ids.delete(id)
    likedIds.value = ids
    if (likedSongs.value) {
      likedSongs.value = like ? [song, ...likedSongs.value] : likedSongs.value.filter(item => seedId(item) !== id)
    }
  } finally {
    if (token === generation) {
      savingLike.value = undefined
      if (reloadAfterSave) {
        reloadAfterSave = false
        void loadLikes()
      }
    }
  }
}
