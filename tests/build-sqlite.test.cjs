const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const { Arch } = require('electron-builder')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-pack-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const config = path.join(root, 'build-config')
  const modules = path.join(root, 'node_modules')
  const sqlite = path.join(modules, 'better-sqlite3')
  const binding = path.join(sqlite, 'binding.gyp')
  const binary = path.join(sqlite, 'build/Release/better_sqlite3.node')
  const local = target => path.join(config, 'lib', `better_sqlite3_${target}.node`)
  const prebuilt = target => path.join(sqlite, 'prebuilds', `${target}.node`)
  fs.mkdirSync(path.join(config, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(sqlite, 'prebuilds'), { recursive: true })
  // 只模拟 builder 调用钩子的时机，不下载 Electron 或生成安装包。
  fs.writeFileSync(path.join(modules, 'electron-builder.js'), `
    exports.Arch = ${JSON.stringify(Arch)}
    exports.build = async ({ config }) => {
      await config.beforePack({ electronPlatformName: 'win32', arch: exports.Arch.x64 })
      throw new Error('simulated builder failure')
    }
  `)
  for (const file of ['deps.js', 'build-before-pack.js', 'build-after-pack.js', 'build-pack.js', 'postinstall.js']) {
    fs.copyFileSync(path.join(__dirname, '../build-config', file), path.join(config, file))
  }
  fs.writeFileSync(binding, 'binding')
  return {
    root,
    binding,
    binary,
    local,
    prebuilt,
    beforePack: require(path.join(config, 'build-before-pack')),
    afterPack: require(path.join(config, 'build-after-pack')),
    pack: () => spawnSync(process.execPath, [path.join(config, 'build-pack.js'), 'target=win', 'arch=x64', 'type=setup'], { cwd: root, encoding: 'utf8' }),
    postinstall: () => execFileSync(process.execPath, [path.join(config, 'postinstall.js')], { cwd: root }),
  }
}

test('Windows 聚合打包和便携发布只选可用的 SQLite 架构，发布标记仅用于发布入口', t => {
  const { root, prebuilt } = fixture(t)
  const { scripts } = require('../package.json')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts }))
  fs.writeFileSync(path.join(root, 'build-config/pack.js'), '')
  for (const arch of ['x64', 'arm64']) fs.writeFileSync(prebuilt('win32-' + arch), arch)
  fs.writeFileSync(path.join(root, 'node_modules/electron-builder.js'), `
    const fs = require('node:fs')
    exports.Arch = ${JSON.stringify(Arch)}
    exports.build = async options => {
      for (const arch of ['x64', 'ia32', 'arm64']) {
        if (!options[arch]) continue
        const context = { electronPlatformName: 'win32', arch: exports.Arch[arch] }
        await options.config.beforePack(context)
        const lib = fs.readFileSync('node_modules/better-sqlite3/build/Release/better_sqlite3.node', 'utf8')
        fs.appendFileSync('artifacts', options.publish + '-' + options.win[0] + '-' + lib + '\\n')
        await options.config.afterPack(context)
      }
    }
  `)
  for (const script of ['pack:win', 'pack:win:portable', 'publish:win:portable']) {
    const result = spawnSync('npm run --silent ' + script, { cwd: root, shell: true, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
  }
  assert.deepEqual(fs.readFileSync(path.join(root, 'artifacts'), 'utf8').trim().split('\n').sort(),
    ['always-portable-arm64', 'always-portable-x64', 'never-7z-arm64', 'never-7z-x64',
      'never-nsis-arm64', 'never-nsis-x64', 'never-portable-arm64', 'never-portable-x64'])
})

test('Linux 主机跨平台打包按目标选择 SQLite，armv7l 使用本地 arm 库', async t => {
  const { binding, binary, local, prebuilt, beforePack, afterPack } = fixture(t)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  t.after(() => Object.defineProperty(process, 'platform', platform))
  Object.defineProperty(process, 'platform', { value: 'linux' })
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, 'host')
  fs.writeFileSync(local('linux-x64'), 'linux-x64')
  fs.writeFileSync(local('win32-x64'), 'legacy')
  for (const [electronPlatformName, arch, name] of [
    ['win32', Arch.x64, 'x64'],
    ['win32', Arch.arm64, 'arm64'],
    ['darwin', Arch.x64, 'x64'],
    ['darwin', Arch.arm64, 'arm64'],
    ['linux', Arch.x64, 'x64'],
    ['linux', Arch.arm64, 'arm64'],
    ['linux', Arch.armv7l, 'arm'],
  ]) {
    const target = `${electronPlatformName}-${name}`
    fs.writeFileSync(electronPlatformName === 'linux' ? local(target) : prebuilt(target), target)
    const context = { electronPlatformName, arch, packager: { appInfo: { info: { _metadata: { macLanguagesInfoPlistStrings: {} } } } } }
    await beforePack(context)
    assert.equal(fs.readFileSync(binary, 'utf8'), target)
    assert.equal(fs.existsSync(binding), false)
    await afterPack(context)
    assert.equal(fs.readFileSync(binding, 'utf8'), 'binding')
    assert.equal(fs.readFileSync(binary, 'utf8'), 'host')
  }
})

test('缺少目标库或架构无效时打包失败，保留已有 SQLite 与 binding.gyp', async t => {
  const { binding, binary, local, beforePack } = fixture(t)
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, 'host')
  fs.writeFileSync(local('win32-ia32'), 'legacy')
  for (const [electronPlatformName, arch, diagnostic] of [
    ['win32', Arch.ia32, /win32-ia32/],
    ['linux', Arch.arm64, /linux-arm64/],
    ['darwin', Arch.universal, /universal|arch/i],
    [undefined, Arch.x64, /platform|undefined/i],
  ]) {
    await assert.rejects(beforePack({ electronPlatformName, arch }), diagnostic)
    assert.equal(fs.readFileSync(binary, 'utf8'), 'host')
    assert.equal(fs.readFileSync(binding, 'utf8'), 'binding')
  }
})

test('打包中途失败未运行 afterPack 时也恢复原始依赖', t => {
  const { binding, binary, prebuilt, pack } = fixture(t)
  fs.writeFileSync(prebuilt('win32-x64'), 'target')
  const result = pack()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /simulated builder failure/)
  assert.equal(fs.existsSync(binary), false)
  assert.equal(fs.readFileSync(binding, 'utf8'), 'binding')
})

test('首次安装在空的依赖目录中为当前平台创建 SQLite 运行库', t => {
  const { binding, binary, local, prebuilt, postinstall } = fixture(t)
  const target = `${process.platform}-${process.arch}`
  fs.writeFileSync(process.platform === 'linux' ? local(target) : prebuilt(target), target)
  postinstall()
  assert.equal(fs.readFileSync(binary, 'utf8'), target)
  assert.equal(fs.readFileSync(binding, 'utf8'), 'binding')
})
