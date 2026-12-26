// 串行运行全部隔离 Electron 回归测试（需先完成 npm run build）。
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const suites = [
  ['heart-mode', ['tests/heart-mode/electron.cjs']],
  ['library-view', ['tests/library-view.electron.cjs']],
  ['search-songs', ['tests/search-navigation.electron.cjs', 'songs']],
  ['toolbar-navigation', ['tests/toolbar-navigation.electron.cjs']],
  ['source-list-device-sync', ['tests/source-list-device-sync.electron.cjs']],
  ['lyric-window-isolation', ['tests/lyric-window-isolation.electron.cjs']],
  ['user-api-cancel', ['tests/user-api-cancel.electron.cjs']],
]

const rootDir = path.resolve(__dirname, '..')
let failed = 0

for (const [name, args] of suites) {
  const startedAt = Date.now()
  console.log(`\n=== [test:electron] ${name} ===`)
  const result = spawnSync(process.execPath, args, {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env,
  })
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  if (result.status !== 0) {
    failed++
    console.error(`FAIL [test:electron] ${name} (${elapsed}s, exit=${result.status})`)
  } else {
    console.log(`PASS [test:electron] ${name} (${elapsed}s)`)
  }
}

console.log(`\n[test:electron] ${suites.length - failed}/${suites.length} suites passed`)
process.exit(failed ? 1 : 0)
