import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { realpathSync, existsSync, readFileSync, writeFileSync, rmSync, copyFileSync, constants } from 'node:fs'
import { userInfo, homedir } from 'node:os'
import { join, isAbsolute, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const contracts = fileURLToPath(new URL('../Compatibility/Contracts/', import.meta.url))
const schema = JSON.parse(readFileSync(join(contracts, 'benchmark-sample.schema.json')))
const units = new Map(schema.oneOf.flatMap(({ properties }) =>
  properties.metric.enum.map(metric => [metric, properties.unit.const])))
export const scenarios = schema.properties.scenario.enum
export const commit = '262f1c353ce1953c74d5bd5550178dcfce9cba6c'
export const scriptHash = 'c7b93c0259abc0eeb1df3f5f175d39f70af19892bd175db1a55b2aeeeeb0720f'
export const sourceScenarios = ['backgroundSource', 'backgroundAfterSearch']
export const visual = ['effects', 'spectrum', 'effectsSpectrum']
const background = [...sourceScenarios, 'pausedHidden']
const energy = [['window', 'energy'], ['window', 'duration'], ['idle', 'idleEnergy'], ['idle', 'duration'], ['window', 'power']]
const playback = ['click', 'selected', 'resolving', 'resolved', 'mediaReady', 'started', 'mediaClock', 'digitalLoopback', 'audible']
const latency = (...points) => points.map(p => [p, 'latency'])
const proxies = [['window', 'cpu'], ['window', 'wakeups']]
const physical = '未采集数字回环或物理出声信号'
const missingPower = '未采集经校准的功率和配对的 15 分钟负载与空载窗口'

function canonical(path) {
  let parent = resolve(path)
  while (!existsSync(parent)) parent = dirname(parent)
  return realpathSync(parent) + resolve(path).slice(parent.length)
}
export const inside = (dir, base) => (dir.toLowerCase() + '/').startsWith(base.toLowerCase() + '/')
export function safePath(input) {
  assert(input && !input.includes('\n'), '路径无效')
  const dir = canonical(input)
  const root = resolve(contracts, '../../../..')
  const main = dirname(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim())
  const blocked = [root, main, ...[homedir(), userInfo().homedir].map(h => join(h, 'Library/Application Support/lx-music-desktop'))]
  assert(!blocked.some(p => inside(dir, canonical(p))) &&
    !/\/Library\/Application Support\/lx-music-desktop(\/|$)/i.test(dir), '拒绝主仓库、当前工作树或用户数据目录')
  return dir
}

function slots(id) {
  if (background.includes(id)) return [
    ...['hidden5', 'hidden60', 'hidden150'].map(p => [p, 'footprint']), ...proxies, ...energy,
    ...(id === 'pausedHidden' ? [] : [['window', 'sourceRequests'], ['window', 'mediaRequests'], ...latency('audible')]),
  ]
  if (visual.includes(id)) return [...proxies, ['window', 'gpu'], ...energy, ...latency('audible')]
  switch (id) {
    case 'emptyStartup': return [...latency('launch', 'interactive'), ['hidden6', 'footprint']]
    case 'coldLaunch':
    case 'firstInstall': return latency('launch', 'interactive')
    case 'open50k': return latency('click', 'firstRow', 'firstFrame')
    case 'pasteCold': return latency('input', 'firstRow')
    case 'search20': return latency('input', 'firstRow', ...Array.from({ length: 20 }, (_, i) =>
      ['input/' + (i + 1), 'firstRow/' + (i + 1)]).flat())
    case 'localPlayback':
    case 'controlledOnline': return latency(...playback)
    case 'desktopLyrics': return [['steady', 'footprint']]
    case 'scroll60':
    case 'scroll120': return [['window', 'frames'], ['window', 'missedFrames']]
    case 'operationLoop':
    case 'continuous8h': return [['window', 'duration']]
    default: throw Error('未知场景')
  }
}

function finite(n, field) {
  assert(Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER, '无效或超限 ' + field)
  return n
}
function processes(items) {
  assert(Array.isArray(items), '缺少进程清单')
  const pids = new Set()
  return items.map(({ pid, type }) => {
    assert(Number.isInteger(pid) && pid > 0 && pid <= 2147483647 && typeof type === 'string' && type.trim(), '无效 PID 或类型')
    assert(!pids.has(pid), '重复 PID')
    pids.add(pid)
    return { pid, type }
  })
}

// 原版 detail.processes 只有顺序和类型。带 PID 的明细必须按身份匹配，不能再退回数组下标。
export function footprint(sample) {
  const targets = processes(sample.processes)
  const details = sample.bytes ?? sample.detail?.processes
  assert(targets.length && details?.length === targets.length, 'footprint 缺少 PID 或明细')
  const keyed = sample.bytes != null || details.some(p => Object.hasOwn(p, 'pid'))
  const byPid = new Map(details.map(p => [p.pid, p]))
  if (keyed) assert.equal(byPid.size, details.length, '重复 PID')
  let total = 0
  for (const [i, { pid, type }] of targets.entries()) {
    const entry = keyed ? byPid.get(pid) : details[i]
    assert(entry && (sample.bytes || entry.type === type), 'footprint PID 或类型不匹配')
    if (sample.bytes) {
      assert(Number.isSafeInteger(entry.footprint), '无效 footprint 字节')
      total += finite(entry.footprint, 'footprint')
    } else total += finite(entry.total, 'total') * 1048576
  }
  assert(Number.isSafeInteger(Math.round(total)), '整组 footprint 超限')
  return Math.round(total)
}

export function frames(hz, intervals) {
  assert(Number.isFinite(hz) && [60, 120].some(target => Math.abs(hz - target) < 1) &&
    Array.isArray(intervals) && intervals.length, '无目标帧')
  let missedFrames = 0
  for (const interval of intervals) {
    assert(finite(interval, '帧间隔') > 0, '无效帧间隔')
    if (interval > 1000 / hz) missedFrames++
  }
  return { frames: intervals.length, missedFrames, ratio: missedFrames / intervals.length }
}

export function scrollFrames(scenario, event) {
  const { hz, intervals, height, max, finalY } = event
  assert(['scroll60', 'scroll120'].includes(scenario) && Math.abs(hz - Number(scenario.slice(6))) < 1, '刷新率不符')
  const counts = frames(hz, intervals)
  const duration = intervals.reduce((total, n) => total + n, 0)
  assert(Number.isFinite(height) && height > 0 && max >= height * 19.5 && max <= height * 20 + 1 &&
    finalY === 0 && duration >= 19999.99 && duration - intervals.at(-1) < 20000.01, '未完成滚动轨迹')
  return counts
}

function checkSource(raw) {
  const proof = raw.events.find(e => e.kind === 'output')
  assert(!raw.legacy && (!raw.audioOutput || raw.audioOutput === 'device') && raw.muted !== true &&
    Array.isArray(raw.argv) && ![...raw.argv, ...(raw.steps ?? []).flatMap(s => s.argv)].some(arg => /^--mute-audio(?:=|$)/.test(arg)) &&
    proof?.muted === false && proof.device === true && proof.audible === true, '主对照静音或无设备输出证据')
  assert(proof.sourceLoaded === true && proof.sourceRequests > 0 && proof.mediaRequests > 0 &&
    proof.processes.some(p => p.pid === proof.sourcePid) && proof.scriptHash === scriptHash, '主对照缺少同一音源窗口或请求')
  assert(proof.size === 50000 && proof.searches === (raw.scenario === 'backgroundSource' ? 0 : 21) &&
    proof.stayed === true && proof.continuous === true && proof.elapsedMs >= 150000 &&
    finite(proof.mediaTime, '媒体时钟') - finite(proof.mediaStart, '起播位置') >= 149.25, '后台负载不匹配')
  for (const seconds of [5, 60, 150]) {
    const point = raw.events.find(e => e.label === 'hidden-' + seconds)
    assert(point?.hidden === true && point.elapsedMs >= seconds * 1000 &&
      point.sourcePid === proof.sourcePid && point.processes.some(p => p.pid === proof.sourcePid) &&
      point.playing === true, '缺少隐藏采样或音源 PID ' + seconds)
  }
}

// 每轮一份 raw.json。monotonicNs 为父进程收到记录的相对时间，事件间延时只在各自时钟内计算。
export function convert(raw) {
  const { scenario, round, outputPath, events, status, reason } = raw
  assert.equal(raw.commit, commit, '基线提交不匹配')
  assert(scenarios.includes(scenario) && Number.isInteger(round) && round > 0 && round <= 2147483647, '非法场景或轮号')
  assert(typeof outputPath === 'string' && outputPath && !isAbsolute(outputPath) &&
    !outputPath.split('/').some(p => !p || p === '..' || p === '.'), '非法 outputPath')
  assert(Array.isArray(events) && ['ok', 'unmeasured', 'failed', 'cancelled'].includes(status), '缺少事件或状态')
  assert(Number.isSafeInteger(raw.elapsedNs) && raw.elapsedNs >= 0, '无效结束时钟')
  const ok = status === 'ok'
  if (!ok) assert(typeof reason === 'string' && reason.trim(), '缺少失败原因')
  if (ok && sourceScenarios.includes(scenario)) checkSource(raw)
  const output = events.find(e => e.kind === 'output')
  const device = output?.device === true && output.muted === false && output.audible === true
  const audioOutput = raw.legacy && raw.legacy !== 'unit' ? 'muted' : device ? 'device' : 'none'
  const common = {
    schemaVersion: 1, build: 'Electron v0.0.13 Release', commit, scenario, round, outputPath,
    processGroup: outputPath, audioOutput, cache: scenario === 'coldLaunch' ? 'warm' : 'cold',
  }
  const rows = new Map()
  function add(event, point, metric, value, why, state = 'unmeasured', cache = common.cache) {
    const key = point + ' ' + metric
    assert(!rows.has(key), '重复样本 ' + key)
    const group = point === 'idle' ? [] : processes(event.processes)
    const row = { ...common, point, metric, cache, unit: units.get(metric), processes: group, monotonicNs: event.monotonicNs }
    if (why) Object.assign(row, { status: state, reason: why })
    else {
      assert(group.length, '成功样本缺少进程')
      finite(value, metric)
      if (['count', 'bytes'].includes(row.unit)) assert(Number.isSafeInteger(value), '指标必须为整数')
      Object.assign(row, { status: 'ok', value })
    }
    rows.set(key, row)
  }
  const end = { monotonicNs: raw.elapsedNs, processes: ok ? events.at(-1)?.processes ?? [] : [] }
  const expected = slots(scenario)
  if (!ok) {
    for (const [point, metric] of expected) add(end, point, metric, undefined, reason, status)
    return [...rows.values()]
  }
  if (!raw.legacy && (visual.includes(scenario) || ['desktopLyrics', 'localPlayback'].includes(scenario))) {
    assert(device && !raw.argv.some(a => a.startsWith('--mute-audio')), '无真实音频输出')
  }
  let last = 0
  for (const e of events) {
    assert(Number.isSafeInteger(e.monotonicNs) && e.monotonicNs >= last && e.monotonicNs <= raw.elapsedNs, '无效事件时钟')
    last = e.monotonicNs
    processes(e.processes)
    if (e.kind === 'memory') {
      const label = e.label.replace(/^hidden-(5|6|60|150)$/, 'hidden$1')
      if (e.reason) add(e, label, 'footprint', undefined, e.reason, e.status)
      else add(e, label, 'footprint', footprint(e))
    } else if (e.kind === 'interactive') {
      add({ ...e, monotonicNs: 0 }, 'launch', 'latency', 0)
      add(e, 'interactive', 'latency', e.monotonicNs / 1e6)
    } else if (e.kind === 'list') {
      const open = scenario === 'open50k'
      assert(Number.isInteger(e.index ?? 0) && (e.index ?? 0) >= 0 && (e.index ?? 0) <= (scenario === 'search20' ? 20 : 0), '无效列表序号')
      const suffix = e.index ? '/' + e.index : ''
      const cache = suffix ? 'warm' : 'cold'
      assert(e.correct === true && e.requests > 0 && Number.isSafeInteger(e.requests), '首行或请求校验失败')
      add(e, (open ? 'click' : 'input') + suffix, 'latency', 0, null, null, cache)
      add(e, 'firstRow' + suffix, 'latency', finite(e.readyAt, '就绪时间') - finite(e.startAt, '动作时间'), null, null, cache)
      if (open) add(e, 'firstFrame', 'latency', undefined, '双 rAF 仅为绘制代理，未取得实际呈现时间')
    } else if (e.kind === 'scroll') {
      const counts = scrollFrames(scenario, e)
      for (const key of ['frames', 'missedFrames']) add(e, 'window', key, counts[key])
    } else if (e.kind === 'proxy') {
      for (const metric of ['cpu', 'wakeups']) add(e, 'window', metric, e[metric], e.reason ?? e[metric + 'Reason'])
    } else if (e.kind === 'output') {
      if (sourceScenarios.includes(scenario)) {
        for (const metric of ['sourceRequests', 'mediaRequests']) add(e, 'window', metric, e[metric])
      }
    } else if (e.kind === 'play') {
      playbackRows(e, e, add, '')
    } else if (e.kind === 'legacy' && raw.legacy) legacyRows(e, add)
    else throw Error('未知事件 ' + e.kind)
  }
  if (!raw.legacy) {
    for (const [point, metric] of expected) {
      if (rows.has(point + ' ' + metric)) continue
      let why
      if (['audible', 'digitalLoopback'].includes(point)) why = physical
      else if (metric === 'gpu') why = '未取得可归属的 GPU 活动时间'
      else if (energy.some(([p, m]) => p === point && m === metric)) why = raw.powerReason || missingPower
      else throw Error('缺少必需观测点 ' + point + ' ' + metric)
      add(end, point, metric, undefined, why)
    }
  }
  assert(rows.size, '无可转换读数')
  return [...rows.values()]
}

function playbackRows(e, row, add, suffix, cache = 'cold') {
  const failed = row.outcome !== 'success'
  const state = row.outcome === 'cancelled' ? 'cancelled' : 'failed'
  const names = { selected: 'selectionDone', resolving: 'urlStart', resolved: 'urlDone',
    mediaReady: 'canplay', started: 'playbackStarted', mediaClock: 'clockAdvance' }
  if (!failed) {
    finite(row.clickAt, 'clickAt')
    assert(Array.isArray(row.events) && !row.reason, '起播失败或缺少事件')
    assert(row.events.some(m => m.name === 'clockAdvance' && m.at >= row.clickAt), '缺少媒体时钟')
  }
  for (const point of playback) {
    const mark = row.events.findLast(m => m.name === names[point] && m.at >= row.clickAt)
    const value = point === 'click' ? 0 : mark ? mark.at - row.clickAt : undefined
    const why = failed ? row.reason || row.outcome : ['digitalLoopback', 'audible'].includes(point) ? physical :
      value == null ? '未报告点击后的该阶段，可能已预载' : undefined
    add(e, point + suffix, 'latency', value, why, failed ? state : 'unmeasured', cache)
  }
  if (e.kind === 'legacy') {
    add(e, 'window' + suffix, 'sourceRequests', row.requestCount, null, null, cache)
    add(e, 'window' + suffix, 'mediaRequests', row.mediaRequests, null, null, cache)
  }
}

// 旧回归单独归档。统计摘要没有逐次时间，私有内存没有整组 footprint，均不可扩充成实测样本。
function legacyRows(e, add) {
  const d = e.data
  if (d.p1) {
    for (const group of Object.values(d.p1)) {
      for (const row of group.raw) playbackRows(e, row, add, '/' + row.opId, group.cache ? 'warm' : 'cold')
    }
  } else if (d.label) {
    const label = ({ idle: 'steady/1', playing: 'steady/2', paused: 'steady/2',
      'with-lyrics': 'steady/3', resumed: 'reopen' })[d.label] ?? d.label.replace(/^hidden-(5|60|150)$/, 'hidden$1')
    const snapshot = { ...e, processes: d.processes }
    if (d.detail?.processes || e.bytes) add(snapshot, label, 'footprint', footprint({ ...d, bytes: e.bytes }))
    else add(snapshot, label, 'footprint', undefined, '旧版该点只报告 RSS 和私有内存')
  } else if (d.firstOpenMs != null) {
    add(e, 'firstRow', 'latency', d.firstOpenMs)
    add(e, 'firstFrame', 'latency', undefined, '旧版只观察 DOM')
  } else if (d.manual) {
    add(e, 'started', 'latency', d.coldMs)
    add(e, 'window', 'sourceRequests', d.requests)
  } else if (d.firstMs != null) {
    add(e, 'started/1', 'latency', d.firstMs)
    add(e, 'started/2', 'latency', d.nextMs)
    if (d.coldMs != null) add(e, 'firstRow', 'latency', d.coldMs)
  } else if (d.resumedSearchMs != null) add(e, 'reopen', 'latency', d.resumedSearchMs)
  else throw Error('未知旧版报告')
}

export function validate(path, paired = false) {
  return execFileSync(process.execPath, [join(contracts, 'validate_benchmark_jsonl.mjs'), ...(paired ? ['--paired'] : []), path],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function writeSamples(rows, destination) {
  const temp = execFileSync('/usr/bin/mktemp', ['-d', '/private/tmp/lx-jsonl.XXXXXXXX'], { encoding: 'utf8' }).trim()
  try {
    const file = join(temp, 'samples.jsonl')
    writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''))
    const result = validate(file)
    copyFileSync(file, destination, constants.COPYFILE_EXCL)
    return result
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [input, dest, ...args] = process.argv.slice(2)
  if (input === '--self-test') execFileSync(process.execPath, [fileURLToPath(new URL('verify_collectors.mjs', import.meta.url))], { stdio: 'inherit' })
  else {
    assert(input && dest && !args.length, '用法 electron_to_jsonl.mjs raw.json 新文件.jsonl')
    console.log(writeSamples(convert(JSON.parse(readFileSync(input, 'utf8'))), safePath(dest)))
  }
}
