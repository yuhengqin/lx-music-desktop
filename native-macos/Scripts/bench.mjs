import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, release, tmpdir, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { probeFootprint } from './footprint.mjs'
import { app, cancellation, commit, contracts, git, native, run } from './runner.mjs'

const schema = JSON.parse(readFileSync(join(contracts, 'benchmark-sample.schema.json'), 'utf8'))
const scenarios = schema.properties.scenario.enum
const units = new Map(schema.oneOf.flatMap(({ properties }) =>
  properties.metric.enum.map(metric => [metric, properties.unit.const])))
const validator = join(contracts, 'validate_benchmark_jsonl.mjs')
const energy = [['window', 'energy'], ['window', 'duration'], ['idle', 'idleEnergy'], ['idle', 'duration']]
const startup = [['launch', 'latency'], ['interactive', 'latency']]
const playback = ['click', 'selected', 'resolving', 'resolved', 'mediaReady', 'started', 'mediaClock',
  'digitalLoopback', 'audible'].map(point => [point, 'latency'])
const background = [['hidden150', 'footprint'], ...energy]
const scroll = [['window', 'frames'], ['window', 'missedFrames']]

// 保留待接入的观测点。缺少对应负载时不启动功能关闭的替代版本。
function plan(id) {
  switch (id) {
    case 'emptyStartup': return ['C01 待接入首次可操作判定和隐藏 6 秒采样', [...startup, ['hidden6', 'footprint']]]
    case 'coldLaunch':
    case 'firstInstall': return ['C01 待接入隔离配置与首次可操作判定', startup]
    case 'open50k': return ['C02 待接入五万首列表', [['firstRow', 'latency'], ['firstFrame', 'latency']]]
    case 'pasteCold': return ['C02 待接入即时粘贴搜索', [['firstRow', 'latency']]]
    case 'search20': return ['C02 待接入预热与连续换词',
      Array.from({ length: 20 }, (_, i) => ['firstRow/' + (i + 1), 'latency'])]
    case 'localPlayback':
    case 'controlledOnline': return ['C03 待接入取址与播放输出', playback]
    case 'backgroundSource':
    case 'backgroundAfterSearch': return ['C03 待接入同音源后台播放，C04/C05 待测整组内存与能耗', background]
    case 'pausedHidden': return ['C03 待接入搜索后暂停隐藏', background]
    case 'desktopLyrics': return ['G04 待接入桌面歌词窗口', [['steady', 'footprint']]]
    case 'effects':
    case 'spectrum':
    case 'effectsSpectrum': return ['B05 待接入音效与频谱', [['window', 'gpu'], ...energy]]
    case 'scroll120':
    case 'scroll60': return ['C02 待接入固定滚动轨迹与呈现时限采样', scroll]
    case 'operationLoop': return ['C03/C06 待接入操作循环', [['window', 'duration']]]
    case 'continuous8h': return ['C03/C06 待接入连续播放', [['window', 'duration']]]
    default: throw new Error('缺少场景映射')
  }
}

function options([scenario, ...args]) {
  if (!scenarios.includes(scenario)) return
  let out, round
  while (args.length) {
    const flag = args.shift(), value = args.shift()
    if (flag === '--out' && !out && value && !value.startsWith('--')) out = value
    else if (flag === '--round' && !round && /^[1-9][0-9]*$/.test(value) &&
      Number(value) <= schema.definitions.positiveInt.maximum) round = Number(value)
    else return
  }
  return { scenario, out, round: round ?? 1 }
}

function archive(out) {
  if (!out) return mkdtempSync(join(tmpdir(), 'lx-bench-'))
  const path = resolve(out)
  const root = dirname(native)
  const check = dir => {
    if (dir === root || dir.startsWith(root + '/') || dir.split('/').some(s => s.toLowerCase() === 'lx-music-desktop')) {
      throw new Error('请使用仓库和旧版目录之外的独立输出目录')
    }
  }
  check(path)
  let parent = path
  while (!existsSync(parent)) parent = dirname(parent)
  check(realpathSync(parent))
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (readdirSync(path).length) throw new Error('输出目录必须为空')
  return realpathSync(path)
}

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
async function lifecycle(work, manifest) {
  if (!existsSync(app)) return '未找到 Release 应用，请先运行 test.sh P0-02'
  manifest.executableSHA256 = hash(app)
  const gui = await run(['swift', '-e', 'import CoreGraphics; print(CGSessionCopyCurrentDictionary() != nil)'],
    { capture: true, timeout: 30000 })
  if (gui.code || gui.stdout.trim() !== 'true') return gui.code ? '无法查询图形会话' : '当前无可用图形会话'
  manifest.launchArguments = ['--lifecycle-check']
  const result = await run([app, ...manifest.launchArguments], {
    env: { LX_NATIVE_DATA_DIR: join(work, '全新 数据') }, capture: true, timeout: 15000,
  })
  manifest.lifecyclePID = result.pid
  const events = ['数据目录已就绪', 'NSApplication 已初始化', '主窗口可见', '主窗口已关闭', '通过菜单重开', '应用即将退出']
  const lines = result.stdout.trim().split('\n')
  if (result.code || !events.every((event, i) => lines[i]?.startsWith(event))) {
    throw new Error('P0-02 生命周期自检未通过，退出码 ' + result.code)
  }
  return 'P0-02 生命周期自检通过，关窗间隔仅约 300 ms'
}

async function bench({ scenario, out, round }) {
  const [pending, points] = plan(scenario)
  const dir = archive(out)
  console.log('output=' + dir)
  const common = {
    schemaVersion: schema.properties.schemaVersion.const, scenario, round, commit, build: 'native-macos Release',
    cache: 'cold', audioOutput: 'none', outputPath: basename(dir), processGroup: 'native-' + scenario + '-' + round,
  }
  const manifest = {
    ...common, startedAt: new Date().toISOString(), dirty: Boolean(git('status', '--porcelain', '--', '.')),
    platform: process.platform, kernel: release(), arch: arch(), cpu: cpus()[0]?.model, memoryBytes: totalmem(),
    macOS: execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(),
    node: process.version, fixtureManifestSHA256: hash(join(native, 'Tests/Fixtures/manifest.json')),
    clock: 'process.hrtime.bigint，单采集器，无跨进程时钟换算', launchArguments: [],
    conditions: '未加载样本、无预热、无音频输出，未进行双端环境对齐',
  }
  const work = mkdtempSync(join(tmpdir(), 'lx-sample-'))
  const start = process.hrtime.bigint()
  let status = 'unmeasured', reason = pending
  try {
    if (scenario === 'emptyStartup') {
      manifest.lifecycle = await lifecycle(work, manifest)
      reason += '。' + manifest.lifecycle
      manifest.footprintProbe = await probeFootprint(work)
      if (manifest.footprintProbe.reason) reason += '。' + manifest.footprintProbe.reason
    }
  } catch (error) {
    status = 'failed'
    reason = error.message
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  if (cancellation) {
    status = 'cancelled'
    reason = cancellation.signal
  }
  const rows = points.map(([point, metric]) => ({
    ...common, point, metric, unit: units.get(metric), monotonicNs: Number(process.hrtime.bigint() - start),
    processes: [], status, reason,
  }))
  const path = join(dir, 'samples.jsonl')
  writeFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''), { flag: 'wx' })
  writeFileSync(join(dir, 'environment.json'), JSON.stringify({
    ...manifest, finishedAt: new Date().toISOString(), status, reason,
  }, null, 2) + '\n', { flag: 'wx' })
  execFileSync(process.execPath, [validator, path], { stdio: 'inherit' })
  console.log(status + ' ' + reason)
  process.exitCode = cancellation?.code ?? (status === 'failed' ? 1 : 0)
}

const config = options(process.argv.slice(2))
if (!config) {
  console.error('未知场景或参数错误。用法 bench.sh <场景> [--round 正整数] [--out 空目录]\n' + scenarios.join(' '))
  process.exitCode = 2
} else {
  try {
    await bench(config)
  } catch (error) {
    console.error(error.message)
    process.exitCode = cancellation?.code ?? 1
  }
}
