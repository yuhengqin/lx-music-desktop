import { basename } from 'node:path'

const key = (id: string) => 'lx.download.completed.' + id

// 临时文件名包含每次下载独有的 UUID，启动工作线程前已随任务路径入库。
// 只记录实际提交的文件，不根据同名文件或已收满的字节数推断完成。
export const recordCompletion = ({ id, metadata, downloaded }: LX.Download.ListItem) => {
  if (!metadata.tempPath) return
  try {
    window.localStorage?.setItem(key(id), JSON.stringify({ temp: basename(metadata.tempPath), downloaded }))
  } catch (err) {
    console.error('暂存下载完成记录失败', id, err)
  }
}

export const clearCompletion = (id: string) => {
  try {
    window.localStorage?.removeItem(key(id))
  } catch (err) {
    console.warn('清除下载完成记录失败', id, err)
  }
}

export const readCompletion = ({ id, metadata, isComplate }: LX.Download.ListItem): number | undefined => {
  if (isComplate || !metadata.tempPath) return
  try {
    const raw = window.localStorage?.getItem(key(id))
    if (!raw) return
    const receipt = JSON.parse(raw)
    if (receipt?.temp === basename(metadata.tempPath) && Number.isSafeInteger(receipt.downloaded) && receipt.downloaded > 0) {
      return receipt.downloaded
    }
    clearCompletion(id)
  } catch (err) {
    console.warn('读取下载完成记录失败', id, err)
  }
}
