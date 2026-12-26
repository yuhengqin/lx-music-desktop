const path = require('node:path')
const ts = require('typescript')
const vue = require('@vue/language-core')
const { proxyCreateProgram } = require('@volar/typescript')

// 主类型检查仍按各项目的严格 TS 配置运行。对普通 JS 组件再启用 checkJs，
// 只取 Vue 虚拟脚本及其模板的诊断，不把整个旧版 JS 工具库纳入此次检查。
const host = {
  ...ts.sys,
  getCanonicalFileName: name => name,
  getNewLine: () => ts.sys.newLine,
  onUnRecoverableConfigFileDiagnostic(diagnostic) {
    throw new Error(ts.formatDiagnostic(diagnostic, host))
  },
}

function check(project) {
  const configFile = path.resolve('src', project, 'tsconfig.json').replaceAll('\\', '/')
  const { vueOptions } = vue.createParsedCommandLine(ts, ts.sys, configFile)
  const extensions = [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }]
  const { options, fileNames, errors } = ts.getParsedCommandLineOfConfigFile(configFile, {
    noEmit: true,
    allowNonTsExtensions: true,
    checkJs: true,
    // 未注解的回调参数和初始为 null 的模板引用按 JavaScript 的推断方式处理。
    noImplicitAny: false,
    strictNullChecks: false,
  }, host, undefined, undefined, extensions)
  const createProgram = proxyCreateProgram(ts, ts.createProgram, () => [
    vue.createVueLanguagePlugin(ts, options, vueOptions, name => name),
  ])
  const program = createProgram({ rootNames: fileNames, options, host: ts.createCompilerHost(options) })
  const diagnostics = [...errors, ...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
  for (const name of fileNames) {
    if (!name.endsWith('.vue')) continue
    const file = program.getSourceFile(name)
    if (!file) throw new Error('Vue component not loaded: ' + name)
    if (file.scriptKind !== ts.ScriptKind.JS && file.scriptKind !== ts.ScriptKind.JSX) continue
    diagnostics.push(...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file))
  }
  if (diagnostics.length) {
    process.stderr.write(ts.formatDiagnostics(diagnostics, host))
    process.exitCode = 1
  }
}

check('renderer')
check('renderer-lyric')
