const { lstatSync, renameSync, constants, promises: fs } = require('node:fs')
const path = require('node:path')
const downloadCover = require('./downloader')

const fileVersion = filePath => {
  const stat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile()) return null
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

module.exports = async(filePath, patch, coverUrl, proxy, options) => {
  // 在首次异步等待前记录下载成品，排除符号链接及已移走的文件。
  const original = fileVersion(filePath)
  if (!original) return
  const { updateFile } = await import('music-metadata/node')
  const picture = await downloadCover(coverUrl, proxy)
  if (picture) patch.picture = [picture]
  if (fileVersion(filePath) !== original) return

  // updateFile 内部也会异步替换文件。仅让它操作同卷私有副本，最后再核对成品。
  const dir = await fs.mkdtemp(path.join(path.dirname(filePath), '.lx-meta-'))
  const staged = path.join(dir, 'audio' + path.extname(filePath))
  try {
    await fs.copyFile(filePath, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    const { bytesWritten } = await updateFile(staged, patch, options)
    if (bytesWritten > 0 && fileVersion(filePath) === original) renameSync(staged, filePath)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
