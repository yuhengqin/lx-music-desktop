import type { Account, Command, Reply } from '@common/types/heartMode'
import { heartId } from '@common/utils/heartId'
import { post, RequestError, type Cookies } from './request'
import { extract, type sessionFile } from './session'
import { randomSeed, recommend } from './heartMode'
import { createCode, findLiked, verify } from './auth'

export const createService = (file: ReturnType<typeof sessionFile>) => {
  let current: AbortController | undefined
  let key = ''
  let uid: number | null = null
  let cookies: Cookies | null = null
  let liked = ''
  let account: Account = { nickname: null, ready: false, persistent: false, revision: 0 }

  const forget = () => {
    key = liked = ''
    uid = cookies = null
    account = { nickname: null, ready: false, persistent: false, revision: account.revision + 1 }
    file.clear()
  }
  const identify = async(auth: Cookies, signal: AbortSignal, persist = false) => {
    const profile = await verify(auth, signal)
    const persistent = persist ? await file.save(auth, signal) : account.persistent
    signal.throwIfAborted()
    cookies = auth
    liked = ''
    if (uid !== profile.userId) account.revision++
    uid = profile.userId
    account = { ...account, nickname: profile.nickname, ready: false, persistent }
    liked = await findLiked(uid, auth, signal)
    account.ready = !!liked
  }

  const run = async(command: Command, signal: AbortSignal): Promise<Partial<Reply>> => {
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
        // The signal guards the QR key across refresh and cancel.
        // eslint-disable-next-line require-atomic-updates
        if (code === 800 || code === 803) key = ''
        if (code === 803) await identify(extract(result.cookies), signal, true)
        return { code }
      }
      case 'status':
      case 'refresh': {
        if (!cookies) {
          const saved = await file.load(signal)
          signal.throwIfAborted()
          if (!saved) break
          // eslint-disable-next-line require-atomic-updates
          cookies = saved.cookies
          account.persistent = saved.persistent
        }
        if (!uid || command.op === 'refresh') await identify(cookies, signal)
        break
      }
      case 'seed':
      case 'recommend': {
        if (!cookies || !uid) throw new RequestError('login')
        if (!liked) throw new RequestError('liked')
        const tracks = command.op !== 'recommend'
          ? await randomSeed(liked, cookies, signal)
          : await recommend(liked, command.id, cookies, signal)
        return { tracks }
      }
      default:
        throw new RequestError('invalid')
    }
    return {}
  }

  return async(command: Command): Promise<Reply> => {
    if (!command || !['status', 'refresh', 'logout', 'create', 'poll', 'cancel', 'seed', 'recommend'].includes(command.op) ||
        (command.op === 'recommend' && (!heartId(command.id) || typeof command.id !== 'string'))) {
      return { account, error: 'invalid' }
    }
    current?.abort()
    const controller = current = new AbortController()
    const signal = controller.signal
    try {
      const data = await run(command, signal)
      signal.throwIfAborted()
      return { account, ...data }
    } catch (err) {
      if (signal.aborted) return { account, error: 'cancel' }
      const error = err instanceof RequestError ? err.reason : 'invalid'
      if (error === 'login') {
        try {
          forget()
        } catch {
          return { account, error: 'storage' }
        }
      } else if (error === 'liked') {
        liked = ''
        account.ready = false
      }
      return { account, error }
    }
  }
}
