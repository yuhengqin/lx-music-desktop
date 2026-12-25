import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs, type Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'

export type DownloadPaths = Pick<LX.Download.ListItem['metadata'], 'filePath' | 'tempPath'>

const tempPrefix = (id: string, filePath: string) => {
  const hash = createHash('sha256').update(JSON.stringify([id, filePath])).digest('hex')
  return path.join(path.dirname(filePath), `.lx-${hash.slice(0, 24)}-`)
}

const isOwnedPath = (id: string, paths: DownloadPaths): paths is Required<DownloadPaths> => {
  const { filePath, tempPath } = paths
  if (!tempPath || !filePath || tempPath === filePath) return false
  const prefix = tempPrefix(id, filePath)
  return tempPath.startsWith(prefix) && /^[a-f0-9-]{36}\.part$/.test(tempPath.slice(prefix.length))
}

// 旧版的 filePath 指向成品，不能根据已下载字节数推断文件归属。
export const prepareDownloadPaths = (id: string, savePath: string, fileName: string, previous?: DownloadPaths) => {
  if (!fileName || fileName !== path.basename(fileName) || fileName === '.' || fileName === '..') throw new Error('Invalid download file name')
  if (previous && isOwnedPath(id, previous) && path.basename(previous.filePath) === fileName) {
    return { filePath: previous.filePath, tempPath: previous.tempPath }
  }
  if (!savePath) throw new Error('Download directory is empty')
  const filePath = path.resolve(savePath, fileName)
  return { filePath, tempPath: `${tempPrefix(id, filePath)}${randomUUID()}.part` }
}

const statFile = async(file: string) => {
  try {
    return await fs.lstat(file)
  } catch (err: any) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

export const removeDownloadTemp = async(id: string, paths: DownloadPaths) => {
  if (!isOwnedPath(id, paths)) return
  const stat = await statFile(paths.tempPath)
  if (stat?.isFile() && stat.nlink === 1) await fs.unlink(paths.tempPath)
}

const sameFile = (left: Stats, right: Stats | null) => right?.isFile() && left.dev === right.dev && left.ino === right.ino

const conflict = () => Object.assign(new Error('Download file already exists'), { code: 'EEXIST' })

// 只打开单链接普通文件。再次检查打开的描述符，避免检查与写入之间路径被替换。
const openTemp = async(tempPath: string) => {
  const existing = await statFile(tempPath)
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw conflict()
  const file = await fs.open(tempPath, existing ? 'r+' : 'wx+')
  try {
    const stat = await file.stat()
    if (stat.nlink !== 1 || (existing && !sameFile(stat, existing))) throw conflict()
    return { file, stat }
  } catch (err) {
    await file.close()
    throw err
  }
}

export const saveDownload = async(
  { filePath, tempPath }: Required<DownloadPaths>, skipExisting: boolean, signal: AbortSignal,
  write: (file: FileHandle, size: number) => Promise<void>,
) => {
  const existing = await statFile(filePath)
  if (existing && (skipExisting || !existing.isFile())) throw conflict()
  signal.throwIfAborted()
  const { file, stat } = await openTemp(tempPath)
  try {
    await write(file, stat.size)
  } finally {
    await file.close()
  }
  if (!sameFile(stat, await statFile(tempPath))) throw conflict()
  if (existing) {
    const current = await statFile(filePath)
    if (!sameFile(existing, current) || existing.mtimeMs !== current?.mtimeMs) throw conflict()
    signal.throwIfAborted()
    await fs.rename(tempPath, filePath)
    return
  }

  // 即使下载期间出现了同名文件，也不能覆盖。FAT 等不支持硬链接的卷用独占复制。
  signal.throwIfAborted()
  try {
    await fs.link(tempPath, filePath)
  } catch (err: any) {
    if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(err.code)) throw err
    signal.throwIfAborted()
    await fs.copyFile(tempPath, filePath, constants.COPYFILE_EXCL)
  }
  await fs.unlink(tempPath)
}
