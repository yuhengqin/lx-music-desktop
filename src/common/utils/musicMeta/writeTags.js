const { renameSync, constants, promises: fs } = require('node:fs')
const path = require('node:path')
const downloadCover = require('./downloader')
const fileVersion = require('./fileVersion')

module.exports = async(filePath, patch, { APIC, fileVersion: expected }, proxy, options) => {
  // 下载标签始终以提交时的版本为准，不能在编辑器接手时重新认领同名文件。
  const original = fileVersion(filePath)
  if (!original || (expected !== undefined && original !== expected)) return
  const { updateFile } = await import('music-metadata/node')
  const picture = await downloadCover(APIC, proxy)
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
