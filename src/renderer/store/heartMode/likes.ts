import type { Command, HeartError, Reply } from '@common/types/heartMode'
import { computed, ref, shallowRef, toRaw, watch } from '@common/utils/vueTools'
import { netease } from '@renderer/utils/ipc'
import { convertTracks, seedId, unwrapMusicInfo, type Music } from '@renderer/utils/musicSdk/wy/heartMode'
import { account, accountError } from './account'

// 只用作「我的列表」的页面标识，不创建 LX 本地歌单。
export const LIKES_VIEW = 'netease-likes'
export const viewingLikes = ref(false)
export const likedIds = shallowRef<ReadonlySet<string>>()
export const likedSongs = shallowRef<LX.Music.MusicInfoOnline[]>()
export const likesError = ref<HeartError>()
export const loadingLikes = ref(false)
export const savingLike = ref<string>()
const owner = computed(() => account.value.ready ? account.value.revision : undefined)
let generation = 0
let reloadAfterSave = false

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
  if (!owner.value) return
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
      return
    }
    likedIds.value = new Set(result.likedIds)
    // 不喜欢规则只过滤推荐，不能隐藏用户在网易云点过红心的歌曲。
    likedSongs.value = result.tracks && convertTracks(result.tracks).map(track => track.musicInfo)
  } finally {
    if (token === generation) loadingLikes.value = false
  }
}

export const watchLikes = () => watch(owner, revision => {
  generation++
  reloadAfterSave = false
  likedIds.value = undefined
  likedSongs.value = undefined
  likesError.value = undefined
  savingLike.value = undefined
  loadingLikes.value = false
  if (revision) void loadLikes()
}, { immediate: true, flush: 'sync' })

export const toggleLike = async(music: Music): Promise<HeartError | 'unconfirmed' | undefined> => {
  const song = toRaw(unwrapMusicInfo(music))
  const id = seedId(song)
  if (!owner.value || !id || song.source !== 'wy' || savingLike.value || loadingLikes.value || !likedIds.value) return
  const like = !likedIds.value.has(id)
  const token = ++generation
  savingLike.value = id
  try {
    const result = await request({ op: 'setLike', revision: owner.value, id, like }, token)
    if (!result) return
    if (result.error) {
      // 响应丢失时服务端可能已经写入。只重新读取一次，绝不自动重发写操作。
      if (['network', 'http', 'invalid'].includes(result.error) && token === generation) {
        likedIds.value = undefined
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
