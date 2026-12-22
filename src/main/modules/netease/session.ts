import fs from 'node:fs'
import { createHash } from 'node:crypto'
import type { LikesSnapshot } from '@common/types/heartMode'
import { heartId } from '@common/utils/heartId'
import { RequestError, type Cookies } from './request'

export const extract = (headers: string[]): Cookies => {
  const cookies: Cookies = {}
  for (const line of headers) {
    const pair = /^(MUSIC_U|__csrf|MUSIC_R_T|NMTID)=([^;\s]+)/.exec(line)
    if (pair) cookies[pair[1]] = pair[2]
  }
  if (!cookies.MUSIC_U) throw new RequestError('invalid')
  return cookies
}

export const sessionFile = (file: string, storage: Electron.SafeStorage, platform = process.platform) => {
  const logoutMarker = file + '.logout'
  const cache = file + '.likes'
  const temp = cache + '.tmp'
  const binding = (bytes: Buffer = fs.readFileSync(file)) => createHash('sha256').update(bytes).digest('hex')
  let activeSession: string | undefined
  const available = async() => await storage.isAsyncEncryptionAvailable() &&
    (platform !== 'linux' || !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))
  const clear = () => {
    activeSession = undefined
    try {
      try {
        fs.rmSync(file, { force: true })
      } catch (err) {
        // 文件被占用时尽量留下空标记，重启后也不能自动恢复旧账号。
        if (!fs.existsSync(logoutMarker)) fs.writeFileSync(logoutMarker, '', { flag: 'wx', mode: 0o600 })
        throw err
      }
      fs.rmSync(cache, { force: true })
      fs.rmSync(temp, { force: true })
      fs.rmSync(logoutMarker, { force: true })
    } catch {
      throw new RequestError('storage')
    }
  }
  const save = async(cookies: Cookies, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (fs.existsSync(logoutMarker)) clear()
    try {
      if (await available()) {
        const bytes = await storage.encryptStringAsync(JSON.stringify(cookies))
        signal.throwIfAborted()
        fs.writeFileSync(file, bytes, { mode: 0o600 })
        activeSession = binding(bytes)
        return true
      }
    } catch {
      signal.throwIfAborted()
    }
    signal.throwIfAborted()
    clear()
    return false
  }
  const load = async(signal: AbortSignal) => {
    if (fs.existsSync(logoutMarker)) return { clearPending: true as const }
    if (!fs.existsSync(file)) return null
    try {
      if (!await available()) throw new RequestError('storage')
      const bytes = fs.readFileSync(file)
      const session = binding(bytes)
      const { result, shouldReEncrypt } = await storage.decryptStringAsync(bytes)
      const cookies = extract(Object.entries(JSON.parse(result)).map(([k, v]) => `${k}=${String(v)}`))
      signal.throwIfAborted()
      const persistent = !shouldReEncrypt || await save(cookies, signal)
      if (!shouldReEncrypt) activeSession = session
      return { cookies, persistent }
    } catch {
      signal.throwIfAborted()
      throw new RequestError('storage')
    }
  }

  // 缓存只能随写入时的登录文件恢复，不能单独证明登录有效。
  const clearLikes = () => {
    try {
      fs.rmSync(cache, { force: true })
      fs.rmSync(temp, { force: true })
    } catch {
      console.warn('无法清除旧账号的网易云红心缓存')
    }
  }
  const loadLikes = async(): Promise<LikesSnapshot | undefined> => {
    if (!fs.existsSync(cache) || !fs.existsSync(file) || fs.existsSync(logoutMarker)) return
    try {
      if (!await available()) return
      const { result } = await storage.decryptStringAsync(await fs.promises.readFile(cache))
      const { session, owner, likedIds, tracks } = JSON.parse(result)
      if (session !== binding() || fs.existsSync(logoutMarker) || typeof owner !== 'string' || !/^[a-f0-9]{64}$/.test(owner) ||
          !Array.isArray(likedIds) || !likedIds.every(id => typeof id === 'string' && heartId(id) === id)) return
      const ids = new Set(likedIds)
      if (ids.size !== likedIds.length) return
      if (tracks !== undefined && (!Array.isArray(tracks) || !tracks.every(item =>
        ids.delete(item?.id) && heartId(item.songInfo?.id) === item.id && heartId(item.songInfo?.privilege?.id) === item.id))) return
      return { owner, likedIds, tracks }
    } catch {
      console.warn('无法读取网易云红心缓存，将从云端重新同步')
    }
  }
  const saveLikes = async(snapshot: LikesSnapshot, signal: AbortSignal) => {
    const session = activeSession
    try {
      if (!session || !await available() || signal.aborted || fs.existsSync(logoutMarker)) return
      const bytes = await storage.encryptStringAsync(JSON.stringify({ session, ...snapshot }))
      if (signal.aborted || session !== activeSession || session !== binding()) return
      fs.writeFileSync(temp, bytes, { mode: 0o600 })
      fs.renameSync(temp, cache)
    } catch {
      // 云端操作已完成，本地缓存写入失败不能诱发写请求重发。
      console.warn('无法保存网易云红心缓存')
    }
  }
  return { load, save, clear, loadLikes, saveLikes, clearLikes }
}
