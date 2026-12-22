import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { File } from '../../../../common/constants_sync'


type AuthKeys = Record<string, LX.Sync.ClientKeyInfo>
let initialized: Promise<AuthKeys> | undefined
let saveQueue: Promise<unknown> = Promise.resolve()

const authFilePath = () => path.join(global.lxDataPath, File.clientDataPath, File.syncAuthKeysJSON)


const saveSyncAuthKeys = async(keys: AuthKeys) => {
  const file = authFilePath()
  const temporary = `${file}.${randomUUID()}.tmp`
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(keys), { encoding: 'utf8', mode: 0o600 })
    await fs.promises.rename(temporary, file)
  } finally {
    await fs.promises.rm(temporary, { force: true })
  }
}

const loadSyncAuthKeys = async(): Promise<AuthKeys> => {
  const file = authFilePath()
  let text: string
  try {
    text = await fs.promises.readFile(file, 'utf8')
  } catch (error: any) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  try {
    const keys = JSON.parse(text)
    if (keys && typeof keys === 'object' && !Array.isArray(keys)) return keys
  } catch { /* 损坏的 JSON 保留备份，并允许重新配对。 */ }
  await fs.promises.rename(file, `${file}.${Date.now()}.${randomUUID()}.bak`)
  console.warn('同步授权缓存格式无效，已保留备份')
  return {}
}

const getKeys = async() => {
  if (!initialized) {
    const task = loadSyncAuthKeys()
    initialized = task
    void task.catch(() => { if (initialized === task) initialized = undefined })
  }
  return initialized
}

export const getSyncAuthKey = async(serverId: string) => {
  return (await getKeys())[serverId] ?? null
}
export const setSyncAuthKey = async(serverId: string, info: LX.Sync.ClientKeyInfo) => {
  const keys = await getKeys()
  const task = saveQueue.then(async() => {
    await saveSyncAuthKeys({ ...keys, [serverId]: info })
    keys[serverId] = info
  })
  saveQueue = task.catch(() => {})
  await task
}

// let syncHost: string
// export const getSyncHost = async() => {
//   if (syncHost === undefined) {
//     const store = getStore(STORE_NAMES.SYNC)
//     syncHost = (store.get('syncHost') as typeof syncHost | null) ?? ''
//   }
//   return syncHost
// }
// export const setSyncHost = async(host: string) => {
//   // let hostInfo = await getData(syncHostPrefix) || {}
//   // hostInfo.host = host
//   // hostInfo.port = port
//   syncHost = host
//   const store = getStore(STORE_NAMES.SYNC)
//   store.set('syncHost', syncHost)
// }
// let syncHostHistory: string[]
// export const getSyncHostHistory = async() => {
//   if (syncHostHistory === undefined) {
//     const store = getStore(STORE_NAMES.SYNC)
//     syncHostHistory = (store.get('syncHostHistory') as string[]) ?? []
//   }
//   return syncHostHistory
// }
// export const addSyncHostHistory = async(host: string) => {
//   let syncHostHistory = await getSyncHostHistory()
//   if (syncHostHistory.some(h => h == host)) return
//   syncHostHistory.unshift(host)
//   if (syncHostHistory.length > 20) syncHostHistory = syncHostHistory.slice(0, 20) // 最多存储20个
//   const store = getStore(STORE_NAMES.SYNC)
//   store.set('syncHostHistory', syncHostHistory)
// }
// export const removeSyncHostHistory = async(index: number) => {
//   syncHostHistory.splice(index, 1)
//   const store = getStore(STORE_NAMES.SYNC)
//   store.set('syncHostHistory', syncHostHistory)
// }
