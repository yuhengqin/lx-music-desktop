import { shallowReactive, watch } from '@common/utils/vueTools'
import type { HeartError } from '@common/types/heartMode'
import { normalize, seedId, type Music } from '@renderer/utils/musicSdk/wy/heartMode'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { hasDislike } from '@renderer/core/dislikeList'
import { appSetting } from '@renderer/store/setting'
import { getListMusics } from '@renderer/store/list/action'
import { getListDetailAll } from '@renderer/store/songList/action'
import { getList } from '@renderer/store/player/action'
import { attempts, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { session, exiting, preparing, starting, restoring, deferredOwner } from '@renderer/store/heartMode/state'
import { account, call, checkAccount, openLogin, closeLogin, loginOpen } from '@renderer/store/heartMode/account'
import { clearHeartResume } from '@renderer/utils/ipc'
import { dialog } from '@renderer/plugins/Dialog'
import { cancelRefill, commitPlaying, createQueue, refill, type Track } from './heartQueue'
import { originalMusicId } from './playQueue'
import { playHeart } from './action'

let intent = 0
export const allowed = (track: Track) => !dislikeInfo.rules || !hasDislike(track.musicInfo)

export const cancelPreparation = () => {
  // 恢复与顶栏共用登录检查，取消恢复不能中断顶栏的请求。
  if (restoring.value || deferredOwner.value) {
    restoring.value = false
    deferredOwner.value = undefined
    clearHeartResume()
  }
  if (!starting.value) return
  intent++
  starting.value = false
  if (loginOpen.value) closeLogin()
  else void call({ op: 'cancel' })
}
export const suspendHeart = () => {
  cancelPreparation()
  const s = session.value
  if (s?.loading) {
    cancelRefill(s)
    void call({ op: 'cancel' })
  }
}
const closeSession = (direct = false) => {
  if (direct) exiting.value = null
  else if (session.value) exiting.value = session.value.original
  session.value = null
}
export const watchHeartAccount = () => watch(account, value => {
  const s = session.value
  if (!s || value.nickname === null || s.owner === value.revision) return
  // 扫码换号只丢弃旧账号的队列，保留正在等待扫码结果的选种操作。
  if (s.loading) cancelRefill(s)
  closeSession()
}, { flush: 'sync' })
export const exitHeart = (direct = false) => {
  suspendHeart()
  closeSession(direct)
}
export const logout = async() => {
  exitHeart()
  await call({ op: 'logout' })
}

export const onHeartPlaying = (attempt: number) => {
  const s = session.value
  if (!s || attempts.current !== attempt) return
  s.failures = 0
  if (playMusicInfo.playSource === 'heart') commitPlaying(s, attempt)
}

const batch = async(id: string, seen: ReadonlySet<string>, lastAttempt = false): Promise<{ tracks: Track[], error?: HeartError, retried?: boolean }> => {
  const result = await call(lastAttempt ? { op: 'recommend', id, lastAttempt } : { op: 'recommend', id })
  if (result.error) return { tracks: [], error: result.error }
  if (!result.tracks?.length) return { tracks: [], error: 'empty', retried: result.retried }
  const tracks = normalize(result.tracks, seen).map(t => ({ ...t, id: seedId(t.musicInfo)! }))
  if (!tracks.length) return { tracks, error: result.tracks.every(t => seen.has(t.id)) ? 'noNew' : 'filtered', retried: result.retried }
  return { tracks }
}

export const replenish = async(replace = false) => {
  const s = session.value
  if (!s || preparing.value || window.lx.isPlayedStop) return
  if (replace && !account.value.ready) {
    if (account.value.nickname == null) {
      if (!await openLogin()) return
    } else {
      const result = await checkAccount(true)
      if (result.error) {
        s.error = result.error
        return
      }
    }
    if (session.value !== s) return
  }
  await refill(s, batch, replace, allowed)
}

type Target = Music | { local: string } | { online: string, page: Music[] } | null

const currentInList = (list: Music[], current: Music) => {
  const id = seedId(current)
  return id !== null && !hasDislike(current) && list.some(m => seedId(m) === id && !hasDislike(m))
}

const fromList = (list: Music[], current: Music | null) => {
  if (current && currentInList(list, current)) return current
  const valid = list.filter(m => seedId(m) && !hasDislike(m))
  return valid[Math.floor(Math.random() * valid.length)]
}

const choose = async(target: Target, current: Music | null, token: number): Promise<Music | undefined> => {
  if (!target) {
    let cursor: number | undefined
    do {
      const result = await call(cursor ? { op: 'seed', cursor } : { op: 'seed' })
      if (token !== intent || current !== playMusicInfo.musicInfo || window.lx.isPlayedStop) return
      if (result.error) throw new Error(result.error)
      const song = normalize(result.tracks ?? [])[0]?.musicInfo
      if (song) return song
      cursor = result.cursor
    } while (cursor)
    return
  }
  if ('local' in target) return fromList(await getListMusics(target.local), current)
  if (!('online' in target)) return target
  if (current && currentInList(target.page, current)) return current
  let timer: NodeJS.Timeout | undefined
  try {
    const list = await Promise.race([
      getListDetailAll(target.online, 'wy'),
      new Promise<never>((resolve, reject) => { timer = setTimeout(() => { reject(new Error('network')) }, 15000) }),
    ])
    return fromList(list, current)
  } catch {
    if (token === intent) void dialog(window.i18n.t('heart_page'))
    return fromList(target.page, current)
  } finally {
    clearTimeout(timer)
  }
}

export const startHeart = async(target: Target = playMusicInfo.musicInfo) => {
  if (target && !('online' in target) && !('local' in target) && !seedId(target)) return dialog(window.i18n.t('heart_unsupported'))
  suspendHeart()
  window.lx.isPlayedStop = false
  const token = ++intent
  const current = playMusicInfo.musicInfo
  // 列表更新有节流，准备期间下标可能已指向另一首。插播时提前记住原列表歌曲。
  const listId = playInfo.playerListId
  const index = playInfo.playerPlayIndex
  const musicId = originalMusicId()
  const valid = () => token === intent && playMusicInfo.musicInfo === current && !window.lx.isPlayedStop
  starting.value = true
  let error: HeartError | undefined
  try {
    if (!account.value.ready) {
      const status = await checkAccount(account.value.nickname !== null)
      if (!valid()) return
      if (status.error && status.error !== 'login' && status.error !== 'storage') {
        error = status.error
        return
      }
      if (!status.account.ready && !await openLogin()) return
      if (!valid()) return
    }
    const pickSeed = async() => {
      const song = await choose(target, current, token)
      const id = seedId(song)
      if (!song || !id || ('source' in song && song.source !== 'wy')) throw new Error('noSeed')
      return { song, id }
    }
    let selected
    try {
      selected = await pickSeed()
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'login' || !valid()) throw err
      if (!await openLogin() || !valid()) return
      selected = await pickSeed()
    }
    if (!valid()) return
    let result = await batch(selected.id, new Set([selected.id]))
    if (result.error === 'login' && valid()) {
      if (!await openLogin() || !valid()) return
      // 空播种子来自当前账号的红心歌单。扫码可能换号，显式选择的歌曲和歌单则不变。
      if (!target) {
        selected = await pickSeed()
        if (!valid()) return
      }
      result = await batch(selected.id, new Set([selected.id]))
    }
    if (!valid()) return
    if (result.error) {
      error = result.error
      return
    }
    const { song, id } = selected
    let original = session.value?.original ?? exiting.value
    if (!original) {
      const position = getList(listId).findIndex(m => m.id === musicId)
      original = { listId, musicId, index: position < 0 ? index : position, playMethod: appSetting['player.togglePlayMethod'] }
    }
    const same = seedId(current) === id
    const seed: Track = { id, musicInfo: same && current && (!('source' in current) || current.source === 'wy') ? current : song }
    const played = same && attempts.played === attempts.current
    const s = shallowReactive(createQueue(seed, result.tracks, original, played, account.value.revision))
    session.value = s
    exiting.value = null
    starting.value = false
    if (same) {
      playMusicInfo.playSource = 'heart'
      playMusicInfo.isTempPlay = false
      if (!played) s.pending = { track: seed, attempt: attempts.current, isSeed: true }
    } else playHeart({ track: seed, isSeed: true })
  } catch (err) {
    error = err instanceof Error && ['login', 'noSeed', 'detail', 'liked', 'invalid', 'business', 'http'].includes(err.message)
      ? err.message as HeartError : 'network'
  } finally {
    if (token === intent) {
      starting.value = false
      if (error && error !== 'cancel') void dialog(window.i18n.t(`heart_${error}`))
    }
  }
}
