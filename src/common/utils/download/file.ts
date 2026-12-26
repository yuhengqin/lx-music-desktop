import { createHash, randomUUID } from 'node:crypto'
import { promises as fs, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'

export type DownloadPaths = Pick<LX.Download.ListItem['metadata'], 'filePath' | 'tempPath' | 'fileIdentity'>

export interface SavedDownload {
  fileVersion?: string
  retryCleanup?: () => Promise<void>
}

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
  if (resume && previous.fileIdentity) {
    return { filePath: previous.filePath, tempPath: previous.tempPath, fileIdentity: previous.fileIdentity }
  }
  if (!resume && !savePath) throw new Error('Download directory is empty')
  // 旧任务缺少文件身份时保留原目录，另建临时文件，也没有覆盖现有成品的依据。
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

// 用字符串无损保存大文件号和纳秒时间。成品还需核对内容版本。
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
const version = (stat: BigIntStats) => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
const targetVersion = (stat: BigIntStats | null) => stat ? `${identity(stat)}:${version(stat)}` : null

const isTemp = (expected: LX.Download.FileIdentity, stat: BigIntStats) =>
  stat.isFile() && stat.nlink === 1n && identity(stat) === expected.temp

const removePartial = async(filePath: string, expected: LX.Download.FileIdentity, copied?: BigIntStats) => {
  const stat = await statFile(filePath)
  if (stat && isTemp(expected, stat) && (!copied || version(stat) === version(copied))) await fs.unlink(filePath)
}

export const removeDownloadTemp = async(id: string, paths: DownloadPaths) => {
  if (!isTaskPath(id, paths) || !paths.fileIdentity?.temp) return
  await removePartial(paths.tempPath, paths.fileIdentity)
}

const conflict = () => Object.assign(new Error('Download file already exists'), { code: 'EEXIST' })

const checkTemp = async(file: FileHandle, expected: LX.Download.FileIdentity) => {
  const stat = await file.stat({ bigint: true })
  if (!isTemp(expected, stat)) throw conflict()
  return stat
}

export const truncateTemp = async(file: FileHandle, expected: LX.Download.FileIdentity) => {
  await checkTemp(file, expected)
  await file.truncate(0)
}

export const writeChunk = async(file: FileHandle, chunk: Buffer, position: number) => {
  while (chunk.length) {
    const { bytesWritten } = await file.write(chunk, 0, chunk.length, position)
    if (!bytesWritten) throw new Error('Failed to write download data')
    position += bytesWritten
    chunk = chunk.subarray(bytesWritten)
  }
  return position
}

// 拒绝符号链接，在打开的描述符上核对文件身份和链接数。
const openPartial = async(filePath: string, fileIdentity: LX.Download.FileIdentity) => {
  const existing = fileIdentity.temp && await statFile(filePath)
  if (existing && !existing.isFile()) throw conflict()
  const file = await fs.open(filePath, existing ? 'r+' : 'wx+')
  try {
    const stat = await file.stat({ bigint: true })
    if (existing ? !isTemp(fileIdentity, stat) : !stat.isFile() || stat.nlink !== 1n || stat.size !== 0n) throw conflict()
    fileIdentity.temp = identity(stat)
    delete fileIdentity.tempVersion
    return { file, size: Number(stat.size) }
  } catch (err) {
    await file.close()
    throw err
  }
}

// 重命名和增减硬链接可能改变 ctime。仅在操作后核对原文件身份、内容版本和预期链接数，再保存完整版本。
const publishedVersion = async(filePath: string, source: BigIntStats, links: bigint) => {
  const stat = await statFile(filePath)
  if (!stat?.isFile() || stat.nlink !== links || identity(stat) !== identity(source) ||
    stat.size !== source.size || stat.mtimeNs !== source.mtimeNs) return
  return targetVersion(stat) ?? undefined
}

const skipTags = (err: unknown) => {
  console.warn('Skipping download tags', err)
  return undefined
}

// 复制失败时，只有目标仍是本次写入的前缀才清理。重新读取仅发生在失败路径。
const matchesCopiedPrefix = async(source: FileHandle, output: FileHandle, size: number) => {
  const expected = Buffer.alloc(64 * 1024)
  const actual = Buffer.alloc(expected.length)
  for (let offset = 0; offset < size; offset += expected.length) {
    const length = Math.min(expected.length, size - offset)
    if ((await source.read(expected, 0, length, offset)).bytesRead !== length ||
      (await output.read(actual, 0, length, offset)).bytesRead !== length ||
      !expected.subarray(0, length).equals(actual.subarray(0, length))) return false
  }
  return true
}

// copyFile 只返回路径操作结果，无法证明随后读到的同名文件是本次副本。独占创建并从写入句柄取版本。
const copyExclusive = async({ tempPath, filePath, fileIdentity }: Required<DownloadPaths>, expectedSize: bigint) => {
  const source = await fs.open(tempPath, 'r')
  try {
    const { size } = await checkTemp(source, fileIdentity)
    if (size !== expectedSize) throw new Error('Incomplete download')
    const copy: LX.Download.FileIdentity = {}
    const { file: output } = await openPartial(filePath, copy)
    let position = 0
    try {
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        position = await writeChunk(output, chunk, position)
      }
      const end = await checkTemp(source, fileIdentity)
      const result = await checkTemp(output, copy)
      if (BigInt(position) !== size || end.size !== size || result.size !== size) throw new Error('Incomplete download')
      return targetVersion(result) ?? undefined
    } catch (err) {
      const partial = await output.stat({ bigint: true })
      if (partial.size <= size && await matchesCopiedPrefix(source, output, Number(partial.size))) {
        await removePartial(filePath, copy, partial)
      }
      throw err
    } finally {
      await output.close()
    }
  } finally {
    await source.close()
  }
}

export const saveDownload = async(
  paths: Required<DownloadPaths>, skipExisting: boolean, signal: AbortSignal,
  write: (file: FileHandle, size: number) => Promise<number>,
): Promise<SavedDownload> => {
  const { filePath, tempPath, fileIdentity } = paths
  const existing = await statFile(filePath)
  if (existing && (skipExisting || !existing.isFile())) throw conflict()
  const target = targetVersion(existing)
  if (fileIdentity.target === undefined) fileIdentity.target = target
  else if (fileIdentity.target !== target) throw conflict()
  signal.throwIfAborted()
  const { file, size } = await openPartial(tempPath, fileIdentity)
  let expectedSize: number
  try {
    expectedSize = await write(file, size)
  } finally {
    await file.close()
  }
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) throw new Error('Incomplete download')
  const expected = BigInt(expectedSize)
  const source = await statFile(tempPath)
  if (!source || !isTemp(fileIdentity, source)) throw conflict()
  if (source.size !== expected) throw new Error('Incomplete download')
  if (existing) {
    const current = await statFile(filePath)
    if (!current?.isFile() || targetVersion(current) !== target) throw conflict()
    signal.throwIfAborted()
    await fs.rename(tempPath, filePath)
    return { fileVersion: await publishedVersion(filePath, source, 1n).catch(skipTags) }
  }

  // 即使下载期间出现了同名文件，也不能覆盖。FAT 等不支持硬链接的卷用独占复制。
  signal.throwIfAborted()
  const saved: SavedDownload = {}
  let linked = true
  try {
    await fs.link(tempPath, filePath)
  } catch (err: any) {
    if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(err.code)) throw err
    signal.throwIfAborted()
    saved.fileVersion = await copyExclusive(paths, expected)
    linked = false
  }
  const cleanup = async() => {
    if (!linked) return removePartial(tempPath, fileIdentity)
    // 重试也必须核对首次清理前的完整版本，不能把外部修改当作本次 unlink 导致的变化。
    const current = await publishedVersion(filePath, source, 2n)
    if (!current || (saved.fileVersion && current !== saved.fileVersion)) return
    saved.fileVersion = current
    const partial = await statFile(tempPath)
    if (!partial?.isFile() || partial.nlink !== 2n || targetVersion(partial) !== current) return
    await fs.unlink(tempPath)
    saved.fileVersion = await publishedVersion(filePath, source, 1n).catch(skipTags)
  }
  try {
    await cleanup()
  } catch {
    // 成品已提交，不能再发起下载。任务释放时再核验并重试一次清理。
    saved.retryCleanup = cleanup
  }
  return saved
}
