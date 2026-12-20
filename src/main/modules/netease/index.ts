import { createHash } from 'node:crypto'
import type { Account, Command, Reply } from '@common/types/heartMode'
import { heartId } from '@common/utils/heartId'
import { post, RequestError, type Cookies } from './request'
import { extract, type sessionFile } from './session'
import { getLikes, randomSeed, recommend } from './heartMode'
import { createCode, findLiked, verify } from './auth'

export const createService = (file: ReturnType<typeof sessionFile>) => {
  let current: AbortController | undefined
  let syncing: { controller: AbortController, writing: boolean } | undefined
  let key = ''
  let uid: number | null = null
  let cookies: Cookies | null = null
  let liked = ''
  let seedPool: number[] | undefined
  let cursor = 0
  let account: Account = { nickname: null, ready: false, persistent: false, revision: 0 }

  const stopSync = () => {
    syncing?.controller.abort()
    syncing = undefined
  }
  const invalidateLiked = () => {
    stopSync()
    liked = ''
    account = { ...account, ready: false }
  }
  const forget = (expired = false) => {
    stopSync()
    key = liked = ''
    cookies = null
    // 自然过期时仅在内存保留身份用于识别重新扫码是否切换账号。
    if (!expired) uid = null
    account = { nickname: null, ready: false, persistent: false, revision: account.revision }
    try {
      file.clear()
    } catch {
      // 旧密文可能还在，禁止 status / refresh 把已退出的账号重新载入。
      account.clearPending = true
      throw new RequestError('storage')
    }
  }
  const identify = async(auth: Cookies, signal: AbortSignal, persist = false, owner?: number) => {
    const profile = await verify(auth, signal)
    let playlist = ''
    let unavailable: RequestError | undefined
    try {
      if (owner != null && profile.userId !== owner) throw new RequestError('liked')
      playlist = await findLiked(profile.userId, auth, signal)
    } catch (err) {
      if (!(err instanceof RequestError) || err.reason === 'login') throw err
      unavailable = err
    }
    // 查找歌单期间仍可取消扫码。只在请求仍有效时提交账号和凭据。
    signal.throwIfAborted()
    const persistent = persist ? await file.save(auth, signal) : account.persistent
    signal.throwIfAborted()
    if (uid !== profile.userId || liked !== playlist || cookies !== auth) stopSync()
    cookies = auth
    liked = playlist
    const revision = account.revision + Number(uid !== profile.userId)
    uid = profile.userId
    // revision 仅在本进程内有效，重启时用已验证账号的稳定标识匹配本地播放记录。
    const resumeKey = createHash('sha256').update('lx-heart:' + uid).digest('hex')
    account = { nickname: profile.nickname, avatarUrl: profile.avatarUrl, ready: !!liked, persistent, revision, resumeKey }
    if (unavailable) throw unavailable
  }

  const run = async(command: Command, signal: AbortSignal, pool?: number[]): Promise<Partial<Reply>> => {
    switch (command.op) {
      case 'logout':
        forget()
        break
      case 'cancel':
        key = ''
        break
      case 'create': {
        key = ''
        const code = await createCode(signal)
        signal.throwIfAborted()
        key = code.key
        return { qr: code.qr }
      }
      case 'poll': {
        if (!key) throw new RequestError('cancel')
        const result = await post('poll', { type: 3, key }, {}, signal)
        const code = result.body.code as Reply['code']
        // post 在返回前已校验取消信号，旧二维码不能清除新 key。
        // eslint-disable-next-line require-atomic-updates
        if (code === 800 || code === 803) key = ''
        if (code === 803) await identify(extract(result.cookies), signal, true)
        return { code }
      }
      case 'status':
      case 'refresh': {
        if (account.clearPending) throw new RequestError('storage')
        if (!cookies) {
          const saved = await file.load(signal)
          signal.throwIfAborted()
          if (!saved) break
          if (saved.clearPending) {
            account.clearPending = true
            throw new RequestError('storage')
          }
          // eslint-disable-next-line require-atomic-updates
          cookies = saved.cookies
          account.persistent = saved.persistent
        }
        if (!uid || command.op === 'refresh') await identify(cookies, signal)
        break
      }
      case 'likes':
      case 'setLike': {
        if (!cookies || !uid) return { error: 'login' }
        if (!liked) throw new RequestError('liked')
        if (command.op === 'likes') return getLikes(liked, uid, cookies, signal, command.details)
        // 只修改主进程已核对归属的红心歌单，单次只提交用户点击的歌曲。
        const { body } = await post('setLike', {
          op: command.like ? 'add' : 'del', pid: liked, trackIds: JSON.stringify([command.id]), imme: 'true',
        }, cookies, signal)
        if (body.playlistId != null && heartId(body.playlistId) !== liked) throw new RequestError('invalid')
        break
      }
      case 'seed':
      case 'recommend': {
        if (!cookies || !uid) return { error: 'login' }
        if (!liked) throw new RequestError('liked')
        const auth = cookies
        const owner = uid
        const fetch = async() => {
          if (command.op === 'recommend') return { tracks: await recommend(liked, command.id, auth, signal) }
          const { tracks, remaining } = await randomSeed(liked, owner, auth, signal, pool)
          signal.throwIfAborted()
          if (!remaining.length) return { tracks }
          seedPool = remaining
          return { tracks, cursor: ++cursor }
        }
        try {
          return await fetch()
        } catch (err) {
          if (signal.aborted || !(err instanceof RequestError) || err.reason !== 'liked' ||
              (command.op === 'recommend' && command.lastAttempt)) throw err
          invalidateLiked()
          await identify(auth, signal, false, owner)
          signal.throwIfAborted()
          return { ...await fetch(), retried: true }
        }
      }
      default:
        throw new RequestError('invalid')
    }
    return {}
  }

  return async(command: Command): Promise<Reply> => {
    if (!command || !['status', 'refresh', 'logout', 'create', 'poll', 'cancel', 'seed', 'recommend', 'likes', 'setLike'].includes(command.op) ||
        (command.op === 'recommend' && (!heartId(command.id) || typeof command.id !== 'string' ||
          (command.lastAttempt !== undefined && typeof command.lastAttempt !== 'boolean')))) {
      return { account, error: 'invalid' }
    }
    // 游标仅对上一次取种有效。不能让迟到的翻页打断新账号或新一轮请求。
    let pool: number[] | undefined
    if (command.op === 'seed' && command.cursor !== undefined) {
      if (!Number.isSafeInteger(command.cursor) || command.cursor <= 0) return { account, error: 'invalid' }
      if (!seedPool || command.cursor !== cursor) return { account, error: 'cancel' }
      pool = seedPool
    }
    const controller = new AbortController()
    if (command.op === 'likes' || command.op === 'setLike') {
      if (!Number.isSafeInteger(command.revision) || command.revision <= 0 ||
          (command.op === 'likes' ? typeof command.details !== 'boolean'
            : typeof command.like !== 'boolean' || typeof command.id !== 'string' || heartId(command.id) !== command.id)) {
        return { account, error: 'invalid' }
      }
      // 红心同步与推荐互不取消。写请求绑定点击时的账号，结果未明时禁止覆盖或重试。
      if (command.revision !== account.revision || syncing?.writing) return { account, error: 'cancel' }
      stopSync()
      syncing = { controller, writing: command.op === 'setLike' }
    } else {
      seedPool = undefined
      current?.abort()
      current = controller
    }
    const signal = controller.signal
    try {
      const data = await run(command, signal, pool)
      signal.throwIfAborted()
      return { account, ...data }
    } catch (err) {
      if (signal.aborted) return { account, error: 'cancel' }
      const error = err instanceof RequestError ? err.reason : 'invalid'
      // 扫码使用独立的新凭据，失败不能证明原账号已失效。
      if (error === 'login' && command.op !== 'create' && command.op !== 'poll') {
        try {
          forget(true)
        } catch {
          return { account, error: 'storage' }
        }
      } else if (error === 'liked') invalidateLiked()
      return { account, error }
    } finally {
      if (syncing?.controller === controller) syncing = undefined
    }
  }
}
