import fs from 'node:fs'
import { RequestError, type Cookies } from './request'

export const extract = (headers: string[]): Cookies => {
  const cookies: Cookies = {}
  for (const line of headers) {
    const pair = /^(MUSIC_U|__csrf|MUSIC_R_T|NMTID)=([^;\s]+)/.exec(line)
    if (pair) cookies[pair[1]] = pair[2]
  }
  if (!cookies.MUSIC_U) throw new RequestError('login')
  return cookies
}

export const sessionFile = (file: string, storage: Electron.SafeStorage, platform = process.platform) => {
  const available = async() => await storage.isAsyncEncryptionAvailable() &&
    (platform !== 'linux' || !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))
  const clear = () => {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      throw new RequestError('storage')
    }
  }
  const save = async(cookies: Cookies, signal: AbortSignal) => {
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
