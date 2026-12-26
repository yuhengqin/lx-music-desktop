import { basename } from 'node:path'
import { readCompletionMarker, writeCompletionMarker } from '@common/utils/download/file'

const key = (id: string) => 'lx.download.completed.' + id
type ClearMarker = () => Promise<void>
// 元数据对象跨响应式包装保持不变。移除任务时也要等正在写入的凭据，不能按可复用的歌曲 ID 清理。
const markers = new WeakMap<LX.Download.ListItem['metadata'], Promise<ClearMarker | undefined>>()

// 临时文件名包含每次下载独有的 UUID，启动工作线程前已随任务路径入库。
// 只记录实际提交的文件，不根据同名文件或已收满的字节数推断完成。
export const recordCompletion = ({ id, metadata, downloaded }: LX.Download.ListItem) => {
  if (!metadata.tempPath) return false
  try {
    const storage = window.localStorage
    if (!storage) return false
    const value = JSON.stringify({ temp: basename(metadata.tempPath), downloaded })
    storage.setItem(key(id), value)
    if (storage.getItem(key(id)) !== value) throw new Error('写入后无法读回下载完成记录')
    return true
  } catch (err) {
    console.error('暂存下载完成记录失败', id, err)
    return false
  }
}

export const recordDiskCompletion = async({ id, metadata, downloaded }: LX.Download.ListItem, tempPath?: string, fileVersion?: string) => {
  const pending = writeCompletionMarker(id, { filePath: metadata.filePath, tempPath }, fileVersion, downloaded).catch(err => {
    console.error('在下载目录暂存完成记录失败', id, err)
    return undefined
  })
  markers.set(metadata, pending)
  await pending
}

const clearLocalCompletion = (id: string) => {
  try {
    window.localStorage?.removeItem(key(id))
  } catch (err) {
    console.warn('清除下载完成记录失败', id, err)
  }
}

export const clearCompletion = async({ id, metadata }: LX.Download.ListItem) => {
  clearLocalCompletion(id)
  const marker = markers.get(metadata)
  if (!marker) return
  markers.delete(metadata)
  try {
    const clear = await marker
    await clear?.()
  } catch (err) {
    console.warn('清除下载目录的完成记录失败', id, err)
  }
}

export const readCompletion = async({ id, metadata, isComplate }: LX.Download.ListItem): Promise<{ downloaded: number, fileVersion?: string } | undefined> => {
  if (isComplate || !metadata.tempPath) return
  // 本机存储可能曾经写入但无法读回，优先核验带成品版本的凭据，补写成功后一并清理。
  try {
    const receipt = await readCompletionMarker(id, metadata)
    if (receipt === null) {
      clearLocalCompletion(id)
      return
    }
    if (receipt) {
      markers.set(metadata, Promise.resolve(receipt.clear))
      return { downloaded: receipt.downloaded, fileVersion: receipt.fileVersion }
    }
  } catch (err) {
    console.warn('读取下载目录的完成记录失败', id, err)
  }
  try {
    const raw = window.localStorage?.getItem(key(id))
    if (!raw) return
    const receipt = JSON.parse(raw)
    if (receipt?.temp === basename(metadata.tempPath) && Number.isSafeInteger(receipt.downloaded) && receipt.downloaded > 0) {
      return { downloaded: receipt.downloaded }
    }
    clearLocalCompletion(id)
  } catch (err) {
    console.warn('读取下载完成记录失败', id, err)
  }
}
