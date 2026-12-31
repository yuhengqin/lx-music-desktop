import { native, runTest } from './runner.mjs'

const sandbox = process.env.SWIFTPM_SANDBOX_OPTION
const swift = ['swift', 'test', '--scratch-path', '.build', '--cache-path', '.swiftpm-cache',
  '--config-path', '.swiftpm-config', '--security-path', '.swiftpm-security',
  '-Xswiftc', '-warnings-as-errors', '-Xswiftc', '-strict-concurrency=complete']
const release = ['xcodebuild', '-project', 'LXMusic.xcodeproj', '-scheme', 'LXMusicNative',
  '-configuration', 'Release', '-arch', 'arm64', '-derivedDataPath', '.derived-data',
  '-clonedSourcePackagesDirPath', '.source-packages', '-packageCachePath', '.swiftpm-cache',
  'CACHE_ROOT=' + native + '.derived-data/Caches', 'CODE_SIGNING_ALLOWED=NO']
if (sandbox === '--disable-sandbox') {
  swift.push(sandbox)
  release.push('SWIFTPM_SANDBOX_OPTION=' + sandbox)
}
const domain = [...swift, '--filter', 'LXDomainTests']
const contracts = 'Tests/Compatibility/Contracts/'
const tasks = new Map([
  ['P0-01', ['source', ['python3', 'Tests/Compatibility/check_features_matrix.py']]],
  ['P0-02', ['SwiftPM Debug + arm64 Release', swift, [...release, 'build']]],
  ['P0-03', ['fixtures', ['node', 'Tests/Fixtures/verify_fixtures.mjs']]],
  ['P0-05', ['SwiftPM Debug + contracts',
    ['node', contracts + 'validate_benchmark_jsonl.mjs', '--self-test'],
    ['node', contracts + 'validate_source_ipc.mjs'], domain]],
  ['P0-06', ['scripts', ['Scripts/verify_scripts.sh']]],
  ['D02', ['SwiftPM Release + Electron v7',
    ['swift', 'build', '--product', 'LXInterface', '--arch', 'arm64', '-c', 'release',
      '--scratch-path', '.build/d02', '--cache-path', '.swiftpm-cache', '--config-path', '.swiftpm-config',
      '--security-path', '.swiftpm-security', ...(sandbox ? [sandbox] : [])],
    ['node', 'Tests/Compatibility/Library/verify_d02.cjs']]],
  ['LXDomain', ['SwiftPM Debug', domain]],
])
const [task, ...extra] = process.argv.slice(2)
if (!tasks.has(task) || extra.length) {
  console.error('未知任务或参数错误。用法 test.sh <' + [...tasks.keys()].join('|') + '>')
  process.exitCode = 2
} else if (sandbox && sandbox !== '--disable-sandbox') {
  console.error('SWIFTPM_SANDBOX_OPTION 仅支持 --disable-sandbox 或留空')
  process.exitCode = 2
} else {
  const [configuration, ...commands] = tasks.get(task)
  await runTest(task, configuration, commands)
}
