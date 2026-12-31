import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, release, tmpdir, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { checkLinks, measureStartup } from './startup.mjs'
import { adapterKind, isScroll, listPoints, measureList, prepareFixtures } from './list.mjs'
import { preparePlaylistDatabase } from './playlist_fixture.mjs'
import { app, cancellation, commit, contracts, git, native } from './runner.mjs'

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
  if (listPoints.has(id)) return [null, listPoints.get(id).map(point => [point, 'latency'])]
  switch (id) {
    case 'emptyStartup': return [null, [...startup, ['hidden6', 'footprint'], ['window', 'cpu'], ['window', 'wakeups']]]
    case 'coldLaunch':
    case 'firstInstall': return [null, startup]
    case 'localPlayback':
    case 'controlledOnline': return ['待接入物理播放测量与回环采集', playback]
    case 'backgroundSource':
    case 'backgroundAfterSearch': return ['C04/C05 待测同音源后台播放的整组内存与能耗', background]
    case 'pausedHidden': return ['C04/C05 待测搜索后暂停隐藏', background]
    case 'desktopLyrics': return ['G04 待接入桌面歌词窗口', [['steady', 'footprint']]]
    case 'effects':
    case 'spectrum':
    case 'effectsSpectrum': return ['B05 待接入音效与频谱', [['window', 'gpu'], ...energy]]
    case 'scroll120':
    case 'scroll60': return [null, scroll]
    case 'operationLoop': return ['C06 待接入操作循环', [['window', 'duration']]]
    case 'continuous8h': return ['C06 待接入连续播放', [['window', 'duration']]]
    default: throw new Error('缺少场景映射')
  }
}

function options([scenario, ...args]) {
  if (!scenarios.includes(scenario)) return
  let out, round, rounds
  while (args.length) {
    const flag = args.shift(), value = args.shift()
    if (flag === '--out' && !out && value && !value.startsWith('--')) out = value
    else if (flag === '--round' && !round && /^[1-9][0-9]*$/.test(value)) round = Number(value)
    else if (flag === '--rounds' && !rounds && /^[1-9][0-9]*$/.test(value)) rounds = Number(value)
    else return
  }
  round ??= 1
  rounds ??= 1
  if (round + rounds - 1 > schema.definitions.positiveInt.maximum) return
  return { scenario, out, round, rounds }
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
let generated, prepared
async function bench({ scenario, out, round, rounds }) {
  const [pending, points] = plan(scenario)
  const list = listPoints.has(scenario) || isScroll(scenario)
  const dir = archive(out)
  console.log('output=' + dir)
  const common = {
    schemaVersion: schema.properties.schemaVersion.const, scenario, commit, build: 'native-macos Release',
    cache: scenario === 'search20' ? 'warm' : 'cold', audioOutput: 'none', outputPath: basename(dir),
  }
  const manifest = {
    ...common, startedAt: new Date().toISOString(), dirty: Boolean(git('status', '--porcelain', '--', '.')),
    platform: process.platform, kernel: release(), arch: arch(), cpu: cpus()[0]?.model, memoryBytes: totalmem(),
    macOS: execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(),
    node: process.version, fixtureManifestSHA256: hash(join(native, 'Tests/Fixtures/manifest.json')),
    clock: pending ? 'process.hrtime.bigint' : 'Node 拉起前取零点，DispatchTime.uptimeNanoseconds 用管道往返中点校准',
    conditions: '无目标缓存，不清系统缓存，无预热，无音频输出，未进行双端环境对齐',
    rounds: [],
  }
  let buildError, directory
  if (list) {
    manifest.adapterKind = adapterKind
    manifest.conditions = '每轮新进程，使用隔离的 P0-03 SQLite v7 副本，标题、歌手与专辑按 Electron 长文本场景生成。' +
      '从空歌单切换至尚未打开的五万首，首开含排序核验及首页解码，冷搜含首次建索引，样本准备与开库耗时单列。' +
      (scenario === 'search20' ? '聚焦后等待 180 毫秒，以 4567 预热，再依次输入 4568 至 4587。' : '无搜索预热。')
    manifest.firstFrameSource = 'AppKit 提交绘制后的首次窗口显示刷新回调，无法确认像素实际呈现'
  }
  if (!pending && existsSync(app)) {
    try {
      manifest.executableSHA256 = hash(app)
      checkLinks()
      manifest.linkCheck = 'otool -L 和 nm -u 未发现直接 JavaScriptCore 依赖'
      if (list && process.env.LX_NATIVE_DATA_DIR === undefined) {
        if (!process.env.LX_FIXTURES_DIR) generated = mkdtempSync(join(tmpdir(), 'lx-fixtures-'))
        directory = generated ?? resolve(process.env.LX_FIXTURES_DIR)
        manifest.librarySHA256 = await prepareFixtures(directory, Boolean(generated))
        prepared = mkdtempSync(join(tmpdir(), 'lx-c02-'))
        const begin = process.hrtime.bigint()
        manifest.databaseSHA256 = preparePlaylistDatabase(directory, prepared)
        manifest.prepareMs = Number(process.hrtime.bigint() - begin) / 1e6
        directory = prepared
      }
    } catch (error) {
      buildError = error
    }
  }
  const rows = []
  for (let index = 0; index < rounds; index++) {
    const number = round + index
    const group = { round: number, processGroup: 'native-' + scenario + '-' + number }
    const record = { ...group, startedAt: new Date().toISOString() }
    const start = process.hrtime.bigint()
    let work, readings, reason = pending, status = 'unmeasured'
    try {
      if (!pending) {
        if (process.env.LX_NATIVE_DATA_DIR !== undefined) {
          throw new Error('基准要求独立的临时数据目录，请取消外部 LX_NATIVE_DATA_DIR')
        }
        if (buildError) throw buildError
        if (!manifest.executableSHA256) reason = '未找到 Release 应用，请先运行 test.sh P0-02'
        else {
          work = mkdtempSync(join(tmpdir(), 'lx-sample-'))
          const result = list ? await measureList(scenario, directory, work, record) : await measureStartup(scenario, work, record)
          readings = result.readings
          reason = result.reason
        }
      }
    } catch (error) {
      if (error.path === '/bin/ps' && ['EPERM', 'EACCES', 'ENOENT'].includes(error.code)) {
        reason = '进程枚举不可用 ' + error.code
      } else {
        status = 'failed'
        reason = error.message
      }
    } finally {
      if (work) rmSync(work, { recursive: true, force: true })
    }
    if (cancellation) {
      readings = undefined
      status = 'cancelled'
      reason = cancellation.signal
    }
    const batch = points.map(([point, metric]) => ({
      ...common, ...group, point, metric, unit: units.get(metric),
      ...(readings?.[metric === 'latency' ? point : metric] ?? {
        monotonicNs: Number(process.hrtime.bigint() - start), processes: record.snapshots?.at(-1)?.processes ?? [],
        status, reason,
      }),
    }))
    rows.push(...batch)
    const issue = batch.find(row => row.status !== 'ok')
    manifest.rounds.push({ ...record, finishedAt: new Date().toISOString(),
      status: issue?.status ?? 'ok', reason: issue?.reason })
    if (issue) console.log('round=' + number, issue.status, issue.reason)
    if (cancellation) break
  }
  const summaries = pending || isScroll(scenario) ? [] : [...new Set(points.map(([point]) => point.split('/')[0]))]
  for (const name of summaries) {
    if (!list && name !== 'interactive') continue
    const latency = rows.filter(row => row.point.split('/')[0] === name)
    const values = latency.filter(row => row.status === 'ok').map(row => row.value).sort((a, b) => a - b)
    const count = status => latency.filter(row => row.status === status).length
    const percentile = p => values[Math.ceil(values.length * p) - 1]
    manifest[name] = {
      requests: latency.length, valid: values.length, failed: count('failed'),
      cancelled: count('cancelled'), unmeasured: count('unmeasured'),
      p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: values.at(-1),
    }
    if (list && !values.length) Object.assign(manifest[name], { p50Ms: null, p95Ms: null, maxMs: null })
    console.log(name + '=' + JSON.stringify(manifest[name]))
  }
  const path = join(dir, 'samples.jsonl')
  writeFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''), { flag: 'wx' })
  manifest.finishedAt = new Date().toISOString()
  manifest.status = ['cancelled', 'failed', 'unmeasured'].find(s => rows.some(row => row.status === s)) ?? 'ok'
  writeFileSync(join(dir, 'environment.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  execFileSync(process.execPath, [validator, path], { stdio: 'inherit' })
  process.exitCode = cancellation?.code ?? (manifest.status === 'failed' ? 1 : 0)
}

const config = options(process.argv.slice(2))
if (!config) {
  console.error('未知场景或参数错误。用法 bench.sh <场景> [--round 起始轮号] [--rounds 轮数] [--out 空目录]\n' + scenarios.join(' '))
  process.exitCode = 2
} else {
  try {
    await bench(config)
  } catch (error) {
    console.error(error.message)
    process.exitCode = cancellation?.code ?? 1
  } finally {
    if (prepared) rmSync(prepared, { recursive: true, force: true })
    if (generated) rmSync(generated, { recursive: true, force: true })
  }
}
