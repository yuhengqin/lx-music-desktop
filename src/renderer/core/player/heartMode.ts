import { shallowReactive, watch } from '@common/utils/vueTools'
import type { HeartError } from '@common/types/heartMode'
import { normalize, seedId, unwrapMusicInfo, type Music } from '@renderer/utils/musicSdk/wy/heartMode'
import { getOtherSource } from '@renderer/core/music/utils'
import { dislikeInfo } from '@renderer/store/dislikeList'
import { hasDislike } from '@renderer/core/dislikeList'
import { appSetting } from '@renderer/store/setting'
import { heartId } from '@common/utils/heartId'
import { queryPlaylist } from '@renderer/store/list/playlistQuery'
import { specialList } from '@renderer/store/player/sequence'
import { getListDetailAll } from '@renderer/store/songList/action'
import { getList } from '@renderer/store/player/action'
import { attempts, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { session, exiting, preparing, starting, restoring, deferredOwner } from '@renderer/store/heartMode/state'
import { account, accountBusy, call, checkAccount, openLogin, closeLogin, loginOpen } from '@renderer/store/heartMode/account'
import { clearHeartResume } from '@renderer/utils/ipc'
import { dialog } from '@renderer/plugins/Dialog'
import { cancelRefill, commitPlaying, createQueue, refill, type NeteaseTrack, type Session, type Track } from './heartQueue'
import { originalMusicId } from './playQueue'
import { playHeart } from './action'
import { cancelPendingListPlayback, captureListPlayback } from './listPlayback'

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
    if (!loginOpen.value) void call({ op: 'cancel' })
  }
}
const closeSession = (direct = false) => {
  if (direct) exiting.value = null
  else if (session.value) exiting.value = session.value.original
  session.value = null
}
const pauseRefill = (s: Session) => {
  // 红心同步也会发现授权过期。使在途推荐失效，保留已入队歌曲，不向扫码请求发送取消。
  if (s.loading) cancelRefill(s)
  s.status = 'exhausted'
  s.error = account.value.nickname === null ? 'login' : 'liked'
}
export const watchHeartAccount = () => watch(account, value => {
  const s = session.value
  if (!s) return
  if (value.nickname !== null && s.owner !== value.revision) {
    // 扫码换号只丢弃旧账号的队列，保留正在等待扫码结果的选种操作。
    if (s.loading) cancelRefill(s)
    closeSession()
  } else if (!value.ready) pauseRefill(s)
  else if (s.error === 'login' || s.error === 'liked') {
    s.error = null
    s.status = 'active'
  }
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

const batch = async(id: string, seen: ReadonlySet<string>, lastAttempt = false): Promise<{ tracks: NeteaseTrack[], error?: HeartError, retried?: boolean }> => {
  const result = await call(lastAttempt ? { op: 'recommend', id, lastAttempt } : { op: 'recommend', id })
  if (result.error) return { tracks: [], error: result.error }
  if (!result.tracks?.length) return { tracks: [], error: 'empty', retried: result.retried }
  const tracks = normalize(result.tracks, seen).map(t => ({ ...t, id: seedId(t.musicInfo)! }))
  if (!tracks.length) return { tracks, error: result.tracks.every(t => seen.has(t.id)) ? 'noNew' : 'filtered', retried: result.retried }
  return { tracks }
}

export const replenish = async(replace = false) => {
  const s = session.value
  if (!s || preparing.value || window.lx.isPlayedStop || loginOpen.value || accountBusy.value) return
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
    if (session.value !== s || preparing.value || window.lx.isPlayedStop) return
  }
  if (!account.value.ready) {
    pauseRefill(s)
    return
  }
  if (s.owner !== account.value.revision) return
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

// 按页等概率抽取网易云种子，只有最终选中的歌曲需要完整元数据。
const localSeed = async(listId: string, current: Music | null, valid: () => boolean) => {
  const rules = dislikeInfo.rules
  const filter = rules ? await queryPlaylist({ type: 'ids', listId, rules }) : null
  const blocked = filter && new Set(filter.blockedIds)
  const preferred = current && !hasDislike(current) ? seedId(current) : null
  let revision = filter?.revision
  let cursor: LX.Playlist.Cursor | undefined
  let selected: string | undefined
  let count = 0
  for (let offset = 0; valid() && rules === dislikeInfo.rules; offset += 500) {
    const page = await queryPlaylist({ type: 'page', listId, offset, limit: 500, revision, cursor })
    if (!valid() || rules !== dislikeInfo.rules) return
    revision = page.revision
    cursor = page.next
    for (const row of page.rows) {
      if (row.source !== 'wy' || blocked?.has(row.id)) continue
      const id = heartId(row.songId)
      if (!id) continue
      if (id === preferred && current) return current
      if (Math.random() < 1 / ++count) selected = row.id
    }
    if (offset + page.rows.length >= page.total) break
  }
  if (!selected || !valid()) return
  const { track } = await queryPlaylist({ type: 'track', listId, revision, id: selected })
  if (valid() && track && !hasDislike(track)) return track
}

const choose = async(target: Target, current: Music | null, valid: () => boolean): Promise<Music | undefined> => {
  if (!target) {
    let cursor: number | undefined
    do {
      const result = await call(cursor ? { op: 'seed', cursor } : { op: 'seed' })
      if (result.error) throw new Error(result.error)
      if (!valid()) return
      const song = normalize(result.tracks ?? [])[0]?.musicInfo
      if (song) return song
      cursor = result.cursor
    } while (cursor)
    return
  }
  if ('local' in target) return localSeed(target.local, current, valid)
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
    if (valid()) void dialog(window.i18n.t('heart_page'))
    return fromList(target.page, current)
  } finally {
    clearTimeout(timer)
  }
}

const matchCurrent = async(current: Music) => {
  const { meta: { toggleMusicInfo }, name } = unwrapMusicInfo(current)
  if (toggleMusicInfo && seedId(toggleMusicInfo) && !hasDislike(toggleMusicInfo)) return toggleMusicInfo
  if (!name.trim()) return null
  try {
    const matches = await getOtherSource(current, false, 'wy')
    return matches.find(song => seedId(song) && !hasDislike(song)) ?? null
  } catch (err) {
    if (err instanceof Error && err.message === 'find music timeout') return null
    throw err
  }
}

// 无参由播放模式菜单触发，保留当前曲目。显式 null 是从红心歌单选歌并播放。
export const startHeart = async(target?: Target) => {
  if (target && !('online' in target) && !('local' in target) && !seedId(target)) return dialog(window.i18n.t('heart_unsupported'))
  // 保留当前曲进入心动时播放编号不会变化，需显式撤销更早的普通点播。
  cancelPendingListPlayback()
  suspendHeart()
  window.lx.isPlayedStop = false
  const token = ++intent
  const isCurrent = captureListPlayback()
  const current = playMusicInfo.musicInfo
  // 列表更新有节流，准备期间下标可能已指向另一首。插播时提前记住原列表歌曲。
  const listId = playInfo.playerListId
  const index = playInfo.playerPlayIndex
  const musicId = originalMusicId()
  const valid = () => token === intent && isCurrent() && playMusicInfo.musicInfo === current && !window.lx.isPlayedStop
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
    // 匹配和读取歌单期间可能已换号或另行扫码。推荐和扫码共用请求通道，
    // 只有本次选种主动要求的重新登录才允许接续到新账号。
    let owner = account.value.revision
    const ready = () => valid() && !loginOpen.value && !accountBusy.value && account.value.ready && account.value.revision === owner
    const loginAgain = async() => {
      if (!valid() || !await openLogin()) return false
      owner = account.value.revision
      return ready()
    }
    const retained = target === undefined && current && !seedId(current) ? current : null
    const source = retained ? await matchCurrent(retained) : target === undefined ? current : target
    if (!ready()) return
    const pickSeed = async() => {
      const song = await choose(source, current, ready)
      if (!ready()) throw new Error('cancel')
      const id = seedId(song)
      if (!song || !id || ('source' in song && song.source !== 'wy')) throw new Error('noSeed')
      return { song, id }
    }
    let selected
    try {
      selected = await pickSeed()
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'login') throw err
      if (!await loginAgain()) return
      selected = await pickSeed()
    }
    if (!ready()) return
    let result = await batch(selected.id, new Set([selected.id]))
    if (result.error === 'login') {
      if (!await loginAgain()) return
      // 扫码可能换号，从红心歌单随机选出的种子需要重新获取。
      if (!source) {
        selected = await pickSeed()
        if (!ready()) return
      }
      result = await batch(selected.id, new Set([selected.id]))
    }
    if (!valid()) return
    if (result.error) {
      error = result.error
      return
    }
    if (!ready()) return
    const { song, id } = selected
    let original = session.value?.original ?? exiting.value
    if (!original) {
      const position = listId && musicId && !specialList(listId)
        ? (await queryPlaylist({ type: 'index', listId, id: musicId })).index
        : getList(listId).findIndex(m => m.id === musicId)
      if (!ready() || session.value || exiting.value) return
      original = { listId, musicId, index: position < 0 ? index : position, playMethod: appSetting['player.togglePlayMethod'] }
    }
    const same = seedId(current) === id
    const seed: NeteaseTrack = { id, musicInfo: same && current ? current : song }
    const first = retained ? { id: null, musicInfo: retained } : same ? seed : null
    const played = attempts.played === attempts.current ? first : null
    const s = shallowReactive(createQueue(seed, result.tracks, original, played, account.value.revision))
    session.value = s
    exiting.value = null
    starting.value = false
    if (first) {
      playMusicInfo.playSource = 'heart'
      playMusicInfo.isTempPlay = false
      if (!played) s.pending = { track: first, attempt: attempts.current, isSeed: same }
    } else playHeart({ track: seed, isSeed: true })
  } catch (err) {
    error = err instanceof Error && ['login', 'cancel', 'noSeed', 'detail', 'liked', 'invalid', 'business', 'http'].includes(err.message)
      ? err.message as HeartError : 'network'
  } finally {
    if (token === intent) {
      starting.value = false
      if (error && error !== 'cancel' && valid()) void dialog(window.i18n.t(`heart_${error}`))
    }
  }
}
