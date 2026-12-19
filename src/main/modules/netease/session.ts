import fs from 'node:fs'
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
  const available = async() => await storage.isAsyncEncryptionAvailable() &&
    (platform !== 'linux' || !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))
  const clear = () => {
    try {
      try {
        fs.rmSync(file, { force: true })
      } catch (err) {
        // 文件被占用时尽量留下空标记，重启后也不能自动恢复旧账号。
        if (!fs.existsSync(logoutMarker)) fs.writeFileSync(logoutMarker, '', { flag: 'wx', mode: 0o600 })
        throw err
      }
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
      const { result, shouldReEncrypt } = await storage.decryptStringAsync(fs.readFileSync(file))
      const cookies = extract(Object.entries(JSON.parse(result)).map(([k, v]) => `${k}=${String(v)}`))
      signal.throwIfAborted()
      const persistent = !shouldReEncrypt || await save(cookies, signal)
      return { cookies, persistent }
    } catch {
      signal.throwIfAborted()
      throw new RequestError('storage')
    }
  }
  return { load, save, clear }
}
