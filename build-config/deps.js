const fs = require('node:fs')
const path = require('node:path')

const sqliteDir = path.join(__dirname, '../node_modules/better-sqlite3')
const bindingFile = path.join(sqliteDir, 'binding.gyp')
const binary = path.join(sqliteDir, 'build/Release/better_sqlite3.node')

function sqliteSource(platform, arch) {
  if (!['linux', 'win32', 'darwin'].includes(platform)) throw new Error(`Unsupported SQLite platform: ${platform}`)
  if (!['x64', 'ia32', 'arm64', 'arm'].includes(arch)) throw new Error(`Unsupported SQLite arch: ${arch}`)

  // Linux 沿用项目构建的兼容库，Windows 和 macOS 使用当前依赖的预构建文件。
  const target = `${platform}-${arch}`
  const source = platform === 'linux'
    ? path.join(__dirname, 'lib', `better_sqlite3_${target}.node`)
    : path.join(sqliteDir, 'prebuilds', `${target}.node`)
  if (!fs.existsSync(source)) throw new Error(`Missing SQLite prebuild for ${target}: ${source}`)
  return source
}

function install(source) {
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.copyFileSync(source, binary)
}

exports.installHostLib = () => install(sqliteSource(process.platform, process.arch))

// 打包期间隐藏 binding.gyp 以免重编译，并在每个目标完成或失败后恢复本机库。
const restore = []
function save(file) {
  const backup = file + '.lx-pack'
  if (fs.existsSync(backup)) throw new Error(`SQLite backup already exists: ${backup}`)
  fs.renameSync(file, backup)
  restore.push(() => fs.renameSync(backup, file))
}

exports.restoreLib = () => {
  while (restore.length) {
    restore.at(-1)()
    restore.pop()
  }
}

exports.beforePack = (platform, arch) => {
  const source = sqliteSource(platform, arch)
  if (restore.length) throw new Error('SQLite is already being packaged')
  try {
    if (fs.existsSync(bindingFile)) save(bindingFile)
    if (fs.existsSync(binary)) save(binary)
    else restore.push(() => fs.rmSync(binary, { force: true }))
    install(source)
  } catch (error) {
    exports.restoreLib()
    throw error
  }
}
