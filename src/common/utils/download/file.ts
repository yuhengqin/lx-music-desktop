import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'

export type DownloadPaths = Pick<LX.Download.ListItem['metadata'], 'filePath' | 'tempPath' | 'fileIdentity'>

const tempPrefix = (id: string, filePath: string) => {
  const hash = createHash('sha256').update(JSON.stringify([id, filePath])).digest('hex')
  return path.join(path.dirname(filePath), `.lx-${hash.slice(0, 24)}-`)
}

const isTaskPath = (id: string, paths: DownloadPaths): paths is DownloadPaths & { tempPath: string } => {
  const { filePath, tempPath } = paths
  if (!tempPath || !filePath || tempPath === filePath) return false
  const prefix = tempPrefix(id, filePath)
  return tempPath.startsWith(prefix) && /^[a-f0-9-]{36}\.part$/.test(tempPath.slice(prefix.length))
}

// 旧版的 filePath 指向成品，不能根据已下载字节数推断文件归属。
export const prepareDownloadPaths = (id: string, savePath: string, fileName: string, previous?: DownloadPaths): Required<DownloadPaths> => {
  if (!fileName || fileName !== path.basename(fileName) || fileName === '.' || fileName === '..') throw new Error('Invalid download file name')
  const resume = previous && isTaskPath(id, previous) && path.basename(previous.filePath) === fileName
  if (resume && previous.fileIdentity) return { filePath: previous.filePath, tempPath: previous.tempPath, fileIdentity: previous.fileIdentity }
  if (!resume && !savePath) throw new Error('Download directory is empty')
  // 只有路径的旧任务保留原目录，另建临时文件，也没有覆盖现有成品的依据。
  const filePath = resume ? previous.filePath : path.resolve(savePath, fileName)
  return { filePath, tempPath: `${tempPrefix(id, filePath)}${randomUUID()}.part`, fileIdentity: resume ? { target: null } : {} }
}

const statFile = async(file: string) => {
  try {
    return await fs.lstat(file, { bigint: true })
  } catch (err: any) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

// 用字符串无损保存大文件号和纳秒时间。写入时身份不变，关闭后另记版本以检查暂停期间的原地修改。
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
const version = (stat: BigIntStats) => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
const targetVersion = (stat: BigIntStats | null) => stat ? `${identity(stat)}:${version(stat)}` : null

const matchesTemp = (expected: LX.Download.FileIdentity, stat: BigIntStats) => {
  return stat.isFile() && stat.nlink === 1n && identity(stat) === expected.temp &&
    (expected.tempVersion === undefined || expected.tempVersion === version(stat))
}

export const removeDownloadTemp = async(id: string, paths: DownloadPaths) => {
  if (!isTaskPath(id, paths) || !paths.fileIdentity?.temp) return
  const stat = await statFile(paths.tempPath)
  if (stat && matchesTemp(paths.fileIdentity, stat)) await fs.unlink(paths.tempPath)
}

const conflict = () => Object.assign(new Error('Download file already exists'), { code: 'EEXIST' })

// 只打开单链接普通文件。再次检查打开的描述符，避免检查与写入之间路径被替换。
const openTemp = async({ tempPath, fileIdentity }: Required<DownloadPaths>) => {
  const existing = await statFile(tempPath)
  if (existing && !matchesTemp(fileIdentity, existing)) throw conflict()
  const file = await fs.open(tempPath, existing ? 'r+' : 'wx+')
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || (existing && !matchesTemp(fileIdentity, stat))) throw conflict()
    fileIdentity.temp = identity(stat)
    delete fileIdentity.tempVersion
    return { file, size: Number(stat.size) }
  } catch (err) {
    await file.close()
    throw err
  }
}

export const saveDownload = async(
  paths: Required<DownloadPaths>, skipExisting: boolean, signal: AbortSignal,
  write: (file: FileHandle, size: number) => Promise<void>,
) => {
  const { filePath, tempPath, fileIdentity } = paths
  const existing = await statFile(filePath)
  if (existing && (skipExisting || !existing.isFile())) throw conflict()
  const target = targetVersion(existing)
  if (fileIdentity.target === undefined) fileIdentity.target = target
  else if (fileIdentity.target !== target) throw conflict()
  signal.throwIfAborted()
  const { file, size } = await openTemp(paths)
  try {
    await write(file, size)
  } finally {
    await file.close()
    const partial = await statFile(tempPath)
    if (partial && matchesTemp(fileIdentity, partial)) fileIdentity.tempVersion = version(partial)
  }
  if (fileIdentity.tempVersion === undefined) throw conflict()
  if (existing) {
    const current = await statFile(filePath)
    if (!current?.isFile() || targetVersion(current) !== target) throw conflict()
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
  // 硬链接会改变链接数和 ctime，清理前仍需确认路径指向刚提交的文件。
  const linked = await statFile(tempPath)
  if (linked?.isFile() && identity(linked) === fileIdentity.temp) await fs.unlink(tempPath)
}
