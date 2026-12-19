// 使用仓库已有的 TypeScript 编译器执行源码，按 Webpack 别名加载。
const ts = require('typescript')
const Module = require('node:module')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '../../src')
const resolve = Module._resolveFilename
Module._resolveFilename = function(id, ...args) {
  return resolve.call(this, id.replace(/^@(renderer|main|common)\//, root + '/$1/'), ...args)
}
const js = require.extensions['.js']
require.extensions['.ts'] = require.extensions['.js'] = (mod, file) => {
  if (!file.startsWith(root + '/')) return js(mod, file)
  mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8').replaceAll('import.meta.url', 'require("node:url").pathToFileURL(__filename).href'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, file)
}
