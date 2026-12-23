const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

module.exports = compiler => {
  const source = path.resolve(__dirname, '../../src/main/modules/winMain/macTitlebar.m')
  const output = path.join(compiler.options.output.path, 'mac-titlebar.node')
  compiler.hooks.afterEmit.tap('MacTitlebar', compilation => {
    compilation.fileDependencies.add(source)
    if (fs.statSync(output, { throwIfNoEntry: false })?.mtimeMs >= fs.statSync(source).mtimeMs) return
    // Node-API 不依赖 Electron 的 V8 版本。一次构建可分别打包 Intel 和 Apple 芯片版本。
    execFileSync('xcrun', [
      'clang', '-bundle', '-fobjc-arc', '-framework', 'AppKit', '-undefined', 'dynamic_lookup',
      '-arch', 'x86_64', '-arch', 'arm64', '-mmacosx-version-min=12.0',
      '-I', path.resolve(path.dirname(process.execPath), '../include/node'), source, '-o', output,
    ])
  })
}
