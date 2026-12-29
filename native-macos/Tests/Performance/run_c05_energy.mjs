#!/usr/bin/env node
import assert from 'node:assert/strict'
import { preparePlaylist, searchWord } from '../../Scripts/playlist_fixture.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, openSync, readSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { arch, cpus, release, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { Script } from 'node:vm'

if (process.getuid?.() === 0 || process.geteuid?.() === 0) {
  console.error('禁止以 root 运行 C05，包括 --check。请使用普通用户。')
  process.exit(1)
}
const scenarios = ['backgroundSource', 'pausedHidden', 'operationLoop']
const { values: args } = parseArgs({ options: {
  'memory-only': { type: 'boolean' }, check: { type: 'boolean' }, quick: { type: 'boolean' }, windows: { type: 'string' },
  'powermetrics-file': { type: 'string' }, 'powermetrics-dir': { type: 'string' },
  out: { type: 'string' }, app: { type: 'string' }, commit: { type: 'string' },
  scenario: { type: 'string' }, 'electron-root': { type: 'string' }, 'output-uid': { type: 'string' },
  'native-soak': { type: 'boolean' }, 'headless-native': { type: 'boolean' },
  effects: { type: 'boolean' }, 'sdk-route2': { type: 'boolean' },
  pairs: { type: 'string' }, 'warmup-sec': { type: 'string' }, 'duration-sec': { type: 'string' },
} })
const exec = (cmd, argv, options = {}) => execFileSync(cmd, argv, {
  encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 32 << 20, ...options,
}).trim()
const hash = data => createHash('sha256').update(data).digest('hex')
const write = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
const json = data => JSON.stringify(data, null, 2) + '\n'
const ok = value => ({ status: 'ok', value })
const missing = reason => ({ status: 'unmeasured', reason })
const now = process.hrtime.bigint
const noPower = '未提供 powermetrics 输入，未采集瓦特或焦耳'
const short = '单次稳定窗口不足 900 秒，分片和冒烟不可拼成正式窗口'
const offline = 'C03 已搜索 Track，隐藏时为本地 local_5，未实现未搜索同音源持续输出'
const offlinePCM = '原生为离线 PCM，非硬件输出'
const foreground = '仅循环 search20，未覆盖 operationLoop 切歌、换单、隐藏及恢复'
const pausedGap = '暂停前起播的歌曲身份与媒体元数据不同，仅供参考'
const soakGap = 'Electron handoff 延迟 180/120 ms 且保留音源窗口，原生 valid.js 延迟 0 ms 且无头运行，降幅仅供参考'
const c04SHA = '288f4d04c0aefd695a0be2422f4aeafe569c477160ba7ec0b73301fd40a9df62'
const knownCommit = '0e1b90ff98e0c35621c2fdfeb3047515604d9c0c'
let runner, footprint, safePath, isolated, electronCommit, scriptHash, fixture

function options() {
  function number(key, fallback, max) {
    const raw = args[key] ?? String(fallback)
    assert(/^[1-9]\d*$/.test(raw) && +raw <= max, '--' + key + ' 需要 1 至 ' + max + ' 的整数')
    return +raw
  }
  const memoryOnly = !!args['memory-only']
  if (memoryOnly) {
    assert(args['output-uid'] && !args.check && !args.quick && !args['headless-native'] && !args.effects &&
      !args['sdk-route2'] && !args['duration-sec'] && !args['warmup-sec'] && !args['powermetrics-file'] &&
      !args['powermetrics-dir'] && (!args.scenario || args.scenario === 'backgroundSource'),
    '--memory-only 仅测有窗口的 backgroundSource，须提供 --output-uid，不能改变时长或加入其他负载')
  }
  const scenario = args.scenario ?? (memoryOnly || args.quick ? 'backgroundSource' : 'all')
  assert(scenario === 'all' || scenarios.includes(scenario), '场景须为 all 或 ' + scenarios.join('、'))
  const config = {
    scenarios: scenario === 'all' ? scenarios : [scenario], pairs: number('pairs', args.quick ? 1 : 3, 100),
    memoryOnly, warmup: memoryOnly ? 0 : number('warmup-sec', args.quick ? 2 : 30, args['native-soak'] ? 86400 : 145),
    duration: memoryOnly ? 0 : number('duration-sec', args.quick ? 10 : 900, 86400),
    quick: !!args.quick, powermetrics: args['powermetrics-file'] ? 'file' : args['powermetrics-dir'] ? 'dir' : false,
    nativeSoak: memoryOnly || !!args['native-soak'], paritySoak: memoryOnly || (!!args['native-soak'] && !args['headless-native']),
    effects: !!args.effects, route2: !!args['sdk-route2'],
    outputUIDHash: args['output-uid'] && hash(args['output-uid']),
  }
  assert(!config.nativeSoak || config.scenarios.includes('backgroundSource'), '--native-soak 仅用于 backgroundSource')
  assert(config.nativeSoak || !(config.effects || config.route2), '--effects 和 --sdk-route2 需要 --native-soak')
  assert(!config.effects || !config.outputUIDHash, '离线音效未接入硬件输出，--effects 与 --output-uid 互斥')
  const hiddenWait = config.nativeSoak ? hiddenDelay('backgroundSource', config.duration, config) : 0
  assert(!config.nativeSoak || hiddenWait + config.warmup + config.duration + 15 <= 86400, 'soak 总时长不能超过 86400 秒')
  assert(!args['powermetrics-file'] || !args['powermetrics-dir'], '功率文件与目录只能指定一个')
  for (const key of ['powermetrics-file', 'powermetrics-dir', 'windows', 'out']) assert(args[key] !== '', '--' + key + ' 路径为空')
  assert(!args.windows || (args.check && config.powermetrics), '--windows 需要 --check 和功率输入')
  assert(args['output-uid'] === undefined || /^[^\r\n]+$/.test(args['output-uid']), '设备 UID 无效')
  return config
}

function releaseCommit(sha, commit) {
  if (commit === undefined && sha === c04SHA) return knownCommit
  assert(commit && /^[0-9a-f]{7,40}$/.test(commit), '未识别 Release 或提交无效，请传 --commit <实际构建哈希>')
  return commit
}

function checkOwner({ uid, mode }, current = process.getuid()) {
  assert(uid === current, '--out 必须属于当前用户')
  assert(!(mode & 0o022), '--out 不允许组或其他用户写入')
}

function outputDirectory(input) {
  const path = resolve(input)
  assert(!input.split('/').includes('..'), '--out 不接受上级跳转')
  const parts = []
  for (let dir = path; dir !== '/'; dir = dirname(dir)) parts.unshift(dir)
  function inspect(create) {
    for (const dir of parts) {
      let info = lstatSync(dir, { throwIfNoEntry: false })
      if (!info && !create) break
      if (!info) {
        mkdirSync(dir, { mode: 0o700 })
        info = lstatSync(dir)
      }
      assert(!info.isSymbolicLink() && info.isDirectory(), '--out 路径含符号链接或非目录')
      if (dir === path) checkOwner(info)
    }
  }
  inspect(false)
  assert.equal(safePath(path), path, '--out 非规范路径')
  inspect(true)
  assert(realpathSync(path) === path && !readdirSync(path).length, '归档须为独立空目录')
  return path
}

// 首端在 pre 块、次端在 post 块各占独立等长空载，绝不复制同一个读数。
function schedule(scenario, pairs) {
  const jobs = []
  for (let round = 1; round <= pairs; round++) {
    const order = round % 2 ? ['electron', 'native'] : ['native', 'electron']
    for (const [i, side] of order.entries()) {
      jobs.push({ scenario, round, side, idlePhase: i ? 'idle-post' : 'idle-pre',
        outputPath: scenario + '/round-' + round + '/' + side })
    }
  }
  const phase = name => jobs.filter(j => j.idlePhase === name).map(job => ({ job, phase: name }))
  return { jobs, steps: [...phase('idle-pre'), ...jobs.map(job => ({ job, phase: 'load' })), ...phase('idle-post')] }
}

function slices({ duration, warmup, nativeSoak }) {
  if (nativeSoak) return [duration]
  const n = Math.ceil(duration / (160 - warmup - 10))
  return Array.from({ length: n }, (_, i) => Math.floor(duration / n) + Number(i < duration % n))
}

// 只采 text。每段按工具的实际 elapsed 积分，不解析任务表中的 Energy Impact 或汇总均值。
const header = /^\s*\**\s*Sampled system activity(?:\s+\(([^()]*)\))?\s+\((\d+(?:\.\d+)?)ms elapsed\)\s*\**\s*$/i
const reading = /^\s*(CPU|GPU|ANE|SoC|Combined) Power(?:\s*\(CPU\s*\+\s*GPU\s*\+\s*ANE\))?\s*:\s*(\d+(?:\.\d+)?)\s*(mW|W)\s*$/i
const sectionTitle = /^\s*\*{4}\s*(.+?)\s*\*{4}\s*$/
function powerSamples(text) {
  const samples = []
  let section, secondaryGPU
  for (const line of text.split(/\r?\n/)) {
    const h = header.exec(line)
    if (h) {
      assert(Number.isFinite(+h[2]) && +h[2] > 0, 'powermetrics 缺少有效间隔')
      samples.push({ ms: +h[2], stamp: h[1] })
      section = undefined
      secondaryGPU = false
      continue
    }
    assert(!/^\s*\**\s*Sampled system activity/i.test(line), 'powermetrics 采样头无效')
    const title = sectionTitle.exec(line)
    if (title) { section = title[1].trim().toLowerCase(); continue }
    const m = reading.exec(line)
    if (!m) continue
    const key = m[1].toLowerCase()
    const row = samples.at(-1)
    const value = Number(m[2]) / (m[3].toLowerCase() === 'mw' ? 1000 : 1)
    assert(Number.isFinite(value), '无效功率 ' + key)
    assert(row, '功率域缺少采样头 ' + key)
    // GPU usage 中的副读数单独查重，不能补齐 Processor usage 的缺项。
    if (key === 'gpu' && section === 'gpu usage') {
      assert(!secondaryGPU, '功率域重复 gpu')
      secondaryGPU = true
      continue
    }
    assert(!(key in row), '功率域重复 ' + key)
    row[key] = value
  }
  assert(samples.length, 'powermetrics 缺少采样头')
  return samples
}
function parsePower(text, count) {
  const samples = powerSamples(text)
  assert(samples.length === count && count > 0, 'powermetrics 样本数不符 ' + samples.length + '/' + count)
  return integrate(samples)
}
function integrate(samples) {
  const ms = samples.reduce((sum, row) => sum + row.ms, 0)
  assert(Number.isFinite(ms) && ms > 0, '功率采样时长无效')
  const domains = {}
  for (const key of ['cpu', 'gpu', 'ane', 'combined', 'soc']) {
    if (!samples.every(row => key in row)) continue
    const joules = samples.reduce((sum, row) => sum + row[key] * row.ms / 1000, 0)
    domains[key] = { joules, watts: joules * 1000 / ms }
  }
  if (!domains.combined && domains.cpu && domains.gpu && domains.ane) {
    const joules = domains.cpu.joules + domains.gpu.joules + domains.ane.joules
    domains.combined = { joules, watts: joules * 1000 / ms, derived: true }
  }
  const domain = domains.soc ? 'soc' : 'combined'
  assert(domains[domain], '缺完整 SoC 或 CPU + GPU + ANE 功率域')
  assert(Object.values(domains).every(d => Number.isFinite(d.joules) && Number.isFinite(d.watts)), '功率积分超限')
  return { status: 'ok', domain, domains, ms, ...domains[domain] }
}

// Apple text 头给出采样结束的整秒。带 %z 时按显式偏移处理，否则按采集机本地时间。
function wallTime(stamp) {
  const m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})(?: ([+-])(\d\d)(\d\d))?$/.exec(stamp)
  assert(m, 'powermetrics 缺少可解析的日期时间戳，无法证明与测量窗口同步')
  const [, day, month, date, hour, minute, second, year, sign, h, min] = m
  const d = new Date(Date.UTC(+year, 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(month) / 3, +date, +hour, +minute, +second))
  assert(d.toUTCString().slice(0, 3) === day && d.getUTCDate() === +date && +hour < 24 && +minute < 60 && +second < 60 &&
    (!sign || (+h <= 14 && +min < 60)), 'powermetrics 时间戳无效')
  return sign ? +d - (sign === '-' ? -1 : 1) * (+h * 60 + +min) * 60000
    : +new Date(+year, d.getUTCMonth(), +date, +hour, +minute, +second)
}

// 只扫描打开时已有的普通文件，跳过任务表。并发写入时舍弃尚未换行的尾行。
function readPower(path, firstOnly = false, live = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    assert(stat.isFile(), '功率输入必须是普通文件')
    const buffer = Buffer.alloc(256 * 1024)
    const lines = []
    let tail = ''
    for (let left = stat.size; left > 0;) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, left), null)
      assert(n, '读取时功率文件被截断')
      left -= n
      const batch = (tail + buffer.toString('latin1', 0, n)).split(/\r?\n/)
      tail = batch.pop()
      if (!left && !live) batch.push(tail)
      for (const line of batch) {
        if (/^\s*\**\s*Sampled system activity/i.test(line)) {
          if (firstOnly) return wallTime(powerSamples(line)[0].stamp)
          lines.push(line)
        } else if (sectionTitle.test(line) || reading.test(line)) lines.push(line)
      }
    }
    assert(!firstOnly, 'powermetrics 缺少带时间戳的采样头')
    // 实时读取时若最后一个样本尚在写入（未出现完整功率域），丢弃该单个尾块以免整文件失败。
    if (live) {
      const lastHeader = lines.findLastIndex(line => /^\s*\**\s*Sampled system activity/i.test(line))
      if (lastHeader > 0) {
        const [row] = powerSamples(lines.slice(lastHeader).join('\n'))
        if (!('soc' in row || 'combined' in row || ('cpu' in row && 'gpu' in row && 'ane' in row))) {
          lines.length = lastHeader
        }
      }
    }
    return lines.join('\n')
  } finally { closeSync(fd) }
}

function timeline(text) {
  const samples = powerSamples(text)
  // 首个时间戳是第一段的结束整秒。逐段检查相邻间隔和从首段起的累计偏差。
  let prevWall, origin
  let lower = -Infinity, upper = Infinity, elapsed = 0
  for (const row of samples) {
    const wall = wallTime(row.stamp)
    elapsed += row.ms
    if (prevWall === undefined) origin = wall - row.ms
    else {
      assert(wall >= prevWall, 'powermetrics 时间戳回退')
      assert(Math.abs((wall - prevWall) - row.ms) <= 1050, 'powermetrics 时间戳与 elapsed 不连续，覆盖不足或时钟发生跳变')
    }
    assert(Math.abs((wall - origin) - elapsed) <= Math.max(1000, elapsed * 0.002), 'powermetrics 墙钟与 elapsed 累计偏差过大')
    const base = wall - elapsed
    row.baseMs = base
    const nlower = Math.max(lower, base), nupper = Math.min(upper, base + 1000)
    if (nlower < nupper) { lower = nlower; upper = nupper }
    prevWall = wall
  }
  // 在整条时间线上求起点区间的交集，交集为空时另起一段。
  const segments = []
  for (let i = 0; i < samples.length; i++) {
    const b = samples[i].baseMs
    const current = segments.at(-1)
    if (current) {
      const nl = Math.max(current.lower, b), nu = Math.min(current.upper, b + 1000)
      if (nl < nu) { current.lower = nl; current.upper = nu; current.end = i; continue }
    }
    segments.push({ start: i, end: i, lower: b, upper: b + 1000 })
  }
  return { samples, segments, startWallMs: lower, endWallMs: lower + elapsed }
}

function slicePower(series, { startWallMs, endWallMs, ms }) {
  return optional(() => {
    assert(Number.isFinite(startWallMs) && Number.isFinite(endWallMs) && endWallMs > startWallMs, '缺少有效窗口时间戳')
    assert(Number.isFinite(ms) && ms > 0 && Math.abs(endWallMs - startWallMs - ms) < 100, '窗口墙钟与单调时钟不一致')
    assert(series.startWallMs <= startWallMs && series.endWallMs >= endWallMs, 'powermetrics 时间覆盖不足')
    let cursor = 0, firstIdx, lastIdx
    const rows = []
    for (const [i, row] of series.samples.entries()) {
      const next = cursor + row.ms
      const overlap = Math.min(next, endWallMs - series.startWallMs) - Math.max(cursor, startWallMs - series.startWallMs)
      if (overlap > 0) {
        firstIdx ??= i
        lastIdx = i
        rows.push({ ...row, ms: overlap })
      }
      cursor = next
      if (cursor >= endWallMs - series.startWallMs) break
    }
    assert(rows.length > 0, '功率样本覆盖不足')
    const discontinuity = 'powermetrics 窗口内时间戳与 elapsed 不连续'
    const maxDrift = Math.min(150, Math.floor((endWallMs - startWallMs) * 0.0002))
    const checkEnd = maxDrift > 0 ? Math.min(series.samples.length - 1, lastIdx + 1) : lastIdx
    const upTo = series.segments.filter(s => s.start <= checkEnd)
    const inWin = series.segments.filter(s => s.end >= firstIdx && s.start <= checkEnd)
    // 窗口对齐依赖时间线起点，窗前的跳变也会影响单段窗口。
    for (let k = 0; k + 1 < upTo.length; k++) {
      const a = upTo[k], b = upTo[k + 1]
      assert(Math.max(a.upper, b.upper) - Math.min(a.lower, b.lower) <= 150, discontinuity)
    }
    if (inWin.length > 1) {
      const minLower = Math.min(...inWin.map(s => s.lower))
      const maxUpper = Math.max(...inWin.map(s => s.upper))
      assert(maxDrift > 0 && maxUpper - minLower <= maxDrift, discontinuity)
    }
    // 墙钟确定交集比例，按单调时长积分，避免整毫秒取整改变 900 秒资格。
    const scale = ms / (endWallMs - startWallMs)
    const result = integrate(rows)
    assert(Math.abs(result.ms - (endWallMs - startWallMs)) < 0.01, '功率样本覆盖不足')
    for (const domain of Object.values(result.domains)) domain.joules *= scale
    return { ...result, ms, joules: result.domains[result.domain].joules, samples: rows.length, alignment: 'timestamp' }
  })
}

function importPower(input, windows, live = false) {
  const path = input['powermetrics-file']
  const series = path && optional(() => timeline(readPower(path, false, live)))
  if (!windows) {
    if (path) {
      if (series.reason) return [series]
      return [optional(() => ({ ...integrate(series.samples), startWallMs: series.startWallMs,
        endWallMs: series.endWallMs, samples: series.samples.length }))]
    }
    const files = readdirSync(input['powermetrics-dir']).filter(name => name.endsWith('.txt'))
    assert(files.length, '未找到可校验的功率文件')
    return files.map(name => ({ id: name.slice(0, -4), ...optional(() => {
      const text = readPower(join(input['powermetrics-dir'], name))
      const samples = powerSamples(text)
      return { ...parsePower(text, samples.length), samples: samples.length, alignment: 'syntax-only' }
    }) }))
  }
  assert(windows.length, '未找到可校验的功率窗口')
  return windows.map(window => {
    const { id, seconds } = window
    assert(typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id), '无效窗口 ID')
    if (path) return { id, ...(series.reason ? series : slicePower(series, window)) }
    const result = optional(() => {
      const text = readPower(join(input['powermetrics-dir'], id + '.txt'))
      const samples = powerSamples(text)
      assert(samples.length > 0 && samples.every(row => row.stamp) &&
        window.startWallMs !== undefined && window.endWallMs !== undefined,
        '逐窗功率文件缺少可核验时间戳或窗口墙钟边界，无法证明同步')
      return slicePower(timeline(text), window)
    })
    return { id, ...result }
  })
}

function measuredWindows(jobs) {
  return jobs.flatMap(job => [job.idle, ...(job.load.segments ?? [])]).filter(r => r?.status === 'ok')
}

// 系统公开的累计计数器。原始进程名、命令行和其他应用的逐 PID 读数不写盘。
const counters = String.raw`
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
int main(void) {
  mach_timebase_info_data_t tb;
  if (mach_timebase_info(&tb) || !tb.denom) return 1;
  double ms = (double)tb.numer / tb.denom / 1e6;
  int size = proc_listallpids(NULL, 0) + 256;
  int *ids = calloc(size, sizeof(int));
  if (!ids) return 2;
  int count = proc_listallpids(ids, size * sizeof(int));
  if (count <= 0 || count >= size) return 3;
  for (int i = 0; i < count; i++) {
    struct rusage_info_v2 r;
    if (ids[i] <= 0 || proc_pid_rusage(ids[i], RUSAGE_INFO_V2, (rusage_info_t *)&r)) continue;
    printf("%d %llu %.9f %.9f %llu\n", ids[i], r.ri_proc_start_abstime,
      r.ri_user_time * ms, r.ri_system_time * ms, r.ri_pkg_idle_wkups);
  }
  free(ids);
  return 0;
}`

function optional(fn) {
  try { return fn() } catch (error) { return missing(error.message.split('\n')[0]) }
}
function usage(ctx) {
  if (ctx.counterError) return missing(ctx.counterError)
  return optional(() => {
    const map = new Map()
    for (const line of exec(ctx.counter, []).split('\n')) {
      const [pid, birth, user, sys, wake] = line.split(' ')
      assert(+pid && birth && !map.has(+pid) && [user, sys, wake].every(s => Number.isFinite(+s)), 'rusage 输出无效')
      map.set(+pid, { birth, cpuUserMs: +user, cpuSysMs: +sys, wakeups: +wake })
    }
    return map
  })
}

function psTime(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(s)
  return m && ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4])) * 1000
}
function table() {
  const text = exec('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,time=,utime=,lstart=,comm='],
    { env: { ...process.env, LC_ALL: 'C' }, timeout: 3000 })
  return parseTable(text)
}
function parseTable(text) {
  return text.split('\n').map(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(line)
    assert(m, '无法解析 ps 进程表')
    return { pid: +m[1], parent: +m[2], group: +m[3], total: psTime(m[4]), user: psTime(m[5]), birth: m[6], path: m[7] }
  })
}
function checkIdle(ctx, list) {
  const conflict = list.find(p => ['LXMusicNative', 'LXSourceHost', 'lx-music-desktop', 'Electron'].includes(basename(p.path)) ||
    p.path === ctx.electron || p.path === ctx.electronPath || p.path === ctx.exe)
  if (conflict) {
    ctx.blocked = '空载冲突，停止后续启动，保留已有实例 PID ' + conflict.pid
    throw Error(ctx.blocked)
  }
}

function registerPeer(r, pid, list) {
  const current = list.find(p => p.pid === pid)
  const path = join(r.contents, 'XPCServices/LXSourceHost.xpc/Contents/MacOS/LXSourceHost')
  assert(current?.birth && current.path === path, 'XPC 登记时路径或创建时间无法核验 ' + pid)
  r.peerIdentities.push({ pid, birth: current.birth, path })
  r.peers.push(pid)
}
function verifyPeer(r, current) {
  const saved = r.peerIdentities.find(p => p.pid === current.pid)
  assert(saved && current.birth === saved.birth && current.path === saved.path,
    'XPC 身份变化或未登记，拒绝发送信号 ' + current.pid)
}
function owned(list, r) {
  if (!r?.pid) return []
  const ids = new Set()
  for (const p of list) {
    if (r.peers.includes(p.pid)) verifyPeer(r, p)
    if (p.group === r.pid || (r.contents && p.path.startsWith(r.contents + '/')) ||
      r.peers.includes(p.pid)) ids.add(p.pid)
  }
  let n
  do {
    n = ids.size
    for (const p of list) if (ids.has(p.parent)) ids.add(p.pid)
  } while (n !== ids.size)
  return list.filter(p => ids.has(p.pid)).map(p => {
    const name = basename(p.path)
    const type = p.pid === r.pid ? 'main' : r.peers.includes(p.pid) ? 'LXSourceHost.xpc'
      : p.pid === r.sourcePid ? 'source' : /gpu/i.test(name) ? 'gpu' : /audio/i.test(name) ? 'audio'
        : /renderer/i.test(name) ? 'renderer' : 'helper'
    return { pid: p.pid, type, user: p.user, total: p.total, birth: p.birth, path: p.path }
  })
}
async function reap(ctx, r) {
  if (!r.pid) return
  try {
    if (r.peerError) throw Error(r.peerError)
    for (let i = 0; i <= 60; i++) {
      const list = table()
      // runner 已等待独立进程组退出。此后只按临时包和握手身份清理 launchd 接管的进程。
      assert(!list.some(p => p.pid === r.pid || p.group === r.pid), '进程组未退出或 PID 已复用 ' + r.pid)
      const left = owned(list, r)
      if (!left.length) {
        assert(!list.some(p => r.peers.includes(p.pid)), 'XPC 身份变化，无法确认退出')
        r.exitVerified = true
        return
      }
      if (i === 10 || i === 40) for (const { pid } of left) {
        const current = table().find(p => p.pid === pid)
        if (!current) continue
        verifyPeer(r, current)
        try { process.kill(pid, i === 10 ? 'SIGTERM' : 'SIGKILL') }
        catch (e) { if (e.code !== 'ESRCH') throw e }
      }
      await delay(50)
    }
    throw Error('残留进程 ' + owned(table(), r).map(p => p.pid))
  } catch (e) {
    ctx.blocked = '清理复核失败，停止后续启动 ' + e.message
    throw Error(ctx.blocked)
  }
}

function network(csv, group) {
  const [header, ...rows] = csv.split(/\r?\n/).map(line => line.split(',').map(v => v.trim()))
  const i = header.indexOf('bytes_in'), o = header.indexOf('bytes_out')
  assert(i >= 0 && o >= 0, 'nettop 缺少字节列')
  return group.map(({ pid }) => {
    const hits = rows.filter(row => row.some(cell => cell.endsWith('.' + pid)))
    assert(hits.length === 1 && [i, o].every(k => /^\d+$/.test(hits[0][k])), 'nettop 缺少唯一累计计数 PID ' + pid)
    return { pid, rx: +hits[0][i], tx: +hits[0][o] }
  })
}
function net(group) {
  return optional(() => network(exec('/usr/bin/nettop', ['-P', '-n', '-x', '-L', '1', '-J', 'bytes_in,bytes_out',
    ...group.flatMap(p => ['-p', String(p.pid)])], { timeout: 3000 }), group))
}
function gpu() {
  return optional(() => {
    const text = exec('/usr/sbin/ioreg', ['-r', '-c', 'AGXAccelerator', '-d', '1', '-l'])
    const m = /"Device Utilization %"\s*=\s*(\d+)/.exec(text)
    assert(m && +m[1] <= 100, '无系统 GPU 利用率读数')
    return ok(+m[1])
  })
}
function snapshot(ctx, r, elapsed) {
  const list = table()
  const group = owned(list, r)
  if (r) {
    assert(group.some(p => p.pid === r.pid), '稳定窗口缺少主进程')
    if (r.contents && r.stream) assert(r.peers.length === 1 && group.some(p => p.type === 'LXSourceHost.xpc'), '缺少登记的 XPC')
    if (r.sourcePid) assert(group.some(p => p.pid === r.sourcePid), '缺少音源窗口进程')
  } else checkIdle(ctx, list)
  const processes = group.map(({ pid, type }) => ({ pid, type }))
  const counters = usage(ctx)
  const at = elapsed()
  return { group, processes, wallMs: Date.now(), systemGpuPercent: gpu(), network: r ? net(group) : undefined,
    usage: counters, at }
}

function delta(before, after, ids) {
  assert(before instanceof Map && after instanceof Map, before.reason ?? after.reason)
  let cpuUserMs = 0, cpuSysMs = 0, wakeups = 0
  for (const pid of new Set(ids)) {
    const a = before.get(pid), b = after.get(pid)
    assert(a && b && a.birth === b.birth, 'rusage 缺少 PID 或进程重启 ' + pid)
    assert(b.cpuUserMs >= a.cpuUserMs && b.cpuSysMs >= a.cpuSysMs && b.wakeups >= a.wakeups, '累计计数回退 ' + pid)
    cpuUserMs += b.cpuUserMs - a.cpuUserMs
    cpuSysMs += b.cpuSysMs - a.cpuSysMs
    wakeups += b.wakeups - a.wakeups
  }
  return { cpuUserMs, cpuSysMs, wakeups }
}
function proxies(a, b, ms) {
  assert.deepEqual(new Set(a.processes.map(p => p.pid)), new Set(b.processes.map(p => p.pid)), '窗口进程组变化')
  const pids = a.processes.map(p => p.pid)
  for (const pid of pids) {
    const prev = a.usage.get?.(pid), curr = b.usage.get?.(pid)
    const first = a.group?.find(p => p.pid === pid), last = b.group?.find(p => p.pid === pid)
    if ((prev && curr && prev.birth !== curr.birth) ||
        (first && last && (first.birth !== last.birth || first.path !== last.path))) {
      const gap = missing('PID 创建时间或可执行路径变化，排除整个窗口的进程差值 ' + pid)
      return { cpu: gap, cpuUserMs: gap, cpuSysMs: gap, wakeups: gap, networkBytes: gap, gpu: gap }
    }
  }
  const usage = optional(() => delta(a.usage, b.usage, pids))
  const networkBytes = optional(() => {
    assert(Array.isArray(a.network) && Array.isArray(b.network), a.network.reason ?? b.network.reason)
    let bytes = 0
    for (const prev of a.network) {
      const curr = b.network.find(p => p.pid === prev.pid)
      assert(curr && curr.rx >= prev.rx && curr.tx >= prev.tx, 'nettop 端点缺失或计数回退')
      bytes += curr.rx - prev.rx + curr.tx - prev.tx
    }
    assert(Number.isSafeInteger(bytes), '网络计数超限')
    return ok(bytes)
  })
  const fallback = pids.some(pid => !a.usage.has?.(pid) || !b.usage.has?.(pid))
  const cpu = fallback ? optional(() => {
    let cpuUserMs = 0, total = 0
    for (const prev of a.group) {
      const curr = b.group.find(p => p.pid === prev.pid)
      assert([prev.user, prev.total, curr.user, curr.total].every(Number.isFinite), 'ps 缺少累计时间')
      cpuUserMs += curr.user - prev.user
      total += curr.total - prev.total
    }
    assert(cpuUserMs >= 0 && total >= cpuUserMs, 'ps 累计 CPU 时间回退或精度不足')
    return { cpuUserMs, cpuSysMs: total - cpuUserMs }
  }) : usage
  return { cpu: cpu.reason ? cpu : ok((cpu.cpuUserMs + cpu.cpuSysMs) * 100 / ms),
    cpuUserMs: cpu.reason ? cpu : ok(cpu.cpuUserMs), cpuSysMs: cpu.reason ? cpu : ok(cpu.cpuSysMs),
    wakeups: usage.reason ? usage : ok(usage.wakeups), networkBytes,
    cpuSource: fallback ? 'ps' : 'proc_pid_rusage', gpu: missing('系统 GPU 读数无法按 PID 归属') }
}

// 只对空载和负载四个边界都可读、创建时间一致的背景进程做差。另加负载应用组。
// 空载应用集合为空，不用系统总量直接扣应用组。保留背景覆盖数，不能推算全机唤醒。
function panel(a, b) {
  if (!(a instanceof Map && b instanceof Map)) return missing(a.reason ?? b.reason)
  const result = new Map()
  for (const [pid, row] of a) {
    if (row.birth !== b.get(pid)?.birth) continue
    result.set(pid + '/' + row.birth, delta(a, b, [pid]))
  }
  return result
}

function ended(child) {
  return child && (child.exitCode !== null || child.signalCode)
}
async function wait(ms, child, control) {
  const end = now() + BigInt(Math.ceil(ms * 1e6))
  while (now() < end) {
    if (runner.cancellation) throw Error(runner.cancellation.signal)
    if (ended(child) || ended(control)) throw Error('采样时进程提前退出')
    await delay(Math.max(1, Math.min(500, Number(end - now()) / 1e6)))
  }
}

async function memory(ctx, r, elapsed, point) {
  const members = () => owned(table(), r).map(({ pid, type, birth }) => ({ pid, type, birth }))
  const initial = members()
  const group = initial.map(({ pid, type }) => ({ pid, type }))
  assert(group.some(p => p.pid === r.pid) && (!r.stream || group.some(p => p.type === 'LXSourceHost.xpc')) &&
    (!r.sourcePid || group.some(p => p.pid === r.sourcePid)), 'footprint 缺少目标进程')
  rmSync(join(ctx.work, 'footprint.json'), { force: true })
  const monotonicNs = elapsed()
  const result = await footprint(group, ctx.work, { breakdown: true })
  assert.deepEqual(new Set(members()), new Set(initial), 'footprint 采样期间进程组变化')
  return { ...result, point, monotonicNs }
}
function hiddenDelay(scenario, seconds, config) {
  if (config?.memoryOnly) return 150
  return (scenario === 'pausedHidden' || scenario === 'backgroundSource') && seconds >= 150 ? 150 : 0
}
async function measure(ctx, record, seconds, elapsed, child, r, control, ops = {}) {
  const waitFn = ops.wait ?? wait
  const memoryFn = ops.memory ?? memory
  const snapshotFn = ops.snapshot ?? snapshot
  const { warmup } = ctx.config
  const hidden = elapsed()
  // 命令只在窗口边界发送，计入本次实际应答的往返时长，避免持久轮询。
  const sampleCounts = async () => {
    const sentNs = elapsed()
    const { sourceRequests, mediaRequests, completedTracks } = await ops.readCounts()
    const receivedNs = elapsed()
    assert(receivedNs - sentNs <= 500e6, '请求计数采样延迟超过 500 ms')
    return { sourceRequests, mediaRequests, completedTracks, sentNs, receivedNs,
      ...(r.requests ? { serverMediaRequests: r.requests.length } : {}) }
  }
  // C04 从隐藏完成开始独立计时，不借用 C05 的功率或空载窗口。
  if (ctx.config.memoryOnly) {
    assert(r?.hidden && r.scenario === 'backgroundSource' && ops.readCounts, '缺少真实窗口隐藏事件或请求计数')
    record.counts = { start: await sampleCounts() }
  }
  if ((r?.hidden || r?.soak) && hiddenDelay(r.scenario, seconds, ctx.config)) {
    for (const t of ctx.config.memoryOnly ? [5, 60, 150] : [150]) {
      const due = hidden + t * 1e9
      const point = (r.hidden ? 'hidden' : 'headless') + t
      await waitFn((due - elapsed()) / 1e6, child, control)
      const sample = await memoryFn(ctx, r, elapsed, point)
      sample.offsetNs = sample.monotonicNs - due
      record[point] = Math.abs(sample.offsetNs) > 250e6 ? missing('错过 ' + point + ' 时间点') : sample
    }
  }
  if (ctx.config.memoryOnly) {
    record.counts.end = await sampleCounts()
    record.endNs = elapsed()
    record.ms = (record.endNs - hidden) / 1e6
    assert(record.ms >= 150000 && !ended(child), '未完成隐藏 150 秒的内存采样')
    return
  }
  record.warmupStartNs = elapsed()
  await waitFn(warmup * 1000, child, control)
  if (r) record.footprint = await memoryFn(ctx, r, elapsed, 'steady')
  if (ctx.config.powermetrics === 'dir') console.log('window=' + record.id, 'seconds=' + seconds)
  if (ops.readCounts) record.counts = { start: await sampleCounts() }
  const a = snapshotFn(ctx, r, elapsed)
  record.processes = a.processes
  record.startNs = a.at
  record.startWallMs = a.wallMs
  record.power = missing(ctx.config.powermetrics ? '未完成功率对齐' : noPower)
  await waitFn(Math.max(0, seconds * 1000 - (elapsed() - a.at) / 1e6), child, control)
  const b = snapshotFn(ctx, r, elapsed)
  if (ops.readCounts) {
    record.counts.end = await sampleCounts()
    assert(a.at - record.counts.start.sentNs <= 500e6 && record.counts.end.receivedNs - b.at <= 500e6,
      '请求计数与稳定窗口边界相差超过 500 ms')
  }
  record.endNs = b.at
  record.endWallMs = b.wallMs
  record.endProcesses = b.processes
  record.ms = (b.at - a.at) / 1e6
  record.systemGpuPercent = [a.systemGpuPercent, b.systemGpuPercent]
  if (r) {
    record.proxy = proxies(a, b, record.ms)
    record.network = [a.network, b.network]
  }
  const background = panel(a.usage, b.usage)
  Object.defineProperty(record, 'panel', { value: background })
  record.readableProcesses = background.size ?? background
  if (background instanceof Map && background.size) {
    const total = key => [...background.values()].reduce((sum, row) => sum + row[key], 0)
    record.observableSystem = { cpuUserMs: total('cpuUserMs'), cpuSysMs: total('cpuSysMs'), wakeups: total('wakeups') }
  }
  if (record.ms > seconds * 1000 + 8000) throw Error('采样超出窗口，检查休眠或采样工具延迟')
  if (ended(child) || ended(control)) throw Error('采样结束前进程已退出')
}

function media(req, res, wav, log, soak = false, delayMs = 0) {
  if (req.method !== 'GET' || req.headers.host !== 'media.example.invalid' ||
      !['/media.wav', 'http://media.example.invalid/media.wav'].includes(req.url)) return res.writeHead(404).end()
  const raw = req.headers.range
  const m = /^bytes=(\d*)-(\d*)$/i.exec(raw)
  const start = !m ? 0 : m[1] ? +m[1] : Math.max(0, wav.length - Number(m[2]))
  const end = m?.[1] && m[2] ? Math.min(+m[2], wav.length - 1) : wav.length - 1
  if (raw !== undefined && (!m || start > end)) return res.writeHead(416, { 'Content-Range': 'bytes */' + wav.length }).end()
  const headers = { 'Content-Type': 'audio/wav', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: '"C05-180"' }
  if (m) headers['Content-Range'] = `bytes ${start}-${end}/${wav.length}`
  log.push([m ? 206 : 200, start, end])
  const respond = () => {
    if (res.destroyed) return
    res.writeHead(m ? 206 : 200, headers)
    if (soak) return res.end(wav.subarray(start, end + 1))
    let cursor = start
    const timer = setInterval(() => {
      if (res.writableNeedDrain) return
      const next = Math.min(end + 1, cursor + 8192)
      res.write(wav.subarray(cursor, next))
      cursor = next
      if (cursor > end) { clearInterval(timer); res.end() }
    }, 5)
    res.once('close', () => clearInterval(timer))
  }
  if (delayMs > 0) {
    const delayed = setTimeout(respond, delayMs)
    res.once('close', () => clearTimeout(delayed))
  } else respond()
}

// 两端共用一份完整快照。只做稳定分组，让旧版顺序播放与原生单平台队列一致。
function parityLibrary(input) {
  assert.equal(input.list.length, 50000)
  assert.equal(new Set(input.list.map(row => row.id)).size, 50000)
  const kw = [], others = []
  for (const row of input.list) {
    if (row.source === 'kw') kw.push({ ...row, meta: { ...row.meta,
      qualitys: [{ type: '128k' }], _qualitys: { '128k': {} } } })
    else others.push(row)
  }
  return { ...input, list: [...kw, ...others] }
}

function stage(ctx, source) {
  assert.equal(basename(source), 'LXMusic.app', '请指定已打包 Release LXMusic.app')
  const app = join(ctx.work, 'LXMusic.app')
  exec('/usr/bin/ditto', [resolve(source), app], { timeout: 120000 })
  exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  ctx.contents = join(app, 'Contents')
  ctx.exe = join(ctx.contents, 'MacOS/LXMusicNative')
  const rights = exec('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', join(ctx.contents, 'XPCServices/LXSourceHost.xpc')])
  const entitlements = JSON.parse(exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: rights }))
  assert.deepEqual(entitlements, { 'com.apple.security.app-sandbox': true })
  const fixtures = join(ctx.contents, 'Resources/Fixtures')
  exec(process.execPath, ['Scripts/player_fixtures.mjs', fixtures], { cwd: runner.native })
  if (ctx.config.paritySoak) {
    ctx.library = join(ctx.work, 'parity')
    for (const folder of ['library', 'runtime']) mkdirSync(join(ctx.library, folder), { recursive: true })
    const shared = JSON.stringify(parityLibrary(JSON.parse(readFileSync(join(fixtures, 'library/50000.json')))))
    ctx.config.libraryHash = hash(shared)
    write(join(ctx.library, 'library/50000.json'), shared)
    copyFileSync(join(fixtures, 'runtime/180.wav'), join(ctx.library, 'runtime/180.wav'))
  }
  if (ctx.config.scenarios.some(id => id !== 'backgroundSource')) {
    ctx.searchFixtures = join(ctx.work, 'search')
    ctx.config.pageManifestSHA256Base64 = preparePlaylist(fixtures, ctx.searchFixtures)
    mkdirSync(join(ctx.searchFixtures, 'runtime'))
    copyFileSync(join(fixtures, 'runtime/20.wav'), join(ctx.searchFixtures, 'runtime/20.wav'))
  }
  ctx.wav = readFileSync(join(fixtures, 'runtime/180.wav'))
  return { executableSHA256: hash(readFileSync(ctx.exe)), wavSHA256: hash(ctx.wav),
    manifestSHA256: hash(readFileSync(join(runner.native, 'Tests/Fixtures/manifest.json'))) }
}

function linesFrom(input) {
  const lines = createInterface({ input })
  input.once('close', () => lines.close())
  return lines
}

// runner 负责独立进程组、超时和取消。组外进程若继承了管道，主进程退出后限时停止读流。
async function runInteractive(command, options) {
  let timer
  try {
    return await runner.run(command, { ...options, async interact(child) {
      child.once('exit', () => {
        timer = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
        }, 2000)
      })
      await options.interact(child)
    } })
  } finally { clearTimeout(timer) }
}

function soakFlags(config, port, scriptPath) {
  const hiddenWait = hiddenDelay('backgroundSource', config.duration, config)
  const total = hiddenWait + config.warmup + config.duration
  return ['--stability-probe', ...(config.paritySoak ? [] : ['--headless']), '--mode', 'soak',
    '--duration-seconds', String(total + 15),
    '--checkpoint-seconds', String(Math.min(60, total)), '--source-mode', 'xpc', '--stream-port', String(port),
    ...(scriptPath ? ['--script', scriptPath] : []),
    ...(config.effects ? ['--effects'] : []), ...(config.route2 ? ['--sdk-route2'] : [])]
}

// Electron 保留脚本上下文，原生每次请求会重建上下文。两端均按 songmid 生成地址。
const paritySource = `/**
 * @name LX C05 等价延迟音源
 * @version 1
 */
lx.on('request', async ({ action, info }) => {
  if (action === 'lyric') return { lyric: '[00:00.00]合成测试' }
  if (action === 'pic') return 'https://media.example.invalid/cover.png'
  if (action !== 'musicUrl') throw new Error('unknown action')
  await new Promise(resolve => setTimeout(resolve, 180))
  return 'https://media.example.invalid/media.wav?id=' + encodeURIComponent(info.musicInfo.songmid ?? info.musicInfo.id)
})
lx.send('inited', {"sources":{"kw":{"type":"music","actions":["musicUrl"],"qualitys":["128k"]}}})
`
const parityHash = hash(paritySource)

function writeParityScript(home) {
  const file = join(home, 'parity-source-180ms.js')
  write(file, paritySource)
  return file
}

function validParityPlayback(report) {
  const ids = report?.trackIDs
  return report?.scriptHash === parityHash && Array.isArray(ids) && ids.length === report.completedTracks + 1 &&
    ids[0] === 'kw_0' && ids.every(id => typeof id === 'string' && /^kw_\d+$/.test(id)) &&
    new Set(ids).size === ids.length
}

async function measureSoak(config, r, child, measureWindow) {
  const lines = linesFrom(child.stdout)[Symbol.asyncIterator]()
  const hiddenWait = hiddenDelay('backgroundSource', config.duration, config)
  const total = hiddenWait + config.warmup + config.duration
  let stopped = false
  let receiveCounts
  const readCounts = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('原生请求计数超时')), 2000)
    receiveCounts = row => { clearTimeout(timer); resolve(row) }
    child.stdin.write(Buffer.from([2]))
  })
  r.checkpoints = 0
  if (config.outputUIDHash) r.defaultOutput = true
  async function read() {
    const { value, done } = await lines.next()
    if (done) return
    if (r.peerError) throw Error(r.peerError)
    const row = JSON.parse(value)
    if (row.kind === 'counts') {
      assert(receiveCounts && row.pid === child.pid, '意外的原生请求计数')
      receiveCounts(row)
      receiveCounts = undefined
      return read()
    }
    assert(row.status === 'ok' && !row.error, row.error ?? '长测探针失败')
    assert(row.pid === child.pid && r.peers.length === 1 && row.hostPID === r.peers[0], '长测 XPC 身份不符')
    assert(row.mode === 'soak' && (config.paritySoak ? row.window === true && row.hidden === true : !row.window) &&
      row.sourceMode === 'xpc' && row.transport === 'OnlineStreamPlayer' &&
      row.searches === 0 && row.effectsEnabled === config.effects && row.route2Enabled === config.route2, '长测负载不符')
    if (config.outputUIDHash) {
      assert(row.output?.startsWith('uid:') && hash(row.output.slice(4)) === config.outputUIDHash, '长测输出设备不符')
      row.output = config.outputUIDHash
      r.defaultOutput &&= row.defaultOutput === true
    } else assert.equal(row.output, 'offline')
    if (config.paritySoak) {
      assert(row.libraryHash === config.libraryHash && row.libraryCount === 50000, '原生五万首快照不符')
      assert(validParityPlayback(row), '原生实际音源脚本或起播队列不符')
      assert(Array.isArray(row.declaredSources) && row.declaredSources.length === 1 && row.declaredSources[0] === 'kw',
        '长测未限定单平台 kw 音源声明')
      if (config.outputUIDHash) {
        assert.equal(row.directNetworkAudio, true, '长测硬件输出未直接消费网络流')
      }
    }
    assert(Number.isSafeInteger(row.completedTracks) && row.completedTracks >= 0 && Number.isSafeInteger(row.streamFrames) &&
      row.streamFrames >= row.completedTracks * 1_440_000, '长测已完成曲数与累计消费帧数不符')
    assert(row.streamFrames > 0 && row.renderedFrames === row.streamFrames && row.sourceRequests >= row.driverStarts &&
      row.driverStarts === row.naturalHandoffs + 1 && row.completedTracks === row.naturalHandoffs &&
      row.trackIndex === row.completedTracks && row.stallCount === 0 && row.failedEvents === 0 &&
      row.duplicateStarts === 0 && row.invalidEvents === 0, '长测连续播放或接管无效')
    if (row.kind === 'checkpoint') {
      assert.equal(row.checkpointIndex, ++r.checkpoints, '检查点不连续')
      assert.equal(row.scheduledSec, r.checkpoints * Math.min(60, total))
    }
    return row
  }
  const first = await read()
  assert(first?.kind === 'checkpoint' || (first?.kind === 'progress' && first.position > 0), '未收到有效起播进度')
  r.ready = first
  r.soak = true
  r.hidden = config.paritySoak ? first.hidden === true : false
  async function monitor() {
    let last = first
    for (let row; (row = await read());) {
      assert(!r.report && row.monotonicSec >= last.monotonicSec && row.streamFrames >= last.streamFrames, '长测进度回退')
      if (row.kind === 'final') {
        assert(stopped && row.energyStopped && row.activeTasks === 0 && row.retainedMedia === 0 &&
          row.streamFrames > first.streamFrames && row.pcmPeak > 0, '长测提前退出或未完成清理')
        assert(row.monotonicSec >= hiddenWait + config.warmup + r.seconds &&
          row.completedTracks >= Math.floor((hiddenWait + r.seconds) / 180), '长测实际覆盖不足')
        r.report = row
      } else assert.equal(row.kind, 'checkpoint')
      last = row
    }
    assert(r.report, '缺少长测终态')
  }
  // 持续读检查点，防止长窗口写满 stdout 后阻塞播放线程。
  await Promise.all([monitor(), measureWindow(config.paritySoak ? { readCounts } : {}).then(() => {
    stopped = true
    child.stdin.end(Buffer.from([1]))
  })])
}

async function player(ctx, r, home, elapsed) {
  const uid = args['output-uid']
  const soak = ctx.config.nativeSoak
  const paritySoak = ctx.config.paritySoak
  const hiddenWait = soak ? hiddenDelay('backgroundSource', r.seconds, ctx.config) : 0
  r.stream = true
  r.contents = ctx.contents
  r.hold = hiddenWait + ctx.config.warmup + r.seconds + (soak ? 15 : 10)
  assert(soak || r.hold <= 160)
  r.requests = []
  const mediaDelay = paritySoak ? 120 : 0
  const server = createServer((req, res) => media(req, res, ctx.wav, r.requests, soak, mediaDelay))
  const sockets = new Set()
  r.peakConnections = r.remainingConnections = 0
  server.on('connection', socket => {
    sockets.add(socket)
    r.remainingConnections = sockets.size
    r.peakConnections = Math.max(r.peakConnections, sockets.size)
    socket.once('close', () => {
      sockets.delete(socket)
      r.remainingConnections = sockets.size
    })
  })
  if (soak) {
    server.maxConnections = 16
    server.maxRequestsPerSocket = 1
    server.setTimeout(5000, socket => socket.destroy())
  }
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening', { signal: AbortSignal.timeout(5000) })
    const port = server.address().port
    const scriptPath = paritySoak ? writeParityScript(home) : undefined
    const flags = soak ? soakFlags(ctx.config, port, scriptPath)
      : ['--player-probe', '--headless', '--source-mode', 'xpc', '--stream-port', String(port), '--hold-seconds', String(r.hold)]
    if (paritySoak) flags.push('--fixtures', ctx.library)
    r.flags = [...flags]
    if (uid) { flags.push('--output-uid', uid); r.flags.push('--output-uid', hash(uid)) }
    const result = await runInteractive([ctx.exe, ...flags], {
      timeout: (r.hold + 70) * 1000, env: { TMPDIR: home + '/', LX_NATIVE_DATA_DIR: join(home, 'data'),
        ...(soak ? { LX_C05_CONTROL: '1', LX_C06_CONTROL: '0' } : {}) },
      onStderr(child, text) {
        for (const m of text.matchAll(/^LX_PLAYER_XPC_PID=(\d+)\n/gm)) {
          const pid = +m[1]
          if (r.peers.includes(pid) || r.peerError) continue
          try {
            assert(pid > 1 && pid <= 2147483647 && pid !== child.pid, '无效 XPC PID')
            registerPeer(r, pid, table())
          } catch (e) { r.peerError = e.message }
        }
      },
      async interact(child) {
        r.pid = child.pid
        if (soak) return measureSoak(ctx.config, r, child, ops => measure(ctx, r, r.seconds, elapsed, child, r, null, ops))
        let text = ''
        child.stdout.setEncoding('utf8').on('data', chunk => { text += chunk })
        const lines = linesFrom(child.stderr)
        for await (const line of lines) {
          if (!line.startsWith('{') || !line.includes('hidden')) continue
          if (r.peerError) throw Error(r.peerError)
          const mark = JSON.parse(line)
          assert(mark.point === 'hidden' && +mark.pid === child.pid && !r.hidden && /^\d+$/.test(mark.monotonicNs), '隐藏标记异常')
          r.hidden = { ...mark, receivedNs: elapsed() }
          await measure(ctx, r, r.seconds, elapsed, child, r)
        }
        if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'close')
        if (text.trim()) r.report = JSON.parse(text)
      },
    })
    const m = r.report
    if (m?.hostFault === 'hostUnavailable') throw Error('真实 LXSourceHost.xpc 不可用')
    if (result.code) throw Error(result.stderr.trim().split('\n').at(-1) || '播放探针退出码 ' + result.code)
    if (soak) {
      r.mediaRequests = r.requests.length
      assert(r.peers.length === 1 && r.requests.length >= m.driverStarts && r.requests.every(([code]) => code === 206),
        '长测未取得真实 Range 206 或 XPC 重启')
      assert(Number.isSafeInteger(m.mediaRequests) && m.mediaRequests >= m.driverStarts &&
        Math.abs(r.requests.length - m.mediaRequests) <= 1, '原生媒体请求计数缺失或与服务端不一致')
      return
    }
    assert(r.hidden && m?.pid === r.pid && m.loadedRows === 50000 && m.matches === 33335 &&
      m.adapterKind === 'prototypeFixtureAdapter' && m.sourceMode === 'xpc' && m.sourceRequests === 2 &&
      m.transport === 'OnlineStreamPlayer' && m.hostFault === 'killed' && m.hostPID === r.peers[0] &&
      m.driverStarts === 4 && m.hiddenNs === r.hidden.monotonicNs &&
      BigInt(m.resumedNs) - BigInt(m.hiddenNs) >= BigInt(r.hold) * 1000000000n, 'C03 负载、XPC 或驻留核验失败')
    assert(m.initialOutput === m.output && m.output === (uid ? 'uid:' + uid : 'offline'), 'C03 输出设备不符')
    if (!uid) assert(m.renderedFrames > m.streamFrames && m.streamFrames > 0 && m.pcmPeak > 0, '离线 PCM 无效')
    assert.deepEqual(r.requests.map(([code, start]) => [code, start]), [[200, 0], [206, 2800044], [200, 0], [206, 2800044]],
      '未取得两次预期 Range 206，硬件模式可能已缓冲整曲')
  } finally {
    if (!soak && r.report && uid) r.report.initialOutput = r.report.output = hash(uid)
    const signal = AbortSignal.timeout(5000)
    const closed = once(server, 'close', { signal })
    const drained = Array.from(sockets, socket => once(socket, 'close', { signal }))
    server.close()
    server.closeAllConnections()
    try {
      await Promise.all([closed, ...drained])
      assert.equal(r.remainingConnections, 0, 'HTTP 连接未完全退出')
    } catch (e) {
      ctx.blocked = 'HTTP 服务关闭未确认 ' + e.message
      throw Error(ctx.blocked)
    }
    r.serverClosed = true
  }
}

// C03 自检只短暂停。暂停驻留必须走正常窗口。只在已有 AX 授权时控制本次 PID，不发全局按键。
const controls = String.raw`
import ApplicationServices
import Foundation

func fail(_ reason: String) -> Never {
    FileHandle.standardError.write(Data((reason + "\n").utf8))
    exit(1)
}
guard AXIsProcessTrusted() else { fail("当前终端无既有辅助功能授权，无法验证暂停或搜索") }
let args = CommandLine.arguments
if args.count == 1 { exit(0) }
let pid = Int32(args[1])!
let app = AXUIElementCreateApplication(pid)
func get(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(e, key as CFString, &value) == .success else { return nil }
    return value
}
func text(_ e: AXUIElement, _ key: String) -> String { get(e, key) as? String ?? "" }
func find(_ root: AXUIElement, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var seen = [AXUIElement]()
    var index = 0
    while index < queue.count && seen.count < 2000 {
        let (e, depth) = queue[index]
        index += 1
        if seen.contains(where: { CFEqual($0, e) }) { continue }
        seen.append(e)
        if match(e) { return e }
        let role = text(e, "AXRole")
        if depth >= 32 || role == "AXTable" || role == "AXMenuBar" { continue }
        for child in get(e, "AXChildren") as? [AXUIElement] ?? [] {
            queue.append((child, depth + 1))
        }
    }
    return nil
}
func until(_ reason: String, _ test: () -> Bool) {
    let deadline = ProcessInfo.processInfo.systemUptime + 8
    while !test() {
        if ProcessInfo.processInfo.systemUptime > deadline { fail(reason) }
        usleep(50000)
    }
}
func visible() -> Bool {
    let rows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
    return rows.contains { ($0["kCGWindowOwnerPID"] as? Int32) == pid && ($0["kCGWindowLayer"] as? Int) == 0 }
}
func label(_ value: String) -> Bool {
    find(app) { text($0, "AXRole") == "AXStaticText" && text($0, "AXValue").contains(value) } != nil
}
func press(_ name: String) {
    guard let button = find(app, { text($0, "AXRole") == "AXButton" && text($0, "AXTitle") == name }),
        AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else { fail("无法点击" + name) }
}
until("五万首未加载或窗口不可见") { visible() && label("50000 首") }
guard let search = find(app, { text($0, "AXRole") == "AXTextField" }) else { fail("无搜索框") }
func input(_ value: String) {
    var range = CFRange(location: 0, length: text(search, "AXValue").utf16.count)
    guard AXUIElementSetAttributeValue(search, kAXSelectedTextRangeAttribute as CFString,
        AXValueCreate(.cfRange, &range)!) == .success,
        AXUIElementSetAttributeValue(search, kAXSelectedTextAttribute as CFString, value as CFString) == .success
        else { fail("AX 搜索输入不可用") }
    until("首行或搜索结果不符 " + value) {
        if value.isEmpty { return label("50000 首") && !label("匹配") && !label("正在载入") }
        guard let table = find(app, { text($0, "AXRole") == "AXTable" }),
              let first = (get(table, "AXVisibleRows") as? [AXUIElement])?.first else { return false }
        return find(first) { text($0, "AXValue").hasPrefix(value + " (") } != nil
    }
}
let paused = args[2] == "pausedHidden"
if paused {
    press("播放")
    until("未见设备播放时钟推进") { label("播放中") && label("00:01 /") }
    press("暂停")
    until("暂停未生效") { label("已暂停") }
}
func cycle() {
    guard visible(), AXUIElementSetAttributeValue(search, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success
        else { fail("搜索框无法聚焦") }
    usleep(180000)
    for word in args.dropFirst(3) { input(word) }
    input("")
}
cycle()
var pausedFields = [(AXUIElement, String)]()
func checkPaused() {
    guard !visible(), pausedFields.count == 2, pausedFields.allSatisfy({ text($0.0, "AXValue") == $0.1 })
        else { fail("暂停期间窗口重开、状态或进度变化，或无法读取") }
}
if paused {
    for token in ["已暂停", " / 00:20"] {
        guard let field = find(app, { text($0, "AXRole") == "AXStaticText" && text($0, "AXValue").contains(token) })
            else { fail("搜索后暂停状态或播放时间丢失") }
        pausedFields.append((field, text(field, "AXValue")))
    }
    press("隐藏窗口")
    until("窗口仍可见") { !visible() }
}
print("ready")
fflush(stdout)
var count = 1
while !FileManager.default.fileExists(atPath: ProcessInfo.processInfo.environment["C05_DONE"]!) {
    if paused {
        checkPaused()
        usleep(1000000)
    } else { cycle(); count += 1 }
}
if paused { checkPaused() }
print(count)
`

async function ui(ctx, r, home, elapsed, scenario) {
  if (ctx.uiError) throw Error(ctx.uiError)
  const done = join(home, 'done')
  const words = Array.from({ length: 21 }, (_, i) => searchWord(i + 4567))
  const timeout = (r.seconds + hiddenDelay(scenario, r.seconds, ctx.config) + ctx.config.warmup + 100) * 1000
  const result = await runInteractive([ctx.exe, '--fixtures', ctx.searchFixtures], {
    timeout, env: { TMPDIR: home + '/', LX_NATIVE_DATA_DIR: join(home, 'data') },
    async interact(child) {
      r.pid = child.pid
      child.stdout.resume()
      const result = await runInteractive([ctx.ui, String(child.pid), scenario, ...words], {
        timeout: timeout - 10000, env: { C05_DONE: done },
        async interact(control) {
          for await (const line of linesFrom(control.stdout)) {
            if (line !== 'ready') { r.cycles = +line; continue }
            r.hidden = scenario === 'pausedHidden'
            try { await measure(ctx, r, r.seconds, elapsed, child, r, control) }
            finally { write(done, '') }
          }
        },
      })
      assert(!result.code && r.cycles > 0, result.stderr.trim() || '界面操作未完成')
      child.kill('SIGTERM')
    },
  }).catch(e => {
    if (r.cycles > 0 && e.message.endsWith('收到 SIGTERM')) return { code: 0 }
    throw e
  })
  assert(!result.code && r.cycles > 0, '原生窗口提前退出')
}

// 在隔离渲染进程里观察实际曲终及下一首起播。预载也会设置 src，不能据此提前切换时钟。
function observeQueue(origin, expected) {
  const state = window.lx04 = { interrupted: false, filters: [], events: [], starts: 0, ends: 0, trackIDs: [] }
  window.app_event.on('playbackStarted', ({ musicInfo }) => {
    const id = expected ? expected[state.starts] : 'kw_' + state.starts
    if (musicInfo.id !== id || state.starts !== state.ends) state.interrupted = true
    state.trackIDs.push(musicInfo.id)
    state.starts++
  })
  window.app_event.on('playerEnded', () => {
    if (++state.ends !== state.starts) state.interrupted = true
  })
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
  Object.defineProperty(HTMLMediaElement.prototype, 'src', { ...src, set(value) {
    if (typeof value === 'string' && value.startsWith(origin)) {
      this.addEventListener('playing', () => {
        if (this.duration !== 180 || this.src !== value) state.interrupted = true
        state.audio = this
        const attempt = new AbortController()
        this.addEventListener('ended', () => attempt.abort(), { once: true })
        for (const name of ['pause', 'error', 'waiting', 'stalled', 'seeking']) {
          this.addEventListener(name, () => {
            if (!this.ended) state.interrupted = true
          }, { signal: attempt.signal })
        }
      }, { once: true })
    }
    src.set.call(this, value)
  } })
}

// 从冻结的 P0-04 探针复用隔离、seed、首行、取源、暂停及非静音起播检查。
// 仅在临时目录生成 C05 入口，改用父进程控制的结束标记，应用包及原探针不写入。
function electronProbe(config = {}, queue, libraryFile) {
  const original = readFileSync(new URL('electron_extra_probes.cjs', import.meta.url), 'utf8')
  const start = original.indexOf("  stage = '稳定采样'")
  const failure = "stage + ' 失败 ' + error.name"
  let probe = original.slice(0, start)
  assert(start > 0 && probe.includes(failure) && probe.includes("  stage = '输出设备'") &&
    probe.includes('  async function search(archive)'), 'P0-04 探针入口已变化')
  if (config.nativeSoak) {
    const hiddenWait = hiddenDelay('backgroundSource', config.duration, config)
    const tracks = Math.ceil((hiddenWait + config.duration + config.warmup + 60) / 180) + 1
    let expected
    if (config.paritySoak) {
      // 只嵌入本轮需要核验的起播 ID。大歌单只在隔离的 seed 进程内载入。
      const libraryHash = hash(readFileSync(libraryFile))
      if (config.libraryHash) assert.equal(libraryHash, config.libraryHash)
      const rows = queue.filter(row => row.source === 'kw').slice(0, tracks).map(row => ({
        id: row.id, name: row.name, singer: row.singer, source: row.source, interval: row.interval,
        meta: { songId: row.meta.songId, albumName: row.meta.albumName, qualitys: [{ type: '128k' }], _qualitys: { '128k': {} } },
      }))
      assert(rows.length === tracks && rows[0].id === 'kw_0' &&
        rows.every(row => row.id === 'kw_' + row.meta.songId), 'C05 在线队列样本缺失或标识不符')
      expected = rows.map(row => row.id)
      // P0-04 以“曲目 0”定位首行。对照队列替换了标题，仍需同时核对 DOM 和实际查询结果。
      const firstName = JSON.stringify(rows[0].name)
      probe = probe.replace(/      Object\.assign\(data\.musicInfos\[0\], [^\n]+\n[^\n]+/, () =>
        `      const snapshot = fs.readFileSync(${JSON.stringify(libraryFile)})
      const libraryHash = createHash('sha256').update(snapshot).digest('hex')
      assert.equal(libraryHash, '${libraryHash}', '五万首快照摘要不符')
      data.musicInfos = JSON.parse(snapshot).list
      assert.equal(data.musicInfos.length, 50000)
      send({ kind: 'library', libraryHash, libraryCount: data.musicInfos.length })`)
        .replace("const word = '曲目 ' + (index ?? 0)", () =>
          "const word = open && firstID === 'kw_0' ? " + firstName + " : '曲目 ' + (index ?? 0)")
        .replace("result.name.startsWith(word + ' (Acoustic')",
          "(open && firstID === 'kw_0' ? result.name === word : result.name.startsWith(word + ' (Acoustic'))")
        .replace(/  const script = body\.replace[^\n]+/, () => '  const script = ' + JSON.stringify(paritySource))
        .replace("origin + '1.wav'", "origin + 'media.wav?id=0'")
    } else {
      probe = probe.replace('assert.equal(data.musicInfos.length, 50000)', '$&' + '\n' +
        '      for (let i = 1; i < ' + tracks + '; i++) Object.assign(data.musicInfos[i], { id: "kw_" + i, source: "kw", ' +
        'meta: { songId: i, albumName: "测试", qualitys: [{ type: "128k" }], _qualitys: { "128k": {} } } })')
    }
    probe = probe.replace('function instrumentAudio(expected) {', '$&\n  if (expected.startsWith("https://")) return (' +
      observeQueue.toString() + ')("https://media.example.invalid/", ' + JSON.stringify(expected) + ')')
      .replace('mediaTime: audio.currentTime,', 'mediaTime: audio.currentTime + ((window.lx04.starts || 1) - 1) * 180,' +
        ' starts: window.lx04.starts, ends: window.lx04.ends, trackIDs: window.lx04.trackIDs,' +
        ' ended: audio.ended, muted: audio.muted, rate: audio.playbackRate,')
  }
  return 'process.chdir(__dirname)\n' + probe
    .replace(failure, `$& + (stage === '稳定采样' && error.name === 'AssertionError' &&
            ['anchor-hidden', 'anchor-stayed', 'anchor-volume', 'hidden', 'stayed', 'visible', 'volume',
              'source-host', 'paused', 'paused-time'].includes(error.message) ? ' ' + error.message : '')`)
    .replace("'player.volume': 0.5", "'player.volume': 1")
    .replace("  stage = '输出设备'", `
  const done = () => fs.existsSync(path.join(home, 'done'))
  if (id === 'operationLoop') {
    await search(false)
    send({ kind: 'ready' })
    let cycles = 0
    do {
      await search(false)
      assert(!await js('document.hidden'))
      cycles++
    } while (!done())
    send({ kind: 'complete', cycles })
    return
  }
  stage = '输出设备'`)
    .replace("  await wait('lx04.audio?.currentTime", "  stage = '音频时钟未推进或无音频 IO'\n  await wait('lx04.audio?.currentTime")
    .replace('    wc.setBackgroundThrottling(true)', "    stage = '隐藏窗口'\n    wc.setBackgroundThrottling(true)") + `
  stage = '稳定采样'
  const anchor = await state()
  assert(anchor.hidden, 'anchor-hidden')
  assert(anchor.stayed, 'anchor-stayed')
  assert(anchor.volume > 0, 'anchor-volume')
  const begin = performance.now()
  if (id === 'backgroundSource' && ${Boolean(config.paritySoak)}) {
    process.stdin.on('data', async bytes => {
      if (bytes.length !== 1 || bytes[0] !== 2) throw Error('错误的计数命令')
      const result = await state()
      send({ kind: 'counts', sourceRequests, mediaRequests, completedTracks: result.ends })
    })
  }
  send({ kind: 'ready', sourcePid, scriptHash, volume: anchor.volume })
  const sample = async () => {
    const current = await state()
    assert(current.hidden, 'hidden')
    assert(current.stayed, 'stayed')
    assert(!win.isVisible(), 'visible')
    assert(current.volume === anchor.volume, 'volume')
    if (!paused) assert(host && !host.isDestroyed() && !host.webContents.isCrashed() &&
      host.webContents.getOSProcessId() === sourcePid, 'source-host')
    return current
  }
  let current
  do {
    await delay(1000)
    current = await sample()
    // 媒体可先到达终点，再派发 ended。只等待本曲结束及紧邻下一曲起播，接管前后均核验窗口和音量。
    if (current.starts && !current.interrupted && !current.muted && current.rate === 1 &&
        (current.starts === current.ends || (current.ended && current.starts === current.ends + 1))) {
      if (wc.isAudioMuted() || app.commandLine.hasSwitch('mute-audio')) unavailable('切歌时应用静音')
      await wait('lx04.ends === ' + current.starts +
        ' && lx04.starts === lx04.ends + 1 && !lx04.audio.paused && !lx04.audio.ended')
      current = await sample()
    }
    if (paused) {
      assert(!current.playing, 'paused')
      assert(Math.abs(current.mediaTime - anchor.mediaTime) < 0.1, 'paused-time')
    } else {
      const lag = (performance.now() - begin) / 1000 - (current.mediaTime - anchor.mediaTime)
      if (!current.playing || !audible() || current.interrupted || lag > (current.starts ? 3 : 0.75))
        unavailable('后台音频时钟、输出或连续性核验失败')
    }
  } while (!done())
  send({ kind: 'complete', sourceRequests, mediaRequests, searches, mediaStart: anchor.mediaTime,
    mediaEnd: current.mediaTime, completedTracks: current.ends, scriptHash, trackIDs: current.trackIDs, elapsedMs: performance.now() - begin })
}
`
}

function electronSnapshot(repo, expected) {
  const mainSHA256 = hash(readFileSync(join(repo, 'dist/main.js')))
  assert.equal(mainSHA256, expected, 'Electron 副本 main.js 构建漂移')
  const modules = join(repo, 'node_modules')
  const pkg = readFileSync(join(modules, 'electron/package.json'))
  assert.equal(JSON.parse(pkg).version, '43.8.13', 'Electron 版本漂移')
  const lock = join(modules, '.package-lock.json')
  return { mainSHA256, electronPackageSHA256: hash(pkg), dependenciesSHA256: hash(json([
    realpathSync(modules), readdirSync(modules).sort(), existsSync(lock) ? hash(readFileSync(lock)) : null,
  ])) }
}
function verifyElectron(ctx) {
  if (!ctx.snapshot || ctx.drift) return
  try {
    assert.deepEqual(electronSnapshot(join(ctx.eRoot, 'repo'), ctx.snapshot.mainSHA256), ctx.snapshot, '依赖摘要变化')
  } catch (e) {
    ctx.drift = 'Electron 构建漂移 ' + e.message
    ctx.eError = ctx.drift
  }
}

function prepareElectron(ctx, root) {
  const repo = join(ctx.eRoot, 'repo')
  const mainSHA256 = hash(readFileSync(join(root, 'dist/main.js')))
  assert.equal(mainSHA256, 'e7acf584ff6f795f46ebb293b2926dc45eacada0c60b10442acfd7c3775496b9', '与 P0-04 生产包 main.js 摘要不符')
  assert.equal(JSON.parse(readFileSync(join(root, 'node_modules/electron/package.json'))).version, '43.8.13')
  mkdirSync(join(repo, 'tests'), { recursive: true })
  for (const path of ['package.json', 'tests/runtime-perf.cjs', 'tests/library-perf.cjs', 'tests/library-perf-fixture.cjs']) {
    const data = exec('git', ['show', electronCommit + ':' + path], { cwd: runner.native })
    write(join(repo, path), data + '\n')
  }
  exec('/usr/bin/ditto', [join(root, 'dist'), join(repo, 'dist')], { timeout: 120000 })
  symlinkSync(join(root, 'node_modules'), join(repo, 'node_modules'))
  ctx.electron = join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  ctx.electronPath = realpathSync(ctx.electron)
  ctx.snapshot = electronSnapshot(repo, mainSHA256)
  ctx.probe = join(repo, 'c05.cjs')
  const file = ctx.library && join(ctx.library, 'library/50000.json')
  const queue = file && JSON.parse(readFileSync(file, 'utf8')).list
  const probe = electronProbe(ctx.config, queue, file)
  write(ctx.probe, probe)
  return { ...ctx.snapshot, probeSHA256: hash(probe), commit: electronCommit }
}

function electronStop(stop, detail) {
  const message = [stop.reason || 'Electron 探针停止', detail].filter(Boolean).join('，')
  return Object.assign(Error(message), { unmeasured: stop.status === 'unmeasured' })
}

async function electron(ctx, r, home, elapsed, scenario) {
  verifyElectron(ctx)
  if (ctx.eError) throw Error(ctx.eError)
  if (scenario !== 'operationLoop' && !r.device.available) throw Error('默认输出设备、音量或非静音状态无法核验')
  for (const phase of ['seed', 'measure']) {
    const path = join(home, phase + '.jsonl')
    const env = { ...isolated(home), LX04_ROOT: ctx.eRoot, LX04_SCENARIO: scenario, LX04_PHASE: phase,
      LX04_DEVICE: r.device.available ? 'yes' : 'no', LX_LIBRARY_DIR: home, LX04_METADATA: path,
      NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' }
    const flags = ['--user-data-dir=' + home, ctx.probe, ...(phase === 'seed' ? ['--playing', '--long', 'seed'] : [])]
    const events = () => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : []
    r.flags ??= []
    r.flags.push([phase, '--user-data-dir=<临时目录>', 'c05.cjs', ...flags.slice(2)])
    const result = await runInteractive([ctx.electron, ...flags], {
      env, timeout: (phase === 'seed' ? 90 : r.seconds + hiddenDelay(scenario, r.seconds, ctx.config) + ctx.config.warmup + 100) * 1000,
      async interact(child) {
        r.pid = child.pid
        for await (const line of linesFrom(child.stdout)) {
          if (line !== 'LX04:ready') continue
          const mark = events().find(e => e.kind === 'ready')
          assert(phase === 'measure' && mark && !r.ready, 'Electron 就绪事件不符')
          r.ready = mark
          r.hidden = scenario !== 'operationLoop'
          if (scenario === 'backgroundSource') {
            assert(mark.scriptHash === (ctx.config.paritySoak ? parityHash : scriptHash) && mark.sourcePid > 0, 'Electron 音源脚本或进程不符')
            r.sourcePid = mark.sourcePid
          }
          const readCounts = async () => {
            const before = events().filter(e => e.kind === 'counts').length
            child.stdin.write(Buffer.from([2]))
            const deadline = now() + 2000000000n
            while (!ended(child) && now() < deadline) {
              await delay(10)
              const samples = events().filter(e => e.kind === 'counts')
              if (samples.length === before + 1) return samples.at(-1)
            }
            throw Error('Electron 请求计数超时')
          }
          const ops = scenario === 'backgroundSource' && ctx.config.paritySoak ? { readCounts } : {}
          try { await measure(ctx, r, r.seconds, elapsed, child, r, null, ops) }
          finally { write(join(home, 'done'), '') }
        }
      },
    }).catch(e => {
      const stop = events().find(event => event.kind === 'stop')
      if (stop) throw electronStop(stop, e.message)
      throw e
    })
    const stop = events().find(e => e.kind === 'stop')
    if (stop) throw electronStop(stop)
    if (result.code) throw Error('Electron ' + phase + ' 退出码 ' + result.code)
    if (phase === 'seed') {
      r.pid = undefined
      if (scenario === 'backgroundSource' && ctx.config.paritySoak) {
        const seeds = events().filter(row => row.kind === 'library')
        assert.deepEqual(seeds, [{ kind: 'library', libraryHash: ctx.config.libraryHash, libraryCount: 50000 }])
        r.library = { libraryHash: seeds[0].libraryHash, libraryCount: seeds[0].libraryCount }
      }
      assert.equal(hash(readFileSync(join(home, 'a.wav'))), hash(ctx.wav), '两端 WAV 不一致')
      // 正常窗口不带 hold，C03 此时使用 20 秒版本。只替换隔离的 seed 媒体。
      if (scenario === 'pausedHidden') copyFileSync(join(ctx.contents, 'Resources/Fixtures/runtime/20.wav'), join(home, 'a.wav'))
    } else {
      r.report = events().find(e => e.kind === 'complete')
      assert(r.ready && r.report && (ctx.config.memoryOnly ? r.hidden150 : r.proxy), 'Electron 缺少稳定窗口或结束事件')
      if (scenario === 'backgroundSource') assert(r.report.searches === 0 && r.report.sourceRequests > 0 &&
        r.report.mediaRequests > 0, 'Electron 请求或搜索次数不符')
      if (scenario === 'backgroundSource' && ctx.config.nativeSoak) {
        if (ctx.config.paritySoak) {
          Object.assign(r.report, r.library)
          assert(validParityPlayback(r.report), 'Electron 实际音源脚本或起播队列不符')
        }
        assert(r.report.completedTracks >= Math.floor(r.seconds / 180) &&
          r.report.sourceRequests > r.report.completedTracks && r.report.mediaRequests > r.report.completedTracks,
        'Electron 在线连续播放或自然接管不足')
      }
      if (scenario === 'pausedHidden') assert.equal(r.report.searches, 21, '暂停后未完成 search20')
    }
  }
}

function device() {
  const details = optional(() => {
    const volume = exec('/usr/bin/osascript', ['-e', 'get volume settings'])
    const level = /output volume:(\d+)/.exec(volume)?.[1]
    const audio = exec('/usr/sbin/system_profiler', ['SPAudioDataType'], { env: { ...process.env, LC_ALL: 'C' } })
    const name = /^\s*([^:\n]+):\s*\n(?:\s*Default Input Device: Yes\s*\n)?\s*Default Output Device: Yes/m.exec(audio)?.[1]?.trim()
    return { deviceHash: name && hash(name), volume: level, available: !!name && +level > 0 && /output muted:false/.test(volume) }
  })
  return details
}
function environment() {
  return {
    supply: optional(() => exec('/usr/bin/pmset', ['-g', 'batt']).split('\n')[0]),
    thermal: optional(() => exec('/usr/bin/pmset', ['-g', 'therm'])),
    lid: optional(() => exec('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '1'])
      .match(/"AppleClamshellState"\s*=\s*(Yes|No)/)?.[1] ?? missing('无开合盖读数')),
  }
}
function failure(e) {
  return runner.cancellation ? { status: 'cancelled', reason: runner.cancellation.signal }
    : e.unmeasured ? missing(e.message) : { status: 'failed', reason: e.message || '探针失败' }
}

async function segment(ctx, job, r, elapsed) {
  const { side, scenario } = job
  r.peers = []
  r.peerIdentities = []
  r.device = device()
  const home = mkdtempSync(join(side === 'electron' ? ctx.eRoot : ctx.work, 'run-'))
  try {
    if (side === 'electron') await electron(ctx, r, home, elapsed, scenario)
    else if (scenario === 'backgroundSource') await player(ctx, r, home, elapsed)
    else {
      if (scenario === 'pausedHidden' && !r.device.available) throw Error('无法确认非静音默认输出设备')
      await ui(ctx, r, home, elapsed, scenario)
    }
    r.deviceAfter = device()
    assert.deepEqual(r.deviceAfter, r.device, '设备、音量或静音状态变化')
    assert.deepEqual(r.device, job.load.device, '分片启动前输出条件变化')
    r.status = 'ok'
  } catch (e) {
    Object.assign(r, failure(e))
  } finally {
    if (side === 'electron') verifyElectron(ctx)
    try { await reap(ctx, r) }
    catch (e) {
      Object.assign(r, failure(e))
      throw e
    } finally {
      delete r.contents
      rmSync(home, { force: true, recursive: true })
    }
  }
}

async function step(ctx, job, phase) {
  const load = phase === 'load'
  const id = [job.scenario, job.round, job.side, phase].join('-')
  const record = { id, startedAt: new Date().toISOString(), seconds: ctx.config.duration }
  job[load ? 'load' : 'idle'] = record
  const elapsed = job.elapsed
  try {
    if (runner.cancellation || ctx.blocked) throw Error(ctx.blocked ?? runner.cancellation.signal)
    record.environment = environment()
    record.device = device()
    if (load) {
      const plan = job.scenario === 'backgroundSource' ? slices(ctx.config) : [record.seconds]
      record.segments = []
      for (const [i, seconds] of plan.entries()) {
        if (runner.cancellation || ctx.blocked) throw Error(ctx.blocked ?? runner.cancellation.signal)
        checkIdle(ctx, table())
        const r = { id: id + '-' + (i + 1), seconds, scenario: job.scenario }
        record.segments.push(r)
        await segment(ctx, job, r, elapsed)
        if (r.status !== 'ok') {
          Object.assign(record, { status: r.status, reason: '分片 ' + (i + 1) + ' ' + r.reason })
          break
        }
      }
    } else {
      checkIdle(ctx, table())
      await measure(ctx, record, record.seconds, elapsed)
    }
    if (!record.status) {
      record.after = environment()
      assert.deepEqual(record.device, device(), '窗口前后默认输出或音量变化')
      for (const key of ['supply', 'lid']) assert.deepEqual(record.environment[key], record.after[key], '窗口内环境变化 ' + key)
      record.status = 'ok'
    }
  } catch (e) { Object.assign(record, failure(e)) }
  record.finishedNs = elapsed()
  console.log(id, record.status, record.reason ?? '')
}

const perMinute = (count, ms) => count * 60000 / ms
function increment(load, idle) {
  assert(load.domain === idle.domain, '功率域不一致')
  return perMinute(load.joules, load.ms) - perMinute(idle.joules, idle.ms)
}
function rates(job, r) {
  const idle = job.idle
  const values = {}
  if (r.power?.status === 'ok' && idle.power?.status === 'ok') {
    values.energy = optional(() => ok(increment(r.power, idle.power)))
  } else values.energy = missing(r.power?.reason ?? idle.power?.reason ?? '缺功率')
  const base = idle.panel, load = r.panel
  if (!(load instanceof Map && base instanceof Map)) {
    values.cpu = values.wakeups = missing(load?.reason ?? base?.reason ?? '无空载进程计数')
    return values
  }
  const keys = [...base.keys()].filter(key => load.has(key))
  values.backgroundPids = keys.length
  if (!keys.length) {
    values.cpu = values.wakeups = missing('缺少可关联的空载背景进程')
    return values
  }
  for (const metric of ['cpu', 'wakeups']) {
    const read = r.proxy[metric]
    if (read.status !== 'ok') { values[metric] = read; continue }
    const value = p => metric === 'cpu' ? p.cpuUserMs + p.cpuSysMs : p.wakeups
    const sum = map => keys.reduce((n, key) => n + value(map.get(key)), 0)
    const app = metric === 'cpu' ? read.value * r.ms / 100 : read.value
    const loadPerMin = perMinute(app + sum(load), r.ms), idlePerMin = perMinute(sum(base), idle.ms)
    values[metric] = { ...ok(loadPerMin - idlePerMin), loadPerMin, idlePerMin }
  }
  return values
}

function qualify(job, config) {
  delete job.gap
  delete job.reference
  delete job.loadGap
  delete job.pausedCpu
  delete job.memoryExclusions
  delete job.observedPower
  const { idle, load, scenario, side } = job
  const r = load.segments?.[0]
  const nativeBackground = scenario === 'backgroundSource' && side === 'native'
  if (nativeBackground && !config.nativeSoak) job.loadGap = offline
  else if (nativeBackground && !config.outputUIDHash) job.loadGap = offlinePCM
  else if (nativeBackground && (!load.device?.available || !r?.defaultOutput || r.report?.output !== config.outputUIDHash)) {
    job.loadGap = '无法确认原生与 Electron 使用同一非静音默认输出设备'
  } else if (scenario === 'operationLoop') job.loadGap = foreground
  else if (config.memoryOnly) {
    // 150 秒内只有一首 180 秒媒体，不应触发第二次取址、重试或下一首接管。
    if (!config.paritySoak || load.segments?.length !== 1 || !r.hidden || !(r.ms >= 150000) ||
        r.report?.completedTracks !== 0 || r.report?.sourceRequests !== 1 || r.report?.mediaRequests !== 1 ||
        (nativeBackground && r.mediaRequests !== 1)) job.loadGap = '隐藏时长、窗口或单曲请求负载不符'
  } else if (config.quick || config.duration < 900 || load.segments?.length !== 1 || !(r.ms >= 900000)) job.loadGap = short
  if (nativeBackground && config.nativeSoak && config.outputUIDHash && !config.paritySoak) job.reference = soakGap
  else if (nativeBackground && config.nativeSoak && config.outputUIDHash && config.route2) {
    job.reference = '原生端启用了 --sdk-route2 额外负载，与 Electron 不等价，仅作参考对照'
  } else if (nativeBackground && config.nativeSoak && config.outputUIDHash && config.paritySoak) {
    const sources = r?.report?.declaredSources
    const singleKW = Array.isArray(sources) && sources.length === 1 && sources[0] === 'kw'
    if (r?.report?.directNetworkAudio !== true || !singleKW) {
      job.reference = '原生端未启用单平台 kw 与直接网络硬件流播放，与 Electron 负载不等价，仅作参考对照'
    }
  }
  if (scenario === 'pausedHidden') {
    job.reference = pausedGap
    if (load.status === 'ok' && !job.loadGap && r.proxy.cpu.status === 'ok') {
      job.pausedCpu = { percent: r.proxy.cpu.value, belowHalfCorePercent: r.proxy.cpu.value < 0.5 }
    }
  }
  if (load.status !== 'ok' || idle.status !== 'ok') {
    for (const segment of load.segments ?? []) delete segment.rates
    job.gap = [load.reason, idle.reason].filter(Boolean).join('，')
    return
  }
  for (const segment of load.segments) segment.rates = rates(job, segment)
  const powers = load.segments.map(s => s.power)
  if (idle.power?.status === 'ok' && powers.every(p => p?.status === 'ok' && p.domain === idle.power.domain)) {
    const joules = powers.reduce((n, p) => n + p.joules, 0)
    const ms = powers.reduce((n, p) => n + p.ms, 0)
    const idleJPerMin = perMinute(idle.power.joules, idle.power.ms)
    job.observedPower = { domain: idle.power.domain, segments: powers.length, ms, joules, idleJPerMin,
      loadJPerMin: perMinute(joules, ms), deltaJPerMin: perMinute(joules, ms) - idleJPerMin }
  } else job.observedPower = missing(idle.power?.reason ?? powers.find(p => p?.reason)?.reason ?? '采样域不一致')
  if (job.loadGap) job.gap = job.loadGap
  else if (!(idle.ms >= 900000)) job.gap = short
  else if (JSON.stringify(load.device) !== JSON.stringify(idle.device) ||
      load.environment.supply !== idle.environment.supply || load.environment.lid !== idle.environment.lid) {
    job.gap = '空载和负载的电源、开合盖或音频配置不一致'
  }
}
function energyIssue(r) {
  return r.power?.status !== 'ok' ? r.power?.reason ?? '缺少功率数据' : r.power.ms < 900000 ? short : undefined
}
function workloadCounts(job) {
  const seg = job.load?.segments?.[0]
  const start = seg?.counts?.start, end = seg?.counts?.end
  const delta = (key, total) => {
    const lo = start?.[key], hi = end?.[key]
    return [lo, hi, total].every(n => Number.isSafeInteger(n) && n >= 0) && lo <= hi && hi <= total
      ? hi - lo : undefined
  }
  return {
    sourceRequests: delta('sourceRequests', seg?.report?.sourceRequests),
    reportMediaRequests: delta('mediaRequests', seg?.report?.mediaRequests),
    serverMediaRequests: delta('serverMediaRequests', seg?.mediaRequests ?? seg?.requests?.length),
    completedTracks: delta('completedTracks', seg?.report?.completedTracks),
  }
}
const hiddenPoints = ['hidden5', 'hidden60', 'hidden150']
function pair(a, b, metric) {
  const reasons = []
  const values = {}
  const powerDomains = new Set()
  const reference = a.scenario === 'backgroundSource' && (a.reference || b.reference)
  const memory = hiddenPoints.includes(metric) || metric === 'steady'
  if (memory && reference) return missing(reference)
  for (const job of [a, b]) {
    const r = job.load.segments?.[0]
    const reading = memory ? (metric === 'steady' ? r?.footprint : r?.[metric]) : r?.rates?.[metric]
    const invalidMemory = memory && (job.load.status !== 'ok' || !Number.isSafeInteger(reading?.value) ||
      reading.value <= 0 || (hiddenPoints.includes(metric) && !(Math.abs(reading.offsetNs) <= 250e6)))
    const issue = (memory ? job.loadGap : job.gap) || (!reference && job.reference) ||
      (invalidMemory && (reading?.reason || job.load.reason || '无有效内存读数或偏离采样时间')) ||
      (metric === 'energy' && (energyIssue(r) || energyIssue(job.idle))) || reading?.reason
    if (issue || reading?.status !== 'ok') reasons.push(job.side + ' ' + (issue || '无有效增量'))
    else {
      values[job.side] = reading.value
      if (metric === 'energy') powerDomains.add(r.power.domain)
    }
  }
  if (reasons.length) return missing(reasons.join('，'))
  if (a.scenario === 'backgroundSource' && !reference) {
    const e = workloadCounts(a.side === 'electron' ? a : b)
    const n = workloadCounts(a.side === 'native' ? a : b)
    const isCount = v => Number.isSafeInteger(v) && v >= 0
    if (![e.sourceRequests, e.reportMediaRequests, e.completedTracks,
           n.sourceRequests, n.reportMediaRequests, n.completedTracks].every(isCount)) {
      return missing('缺少两端请求数或完成曲数核验字段')
    }
    if (!isCount(n.serverMediaRequests) || Math.abs(n.serverMediaRequests - n.reportMediaRequests) > 1) {
      return missing(`原生媒体请求报告与服务端冲突：report=${n.reportMediaRequests} server=${n.serverMediaRequests}`)
    }
    const diffs = []
    if (Math.abs(e.sourceRequests - n.sourceRequests) > 1) {
      diffs.push(`sourceRequests Electron=${e.sourceRequests} Native=${n.sourceRequests}`)
    }
    if (Math.abs(e.reportMediaRequests - n.reportMediaRequests) > 1) {
      diffs.push(`mediaRequests Electron=${e.reportMediaRequests} Native=${n.reportMediaRequests}`)
    }
    if (n.serverMediaRequests !== undefined && Math.abs(e.reportMediaRequests - n.serverMediaRequests) > 1) {
      diffs.push(`mediaRequests Electron=${e.reportMediaRequests} NativeServer=${n.serverMediaRequests}`)
    }
    if (Math.abs(e.completedTracks - n.completedTracks) > 1) {
      diffs.push(`completedTracks Electron=${e.completedTracks} Native=${n.completedTracks}`)
    }
    const left = a.load.segments[0].report
    const right = b.load.segments[0].report
    if (!/^[a-f0-9]{64}$/.test(left.libraryHash) || left.libraryHash !== right.libraryHash ||
        left.libraryCount !== 50000 || right.libraryCount !== 50000) diffs.push('两端完整曲库快照缺失或不符')
    if (!validParityPlayback(left) || !validParityPlayback(right)) {
      diffs.push('脚本摘要或实际起播队列缺失或不符')
    } else {
      // 停止指令可能落在交接两侧，沿用完成曲数容差，但共同起播的每一首都必须完全相同。
      const common = Math.min(left.trackIDs.length, right.trackIDs.length)
      if (left.trackIDs.slice(0, common).some((id, i) => id !== right.trackIDs[i])) diffs.push('两端起播顺序不符')
    }
    if (diffs.length) {
      return missing('两端负载不等价：' + diffs.join('，'))
    }
  }
  if (powerDomains.size > 1) return missing('两端功率域不一致')
  if (JSON.stringify(a.load.device) !== JSON.stringify(b.load.device) ||
      a.load.environment.supply !== b.load.environment.supply || a.load.environment.lid !== b.load.environment.lid) {
    return missing('两端环境不一致')
  }
  if (metric === 'energy') {
    values.domain = a.load.segments[0].power.domain
    const drift = Math.abs(a.observedPower.idleJPerMin - b.observedPower.idleJPerMin)
    if (values.electron <= drift) return { ...missing('Electron 增量不高于两次空载差，证据不足'), ...values, drift }
  }
  if (values.electron <= 0 || values.native < 0) return { ...missing('增量基线非正或原生增量为负，证据不足'), ...values }
  const percent = 100 * (1 - values.native / values.electron)
  return reference ? { ...missing(reference), ...values, referencePercent: percent } : { ...ok(percent), ...values }
}
function statistics(pairs) {
  const valid = pairs.filter(p => p.status === 'ok').map(p => p.value).sort((a, b) => a - b)
  const n = valid.length
  if (!n) return { ...missing('无有效对'), validPairs: 0 }
  const min = valid[0], max = valid.at(-1)
  const median = (valid[Math.floor((n - 1) / 2)] + valid[Math.floor(n / 2)]) / 2
  const issue = n < 3 ? '有效对不足三对' : min < 0 && max > 0 ? '各轮变化方向相反' : undefined
  return { validPairs: n, median, min, max, ...(issue ? missing(issue) : { status: 'ok' }) }
}
function energyStatistics(pairs) {
  const domains = [...new Set(pairs.map(p => p.domain).filter(Boolean))]
  const byDomain = Object.fromEntries(domains.map(domain =>
    [domain, statistics(pairs.filter(p => p.domain === domain))]))
  if (!domains.length) return { ...statistics([]), byDomain }
  if (domains.length === 1) return { ...byDomain[domains[0]], domain: domains[0], byDomain }
  const status = Object.values(byDomain).some(group => group.status === 'ok')
    ? { status: 'ok' } : missing('没有功率域达到三对同向有效样本')
  return { ...status, byDomain }
}
function compare(jobs, memoryOnly = false) {
  const metrics = ['energy', 'cpu', 'wakeups']
  if (memoryOnly) metrics.push(...hiddenPoints)
  else if (jobs[0]?.scenario === 'backgroundSource') metrics.push('hidden150', 'steady')
  const pairs = []
  for (let i = 0; i < jobs.length; i += 2) {
    const [a, b] = jobs.slice(i, i + 2)
    assert(a.side !== b.side && a.round === b.round && a.scenario === b.scenario)
    const result = { round: a.round, order: [a.side, b.side] }
    for (const metric of metrics) {
      result[metric] = pair(a, b, metric)
      if (hiddenPoints.includes(metric) || metric === 'steady') {
        for (const job of [a, b]) {
          job.memoryExclusions ??= {}
          if (result[metric].status !== 'ok') job.memoryExclusions[metric] = result[metric].reason
          else delete job.memoryExclusions[metric]
        }
      }
    }
    pairs.push(result)
  }
  const reductionPercent = {}
  for (const key of metrics) {
    const summarize = key === 'energy' ? energyStatistics : statistics
    reductionPercent[key] = summarize(pairs.map(p => p[key]))
  }
  return { pairs, reductionPercent }
}

const units = { energy: 'joules', idleEnergy: 'joules', power: 'watts', duration: 'ms', footprint: 'bytes',
  cpu: 'percent', wakeups: 'count', networkBytes: 'bytes', gpu: 'percent' }
function rowsFor(job, config) {
  const { scenario, side, round, outputPath, idle, load } = job
  const r = load.segments?.[0]
  const rows = []
  const soak = scenario === 'backgroundSource' && config.nativeSoak
  const noDevice = soak && side === 'native' && !config.outputUIDHash
  function add(point, metric, result, sample = r, actual = scenario, output = noDevice ? 'none' : 'device') {
    const isIdle = point === 'idle'
    const { status, reason, value } = result
    rows.push({ schemaVersion: 1, scenario: actual, build: side === 'electron' ? 'Electron v0.0.13 Release' : 'native-macos Release',
      commit: side === 'electron' ? electronCommit : config.commit, round, point,
      monotonicNs: sample?.monotonicNs ?? sample?.endNs ?? (isIdle ? idle : load).finishedNs,
      cache: 'warm', audioOutput: actual === 'operationLoop' || actual === 'search20' ? 'none' : output,
      outputPath, processGroup: 'C05-' + outputPath.replaceAll('/', '-'), processes: isIdle ? [] : sample?.processes ?? [],
      metric, unit: units[metric], status, ...(status === 'ok' ? { value } : { reason }) })
  }
  const unavailable = record => record.status !== 'ok' ? { status: record.status, reason: record.reason } : undefined
  const gap = unavailable(load) ?? (job.loadGap ? missing(job.loadGap) : undefined)
  if (config.memoryOnly) {
    for (const point of hiddenPoints) {
      const exclusion = job.memoryExclusions?.[point]
      add(point, 'footprint', gap ?? (exclusion ? missing(exclusion) : r?.[point] ?? missing('缺少隐藏采样')), r?.[point])
    }
    for (const [point, metric] of [['window', 'energy'], ['window', 'duration'], ['idle', 'idleEnergy'], ['idle', 'duration']]) {
      add(point, metric, missing('C04 仅测内存，未采集功率窗口'), point === 'idle' ? idle : r)
    }
    return rows
  }
  for (const [point, sample] of [['idle', idle], ['window', r]]) {
    const issue = point === 'idle' ? unavailable(idle) ??
      (noDevice ? missing(offlinePCM) : config.quick || config.duration < 900 || !(idle.ms >= 900000) ? missing(short) : undefined) : gap
    const powerGap = !config.powermetrics && issue?.status !== 'cancelled' ? missing([noPower, issue?.reason].filter(Boolean).join('，'))
      : issue ?? (energyIssue(sample) ? missing(energyIssue(sample)) : undefined)
    add(point, 'duration', issue ?? ok(powerGap ? sample.ms : sample.power.ms), sample)
    add(point, point === 'idle' ? 'idleEnergy' : 'energy', powerGap ?? ok(sample.power.joules), sample)
    if (point === 'window') add(point, 'power', powerGap ?? ok(sample.power.watts))
  }
  const metrics = ['cpu', 'wakeups', 'networkBytes', 'gpu']
  for (const metric of metrics) add('window', metric, gap ?? r.proxy[metric])
  const memoryGap = point => job.memoryExclusions?.[point] ? missing(job.memoryExclusions[point]) : undefined
  add('steady', 'footprint', gap ?? memoryGap('steady') ?? r.footprint, r?.footprint)
  if (scenario !== 'operationLoop') {
    const headlessNoWindow = soak && side === 'native' && !config.paritySoak
    const hiddenValue = headlessNoWindow
      ? missing('无头模式无窗口隐藏事件，仅作参考')
      : gap ?? memoryGap('hidden150') ?? r.hidden150 ?? missing('未取得隐藏 150 秒的独立采样')
    add('hidden150', 'footprint', hiddenValue, headlessNoWindow ? undefined : r?.hidden150)
  }

  // 保留短测和不同负载的实测代理，禁止把离线 PCM 标成 device 或把 search20 标成完整操作循环。
  if (soak && !config.outputUIDHash) {
    const issue = side === 'electron' ? missing('Electron 未运行离线 PCM') : unavailable(load)
    for (const metric of metrics) add('window', metric, issue ?? r.proxy[metric], r, 'controlledOnline')
    add('steady', 'footprint', issue ?? r.footprint, r?.footprint, 'controlledOnline')
  } else if (!soak && scenario !== 'pausedHidden') {
    const local = scenario === 'backgroundSource'
    const actual = local ? 'localPlayback' : 'search20'
    const count = local ? slices(config).length : 1
    for (let i = 0; i < count; i++) {
      const s = load.segments?.[i]
      const issue = local && side === 'electron' ? missing('Electron 使用在线音源，未运行 C03 本地片段')
        : !s ? missing('前段失败，未启动该段') : unavailable(s)
      const output = local && config.outputUIDHash ? 'device' : 'none'
      for (const metric of metrics) add('window/' + (i + 1), metric, issue ?? s.proxy[metric], s, actual, output)
      add('steady/' + (i + 1), 'footprint', issue ?? s.footprint, s?.footprint, actual, output)
    }
  }
  return rows
}

function archive(ctx, jobs, metadata) {
  const { out, config } = ctx
  const comparisons = {}
  for (const scenario of config.scenarios) {
    const group = jobs.filter(j => j.scenario === scenario)
    for (const job of group) qualify(job, config)
    comparisons[scenario] = compare(group, config.memoryOnly)
    for (const job of group) {
      const dir = join(out, job.outputPath)
      mkdirSync(dir, { recursive: true })
      write(join(dir, 'raw.json'), json(job))
    }

  }
  const rows = jobs.flatMap(job => rowsFor(job, config))
  const samples = join(out, 'samples.jsonl')
  write(samples, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  const counts = Object.fromEntries(['ok', 'failed', 'cancelled', 'unmeasured'].map(k => [k, rows.filter(r => r.status === k).length]))
  write(join(out, 'summary.json'), json({ ...metadata, config, counts, comparisons, jobs, blocked: ctx.blocked,
    processCoverage: config.memoryOnly ? '逐点核对采样前后进程身份，期间短命进程可能漏计。'
      : '仅核对窗口首尾快照和可用的创建时间，期间短命进程可能漏计。nettop 无法识别全部连接关闭。',
    footprintTiming: config.memoryOnly ? '从隐藏就绪起独立记录 5、60 和 150 秒。' : 'steady 及适用的 hidden150 均在稳定计量窗口前独立采样。',
    finishedAt: new Date().toISOString() }))
  console.log(exec(process.execPath, [join(runner.contracts, 'validate_benchmark_jsonl.mjs'), '--paired', samples]))
  return { comparisons, rows }
}

function checkSources() {
  const doc = new URL('C05-energy-comparison.md', import.meta.url)
  const markdown = readFileSync(doc, 'utf8')
  for (const source of [markdown, readFileSync(new URL(import.meta.url), 'utf8')]) {
    assert(!/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u.test(source), '发现 emoji')
    assert(!/[ \t]+$/m.test(source), '发现行末空白')
  }
  const links = [...markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)]
  assert(links.length > 0, '缺少文档链接')
  for (const [, link] of links) {
    const url = new URL(link, doc)
    assert(url.protocol === 'file:' && existsSync(url), '文档链接失效 ' + link)
    if (url.hash) {
      const anchor = decodeURIComponent(url.hash.slice(1))
      assert(readFileSync(url, 'utf8').split('\n').some(line => /^#+ /.test(line) &&
        line.replace(/^#+ /, '').trim().toLowerCase().replaceAll(' ', '-') === anchor), '文档锚点失效 ' + link)
    }
  }
}

async function checkParityProbe(work, parityConfig) {
  const parityScriptFile = writeParityScript(work)
  const parityScriptText = readFileSync(parityScriptFile, 'utf8')
  const sourceList = fixture.b0List(50000)
  const snapshot = parityLibrary(sourceList)
  const file = join(work, '50000.json')
  write(file, JSON.stringify(snapshot))
  const queue = snapshot.list
  const parityProbe = electronProbe({ ...parityConfig, libraryHash: hash(readFileSync(file)) }, queue, file)
  new Script(parityProbe)
  const data = { id: 'default', musicInfos: Array.from({ length: 50000 }, () => ({})) }
  const seed = parityProbe.slice(parityProbe.indexOf("if (phase === 'seed' && source"),
    parityProbe.indexOf("if (name === 'winMain_request_user_api'"))
  const load = () => new Script(seed).runInNewContext({ assert, data, fs: { readFileSync }, createHash,
    phase: 'seed', source: true, name: 'player_list_music_add', send() {} })
  load()
  assert.deepEqual(data.musicInfos.slice(0, 3).map(m => m.id).join(','), 'kw_0,kw_6,kw_12')
  assert.deepEqual(JSON.stringify(data.musicInfos), JSON.stringify(queue))
  assert.deepEqual(new Set(queue.map(r => r.id)), new Set(sourceList.list.map(r => r.id)))
  assert.equal(data.musicInfos.at(-1).name, sourceList.list.at(-1).name)
  writeFileSync(file, JSON.stringify({ ...snapshot, list: queue.slice(0, -1) }))
  assert.throws(load, /快照/)
  // 用与 P0-04 不同的首行标题，验证生成的渲染端探针仍同时核对查询与显示结果。
  const listTools = parityProbe.slice(parityProbe.indexOf('function listTools('), parityProbe.indexOf('function scroll('))
  const renderer = {}
  const ipcRenderer = { invoke: async () => ({ rows: data.musicInfos, total: data.musicInfos.length }) }
  let updated
  const panel = { querySelector: () => ({
    offsetHeight: 1, textContent: queue[0].name,
    async click() {
      await ipcRenderer.invoke('player_list_query', { listId: 'default', type: 'page', offset: 0 })
      updated()
    },
  }) }
  new Script(listTools + '\nlistTools("kw_0")').runInNewContext({
    window: renderer, require: () => ({ ipcRenderer }), document: { querySelector: () => panel },
    MutationObserver: class { constructor(fn) { updated = fn } observe() {} disconnect() {} },
    performance, requestAnimationFrame: fn => fn(), setTimeout: fn => setTimeout(fn, 200), clearTimeout,
  })
  assert.equal((await renderer.measureList(null)).correct, true)
  const readScript = parityProbe.slice(parityProbe.indexOf('  const code =', parityProbe.indexOf('async function loadSource')),
    parityProbe.indexOf('  const wav =', parityProbe.indexOf('async function loadSource')))
  const imported = new Script(readScript + '\nscript').runInNewContext({
    assert, origin: 'https://media.example.invalid/', fs: { readFileSync }, path: { join },
    __dirname: dirname(runner.native),
  })
  assert.equal(imported, parityScriptText)
  let request, sources
  new Script(imported).runInNewContext({
    lx: { on: (_, handler) => { request = handler }, send: (_, info) => { sources = info.sources } },
    setTimeout: (resolve, ms) => { assert.equal(ms, 180); resolve() },
  })
  assert.deepEqual(Object.keys(sources), ['kw'])
  for (const songmid of ['0', '6', '6', '12']) {
    assert.equal(await request({ action: 'musicUrl', info: { musicInfo: { songmid } } }),
      'https://media.example.invalid/media.wav?id=' + songmid)
  }
  return queue.filter(r => r.source === 'kw').map(row => row.id)
}

async function check(work) {
  checkSources()
  const stream = new PassThrough()
  const end = once(linesFrom(stream), 'close', { signal: AbortSignal.timeout(1000) })
  stream.destroy()
  await end
  await assert.rejects(wait(1000, undefined, { exitCode: 1 }), /提前退出/)
  assert.equal(releaseCommit(c04SHA), knownCommit)
  assert.equal(c04SHA.length, 64)
  assert.equal(releaseCommit(c04SHA, 'abcdef0'), 'abcdef0')
  assert.throws(() => releaseCommit(c04SHA, ''), /--commit/)
  assert.throws(() => releaseCommit('0'.repeat(64)), /--commit/)
  assert.equal(releaseCommit('0'.repeat(64), 'abcdef0'), 'abcdef0')
  checkOwner({ uid: 501, mode: 0o755 }, 501)
  for (const mode of [0o720, 0o702]) assert.throws(() => checkOwner({ uid: 501, mode }, 501), /写入/)
  assert.throws(() => checkOwner({ uid: 502, mode: 0o700 }, 501), /当前用户/)
  const target = outputDirectory(join(work, 'private'))
  symlinkSync(target, join(work, 'alias'))
  assert.throws(() => outputDirectory(join(work, 'alias', 'child')), /符号链接/)
  assert(!existsSync(join(target, 'child')))
  assert.equal(failure(electronStop(missing('音频不可用'))).status, 'unmeasured')
  assert.equal(failure(electronStop({ status: 'failed' })).status, 'failed')
  const repo = join(work, 'build')
  mkdirSync(join(repo, 'dist'), { recursive: true })
  mkdirSync(join(repo, 'node_modules/electron'), { recursive: true })
  write(join(repo, 'dist/main.js'), 'sample')
  write(join(repo, 'node_modules/electron/package.json'), json({ version: '43.8.13' }))
  assert.throws(() => electronSnapshot(repo, hash('other')), /构建漂移/)
  const snapshot = electronSnapshot(repo, hash('sample'))
  write(join(repo, 'node_modules/.package-lock.json'), '{}')
  assert.notDeepEqual(snapshot, electronSnapshot(repo, hash('sample')))
  assert.equal(hiddenDelay('pausedHidden', 900), 150)
  assert.equal(hiddenDelay('backgroundSource', 113), 0)
  assert.equal(hiddenDelay('backgroundSource', 900), 150)
  new Script(electronProbe())
  const [parsed] = parseTable('  9 1 9 0:00.02 0:00.01 Sun Dec  6 12:34:56 2026 /My App/LXSourceHost')
  assert.equal(parsed.birth, 'Sun Dec  6 12:34:56 2026')
  assert.equal(parsed.path, '/My App/LXSourceHost')
  const list = [
    { pid: 7, group: 7, path: '/copy/MacOS/LXMusicNative' },
    { pid: 9, group: 9, birth: 'now', path: '/copy/XPCServices/LXSourceHost.xpc/Contents/MacOS/LXSourceHost' },
    { pid: 10, group: 10, path: 'LXSourceHost' },
    { pid: 11, group: 11, path: 'GPU', parent: 9 },
  ]
  const record = { pid: 7, contents: '/copy', peers: [], peerIdentities: [] }
  registerPeer(record, 9, list)
  assert.deepEqual(owned(list, record).map(p => p.pid), [7, 9, 11])
  assert.throws(() => verifyPeer(record, { ...list[1], birth: 'later' }), /拒绝/)
  assert.throws(() => verifyPeer(record, { ...list[1], path: '/other/LXSourceHost' }), /拒绝/)
  assert.throws(() => registerPeer(record, 10, list), /登记/)
  for (const path of ['/other/Electron', '/target/player']) {
    const ctx = { electronPath: '/target/player' }
    assert.throws(() => checkIdle(ctx, [{ path, pid: 20 }]), /空载冲突/)
    assert.match(ctx.blocked, /停止后续启动/)
  }
  const wav = Buffer.alloc(2880044)
  for (const range of ['bytes=0-', 'bytes=2-9', 'bytes=-31']) {
    const log = []
    const response = {
      writeHead(code) { assert.equal(code, 206) },
      end(data) { assert.equal(data.length, range === 'bytes=0-' ? wav.length : range === 'bytes=-31' ? 31 : 8) },
    }
    media({ method: 'GET', url: '/media.wav', headers: { host: 'media.example.invalid', range } }, response, wav, log, true)
    assert.equal(log[0][0], 206)
  }
  for (const [range, expected] of [[undefined, 200], ['bytes=2800044-', 206], ['bytes=2-1', 416], ['bytes=0-2,4-5', 416]]) {
    let code, headers, close
    const response = {
      writeHead(status, values) { code = status; headers = values; return this },
      once(_, callback) { close = callback }, end() {},
    }
    media({ method: 'GET', url: '/media.wav', headers: { host: 'media.example.invalid', range } }, response, wav, [])
    close?.()
    assert.equal(code, expected)
    if (code === 206) assert.equal(headers['Content-Range'], 'bytes 2800044-2880043/2880044')
  }
  const sample = (ms, body) => '*** Sampled system activity (test) (' + ms + 'ms elapsed) ***\n' + body + '\n'
  const processor = '**** Processor usage ****\nCPU Power: 207 mW\nGPU Power: 3 mW\nANE Power: 0 mW\n'
  const gpu = '**** GPU usage ****\nGPU Power: 3 mW'
  const m5 = join(work, 'm5.txt')
  write(m5, sample(1013.46, processor + gpu).repeat(2))
  assert.equal(parsePower(readPower(m5), 2).domains.gpu.watts, 0.003)
  assert.equal(parsePower(sample(1000, processor + gpu.replace('3 mW', '4 mW')), 1).domains.gpu.watts, 0.003)
  assert.equal(parsePower(sample(1000, gpu.replace('3 mW', '4 mW') + '\n' + processor), 1).domains.gpu.watts, 0.003)
  const secondaryOnly = sample(1000, processor.replace('GPU Power: 3 mW\n', '') + gpu)
  const [incomplete] = powerSamples(secondaryOnly)
  assert(!('gpu' in incomplete) && !('combined' in incomplete))
  assert.throws(() => parsePower(secondaryOnly, 1), /缺完整/)
  for (const duplicate of ['GPU Power: 3 mW', gpu + '\nCPU Power: 207 mW',
    gpu + '\n**** Processor usage ****\nGPU Power: 3 mW', gpu + '\nGPU Power: 3 mW']) {
    assert.throws(() => powerSamples(sample(1000, processor + duplicate)), /重复/)
  }
  const text = sample(1000, 'CPU Power: 500 mW\nGPU Power: 0.4 W\nANE Power: 100 mW\nCombined Power (CPU + GPU + ANE): 1000 mW') +
    sample(3000, 'CPU Power: 1.5 W\nGPU Power: 0.4 W\nANE Power: 100 mW\nCombined Power (CPU + GPU + ANE): 2 W')
  const p = parsePower(text, 2)
  assert.equal(p.joules, 7)
  assert.equal(p.watts, 1.75)
  assert.equal(p.domains.cpu.joules, 5)
  assert.equal(p.domains.ane.watts, 0.1)
  assert.equal(p.domains.gpu.watts, 0.4)
  const idlePower = parsePower(sample(2000, 'CPU Power: 300 mW\nGPU Power: 200 mW\nANE Power: 0 mW'), 1)
  assert.equal(increment(p, idlePower), 75)
  assert.equal(increment(idlePower, p), -75)
  const soc = parsePower(sample(1000, 'SoC Power: 1200 mW\nCombined Power: 0.9 W'), 1)
  assert.equal(soc.joules, 1.2)
  assert.throws(() => increment(p, soc), /功率域/)
  assert.throws(() => parsePower(text, 1), /样本数/)
  assert.throws(() => parsePower(sample(1000, 'CPU Power: 1 W\nEnergy Impact: 9'), 1), /缺完整/)
  assert.throws(() => parsePower(sample(0, 'SoC Power: 1 W'), 1), /有效间隔/)
  assert.throws(() => parsePower(sample(1, 'SoC Power: 1 W\nSoC Power: 2 W'), 1), /重复/)
  // 让 900 秒样本跨过 UTC 午夜，日期、星期和时刻均取自实际采样结束时间。
  const wall = Date.UTC(2026, 11, 27, 23, 55)
  const stamp = end => {
    const [weekday, day, month, year, time] = new Date(wall + end).toUTCString().split(' ')
    return [weekday.slice(0, 3), month, day, time, year].join(' ')
  }
  const timedSample = (elapsed, end, watts = 2) => sample(elapsed, 'SoC Power: ' + watts + ' W')
    .replace('test', stamp(end) + ' +0000')
  const first = timedSample(1000, 1000, 1)
  const last = timedSample(1000, 2000, 3)
  assert.equal(wallTime(stamp(1000)), +new Date(2026, 11, 27, 23, 55, 1))
  const window = { id: 'slice', startWallMs: wall + 250, endWallMs: wall + 1250, ms: 1000, seconds: 1 }
  const file = join(work, 'timed.txt')
  write(file, first + last)
  const live = join(work, 'live.txt')
  write(live, first + sample(1000, 'CPU Power: 1 W\nCPU Power: 2 W') + 'GPU Power: 3')
  assert.throws(() => readPower(live, false, true), /重复 cpu/)
  const partial = join(work, 'partial.txt')
  write(partial, first + secondaryOnly + 'CPU Power: 2 W')
  assert.equal(parsePower(readPower(partial, false, true), 1).joules, 1)
  assert.equal(readPower(file, true), wall + 1000)
  const empty = join(work, 'empty.txt')
  write(empty, '')
  assert.throws(() => readPower(empty, true), /时间戳/)
  assert.equal(importPower({ 'powermetrics-file': file })[0].joules, 4)
  const [aligned, gap] = importPower({ 'powermetrics-file': file }, [window, { ...window, endWallMs: wall + 2250, ms: 2000 }])
  assert.equal(aligned.joules, 1.5)
  assert.equal(aligned.ms, 1000)
  assert.equal(gap.status, 'unmeasured')
  assert.match(gap.reason, /覆盖不足/)
  const stamps = seconds => seconds.map(s => timedSample(1000, s * 1000, 1)).join('')
  assert.throws(() => timeline(stamps([1, 4])), /不连续/)
  assert.throws(() => timeline(stamps([1, 3, 5, 7])), /累计偏差/)
  assert.throws(() => timeline(stamps([1, 1, 1, 1])), /累计偏差/)
  assert.throws(() => timeline(stamps([2, 1, 3])), /回退/)
  const boundary = timeline(stamps([1, 3, 3]))
  assert.match(slicePower(boundary, window).reason, /窗口内.*不连续/)
  assert.equal(slicePower(boundary, { startWallMs: wall, endWallMs: wall + 1000, ms: 1000 }).joules, 1)
  // 样本从 1 开始编号。窗前留 10 ms 容纳起点推算误差，丢样时在末尾补足覆盖。
  function longWindow(interval, phase, { drop, duplicate, shift = 0, at = Math.ceil(450000 / interval), pre = 0 }) {
    const startWallMs = wall + phase + 10
    const endWallMs = startWallMs + 900000
    const count = Math.ceil(900010 / interval) + (pre ? 100 : Number(drop !== undefined))
    const samples = []
    for (let n = 1 - pre; n <= count; n++) {
      if (n === drop) continue
      const row = timedSample(interval, phase + n * interval + (n >= at ? shift : 0))
      samples.push(row)
      if (n === duplicate) samples.push(row)
    }
    const series = timeline(samples.join(''))
    assert(series.startWallMs <= startWallMs && series.endWallMs >= endWallMs)
    return slicePower(series, { startWallMs, endWallMs, ms: 900000 })
  }
  function rejectWindow(result) {
    assert.equal(result.status, 'unmeasured')
    assert.match(result.reason, /窗口内.*不连续/)
  }
  rejectWindow(longWindow(1000, 0, { drop: 451 }))
  for (const at of [891, 450]) {
    rejectWindow(longWindow(1010, 990, { drop: at }))
    rejectWindow(longWindow(990, at === 891 ? 100 : 0, { duplicate: at }))
    rejectWindow(longWindow(1010, 990, { at, shift: 1000 }))
  }
  rejectWindow(longWindow(1019, 500, { shift: -160 }))
  // 倒数第二个样本才回拨，末段尚未绕秒，无法锁定起点。
  rejectWindow(longWindow(1019, 230, { at: Math.ceil(900010 / 1019) - 1, shift: -65 }))
  for (const [phase, shift] of [[500, -65], [630, -65], [650, -65], [670, -65], [630, 65]]) {
    const alignedDrift = longWindow(1019, phase, { shift })
    assert.equal(alignedDrift.status, 'ok')
    assert.equal(alignedDrift.ms, 900000)
    assert(Math.abs(alignedDrift.joules - 1800) < 1e-9)
  }
  // 保留窗前历史和窗后 100 个样本，覆盖窗首与窗尾的跳变。
  rejectWindow(longWindow(1010, 0, { pre: 600, drop: 1 }))
  rejectWindow(longWindow(1010, 0, { pre: 600, at: 1, shift: 1000 }))
  rejectWindow(longWindow(990, 90, { pre: 100, duplicate: 909 }))
  assert.equal(longWindow(990, 90, { pre: 100 }).status, 'ok')
  const dir = join(work, 'per-window')
  mkdirSync(dir)
  const noStamp = join(dir, 'slice.txt')
  write(noStamp, sample(1000, 'SoC Power: 1 W').replace('(test) ', ''))
  const [unknown] = importPower({ 'powermetrics-file': noStamp }, [window])
  assert.equal(unknown.status, 'unmeasured')
  assert.match(unknown.reason, /时间戳/)
  assert.equal(importPower({ 'powermetrics-dir': dir })[0].joules, 1)
  assert.equal(importPower({ 'powermetrics-dir': dir }, [window])[0].status, 'unmeasured')
  assert.match(importPower({ 'powermetrics-dir': dir }, [window])[0].reason, /时间戳/)
  const timedWin = join(dir, 'timed-slice.txt')
  write(timedWin, first + last)
  assert.equal(importPower({ 'powermetrics-dir': dir }, [{ ...window, id: 'timed-slice' }])[0].joules, 1.5)
  assert.equal(importPower({ 'powermetrics-dir': dir }, [{ ...window, id: 'timed-slice', startWallMs: undefined }])[0].status, 'unmeasured')
  assert.equal(importPower({ 'powermetrics-dir': dir }, [{ ...window, id: 'timed-slice', endWallMs: undefined }])[0].status, 'unmeasured')
  assert.equal(importPower({ 'powermetrics-dir': dir }, [{ ...window, id: 'timed-slice', endWallMs: wall + 2250, ms: 2000 }])[0].status, 'unmeasured')
  const config = { ...options(), commit: knownCommit, scenarios, duration: 900, pairs: 3, warmup: 30, quick: false,
    nativeSoak: false, effects: false, route2: false, outputUIDHash: undefined, powermetrics: true }
  const parts = slices(config)
  assert(parts.every(s => s + 40 <= 160) && parts.reduce((n, s) => n + s) === 900)
  const { jobs, steps } = schedule('pausedHidden', 3)
  assert.deepEqual(steps.map(s => s.phase), [...Array(3).fill('idle-pre'), ...Array(6).fill('load'), ...Array(3).fill('idle-post')])
  assert.equal(jobs.map(j => j.side[0]).join(''), 'enneen')
  assert.equal(new Set(steps.filter(s => s.phase !== 'load').map(s => s.job.outputPath)).size, 6)
  const group = [{ pid: 7, type: 'main' }, { pid: 9, type: 'LXSourceHost.xpc' }]
  const net = network(',bytes_out,bytes_in,\napp.7,12,11,\nxpc.9,4,7,', group)
  assert.throws(() => network(',bytes_out,bytes_in,\napp.7,12,11,', group), /PID 9/)
  assert.equal(psTime('1:02.25'), 62250)
  const counters = n => new Map([7, 9].map(pid => [pid, { birth: '1', cpuUserMs: n, cpuSysMs: n / 2, wakeups: n }]))
  const a = { processes: group, usage: counters(1), network: net }
  const b = { processes: group, usage: counters(11), network: net.map(p => ({ ...p, rx: p.rx + 5 })) }
  const proxy = proxies(a, b, 1000)
  assert.equal(proxy.cpu.value, 3)
  assert.equal(proxy.wakeups.value, 20)
  assert.equal(proxy.networkBytes.value, 10)
  const snapshotA = { ...a, group: group.map(p => ({ ...p, user: 1, total: 2 })) }
  const snapshotB = { ...b, group: group.map(p => ({ ...p, user: 2, total: 4 })), usage: counters(11) }
  assert.equal(proxies(snapshotA, { ...snapshotB, usage: missing('不可用') }, 1000).cpuSource, 'ps')
  snapshotB.usage.get(7).birth = '2'
  const changed = proxies(snapshotA, snapshotB, 1000)
  assert.notEqual(changed.cpuSource, 'ps')
  for (const metric of ['cpu', 'cpuUserMs', 'cpuSysMs', 'wakeups', 'networkBytes']) {
    assert.equal(changed[metric].status, 'unmeasured')
    assert.match(changed[metric].reason, /创建时间/)
  }
  assert.equal(delta(a.usage, b.usage, [7, 9, 9]).wakeups, 20)
  assert.throws(() => proxies(a, { ...b, processes: group.slice(1) }, 1000), /进程组变化/)
  assert.throws(() => delta(b.usage, a.usage, [7]), /回退/)
  assert.equal(statistics([10, 20, 30, 40].map(ok)).median, 25)
  assert.equal(statistics([-1, 2, 3].map(ok)).status, 'unmeasured')
  assert.equal(statistics([ok(1), ok(2)]).status, 'unmeasured')
  const all = scenarios.flatMap(scenario => schedule(scenario, 3).jobs)
  const synthetic = (watts, ms) => ({ status: 'ok', domain: 'combined', ms, watts, joules: watts * ms / 1000 })
  for (const job of all) {
    const ratio = job.side === 'electron' ? 1 : [0.5, 0.75, 0.25][job.round - 1]
    const info = { status: 'ok', finishedNs: 950e9, endNs: 940e9, environment: { supply: 'AC', lid: 'No' },
      device: { available: true } }
    const r = { ...info, ms: 900000, power: synthetic(1 + 2 * ratio, 900000), processes: group,
      proxy: { ...proxy, cpu: ok(4 * ratio), wakeups: ok(100 * ratio) }, footprint: { ...ok(12345), processes: group } }
    const background = () => new Map([['12/1', { cpuUserMs: 0, cpuSysMs: 0, wakeups: 0 }]])
    job.idle = { ...info, ms: 901000, power: synthetic(1, 901000) }
    Object.defineProperty(job.idle, 'panel', { value: background() })
    Object.defineProperty(r, 'panel', { value: background() })
    job.load = { ...info, segments: [r] }
    if (job.scenario === 'backgroundSource' && job.side === 'electron') {
      job.load = { status: 'failed', reason: '合成无音频 IO', finishedNs: 10 }
    } else if (job.scenario === 'operationLoop') {
      r.power = job.idle.power = missing(noPower)
      if (job.round === 3) job.idle = { status: 'cancelled', reason: 'SIGINT', finishedNs: 10 }
    }
  }
  const { comparisons, rows } = archive({ config, out: work }, all, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(comparisons.pausedHidden.reductionPercent[metric].status, 'unmeasured')
    assert.match(comparisons.pausedHidden.pairs[0][metric].reason, /歌曲身份/)
    assert.equal(comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
  }
  assert(rows.some(row => row.status === 'cancelled') && rows.some(row => row.status === 'failed'))
  assert(rows.every(row => row.status === 'ok' || !('value' in row)))
  const paused = all.filter(j => j.scenario === 'pausedHidden')
  const soak = { ...config, scenarios: ['backgroundSource'], nativeSoak: true, paritySoak: false, outputUIDHash: hash('device') }
  assert.deepEqual(slices(soak), [900])
  assert.deepEqual(soakFlags(soak, 12345), ['--stability-probe', '--headless', '--mode', 'soak',
    '--duration-seconds', '1095', '--checkpoint-seconds', '60', '--source-mode', 'xpc', '--stream-port', '12345'])
  const parityConfig = { ...soak, paritySoak: true, libraryHash: hash('50k') }
  assert.deepEqual(soakFlags(parityConfig, 12345, '/tmp/p.js'), ['--stability-probe', '--mode', 'soak',
    '--duration-seconds', '1095', '--checkpoint-seconds', '60', '--source-mode', 'xpc', '--stream-port', '12345',
    '--script', '/tmp/p.js'])
  const flags = soakFlags({ ...soak, duration: 10, warmup: 2, effects: true, route2: true }, 12345)
  assert.equal(flags[flags.indexOf('--checkpoint-seconds') + 1], '12')
  assert.deepEqual(flags.slice(-2), ['--effects', '--sdk-route2'])
  const continuous = electronProbe(soak)
  new Script(continuous)
  assert(continuous.includes('function observeQueue(') && continuous.includes('i < 8; i++') &&
    continuous.includes('starts: window.lx04.starts'))
  const child = { pid: 7, stdout: new PassThrough(), stdin: new PassThrough() }
  const progress = { kind: 'progress', pid: 7, hostPID: 9, mode: 'soak', sourceMode: 'xpc', window: false,
    transport: 'OnlineStreamPlayer', status: 'ok', output: 'uid:device', defaultOutput: true, position: 0.1,
    searches: 0, effectsEnabled: false, route2Enabled: false, stallCount: 0, failedEvents: 0, duplicateStarts: 0,
    invalidEvents: 0, monotonicSec: 0.1, streamFrames: 800, renderedFrames: 800, sourceRequests: 1, driverStarts: 1,
    naturalHandoffs: 0, trackIndex: 0, completedTracks: 0 }
  const send = row => child.stdout.write(JSON.stringify(row) + '\n')
  const probeRun = { peers: [9], seconds: 900 }
  const running = measureSoak(soak, probeRun, child, async () => {
    assert.equal(probeRun.ready.output, soak.outputUIDHash)
    assert.equal(probeRun.soak, true)
    assert.equal(probeRun.hidden, false)
    assert.equal((probeRun.hidden || probeRun.soak) && hiddenDelay('backgroundSource', probeRun.seconds), 150)
    for (let i = 1; i <= 18; i++) {
      const tracks = Math.floor(i / 3)
      send({ ...progress, kind: 'checkpoint', checkpointIndex: i, scheduledSec: i * 60, monotonicSec: i * 60,
        renderedFrames: i * 480000, streamFrames: i * 480000, naturalHandoffs: tracks, trackIndex: tracks,
        completedTracks: tracks, sourceRequests: tracks + 1, driverStarts: tracks + 1 })
    }
  })
  child.stdin.once('data', bytes => {
    assert.deepEqual(bytes, Buffer.from([1]))
    send({ ...progress, kind: 'final', monotonicSec: 1081, energyStopped: true, activeTasks: 0, retainedMedia: 0,
      pcmPeak: 300, renderedFrames: 8648000, streamFrames: 8648000, naturalHandoffs: 6, completedTracks: 6,
      trackIndex: 6, sourceRequests: 7, driverStarts: 7 })
    child.stdout.end()
  })
  send(progress)
  await running
  assert.equal(probeRun.checkpoints, 18)
  assert.equal(probeRun.report.completedTracks, 6)
  assert.equal(probeRun.report.output, soak.outputUIDHash)
  const parityChild = { pid: 8, stdout: new PassThrough(), stdin: new PassThrough() }
  const parityProgress = { ...progress, pid: 8, window: true, hidden: true, scriptHash: parityHash, trackIDs: ['kw_0'],
    declaredSources: ['kw'], directNetworkAudio: true, mediaRequests: 1, libraryHash: parityConfig.libraryHash, libraryCount: 50000 }
  const parityRun = { peers: [9], seconds: 900 }
  let countSamples = 0
  const parityRunning = measureSoak(parityConfig, parityRun, parityChild, async ({ readCounts }) => {
    for (const expected of [1, 6]) assert.equal((await readCounts()).sourceRequests, expected)
    assert.equal(parityRun.soak, true)
    assert.equal(parityRun.hidden, true)
    assert.equal((parityRun.hidden || parityRun.soak) && hiddenDelay('backgroundSource', parityRun.seconds), 150)
  })
  parityChild.stdin.on('data', bytes => {
    if (bytes[0] === 2) {
      parityChild.stdout.write(JSON.stringify({ pid: 8, kind: 'counts', sourceRequests: ++countSamples === 1 ? 1 : 6 }) + '\n')
      return
    }
    assert.deepEqual(bytes, Buffer.from([1]))
    assert.equal(countSamples, 2)
    parityChild.stdout.write(JSON.stringify({ ...parityProgress, kind: 'final', monotonicSec: 1081,
      energyStopped: true, activeTasks: 0, retainedMedia: 0, pcmPeak: 300, renderedFrames: 8648000,
      streamFrames: 8648000, naturalHandoffs: 6, completedTracks: 6, trackIndex: 6, sourceRequests: 7,
      mediaRequests: 7, driverStarts: 7, trackIDs: ['kw_0', 'kw_6', 'kw_12', 'kw_18', 'kw_24', 'kw_30', 'kw_36'] }) + '\n')
    parityChild.stdout.end()
  })
  parityChild.stdout.write(JSON.stringify(parityProgress) + '\n')
  await parityRunning
  const expectedIDs = await checkParityProbe(work, parityConfig)
  const shortStream = new PassThrough()
  shortStream.end(JSON.stringify({ ...progress, streamFrames: 1439999, renderedFrames: 1439999, trackIndex: 1,
    completedTracks: 1, naturalHandoffs: 1, driverStarts: 2, sourceRequests: 2 }) + '\n')
  await assert.rejects(measureSoak(soak, { peers: [9] }, { ...child, stdout: shortStream }, async () => {}),
    /累计消费帧数/)
  const paired = schedule('backgroundSource', 3).jobs.map((job, index) => {
    const { idle, load } = paused[index]
    const original = load.segments[0]
    const report = job.side === 'native'
      ? { output: soak.outputUIDHash, declaredSources: ['kw'], directNetworkAudio: true,
          sourceRequests: 7, mediaRequests: 7, completedTracks: 6 }
      : { sourceRequests: 7, mediaRequests: 7, completedTracks: 6 }
    report.scriptHash = parityHash
    report.libraryHash = hash('50k')
    report.libraryCount = 50000
    report.trackIDs = expectedIDs.slice(0, 7)
    const segment = { ...original, panel: original.panel, defaultOutput: true, report,
      ...(job.side === 'native' ? { mediaRequests: 7 } : {}) }
    const sample = (n, m, c) => ({ sourceRequests: n, mediaRequests: m, completedTracks: c,
      ...(job.side === 'native' ? { serverMediaRequests: m } : {}) })
    segment.counts = { start: sample(1, 1, 1), end: sample(7, 7, 6) }
    const value = job.side === 'electron' ? 200 : [100, 150, 50][job.round - 1]
    segment.hidden150 = { ...ok(value), processes: group, offsetNs: 0 }
    return { ...job, idle, load: { ...load, segments: [segment] } }
  })
  const reference = archive({ config: soak, out: join(work, 'soak') }, paired, { synthetic: true })
  assert.match(paired[1].reference, /handoff.*180\/120 ms.*窗口.*valid\.js.*0 ms.*无头/)
  assert.equal(paired[1].observedPower.deltaJPerMin, 60)
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    const { reductionPercent, pairs } = reference.comparisons.backgroundSource
    assert.equal(reductionPercent[metric].validPairs, 0)
    assert.equal(reductionPercent[metric].status, 'unmeasured')
    assert.deepEqual(pairs.map(p => p[metric].referencePercent), [50, 25, 75])
    assert(pairs.every(p => p[metric].status === 'unmeasured' && p[metric].reason === soakGap && !('value' in p[metric])))
  }
  const formalParity = archive({ config: parityConfig, out: join(work, 'parity-soak') }, paired, { synthetic: true })
  assert.equal(paired[1].reference, undefined)
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(formalParity.comparisons.backgroundSource.reductionPercent[metric].validPairs, 3)
    assert.equal(formalParity.comparisons.backgroundSource.reductionPercent[metric].status, 'ok')
  }
  // 注入请求数（7 vs 10）、完成曲数（6 vs 8）和多平台/非直连网络流反例，必须全部排除正式配对。
  const clonePaired = mutate => paired.map(job => {
    const copy = structuredClone(job)
    Object.defineProperty(copy.load.segments[0], 'panel', { value: job.load.segments[0].panel })
    if (job.idle?.panel) Object.defineProperty(copy.idle, 'panel', { value: job.idle.panel })
    mutate(copy)
    return copy
  })
  const savings = formalParity.comparisons.backgroundSource.reductionPercent.hidden150
  assert.deepEqual([savings.validPairs, savings.min, savings.median, savings.max], [3, 25, 50, 75])
  const memoryConfig = { ...parityConfig, memoryOnly: true, powermetrics: false, duration: 0, warmup: 0 }
  const memoryJobs = clonePaired(job => {
    job.idle = { ...missing('仅测内存'), finishedNs: 0 }
    const r = job.load.segments[0]
    r.ms = 150010
    r.hidden = true
    delete r.power
    delete r.footprint
    delete r.proxy
    for (const time of [5, 60, 150]) r['hidden' + time] = { ...r.hidden150, monotonicNs: time * 1e9 }
    Object.assign(r.report, { trackIDs: ['kw_0'], completedTracks: 0, sourceRequests: 1, mediaRequests: 1 })
    if (job.side === 'native') r.mediaRequests = 1
    for (const edge of Object.values(r.counts)) {
      Object.assign(edge, { sourceRequests: 1, mediaRequests: 1, completedTracks: 0 })
      if (job.side === 'native') edge.serverMediaRequests = 1
    }
  })
  const only = archive({ config: memoryConfig, out: join(work, 'memory-only') }, memoryJobs, { synthetic: true })
  assert.equal(only.comparisons.backgroundSource.reductionPercent.hidden150.median, 50)
  assert.equal(only.comparisons.backgroundSource.reductionPercent.energy.validPairs, 0)
  assert.equal(only.rows.filter(r => r.status === 'ok').length, 18)
  assert(only.rows.every(r => r.status === 'unmeasured' || (r.metric === 'footprint' && /^hidden(5|60|150)$/.test(r.point))))
  const segmentForMemory = memoryJobs[0].load.segments[0]
  segmentForMemory.hidden150.offsetNs = 251e6
  assert.equal(compare(memoryJobs).reductionPercent.hidden150.validPairs, 2)
  segmentForMemory.hidden150.offsetNs = 0
  segmentForMemory.report.mediaRequests = 2
  qualify(memoryJobs[0], memoryConfig)
  assert.equal(compare(memoryJobs).reductionPercent.hidden150.validPairs, 2)
  const withoutIdle = clonePaired(job => { job.gap = '空载未测' })
  assert.equal(compare(withoutIdle).reductionPercent.hidden150.validPairs, 3)
  for (const change of [
    s => { delete s.counts.start }, s => { s.counts.end.sourceRequests = 0 },
    s => { s.counts.start.sourceRequests += 3 }, s => { s.counts.start.mediaRequests += 3 },
    s => { s.counts.start.serverMediaRequests += 3 }, s => { s.counts.start.completedTracks += 3 },
    s => { s.report.libraryHash = hash('other') }, s => { s.report.libraryCount = 49999 },
  ]) {
    const jobs = clonePaired(job => { if (job.side === 'native') change(job.load.segments[0]) })
    for (const metric of ['energy', 'hidden150']) assert.equal(compare(jobs).reductionPercent[metric].validPairs, 0)
  }
  const late = clonePaired(job => { if (job.round === 2) job.load.segments[0].hidden150.offsetNs = 3e8 })
  assert.equal(compare(late).reductionPercent.hidden150.validPairs, 2)
  assert.equal(compare(late).reductionPercent.energy.validPairs, 3)
  for (const defect of ['different-script', 'different-order', 'missing-ids']) {
    const jobs = clonePaired(job => {
      if (job.side !== 'native') return
      const report = job.load.segments[0].report
      if (defect === 'different-script') report.scriptHash = scriptHash
      if (defect === 'different-order') report.trackIDs[1] = 'kw_1'
      if (defect === 'missing-ids') delete report.trackIDs
    })
    const comparison = compare(jobs)
    for (const metric of ['energy', 'cpu', 'wakeups']) {
      assert.equal(comparison.reductionPercent[metric].validPairs, 0, defect)
    }
  }
  const mismatchReq = clonePaired(job => {
    if (job.side === 'native') {
      Object.assign(job.load.segments[0].counts.end, { sourceRequests: 10, mediaRequests: 10, serverMediaRequests: 10 })
      job.load.segments[0].report.sourceRequests = 10
      job.load.segments[0].report.mediaRequests = 10
      job.load.segments[0].mediaRequests = 10
    }
  })
  const reqArchive = archive({ config: parityConfig, out: join(work, 'mismatch-req') }, mismatchReq, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(reqArchive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(reqArchive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
    assert(reqArchive.comparisons.backgroundSource.pairs.every(p => /sourceRequests Electron=6 Native=9/.test(p[metric].reason)))
  }
  const mismatchTracks = clonePaired(job => {
    if (job.side === 'native') {
      job.load.segments[0].report.completedTracks = 8
      job.load.segments[0].counts.end.completedTracks = 8
    }
  })
  const trackArchive = archive({ config: parityConfig, out: join(work, 'mismatch-tracks') }, mismatchTracks, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(trackArchive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(trackArchive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
    assert(trackArchive.comparisons.backgroundSource.pairs.every(p => /completedTracks Electron=5 Native=7/.test(p[metric].reason)))
  }
  const multiSource = clonePaired(job => {
    if (job.side === 'native') job.load.segments[0].report.declaredSources = ['kw', 'kg']
  })
  const multiArchive = archive({ config: parityConfig, out: join(work, 'multi-source') }, multiSource, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(multiArchive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(multiArchive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
  }
  const nonDirect = clonePaired(job => {
    if (job.side === 'native') job.load.segments[0].report.directNetworkAudio = false
  })
  const nonDirectArchive = archive({ config: parityConfig, out: join(work, 'non-direct') }, nonDirect, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(nonDirectArchive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(nonDirectArchive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
  }
  // R5 反例：原生报告与服务端媒体请求计数冲突，或报告缺少 mediaRequests，必须全部排除正式配对。
  const conflict1 = clonePaired(job => {
    if (job.side === 'electron') job.load.segments[0].report.mediaRequests = 10
    if (job.side === 'native') {
      job.load.segments[0].counts.end.serverMediaRequests = 10
      job.load.segments[0].report.mediaRequests = 7
      job.load.segments[0].mediaRequests = 10
    }
  })
  const conflict1Archive = archive({ config: parityConfig, out: join(work, 'conflict-1') }, conflict1, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(conflict1Archive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(conflict1Archive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
  }
  const conflict2 = clonePaired(job => {
    if (job.side === 'electron') job.load.segments[0].report.mediaRequests = 7
    if (job.side === 'native') {
      job.load.segments[0].counts.end.mediaRequests = 9
      job.load.segments[0].counts.end.serverMediaRequests = 8
      job.load.segments[0].report.mediaRequests = 9
      job.load.segments[0].mediaRequests = 8
    }
  })
  const conflict2Archive = archive({ config: parityConfig, out: join(work, 'conflict-2') }, conflict2, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(conflict2Archive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(conflict2Archive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
  }
  const missingMedia = clonePaired(job => {
    if (job.side === 'native') {
      delete job.load.segments[0].report.mediaRequests
      job.load.segments[0].mediaRequests = 7
    }
  })
  const missingMediaArchive = archive({ config: parityConfig, out: join(work, 'missing-media') }, missingMedia, { synthetic: true })
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(missingMediaArchive.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(missingMediaArchive.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
  }
  const route2Ref = archive({ config: { ...parityConfig, route2: true }, out: join(work, 'route2-soak') }, paired, { synthetic: true })
  assert.match(paired[1].reference, /sdk-route2/)
  for (const metric of ['energy', 'cpu', 'wakeups']) {
    assert.equal(route2Ref.comparisons.backgroundSource.reductionPercent[metric].validPairs, 0)
    assert.equal(route2Ref.comparisons.backgroundSource.reductionPercent[metric].status, 'unmeasured')
  }
  // 恢复无额外负载配置，避免污染后续断言。
  archive({ config: parityConfig, out: join(work, 'parity-soak-restore') }, paired, { synthetic: true })
  assert.equal(paired[1].reference, undefined)
  const headlessRows = rowsFor(paired[1], soak)
  assert.equal(headlessRows.find(row => row.point === 'hidden150' && row.metric === 'footprint').status, 'unmeasured')
  // 以模拟单调时钟执行真实 measure()，验证隐藏/无头两条路径的采样顺序、窗口及归档字段。
  async function checkMeasureTimeline({ hidden, lateMs = 0, edgeMs = 0, memoryOnly = false }) {
    let clockNs = 0
    const events = []
    const elapsed = () => clockNs
    const fakeChild = { exitCode: null, signalCode: null, pid: 7 }
    const ops = {
      readCounts: async () => ({ sourceRequests: Math.floor(clockNs / 180e9) + 1, mediaRequests: 1, completedTracks: 0 }),
      wait: async ms => { events.push(['wait', ms]); clockNs += Math.round(ms * 1e6) },
      memory: async (_ctx, _r, nowFn, point) => {
        if (lateMs && (point === 'hidden150' || point === 'headless150')) clockNs += lateMs * 1e6
        const at = nowFn()
        events.push(['memory', point, at / 1e9])
        return { ...ok(90 * 1024 * 1024), point, monotonicNs: at }
      },
      snapshot: (_ctx, _r, nowFn) => {
        const at = nowFn()
        events.push(['snapshot', at / 1e9])
        clockNs += edgeMs * 1e6
        return { group: [], processes: [{ pid: 7, type: 'main' }], wallMs: Math.round(at / 1e6),
          systemGpuPercent: missing('stub'), network: [], usage: new Map(), at }
      },
    }
    const rec = { id: 'synth', status: 'ok' }
    const run = { scenario: 'backgroundSource', seconds: 900, soak: true, hidden, defaultOutput: true }
    const settings = memoryOnly ? memoryConfig : { warmup: 30, powermetrics: false, duration: 900 }
    await measure({ config: settings }, rec, settings.duration, elapsed, fakeChild, run, null, ops)
    return { rec, events }
  }
  const timelineOnly = await checkMeasureTimeline({ hidden: true, memoryOnly: true })
  assert.deepEqual(timelineOnly.events, [
    ['wait', 5000], ['memory', 'hidden5', 5],
    ['wait', 55000], ['memory', 'hidden60', 60],
    ['wait', 90000], ['memory', 'hidden150', 150],
  ])
  assert.equal(timelineOnly.rec.counts.end.sourceRequests, 1)
  await assert.rejects(checkMeasureTimeline({ hidden: false, memoryOnly: true }), /窗口/)
  const winTimeline = await checkMeasureTimeline({ hidden: true })
  assert.deepEqual(winTimeline.events, [
    ['wait', 150000], ['memory', 'hidden150', 150],
    ['wait', 30000], ['memory', 'steady', 180],
    ['snapshot', 180], ['wait', 900000], ['snapshot', 1080],
  ])
  assert.equal(winTimeline.rec.ms, 900000)
  const { counts } = winTimeline.rec
  assert.deepEqual([counts.start.sourceRequests, counts.end.sourceRequests], [2, 7])
  await assert.rejects(checkMeasureTimeline({ hidden: true, edgeMs: 501 }), /稳定窗口边界/)
  assert.equal(winTimeline.rec.hidden150.status, 'ok')
  assert.equal(winTimeline.rec.headless150, undefined)
  const winJob = { ...paired[1], load: { ...paired[1].load, segments: [{ ...paired[1].load.segments[0], hidden150: winTimeline.rec.hidden150, footprint: winTimeline.rec.footprint }] } }
  assert.equal(rowsFor(winJob, parityConfig).find(row => row.point === 'hidden150' && row.metric === 'footprint').status, 'ok')
  const hlTimeline = await checkMeasureTimeline({ hidden: false })
  assert.deepEqual(hlTimeline.events, [
    ['wait', 150000], ['memory', 'headless150', 150],
    ['wait', 30000], ['memory', 'steady', 180],
    ['snapshot', 180], ['wait', 900000], ['snapshot', 1080],
  ])
  assert.equal(hlTimeline.rec.ms, 900000)
  assert.equal(hlTimeline.rec.hidden150, undefined)
  assert.equal(hlTimeline.rec.headless150.status, 'ok')
  const hlJob = { ...paired[1], load: { ...paired[1].load, segments: [{ ...paired[1].load.segments[0], hidden150: hlTimeline.rec.hidden150, headless150: hlTimeline.rec.headless150, footprint: hlTimeline.rec.footprint }] } }
  assert.equal(rowsFor(hlJob, soak).find(row => row.point === 'hidden150' && row.metric === 'footprint').status, 'unmeasured')
  const lateTimeline = await checkMeasureTimeline({ hidden: true, lateMs: 300 })
  assert.equal(lateTimeline.rec.hidden150.status, 'unmeasured')
  const prevArgs = { ...args }
  Object.assign(args, { scenario: 'backgroundSource', 'native-soak': true, 'duration-sec': '86300', 'warmup-sec': '30' })
  assert.throws(() => options(), /86400/)
  for (const key of Object.keys(args)) delete args[key]
  Object.assign(args, prevArgs)
  assert(reference.rows.every(row => row.scenario === 'backgroundSource' && row.audioOutput === 'device'))
  assert.equal(reference.rows.filter(row => row.point === 'steady' && row.metric === 'footprint' && row.status === 'ok').length, 0)
  const native = paired[1]
  const segment = native.load.segments[0]
  segment.defaultOutput = false
  qualify(native, soak)
  assert.match(pair(paired[0], native, 'energy').reason, /默认输出/)
  segment.defaultOutput = true
  segment.ms = 899999
  qualify(native, soak)
  assert.equal(native.loadGap, short)
  segment.ms = 900000
  const pcm = archive({ config: { ...soak, outputUIDHash: undefined }, out: join(work, 'pcm') }, paired, { synthetic: true })
  assert.equal(native.loadGap, offlinePCM)
  assert.equal(native.reference, undefined)
  assert.equal(pcm.comparisons.backgroundSource.reductionPercent.energy.validPairs, 0)
  assert(pcm.rows.filter(row => row.build === 'native-macos Release').every(row =>
    row.audioOutput === 'none' && (row.scenario === 'controlledOnline' || row.status !== 'ok')))
  const failedIdle = { ...paused[1], idle: { status: 'failed', reason: '空载失败', finishedNs: 1 },
    load: { ...paused[1].load, segments: [{ ...paused[1].load.segments[0], proxy: { ...proxy, cpu: ok(0.4) } }] } }
  qualify(failedIdle, config)
  assert.deepEqual(failedIdle.pausedCpu, { percent: 0.4, belowHalfCorePercent: true })
  assert.equal(rowsFor(failedIdle, config).find(row => row.metric === 'cpu').value, 0.4)
  assert.equal(failedIdle.observedPower, undefined)
  assert.equal(failedIdle.load.segments[0].rates, undefined)
  // 仅在合成统计用例中假设暂停前歌曲身份已对齐。
  for (const job of paused) delete job.reference
  const reductions = compare(paused).reductionPercent
  for (const stats of [reductions.energy.byDomain.combined, reductions.cpu, reductions.wakeups]) {
    assert.deepEqual(stats, { validPairs: 3, median: 50, min: 25, max: 75, status: 'ok' })
  }
  const mixed = structuredClone(paused)
  for (const job of mixed) {
    const domain = job.round === 2 ? 'combined' : 'soc'
    job.idle.power.domain = job.load.segments[0].power.domain = job.observedPower.domain = domain
  }
  const energy = compare(mixed).reductionPercent.energy
  assert.equal(energy.status, 'unmeasured')
  assert.equal(energy.byDomain.soc.validPairs, 2)
  assert.equal(energy.byDomain.soc.median, 62.5)
  assert.equal(energy.byDomain.combined.validPairs, 1)
  assert.equal(energy.byDomain.combined.median, 25)
  assert.equal(energy.median, undefined)
  paused[0].observedPower.idleJPerMin += 150
  assert.match(pair(paused[0], paused[1], 'energy').reason, /空载差/)
  paused[0].idle.power = missing(noPower)
  assert.equal(pair(paused[0], paused[1], 'energy').status, 'unmeasured')
  paused[0].load.segments[0].rates.cpu.value = 0
  assert.equal(pair(paused[0], paused[1], 'cpu').status, 'unmeasured')
  const quick = { ...config, quick: true, powermetrics: false, duration: 10, warmup: 2 }
  for (const job of all) {
    if (job.idle.status === 'ok') job.idle.ms = 10000
    if (job.load.status === 'ok') job.load.segments[0].ms = 10000
  }
  const out = join(work, 'quick')
  const smoke = archive({ config: quick, out }, all, { synthetic: true })
  assert(smoke.rows.filter(r => ['energy', 'idleEnergy', 'power', 'duration'].includes(r.metric)).every(r => r.status !== 'ok'))
  assert(smoke.rows.filter(r => ['energy', 'idleEnergy', 'power'].includes(r.metric)).every(r => ['unmeasured', 'cancelled'].includes(r.status)))
  assert(!smoke.comparisons.pausedHidden.reductionPercent.cpu.validPairs)
  console.log('C05 离线自检通过，合成读数只用于验证，JSONL 契约 0 错误')
}

async function main() {
  assert(process.platform === 'darwin' || args.check, '实测需要 macOS')
  assert(!args.check || (!args.out && !args.quick), '离线自检不能同时实测或指定输出目录')
  runner = await import('../../Scripts/runner.mjs')
  process.on('SIGHUP', () => process.emit('SIGTERM'))
  ;({ footprint } = await import('../../Scripts/footprint.mjs'))
  ;({ safePath, commit: electronCommit, scriptHash } = await import('./electron_to_jsonl.mjs'))
  ;({ isolated } = await import('./run_electron_baseline.mjs'))
  ;({ default: fixture } = await import('../../../tests/library-perf-fixture.cjs'))
  const config = options()
  const root = realpathSync(tmpdir())
  assert(!root.toLowerCase().includes('lx-music-desktop'), '请将 TMPDIR 指向独立系统临时目录')
  const ctx = { config, work: mkdtempSync(join(root, 'lx-c05-')) }
  try {
    if (args.check) {
      await check(ctx.work)
      if (config.powermetrics) {
        const windows = args.windows ? measuredWindows(JSON.parse(readFileSync(args.windows, 'utf8')).jobs) : undefined
        const results = importPower(args, windows)
        console.log(json(results))
        if (results.some(r => r.status !== 'ok')) process.exitCode = 1
      }
      return
    }
    if (config.powermetrics === 'file') {
      const stamp = optional(() => readPower(args['powermetrics-file'], true))
      ctx.headerError = stamp.reason
      if (ctx.headerError) console.error('功率未测，继续代理测量', ctx.headerError)
    }
    const main = dirname(runner.git('rev-parse', '--path-format=absolute', '--git-common-dir'))
    const relative = 'native-macos/.derived-data/Build/Products/Release/LXMusic.app'
    const source = args.app ?? [resolve(runner.native, '..', relative), join(main, relative)].find(existsSync)
    assert(source, '找不到 Release LXMusic.app，请用 --app 指定已打包路径')
    const build = stage(ctx, source)
    config.commit = releaseCommit(build.executableSHA256, args.commit)
    ctx.out = outputDirectory(args.out ?? mkdtempSync(join(root, 'lx-c05-results-')))
    console.log('output=' + ctx.out)
    table()
    ctx.eRoot = mkdtempSync('/private/tmp/lx04.')
    const electronBuild = optional(() => prepareElectron(ctx, resolve(args['electron-root'] ?? main)))
    ctx.eError = electronBuild.reason
    if (!config.memoryOnly) {
      ctx.counter = join(ctx.work, 'counters')
      ctx.counterError = optional(() => exec('/usr/bin/clang', ['-x', 'c', '-', '-o', ctx.counter], { input: counters })).reason
    }
    if (config.scenarios.some(s => s !== 'backgroundSource')) {
      ctx.ui = join(ctx.work, 'controls')
      const compiled = optional(() => exec('/usr/bin/swiftc', ['-module-cache-path', join(ctx.work, 'modules'), '-', '-o', ctx.ui],
        { input: controls, timeout: 90000 }))
      ctx.uiError = compiled.reason
      if (!ctx.uiError) {
        const trust = await runner.run([ctx.ui], { capture: true, timeout: 10000 })
        if (trust.code) ctx.uiError = trust.stderr.trim() || '辅助功能不可用'
      }
    }
    const metadata = { startedAt: new Date().toISOString(), build, electronBuild,
      collectorCommit: runner.commit, node: process.version, kernel: release(), arch: arch(),
      cpu: cpus()[0]?.model, macOS: exec('/usr/bin/sw_vers', ['-productVersion']),
      clock: '各端首个空载或负载前 hrtime.bigint 归零。只按本进程接收时间计时，不跨进程减时钟。',
      counterError: ctx.counterError, uiError: ctx.uiError, order: [] }
    const jobs = []
    for (const scenario of config.scenarios) {
      const plan = schedule(scenario, config.pairs)
      jobs.push(...plan.jobs)
      for (const { job, phase } of plan.steps) {
        const zero = now()
        job.elapsed ??= () => Number(now() - zero)
        if (config.memoryOnly && phase !== 'load') {
          job.idle = { ...missing('C04 不采空载'), finishedNs: job.elapsed() }
          continue
        }
        metadata.order.push([scenario, job.round, job.side, phase])
        await step(ctx, job, phase)
      }
    }
    verifyElectron(ctx)
    if (ctx.drift) {
      metadata.buildDrift = ctx.drift
      for (const job of jobs) if (job.side === 'electron') {
        if (job.load.status === 'ok') Object.assign(job.load, missing(ctx.drift))
        for (const segment of job.load.segments ?? []) {
          if (segment.status === 'ok') Object.assign(segment, missing(ctx.drift))
        }
      }
    }
    const windows = config.memoryOnly ? [] : measuredWindows(jobs)
    if (config.powermetrics && windows.length && !runner.cancellation) {
      if (config.powermetrics === 'file' && !ctx.headerError) await delay(2200)
      const results = ctx.headerError ? windows.map(() => missing(ctx.headerError)) : importPower(args, windows, true)
      windows.forEach((record, i) => { record.power = results[i] })
    }
    const result = archive(ctx, jobs, metadata)
    const incomplete = config.memoryOnly
      ? result.comparisons.backgroundSource.reductionPercent.hidden150.validPairs !== config.pairs
      : jobs.some(j => j.idle.status !== 'ok')
    if (ctx.blocked || incomplete ||
        jobs.some(j => j.load.status === 'failed' || j.load.segments?.some(s => s.status === 'failed')) ||
        !jobs.some(j => j.load.status === 'ok') ||
        jobs.some(j => j.side === 'native' && j.scenario === 'backgroundSource' && j.load.status !== 'ok') ||
        ctx.drift || (config.powermetrics && windows.some(r => r.power.status !== 'ok'))) {
      process.exitCode = 1
    }
  } finally {
    try { if (ctx.eRoot) rmSync(ctx.eRoot, { recursive: true, force: true }) }
    finally { rmSync(ctx.work, { recursive: true, force: true }) }
  }
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  if (runner?.cancellation) process.exitCode = runner.cancellation.code
}
