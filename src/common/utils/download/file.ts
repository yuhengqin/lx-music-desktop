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
  if (resume && previous.fileIdentity && (!previous.fileIdentity.temp || previous.fileIdentity.tempVersion)) {
    return { filePath: previous.filePath, tempPath: previous.tempPath, fileIdentity: previous.fileIdentity }
  }
  if (!resume && !savePath) throw new Error('Download directory is empty')
  // 旧任务缺少文件身份或写入版本时保留原目录，另建临时文件，也没有覆盖现有成品的依据。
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

// 用字符串无损保存大文件号和纳秒时间。原地修改不会改变文件身份，还需核对上次保存进度时的版本。
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
const version = (stat: BigIntStats) => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
const targetVersion = (stat: BigIntStats | null) => stat ? `${identity(stat)}:${version(stat)}` : null

const isTemp = (expected: LX.Download.FileIdentity, stat: BigIntStats) =>
  stat.isFile() && stat.nlink === 1n && identity(stat) === expected.temp
const matchesTemp = (expected: LX.Download.FileIdentity, stat: BigIntStats) =>
  isTemp(expected, stat) && expected.tempVersion === version(stat)

const removePartial = async(filePath: string, expected: LX.Download.FileIdentity) => {
  const stat = await statFile(filePath)
  if (stat && matchesTemp(expected, stat)) await fs.unlink(filePath)
}

export const removeDownloadTemp = async(id: string, paths: DownloadPaths) => {
  if (!isTaskPath(id, paths) || !paths.fileIdentity?.temp) return
  await removePartial(paths.tempPath, paths.fileIdentity)
}

const conflict = () => Object.assign(new Error('Download file already exists'), { code: 'EEXIST' })

const checkTemp = async(file: FileHandle, expected: LX.Download.FileIdentity) => {
  const stat = await file.stat({ bigint: true })
  if (!matchesTemp(expected, stat)) throw conflict()
  return stat
}

// 只在自己的写入或截断完成后更新版本，不能在暂停或关闭时按路径重新认领文件。
const recordTempWrite = async(file: FileHandle, expected: LX.Download.FileIdentity, size: number) => {
  const stat = await file.stat({ bigint: true })
  if (!isTemp(expected, stat) || stat.size !== BigInt(size)) throw conflict()
  expected.tempVersion = version(stat)
}

export const truncateTemp = async(file: FileHandle, expected: LX.Download.FileIdentity) => {
  await checkTemp(file, expected)
  await file.truncate(0)
  await recordTempWrite(file, expected, 0)
}

export const writeChunk = async(file: FileHandle, expected: LX.Download.FileIdentity, chunk: Buffer, position: number) => {
  while (chunk.length) {
    await checkTemp(file, expected)
    const { bytesWritten } = await file.write(chunk, 0, chunk.length, position)
    if (!bytesWritten) throw new Error('Failed to write download data')
    position += bytesWritten
    await recordTempWrite(file, expected, position)
    chunk = chunk.subarray(bytesWritten)
  }
  return position
}

// 只打开单链接普通文件。再次检查打开的描述符，避免检查与写入之间路径被替换。
const openPartial = async(filePath: string, fileIdentity: LX.Download.FileIdentity) => {
  const existing = fileIdentity.temp && await statFile(filePath)
  if (existing && !matchesTemp(fileIdentity, existing)) throw conflict()
  const file = await fs.open(filePath, existing ? 'r+' : 'wx+')
  try {
    const stat = await file.stat({ bigint: true })
    if (existing ? !matchesTemp(fileIdentity, stat) : !stat.isFile() || stat.nlink !== 1n || stat.size !== 0n) throw conflict()
    fileIdentity.temp = identity(stat)
    fileIdentity.tempVersion = version(stat)
    return { file, size: Number(stat.size) }
  } catch (err) {
    await file.close()
    throw err
  }
}

// 只有库中本次任务的随机路径和提交后的完整文件版本都一致，才认可下载盘上的凭据。
const completionDigest = (id: string, tempPath: string, fileVersion: string) =>
  createHash('sha256').update(JSON.stringify([id, tempPath, fileVersion])).digest()

const clearMarker = (marker: string, expected: LX.Download.FileIdentity) => async() => {
  try {
    await removePartial(marker, expected)
  } catch (err: any) {
    if (err.code === 'ENOENT') return
    if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err
    // 完成状态已入库，后续启动不会再读凭据。遇到临时占用时重新核验原版本，仅重试一次。
    await removePartial(marker, expected)
  }
}

export const writeCompletionMarker = async(id: string, paths: DownloadPaths, fileVersion: string | undefined, downloaded: number) => {
  if (!isTaskPath(id, paths) || !fileVersion) throw new Error('缺少已核实的下载成品版本')
  const target = await statFile(paths.filePath)
  if (!target?.isFile() || targetVersion(target) !== fileVersion || !Number.isSafeInteger(downloaded) || downloaded <= 0 || target.size !== BigInt(downloaded)) {
    throw new Error('下载成品版本已改变')
  }
  const marker = paths.tempPath + '.done'
  const expected: LX.Download.FileIdentity = {}
  const { file } = await openPartial(marker, expected)
  try {
    await writeChunk(file, expected, completionDigest(id, paths.tempPath, fileVersion), 0)
  } catch (err) {
    await removePartial(marker, expected)
    throw err
  } finally {
    await file.close()
  }
  return clearMarker(marker, expected)
}

export const readCompletionMarker = async(id: string, paths: DownloadPaths) => {
  if (!isTaskPath(id, paths)) return
  const marker = paths.tempPath + '.done'
  const stat = await statFile(marker)
  if (!stat) return
  // null 表示已有凭据与本次任务或成品冲突，不能回退到缺少版本号的旧记录。
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== 32n) return null
  const expected = { temp: identity(stat), tempVersion: version(stat) }
  const digest = Buffer.alloc(Number(stat.size))
  const file = await fs.open(marker, 'r')
  try {
    if (!matchesTemp(expected, await file.stat({ bigint: true }))) return null
    if ((await file.read(digest)).bytesRead !== digest.length) return null
  } finally {
    await file.close()
  }
  const target = await statFile(paths.filePath)
  if (!target?.isFile() || target.size <= 0n || !Number.isSafeInteger(Number(target.size))) return null
  const fileVersion = targetVersion(target)!
  if (!digest.equals(completionDigest(id, paths.tempPath, fileVersion))) return null
  return {
    downloaded: Number(target.size),
    fileVersion,
    clear: clearMarker(marker, expected),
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

// copyFile 只返回路径操作结果，无法证明随后读到的同名文件是本次副本。独占创建并从写入句柄取版本。
const copyExclusive = async({ tempPath, filePath, fileIdentity }: Required<DownloadPaths>) => {
  const source = await fs.open(tempPath, 'r')
  try {
    const { size } = await checkTemp(source, fileIdentity)
    const copy: LX.Download.FileIdentity = {}
    const { file: output } = await openPartial(filePath, copy)
    try {
      let position = 0
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        position = await writeChunk(output, copy, chunk, position)
      }
      await checkTemp(source, fileIdentity)
      if (BigInt(position) !== size) throw new Error('Incomplete download')
      return `${copy.temp}:${copy.tempVersion}`
    } catch (err) {
      await removePartial(filePath, copy)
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
  write: (file: FileHandle, size: number) => Promise<void>,
): Promise<SavedDownload> => {
  const { filePath, tempPath, fileIdentity } = paths
  const existing = await statFile(filePath)
  if (existing && (skipExisting || !existing.isFile())) throw conflict()
  const target = targetVersion(existing)
  if (fileIdentity.target === undefined) fileIdentity.target = target
  else if (fileIdentity.target !== target) throw conflict()
  signal.throwIfAborted()
  const { file, size } = await openPartial(tempPath, fileIdentity)
  try {
    await write(file, size)
  } finally {
    await file.close()
  }
  const source = await statFile(tempPath)
  if (!source || !matchesTemp(fileIdentity, source)) throw conflict()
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
    saved.fileVersion = await copyExclusive(paths)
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
