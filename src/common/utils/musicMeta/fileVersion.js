const { lstatSync } = require('node:fs')

/** @param {string} filePath */
module.exports = filePath => {
  const stat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile()) return null
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}
