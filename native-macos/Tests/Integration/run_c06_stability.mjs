#!/usr/bin/env node
import assert from 'node:assert/strict'
import { preparePlaylist } from '../../Scripts/playlist_fixture.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, constants, copyFileSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

if (process.getuid?.() === 0 || process.geteuid?.() === 0) {
  console.error('禁止以 root 运行 C06，包括自检。')
  process.exit(1)
}

const native = resolve(import.meta.dirname, '../..')
const exec = (cmd, args, options = {}) => execFileSync(cmd, args, {
  encoding: 'utf8', stdio: 'pipe', timeout: 30000, killSignal: 'SIGKILL', ...options,
}).trim()
const missing = reason => ({ status: 'unmeasured', reason })
const MiB = 1024 ** 2

function parse(args) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    mode: { type: 'string' }, 'duration-seconds': { type: 'string' }, 'checkpoint-seconds': { type: 'string' },
    effects: { type: 'boolean' }, 'sdk-route2': { type: 'boolean' }, quick: { type: 'boolean' },
    'output-uid': { type: 'string' }, headless: { type: 'boolean' },
    out: { type: 'string' }, app: { type: 'string' }, check: { type: 'boolean' },
  } })
  assert.equal(tokens.length, Object.keys(values).length, '重复参数')
  if (values.check) {
    assert.equal(tokens.length, 1, '--check 不能与运行参数合用')
    return { check: true }
  }
  const { mode, app, out, quick = false, effects = false } = values
  assert(['soak', 'interact'].includes(mode), '请指定 --mode soak 或 --mode interact')
  for (const path of [app, out]) if (path !== undefined) assert(path && !/[\r\n]/.test(path), '路径无效')
  function seconds(key, max, fallback) {
    const raw = values[key] ?? String(fallback)
    assert(/^[1-9]\d*$/.test(raw) && Number(raw) <= max, key + ' 超出范围')
    return Number(raw)
  }
  const duration = seconds('duration-seconds', 86400, quick ? 30 : mode === 'soak' ? 28800 : 1800)
  const checkpoint = seconds('checkpoint-seconds', 3600, quick ? 5 : 60)
  assert(checkpoint <= duration, 'checkpoint-seconds 不能大于 duration-seconds')
  const outputUID = values['output-uid']
  if (outputUID !== undefined) assert(mode === 'soak' && outputUID.trim() && !effects, '硬件连播需要明确的设备 UID，不能使用离线音效')
  const headless = mode === 'soak' || !!values.headless
  return { mode, duration, checkpoint, effects, headless, outputUID, route2: !!values['sdk-route2'], quick, out,
    app: app ?? join(native, '.derived-data/Build/Products/Release/LXMusic.app') }
}

function rangeFor(range, length) {
  if (range === undefined) return [200, 0, length - 1]
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range)
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]))
    const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1
    if (start <= end) return [206, start, end]
  }
  return [416]
}

function media(req, res, wav, stats) {
  stats.requests++
  if (req.method !== 'GET' || req.headers.host !== 'media.example.invalid' ||
      !['/media.wav', 'http://media.example.invalid/media.wav'].includes(req.url)) {
    stats.rejected++
    return res.writeHead(404).end()
  }
  const [status, start, end] = rangeFor(req.headers.range, wav.length)
  stats.status[status]++
  if (status === 416) return res.writeHead(status, { 'Content-Range': 'bytes */' + wav.length }).end()
  const count = end - start + 1
  const headers = { 'Content-Length': count, 'Content-Type': 'audio/wav', ETag: '"C06-180"', 'Accept-Ranges': 'bytes' }
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${wav.length}`
  if (status === 206 && start === 0 && count === wav.length) stats.fullRanges++
  res.once('finish', () => { stats.completed++; stats.bytes += count })
  res.once('close', () => { if (!res.writableFinished) stats.cancelled++ })
  res.writeHead(status, headers)
  res.end(wav.subarray(start, end + 1))
}

function mediaServer(wav, stats) {
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 2000 }, (req, res) => {
    const timeout = setTimeout(() => res.destroy(), 10000)
    res.once('close', () => clearTimeout(timeout))
    media(req, res, wav, stats)
  })
  server.maxConnections = 16
  server.maxRequestsPerSocket = 1
  server.setTimeout(5000, socket => socket.destroy())
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    stats.remainingConnections = sockets.size
    stats.peakConnections = Math.max(stats.peakConnections, sockets.size)
    socket.once('close', () => {
      sockets.delete(socket)
      stats.remainingConnections = sockets.size
    })
  })
  async function close() {
    const closed = once(server, 'close')
    server.close()
    const drained = Array.from(sockets, socket => new Promise(resolve => {
      socket.once('close', resolve)
      socket.destroy()
    }))
    await Promise.all([closed, ...drained])
    assert.equal(stats.remainingConnections, 0, 'HTTP 连接未完全退出')
  }
  return { server, close }
}

// 使用真实单调时刻做最小二乘拟合。只保留常量个累加器，缺测不补零。
class Trend {
  n = 0
  meanX = 0
  meanY = 0
  xx = 0
  xy = 0
  constructor(duration) { this.mid = duration / 2 }
  add(monotonicSec, bytes) {
    const point = { monotonicSec, MiB: bytes / MiB }
    this.first ??= point
    this.last = point
    if (!this.peak || this.peak.MiB < point.MiB) this.peak = point
    if (!this.middle || Math.abs(monotonicSec - this.mid) < Math.abs(this.middle.monotonicSec - this.mid)) {
      this.middle = point
    }
    const dx = monotonicSec - this.meanX
    this.meanX += dx / ++this.n
    this.meanY += (point.MiB - this.meanY) / this.n
    this.xx += dx * (monotonicSec - this.meanX)
    this.xy += dx * (point.MiB - this.meanY)
  }
  summary() {
    const { first, middle, last, peak, n } = this
    return n ? { status: 'ok', measured: n, first, middle, last, peak,
      slopeMiBPerHour: this.xx > 0 ? this.xy / this.xx * 3600 : missing('时间点不足') } : missing('无有效 footprint')
  }
}

// 只查询本次进程。路径、属主、内核微秒级创建时间独立于可选的资源读数。
const inspector = String.raw`
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
int main(int argc, char **argv) {
  if (argc != 3) return 1;
  int pid = atoi(argv[1]);
  char path[PROC_PIDPATHINFO_MAXSIZE];
  struct proc_bsdinfo b;
  if (pid <= 1) return 1;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &b, sizeof b) != sizeof b) {
    if (errno == ESRCH) { puts("gone"); return 0; }
    return 2;
  }
  if (b.pbi_uid != getuid() || b.pbi_pid != (unsigned)pid || !b.pbi_start_tvsec) return 3;
  if (proc_pidpath(pid, path, sizeof path) <= 0) {
    if (errno == ESRCH) { puts("gone"); return 0; }
    return 4;
  }
  if (strcmp(path, argv[2])) return 5;
  printf("%llu ", b.pbi_start_tvsec * 1000000ULL + b.pbi_start_tvusec);
  struct rusage_info_v2 r;
  mach_timebase_info_data_t tb;
  if (mach_timebase_info(&tb) || !tb.denom || proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&r)) {
    puts("unmeasured");
  } else {
    double ms = (double)tb.numer / tb.denom / 1e6;
    printf("%.9f %.9f %llu\n", r.ri_user_time * ms, r.ri_system_time * ms, r.ri_pkg_idle_wkups);
  }
  return 0;
}`

function inspect(helper, target) {
  const line = exec(helper, [String(target.pid), target.path], { timeout: 3000 })
  if (line === 'gone') return null
  const [birth, user, sys, wake] = line.split(' ')
  assert(/^\d+$/.test(birth) && (!target.birth || target.birth === birth), '进程创建时间不符')
  const usage = user === 'unmeasured' ? missing('proc_pid_rusage 不可用')
    : { status: 'ok', cpuUserMs: Number(user), cpuSysMs: Number(sys), wakeups: Number(wake) }
  if (usage.status === 'ok') assert([usage.cpuUserMs, usage.cpuSysMs, usage.wakeups].every(n => Number.isFinite(n) && n >= 0))
  return { pid: target.pid, type: target.type, birth, usage }
}

function register(ctx, type, pid, path) {
  assert(Number.isInteger(pid) && pid > 1 && pid <= 2147483647 && !ctx.targets.some(t => t.pid === pid))
  const target = { type, pid, path }
  const snapshot = inspect(ctx.helper, target)
  assert(snapshot, '登记前进程已退出')
  target.birth = snapshot.birth
  ctx.targets.push(target)
}

// 只保留未结束行的有限尾部，长诊断行不能阻止随后拆包到达的 PID 登记。
function pidStream(report) {
  let partial = ''
  return chunk => {
    const lines = (partial + chunk).split('\n')
    partial = lines.pop().slice(-65536)
    for (const line of lines) {
      const marker = 'LX_PLAYER_XPC_PID='
      const offset = line.lastIndexOf(marker)
      if (offset === -1) continue
      const value = line.slice(offset + marker.length).trim()
      report(/^\d+$/.test(value) ? Number(value) : NaN)
    }
  }
}

async function reap(ctx, probe = inspect, kill = process.kill, pause = delay) {
  // 身份异常的目标不再发信号，也不能影响其余进程的退出检查。
  const pending = new Set(ctx.targets)
  let confirmed = !ctx.unverified && ctx.targets.length >= 2
  if (ctx.targets.length < 2) ctx.errors.push('未确认主程序和 XPC 双进程身份')
  for (let attempt = 0; pending.size && attempt <= 60; attempt++) {
    for (const target of pending) {
      try {
        if (!probe(ctx.helper, target)) {
          pending.delete(target)
          continue
        }
        if (attempt === 10 || attempt === 40) {
          try { kill(target.pid, attempt === 10 ? 'SIGTERM' : 'SIGKILL') }
          catch (error) { if (error.code !== 'ESRCH') throw error }
        }
      } catch (error) {
        pending.delete(target)
        confirmed = false
        ctx.errors.push('无法核验退出 PID ' + target.pid + ' ' + error.message.split('\n')[0])
      }
    }
    if (pending.size) await pause(50)
  }
  for (const target of pending) ctx.errors.push('未能确认退出 PID ' + target.pid)
  return confirmed && !pending.size
}

function zeroResidual(ctx, processesExited, serverClosed, workRemoved) {
  return processesExited && !ctx.unverified && serverClosed && ctx.http.remainingConnections === 0 && workRemoved
}

function stage(source, work) {
  assert.equal(basename(source), 'LXMusic.app', '需要 Release LXMusic.app')
  const app = join(work, 'LXMusic.app')
  exec('/usr/bin/ditto', [resolve(source), app])
  const contents = join(app, 'Contents')
  const service = join(contents, 'XPCServices/LXSourceHost.xpc')
  const exe = join(contents, 'MacOS/LXMusicNative')
  const host = join(service, 'Contents/MacOS/LXSourceHost')
  for (const file of [exe, host]) assert.equal(realpathSync(file), file, '可执行文件必须位于私有副本内')
  const plist = input => JSON.parse(exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input }))
  exec('/usr/bin/codesign', ['--verify', '--strict', '--deep', app])
  exec('/usr/bin/codesign', ['--verify', '--strict', service])
  const rights = exec('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', service])
  assert.deepEqual(plist(rights), { 'com.apple.security.app-sandbox': true })
  const info = plist(readFileSync(join(contents, 'Info.plist')))
  assert.equal(info.CFBundleIdentifier, 'com.lxmusic.native.validation')
  assert.deepEqual(info.NSAppTransportSecurity, {
    NSExceptionDomains: { 'media.example.invalid': { NSExceptionAllowsInsecureHTTPLoads: true } },
  })
  const hostInfo = plist(readFileSync(join(service, 'Contents/Info.plist')))
  assert.equal(hostInfo.CFBundleIdentifier, 'com.lxmusic.native.validation.source-host')
  assert.equal(hostInfo.NSAppTransportSecurity, undefined)
  assert.doesNotMatch(exec('/usr/bin/otool', ['-L', exe]), /JavaScriptCore/)
  assert.match(exec('/usr/bin/otool', ['-L', host]), /JavaScriptCore/)
  const fixtures = join(contents, 'Resources/Fixtures')
  exec(process.execPath, ['Scripts/player_fixtures.mjs', fixtures], { cwd: native })
  return { exe, host, fixtures, wav: readFileSync(join(fixtures, 'runtime/180.wav')) }
}

function checkParents(path) {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    assert(lstatSync(dir).isDirectory(), '输出父路径必须是目录且不能含符号链接')
  }
}

function verifyDir(out) {
  checkParents(out.path)
  const stat = lstatSync(out.path, { bigint: true })
  assert(stat.isDirectory() && stat.dev === out.dev && stat.ino === out.ino, '输出目录身份已变化')
  assert(stat.uid === BigInt(process.getuid()) && (stat.mode & 0o777n) === 0o700n, '输出目录必须为本人所有且权限为 0700')
}

function outputDir(requested, root) {
  const path = requested ? resolve(requested) : mkdtempSync(join(root, 'lx-c06-results-'))
  assert(path !== dirname(path), '输出路径无效')
  assert(!path.toLowerCase().includes('lx-music-desktop'), '不能写入旧版目录')
  checkParents(path)
  if (requested) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  // 持有目录描述符，原目录即使被移除也不会在本次运行期间复用 inode。
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const { dev, ino } = fstatSync(fd, { bigint: true })
    const out = { path, fd, dev, ino }
    verifyDir(out)
    assert.equal(readdirSync(path).length, 0, '输出目录必须为空')
    return out
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function openArchive(out, name) {
  verifyDir(out)
  const fd = openSync(join(out.path, name), 'wx', 0o600)
  try {
    verifyDir(out)
    const file = fstatSync(fd, { bigint: true })
    const current = lstatSync(join(out.path, name), { bigint: true })
    assert(current.isFile() && file.dev === current.dev && file.ino === current.ino, '归档文件身份已变化')
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

async function measureMemory(ctx, processes) {
  try {
    // footprint 已将工具缺失和明确的权限错误转换为 unmeasured。
    return await ctx.footprint(processes, ctx.work, { breakdown: true })
  } catch (error) {
    const reason = error.message.split('\n')[0]
    ctx.errors.push(reason)
    ctx.memoryFailure = { status: 'failed', reason }
    return ctx.memoryFailure
  }
}

async function sample(ctx, row) {
  const processes = ctx.targets.map(t => inspect(ctx.helper, t))
  assert.equal(processes.length, 2, '缺少已登记 XPC')
  assert(processes.every(Boolean), '采样前进程已退出')
  const usage = processes.every(p => p.usage.status === 'ok')
    ? { status: 'ok', ...Object.fromEntries(['cpuUserMs', 'cpuSysMs', 'wakeups'].map(key =>
      [key, processes.reduce((sum, p) => sum + p.usage[key], 0)])) }
    : missing('整组 proc_pid_rusage 不完整')
  rmSync(join(ctx.work, 'footprint.json'), { force: true })
  const memory = await measureMemory(ctx, processes)
  for (const target of ctx.targets) assert(inspect(ctx.helper, target), '采样期间进程退出')
  if (memory.status === 'ok' && row.kind === 'checkpoint') ctx.trend.add(row.monotonicSec, memory.value)
  return { processes, usage, footprint: memory }
}

function append(ctx, row) {
  verifyDir(ctx.out)
  writeFileSync(ctx.fd, JSON.stringify(row) + '\n')
  fsyncSync(ctx.fd)
}

function validate(row, ctx) {
  const { config, targets } = ctx
  assert(!ctx.final && ['checkpoint', 'final'].includes(row.kind), '检查点顺序错误')
  if (typeof row.error === 'string' && /instanceMismatch|hostUnavailable|bindPeer/i.test(row.error)) {
    ctx.unverified = true
  }
  if (row.hostPID != null && row.hostPID !== targets[1]?.pid) {
    ctx.unverified = true
  }
  assert(row.status === 'ok' && row.error === null, row.error ?? '探针失败')
  if (row.pid !== targets[0]?.pid || row.hostPID !== targets[1]?.pid) {
    ctx.unverified = true
    throw Error('采样身份与探针不符')
  }
  assert(row.sourceMode === 'xpc' && row.transport === 'OnlineStreamPlayer' && row.mode === config.mode)
  assert.equal(row.window, !config.headless, '窗口模式与计划不符')
  if (config.outputUID) {
    assert(row.output === 'uid:' + config.outputUID && row.directNetworkAudio && row.pcmPeak > 0, '设备流或输出设备不符')
  } else assert.equal(row.output, 'offline')
  assert(row.effectsEnabled === config.effects && row.route2Enabled === config.route2)
  assert(Number.isFinite(row.monotonicSec) && row.monotonicSec >= (ctx.last?.monotonicSec ?? 0))
  if (row.kind === 'checkpoint') {
    const index = ctx.checkpoints + 1
    const scheduled = index * config.checkpoint
    assert.equal(row.checkpointIndex, index, '检查点序号不连续')
    assert.equal(row.scheduledSec, scheduled, '检查点计划时间不符')
    assert(scheduled <= config.duration && row.monotonicSec > (ctx.last?.monotonicSec ?? 0), '检查点重复或越界')
    // 允许一个节拍和交互调度开销，窗口不得重叠，也不能在延迟后集中补发。
    assert(row.monotonicSec >= scheduled && row.monotonicSec - scheduled <= Math.min(2, config.checkpoint / 2),
      '检查点偏离计划时间')
  }
  for (const key of ['stallCount', 'underrunCount', 'failedEvents', 'duplicateStarts', 'invalidEvents', 'validationFailures', 'exceptionCount', 'effectFailures', 'route2Failures']) {
    assert.equal(row[key], 0, key)
  }
  for (const key of ['driverStarts', 'renderedFrames', 'streamFrames', 'sourceRequests', 'route2Calls', 'effectFrames']) {
    assert(Number.isSafeInteger(row[key]) && row[key] >= (ctx.last?.[key] ?? 0), key)
  }
  assert(row.driverStarts > 0 && row.driverStarts === row.startedCount && row.startedCount === row.selectedCount)
  assert(row.sourceRequests >= row.driverStarts && row.streamFrames === row.renderedFrames && row.streamFrames > 0)
  assert(row.completedTracks === row.naturalHandoffs)
  if (config.effects) assert(row.effectFrames > 0 && Number.isFinite(row.effectDeltaRMS) && row.effectDeltaRMS > 0)
  else assert(row.effectFrames === 0 && row.effectDeltaRMS === 0)
  assert(config.route2 ? row.route2Calls > 0 : row.route2Calls === 0)
  if (row.kind === 'final') {
    assert(row.monotonicSec >= config.duration && row.activeTasks === 0 && row.preloadTasks === 0)
    assert(row.retainedMedia === 0 && row.retainedPreloads === 0)
    if (config.effects) assert.equal(row.effectFrames, row.renderedFrames)
    if (config.mode === 'soak') {
      assert.equal(row.driverStarts, row.completedTracks + 1)
      assert.equal(row.trackIndex, row.completedTracks)
      if (config.outputUID) {
        // 设备实际节拍包含起播和交接，不能用目标秒数代填帧数。
        const lag = row.monotonicSec - row.deviceSeconds
        assert(lag >= -1 && lag <= 2 + row.completedTracks * 0.5, '设备实际媒体时钟偏离墙钟')
        // 网络消费计数包含已送入节点的预读，最多三块。用设备实际时钟验证已播放时长。
        const ahead = row.streamFrames - Math.round(row.deviceSeconds * 8000)
        assert(ahead >= 0 && ahead <= 3 * 4096 && row.streamFrames >= row.completedTracks * 1440000 &&
          row.streamFrames <= row.driverStarts * 1440000, '已交接的硬件帧数不完整')
      } else {
        assert.equal(row.completedTracks, Math.floor(config.duration / 180))
        assert(Math.abs(row.streamFrames - config.duration * 8000) <= 1)
      }
    } else {
      assert(row.rounds > 0 && row.sourceSwitches === row.rounds && row.visibilityCycles === row.rounds)
      if (config.duration > 5) {
        assert(Number.isSafeInteger(row.handoffCount) && row.handoffCount > 0 && row.handoffCount <= row.rounds,
          '交互未完成预载接管')
      }
      assert(row.playlistSwitches === row.rounds && row.favoritesVisits === row.rounds && row.searches === row.rounds * 21 && row.driverStarts === row.rounds * 2)
      // 每轮至少两个可见节拍、一个隐藏节拍。整段至少一半墙钟用于实际播放。
      const frames = row.streamFrames - row.driverStarts
      assert(frames % 800 === 0 && frames >= Math.max(row.rounds * 2400, config.duration * 4000), '交互播放帧数不足')
    }
  }
}

function verifyExit(code, ctx) {
  assert.equal(code, 0, '播放进程异常退出')
  assert.equal(ctx.final?.status, 'ok', '缺少正常终态')
  assert.equal(ctx.checkpoints, Math.floor(ctx.config.duration / ctx.config.checkpoint), '检查点缺失或重复')
  assert.equal(ctx.targets.length, 2)
  assert(ctx.http.fullRanges >= ctx.final.driverStarts && ctx.http.bytes > 0 &&
    !ctx.http.rejected && !ctx.http.status[416], '受控媒体流量不符')
}

async function collect(ctx, runner, server, exe, host) {
  const { config, work } = ctx
  const flags = ['--stability-probe', ...(config.headless ? ['--headless'] : []), '--source-mode', 'xpc', '--mode', config.mode,
    '--duration-seconds', String(config.duration), '--checkpoint-seconds', String(config.checkpoint),
    '--stream-port', String(server.address().port)]
  if (ctx.library) flags.push('--fixtures', ctx.library)
  if (config.outputUID) flags.push('--output-uid', config.outputUID)
  if (config.effects) flags.push('--effects')
  if (config.route2) flags.push('--sdk-route2')
  let registrationError
  const consume = pidStream(pid => {
    try {
      register(ctx, 'LXSourceHost.xpc', pid, host)
    } catch (error) {
      ctx.unverified = true
      const failure = Error('无法确认 XPC PID ' + pid + ' ' + error.message)
      ctx.errors.push(failure.message.split('\n')[0])
      registrationError ??= failure
      return
    }
    if (ctx.targets.length > 2) registrationError ??= Error('XPC 发生重启')
  })
  const result = await runner.run([exe, ...flags], {
    env: { LX_NATIVE_DATA_DIR: join(work, 'data'), TMPDIR: work + '/', LX_C06_CONTROL: '1' },
    timeout: (config.duration + 100) * 1000,
    onStderrChunk(child, chunk) {
      consume(chunk)
      if (registrationError) child.kill('SIGTERM')
    },
    async interact(child) {
      register(ctx, 'main', child.pid, exe)
      for await (const line of createInterface({ input: child.stdout })) {
        const row = JSON.parse(line)
        let metrics
        try {
          validate(row, ctx)
          metrics = await sample(ctx, row)
          if (metrics.footprint.status === 'failed') throw Error(metrics.footprint.reason)
        } catch (error) {
          append(ctx, { ...row, ...metrics, status: 'failed', error: error.message, http: ctx.http })
          if (row.kind === 'final') ctx.final = { status: 'failed', error: error.message }
          throw error
        }
        append(ctx, { ...row, ...metrics, http: ctx.http })
        ctx.last = row
        if (row.kind === 'final') {
          ctx.final = row
          child.stdin.end(Buffer.from([1]))
        } else {
          ctx.checkpoints++
          if (ctx.checkpoints * config.checkpoint === config.duration) child.stdin.write(Buffer.from([1]))
        }
      }
    },
  }).finally(() => consume('\n')).catch(error => { throw registrationError ?? error })
  if (registrationError) throw registrationError
  ctx.exitCode = result.code
  verifyExit(result.code, ctx)
}

async function main(config) {
  const runner = await import('../../Scripts/runner.mjs')
  const { footprint } = await import('../../Scripts/footprint.mjs')
  const root = realpathSync(tmpdir())
  assert(!root.toLowerCase().includes('lx-music-desktop'), 'TMPDIR 必须独立于旧版目录')
  const out = outputDir(config.out, root)
  try { await archive(config, runner, footprint, root, out) }
  finally { closeSync(out.fd) }
}

async function archive(config, runner, footprint, root, out) {
  console.log('output=' + out.path)
  const work = mkdtempSync(join(root, 'lx-c06-'))
  const http = { peakConnections: 0, remainingConnections: 0,
    requests: 0, completed: 0, bytes: 0, cancelled: 0, rejected: 0, fullRanges: 0,
    status: { 200: 0, 206: 0, 416: 0 } }
  const errors = []
  const ctx = { work, out, errors, config, footprint, helper: join(work, 'inspect'), trend: new Trend(config.duration),
    targets: [], http, checkpoints: 0 }
  const startedAt = new Date().toISOString()
  let service, processesExited = false, serverClosed = false, workRemoved = false, executableSHA256, hostExecutableSHA256
  const record = error => {
    const reason = error.message.split('\n')[0]
    if (!errors.includes(reason)) errors.push(reason)
  }
  try {
    ctx.fd = openArchive(out, 'checkpoints.jsonl')
    const { exe, host, fixtures, wav } = stage(config.app, work)
    if (config.mode === 'interact') {
      // 标题采用冻结的 search20 语料，保留多平台身份和同一首合成音频。
      ctx.library = join(work, 'interact')
      for (const name of ['library', 'scripts', 'runtime']) mkdirSync(join(ctx.library, name), { recursive: true })
      for (const name of ['scripts/valid.js', 'runtime/180.wav']) copyFileSync(join(fixtures, name), join(ctx.library, name))
      preparePlaylist(fixtures, ctx.library)
    }
    executableSHA256 = createHash('sha256').update(readFileSync(exe)).digest('hex')
    hostExecutableSHA256 = createHash('sha256').update(readFileSync(host)).digest('hex')
    exec('/usr/bin/clang', ['-x', 'c', '-O2', '-Wall', '-Werror', '-', '-o', ctx.helper], {
      input: inspector, env: { ...process.env, TMPDIR: work, CLANG_MODULE_CACHE_PATH: join(work, 'cache') },
    })
    service = mediaServer(wav, http)
    const { server } = service
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await collect(ctx, runner, server, exe, host)
  } catch (error) {
    record(error)
  } finally {
    try {
      if (service?.server.listening) await service.close()
      serverClosed = true
    } catch (error) { record(error) }
    processesExited = await reap(ctx)
    try {
      rmSync(work, { recursive: true, force: true })
      workRemoved = true
    } catch (error) { record(error) }
    if (runner.cancellation) errors.push(runner.cancellation.signal)
    if (ctx.fd !== undefined) {
      try {
        if (!ctx.final) append(ctx, { kind: 'final', status: 'failed', error: errors.join(' / '), origin: 'collector',
          monotonicSec: ctx.last?.monotonicSec ?? null, http })
      } finally { closeSync(ctx.fd) }
    }
    const summary = { status: errors.length ? 'failed' : 'ok', errors, startedAt, endedAt: new Date().toISOString(),
      scenario: errors.length || config.quick ? 'diagnostic'
        : config.mode === 'soak' && config.outputUID && config.duration >= 28800 ? 'continuous8h'
        : config.mode === 'interact' && !config.headless && config.duration >= 1800 ? 'operationLoop' : 'diagnostic',
      config, collectorCommit: runner.commit, executableSHA256, hostExecutableSHA256,
      checkpoints: ctx.checkpoints, exitCode: ctx.exitCode ?? null,
      targets: ctx.targets.map(({ pid, type, birth }) => ({ pid, type, birth })),
      zeroResidual: zeroResidual(ctx, processesExited, serverClosed, workRemoved),
      processesExited, serverClosed, workRemoved, http,
      memory: ctx.memoryFailure ?? ctx.trend.summary(), final: ctx.final ?? null }
    const fd = openArchive(out, 'summary.json')
    try {
      writeFileSync(fd, JSON.stringify(summary, null, 2) + '\n')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (errors.length) {
      console.error(errors.join(' / '))
      process.exitCode = runner.cancellation?.code ?? 1
    }
  }
}

async function check() {
  const script = fileURLToPath(import.meta.url)
  exec(process.execPath, ['--check', script])
  assert.doesNotMatch(readFileSync(script, 'utf8'), /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u)
  assert.equal(parse(['--mode', 'soak']).duration, 28800)
  assert.equal(parse(['--mode', 'interact']).duration, 1800)
  const config = parse(['--mode', 'interact', '--quick', '--effects', '--sdk-route2'])
  assert(config.effects && config.route2 && config.duration === 30 && config.checkpoint === 5)
  assert.equal(config.headless, false)
  const device = parse(['--mode', 'soak', '--output-uid', 'test'])
  assert.equal(device.outputUID, 'test')
  assert.throws(() => parse(['--mode', 'interact', '--output-uid', 'test']))
  assert.throws(() => parse(['--mode', 'soak', '--effects', '--output-uid', 'test']))
  assert.throws(() => parse(['--mode', 'bad']))
  assert.throws(() => parse(['--check', '--quick']))
  for (const args of [['--quick', '--quick'], ['--duration-seconds', '0'],
    ['--duration-seconds', '86401'], ['--checkpoint-seconds', '3601'], ['--duration-seconds', '1.5']]) {
    assert.throws(() => parse(['--mode', 'soak', ...args]))
  }
  for (const [range, expected] of [[undefined, [200, 0, 99]], ['bytes=0-', [206, 0, 99]], ['bytes=2-7', [206, 2, 7]],
    ['bytes=-9', [206, 91, 99]], ['bytes=99-120', [206, 99, 99]], ['bytes=100-', [416]], ['bytes=1-0', [416]],
    ['bytes=-0', [416]], ['bytes=1-2,5-6', [416]]]) assert.deepEqual(rangeFor(range, 100), expected)
  const wav = Buffer.from('0123456789')
  const stats = { requests: 0, completed: 0, cancelled: 0, bytes: 0, rejected: 0, fullRanges: 0,
    status: { 200: 0, 206: 0, 416: 0 } }
  for (const [range, status, body] of [[undefined, 200, '0123456789'], ['bytes=0-', 206, '0123456789'],
    ['bytes=3-4', 206, '34'], ['bytes=10-', 416, '']]) {
    const chunks = []
    const res = new Writable({ write(chunk, _, done) { chunks.push(chunk); done() } })
    res.writeHead = (code, headers) => {
      assert.equal(code, status)
      if (code !== 416) assert.equal(headers['Content-Length'], body.length)
      if (range === 'bytes=3-4') assert.equal(headers['Content-Range'], 'bytes 3-4/10')
      return res
    }
    const done = once(res, 'finish')
    media({ method: 'GET', headers: { host: 'media.example.invalid', range }, url: '/media.wav' }, res, wav, stats)
    await done
    assert.equal(Buffer.concat(chunks).toString(), body)
  }
  assert(stats.bytes === 22 && stats.requests === 4 && stats.completed === 3 && stats.fullRanges === 1)
  const connections = { peakConnections: 0, remainingConnections: 0 }
  const service = mediaServer(wav, connections)
  assert.equal(service.server.maxConnections, 16)
  assert.equal(service.server.timeout, 5000)
  for (let i = 0; i < 16; i++) service.server.emit('connection', new Socket())
  assert.equal(connections.peakConnections, 16)
  await service.close()
  assert.equal(connections.remainingConnections, 0)
  const trend = new Trend(3600)
  assert.equal(trend.summary().status, 'unmeasured')
  trend.add(0, 5 * MiB)
  trend.add(1800, 4 * MiB)
  trend.add(3600, 3 * MiB)
  assert.equal(trend.summary().slopeMiBPerHour, -2)
  assert.equal(trend.summary().middle.MiB, 4)
  assert.equal(trend.summary().peak.MiB, 5)
  const ctx = { config, checkpoints: 6, targets: [{ pid: 2 }, { pid: 3 }], final: { status: 'ok', driverStarts: 2 },
    http: { fullRanges: 2, bytes: 1, status: {} } }
  verifyExit(0, ctx)
  assert.throws(() => verifyExit(1, ctx))
  assert.throws(() => verifyExit(null, ctx))
  assert.throws(() => verifyExit(0, { ...ctx, final: undefined }))
  assert.throws(() => verifyExit(0, { ...ctx, checkpoints: 5 }))
  const running = { ...ctx, final: undefined }
  const row = { kind: 'final', status: 'ok', error: null, pid: 2, hostPID: 3, mode: 'interact',
    sourceMode: 'xpc', transport: 'OnlineStreamPlayer', effectsEnabled: true, route2Enabled: true,
    monotonicSec: 30, duplicateStarts: 0, invalidEvents: 0, failedEvents: 0, validationFailures: 0, exceptionCount: 0,
    effectFailures: 0, route2Failures: 0, route2Calls: 1, driverStarts: 2, sourceRequests: 2, startedCount: 2,
    selectedCount: 2, streamFrames: 120002, renderedFrames: 120002, effectFrames: 120002, effectDeltaRMS: 0.01,
    playlistSwitches: 1, stallCount: 0, underrunCount: 0,
    activeTasks: 0, preloadTasks: 0, retainedMedia: 0, retainedPreloads: 0, completedTracks: 0, naturalHandoffs: 0,
    rounds: 1, handoffCount: 1, sourceSwitches: 1, visibilityCycles: 1, searches: 21, window: true, favoritesVisits: 1, output: 'offline' }
  validate(row, running)
  for (const change of [{ handoffCount: 0 }, { handoffCount: 2 }, { handoffCount: undefined },
    { playlistSwitches: 0 }, { favoritesVisits: 0 }, { window: false }, { searches: 4 }, { stallCount: 1 }, { underrunCount: 1 },
    { streamFrames: 800, renderedFrames: 800, effectFrames: 800 }, { hostPID: 4 }, { duplicateStarts: 1 }, { activeTasks: 1 }, { effectDeltaRMS: 0 },
    { route2Calls: 0 }, { monotonicSec: 29 }, { retainedPreloads: 1 }, { status: 'failed' }]) {
    assert.throws(() => validate({ ...row, ...change }, { ...running }))
  }
  const soak = { ...row, mode: 'soak', driverStarts: 1, selectedCount: 1, startedCount: 1, trackIndex: 0,
    streamFrames: 240000, renderedFrames: 240000, effectFrames: 240000 }
  validate(soak, { ...running, config: { ...config, mode: 'soak' } })
  const hardware = { ...soak, output: 'uid:test', directNetworkAudio: true, window: false, pcmPeak: 300, deviceSeconds: 30,
    effectsEnabled: false, effectFrames: 0, effectDeltaRMS: 0, route2Enabled: false, route2Calls: 0 }
  const deviceRun = { ...running, config: { ...device, duration: 30 } }
  validate(hardware, deviceRun)
  validate({ ...hardware, streamFrames: 249152, renderedFrames: 249152 }, deviceRun)
  for (const change of [{ output: 'offline' }, { output: 'uid:other' }, { streamFrames: 4, renderedFrames: 4 },
    { directNetworkAudio: false }, { pcmPeak: 0 }, { deviceSeconds: 0 }, { deviceSeconds: undefined }]) {
    assert.throws(() => validate({ ...hardware, ...change }, deviceRun))
  }
  function timeline(times, change = {}) {
    const state = { ...ctx, final: undefined, checkpoints: 0 }
    for (const monotonicSec of times) {
      const checkpointIndex = state.checkpoints + 1
      const point = { ...row, kind: 'checkpoint', checkpointIndex, scheduledSec: checkpointIndex * config.checkpoint,
        monotonicSec, ...(checkpointIndex === 2 ? change : {}) }
      validate(point, state)
      state.last = point
      state.checkpoints++
    }
    validate({ ...row, monotonicSec: 31 }, state)
    state.final = row
    verifyExit(0, state)
  }
  const times = [5, 10, 15, 20, 25, 30]
  timeline(times)
  timeline(times.map(n => n + 0.3))
  for (const sequence of [[5, 5, 15, 20, 25, 30], [5, 15, 20, 25, 30], [5, 10, 15, 20, 25],
    [5, 15, 10, 20, 25, 30], [29, 29.1, 29.2, 29.3, 29.4, 30]]) assert.throws(() => timeline(sequence))
  for (const change of [{ checkpointIndex: 1 }, { checkpointIndex: 3 }, { scheduledSec: 5 },
    { checkpointIndex: undefined }, { scheduledSec: undefined }]) assert.throws(() => timeline(times, change))

  const ids = []
  const consume = pidStream(id => ids.push(id))
  consume('x'.repeat(MiB))
  consume('\nLX_PLAYER_X')
  consume('PC_PID=12')
  consume('3\nother\nLX_PLAYER_XPC_PID=456\n')
  assert.deepEqual(ids, [123, 456])

  const cleanup = { targets: ctx.targets, errors: [], http: { remainingConnections: 0 } }
  const signals = []
  const exited = await reap(cleanup, (_, target) => {
    if (target.pid === 2) throw Error('身份检查失败')
    return signals.length === 0
  }, (pid, signal) => signals.push([pid, signal]), async () => {})
  assert.deepEqual(signals, [[3, 'SIGTERM']])
  assert.match(cleanup.errors[0], /PID 2 身份检查失败/)
  assert.equal(zeroResidual(cleanup, exited, true, true), false)
  assert.equal(zeroResidual({ ...cleanup, unverified: true }, true, true, true), false)
  assert.equal(zeroResidual({ http: { remainingConnections: 1 } }, true, true, true), false)
  const failure = { errors: [], footprint: async () => { throw Error('footprint 退出码 23') } }
  assert.deepEqual(await measureMemory(failure, []), { status: 'failed', reason: 'footprint 退出码 23' })
  assert.deepEqual(failure.errors, ['footprint 退出码 23'])
  const denied = { errors: [], footprint: async () => missing('footprint 权限不足') }
  assert.equal((await measureMemory(denied, [])).status, 'unmeasured')
  assert.deepEqual(denied.errors, [])

  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lx-c06-check-'))
  try {
    symlinkSync(root, join(root, 'link'))
    assert.throws(() => outputDir(join(root, 'link', 'results'), root), /符号链接/)
    const out = outputDir(join(root, 'results'), root)
    const fd = openArchive(out, 'checkpoints.jsonl')
    try {
      append({ out, fd }, row)
      renameSync(out.path, join(root, 'old'))
      mkdirSync(out.path, { mode: 0o700 })
      assert.throws(() => append({ out, fd }, row), /身份已变化/)
      assert.throws(() => openArchive(out, 'summary.json'), /身份已变化/)
      assert.deepEqual(readdirSync(out.path), [])
    } finally {
      closeSync(fd)
      closeSync(out.fd)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
  console.log('C06 离线自检通过')
}

try {
  const config = parse(process.argv.slice(2))
  if (config.check) await check()
  else await main(config)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
