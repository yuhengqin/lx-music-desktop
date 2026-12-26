import { dialog, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { log } from '@common/utils'

type Stores = Record<string, Store>

const stores: Stores = {}
const instances = new Set<Store>()


class Store {
  private readonly filePath: string
  private readonly dirPath: string
  private store: Record<string, any>

  private dirty = false
  private writing?: Promise<void>
  private wake?: () => void
  private syncRevision = 0
  private renaming?: string

  private tempPath() {
    return this.filePath + '.' + Math.random().toString().substring(2, 10) + '.temp'
  }

  private writeFile(next: Record<string, any>) {
    const tempPath = this.tempPath()
    try {
      if (!fs.existsSync(this.dirPath)) fs.mkdirSync(this.dirPath, { recursive: true })
      fs.writeFileSync(tempPath, JSON.stringify(next, null, '\t'), 'utf8')
      // 已提交给线程池的 rename 可能尚未执行，先撤掉它的源文件。
      if (this.renaming) fs.rmSync(this.renaming, { force: true })
      fs.renameSync(tempPath, this.filePath)
      this.store = next
      this.syncRevision++
      this.dirty = false
      this.wake?.()
    } catch (err) {
      fs.rmSync(tempPath, { force: true })
      throw err
    }
  }

  private async writeSnapshot() {
    const revision = this.syncRevision
    const tempPath = this.tempPath()
    try {
      const data = JSON.stringify(this.store, null, '\t')
      await fs.promises.mkdir(this.dirPath, { recursive: true })
      await fs.promises.writeFile(tempPath, data, 'utf8')
      if (revision !== this.syncRevision) {
        await fs.promises.rm(tempPath, { force: true })
        return
      }
      this.renaming = tempPath
      await fs.promises.rename(tempPath, this.filePath)
    } catch (err: any) {
      if (this.renaming && revision !== this.syncRevision && err.code === 'ENOENT') return
      await fs.promises.rm(tempPath, { force: true })
      throw err
    } finally {
      this.renaming = undefined
    }
  }

  private async drain(delay: number) {
    try {
      if (delay > 0) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, delay)
          this.wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        this.wake = undefined
      }
      while (this.dirty) {
        this.dirty = false
        await this.writeSnapshot()
      }
    } catch (err) {
      this.dirty = true
      throw err
    } finally {
      this.writing = undefined
    }
  }

  async setAsync(key: string, value: any, { immediate = false, maxWaitMs = 500 }: { immediate?: boolean, maxWaitMs?: number } = {}): Promise<void> {
    this.store[key] = value
    this.dirty = true
    if (immediate) return this.flush()
    return this.writing ??= this.drain(Math.min(maxWaitMs, 500))
  }

  async flush(): Promise<void> {
    this.wake?.()
    if (this.writing) return this.writing
    if (!this.dirty) return
    return this.writing = this.drain(0)
  }

  constructor(filePath: string, clearInvalidConfig: boolean = false) {
    this.filePath = filePath
    this.dirPath = path.dirname(this.filePath)

    let store: Record<string, any>
    if (fs.existsSync(this.filePath)) {
      if (clearInvalidConfig) {
        try {
          store = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
        } catch {
          store = {}
        }
      } else store = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
    } else store = {}

    if (typeof store != 'object') {
      if (clearInvalidConfig) store = {}
      else throw new Error('parse data error: ' + String(store))
    }
    this.store = store
    instances.add(this)
  }

  get<Value>(key: string): Value {
    return this.store[key]
  }

  has(key: string): boolean {
    return key in this.store
  }

  set(key: string, value: any) {
    this.writeFile({ ...this.store, [key]: value })
  }

  override(value: Record<string, any>) {
    this.writeFile(value)
  }
}

/**
 * 获取 Store 对象
 * @param name store 名
 * @param isIgnoredError 是否忽略错误
 * @param isShowErrorAlert=true 是否显示错误弹窗
 * @returns Store
 */
export default (name: string, isIgnoredError = true, isShowErrorAlert = true): Store => {
  if (stores[name]) return stores[name]
  let store: Store
  const storePath = path.join(global.lxDataPath, name + '.json')
  try {
    store = stores[name] = new Store(storePath, false)
  } catch (err: any) {
    const error = err as Error
    log.error(error)

    if (!isIgnoredError) throw error


    const backPath = storePath + '.bak'
    fs.renameSync(storePath, backPath)
    if (isShowErrorAlert) {
      dialog.showMessageBoxSync({
        type: 'error',
        message: name + ' data load error',
        detail: `We have helped you back up the old ${name} file to: ${backPath}\nYou can try to repair and restore it manually\n\nError detail: ${error.message}`,
      })
      shell.showItemInFolder(backPath)
    }


    store = stores[name] = new Store(storePath, true)
  }
  return store
}

export {
  Store,
}

export const flushAllStores = async(): Promise<void> => {
  const results = await Promise.allSettled(Array.from(instances, async store => store.flush()))
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason
  }
}
