import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, release, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { commit, convert, frames, inside, safePath, scenarios, writeSamples } from './electron_to_jsonl.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const probe = 'electron_extra_probes.cjs'
const node = process.execPath
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const runtime = ['npm', 'run', 'test:perf:runtime', '--']
const memory = [...runtime, '--memory', '--full', '--long', '--stay']
const legacy = [
  ['unit', 'open50k', ['npm', 'run', 'test:perf', '--', '--full']],
  ['view', 'open50k', [node, 'tests/library-view.electron.cjs', '--full']],
  ['p1', 'controlledOnline', [...runtime, '--p1-stages', '--full']],
  ['handoff', 'desktopLyrics', [...runtime, '--handoff', '--full']],
  ['paused', 'pausedHidden', memory],
  ['playingNoSearch', 'localPlayback', [...memory, '--playing', '--no-search']],
  ['playing', 'localPlayback', [...memory, '--playing']],
]
const pending = {
  operationLoop: '未接入 30 分钟循环的逐次正确性检查',
  continuous8h: '未接入 8 小时连续输出和异常外放检测',
}

export function options(args) {
  const { values: v } = parseArgs({ args, options: {
    scenario: { type: 'string', default: 'all' }, rounds: { type: 'string', default: '1' },
    out: { type: 'string' }, copy: { type: 'string' }, 'repo-copy': { type: 'string' },
    'dry-run': { type: 'boolean' }, 'probe-power': { type: 'boolean' }, 'self-test': { type: 'boolean' },
  } })
  assert(['all', 'legacy', ...scenarios].includes(v.scenario), '未知场景')
  assert(/^[1-9]\d*$/.test(v.rounds) && Number(v.rounds) <= 2147483647, '轮号超限')
  assert(!(v.copy && v['repo-copy']), '副本参数重复')
  const copy = v.copy ?? v['repo-copy']
  const src = copy == null ? root : safePath(copy)
  const out = v.out == null ? undefined : safePath(v.out)
  if (out) {
    assert(!inside(out, src) && !inside(src, out), '副本与输出目录重叠')
    assert(!existsSync(out) || !readdirSync(out).length, '输出目录必须为空')
  }
  if (copy != null) {
    assert.equal(realpathSync(git(src, 'rev-parse', '--show-toplevel')), src, '需要独立 Git 副本')
    assert.equal(git(src, 'rev-parse', 'HEAD'), commit, '副本版本不符')
  }
  assert.equal(git(src, 'rev-parse', '--verify', commit + '^{commit}'), commit)
  return { scenario: v.scenario, rounds: Number(v.rounds), src, out, dry: v['dry-run'], power: v['probe-power'], test: v['self-test'] }
}

function plan(config, work, out) {
  const { scenario, src } = config
  const repo = join(work, 'repo')
  const binary = join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  const jobs = []
  function job(id, name, argv) {
    const dir = name && name !== 'p1' ? 'legacy/' + name : 'electron/' + id
    const home = join(work, dir, 'round-{n}')
    const steps = []
    const add = phase => steps.push({ phase, argv: argv ?? [binary, '--user-data-dir=' + home, join(repo, probe),
      ...(phase === 'seed' ? ['--playing', '--long', 'seed'] : [])] })
    if (name) add('legacy')
    else if (!pending[id]) {
      if (id === 'coldLaunch') add('prepare')
      else if (!['emptyStartup', 'firstInstall'].includes(id)) add('seed')
      add('measure')
    }
    jobs.push({ scenario: id, legacy: name, home, outputPath: dir + '/round-{n}', steps, reason: pending[id],
      nodeOptions: name && name !== 'unit' ? '--require=' + join(repo, probe) : undefined })
  }
  for (const [name, id, argv] of legacy) {
    if (['all', 'legacy'].includes(scenario) || scenario === id && name === 'p1') job(id, name, argv)
  }
  for (const id of scenarios) if (id !== 'controlledOnline' && ['all', id].includes(scenario)) job(id)
  const commands = jobs.some(j => j.steps.length) ? [
    ['git', 'clone', '--local', '--no-hardlinks', '--no-checkout', src, repo],
    ['git', 'checkout', '--detach', commit],
    ['npm', 'ci', '--no-fund', '--no-audit'],
    [node, '-e', "require('electron')"],
    ['npm', 'run', 'build'],
  ] : []
  return { commit, repo, out, rounds: config.rounds, commands, jobs, environment: {
    work, commandCwd: '首次克隆在 work 下，其余命令在 repo 下。{n} 为轮号，逐轮使用全新 HOME。',
    HOME: 'job.home', TMPDIR: 'job.home', userData: 'job.home', appData: 'job.home', sessionData: 'job.home',
    logs: 'job.home', downloads: 'job.home', legacy: 'job.home/lx-library-view-*',
    metadata: 'environment.json', raw: 'job.outputPath/raw.json', samples: 'job.outputPath/samples.jsonl',
    injection: join(here, probe) + ' -> ' + join(repo, probe),
    power: ['powermetrics -n 1 -i 100', 'xcrun xctrace list templates'],
  } }
}

export function isolated(home) {
  return { HOME: home, TMPDIR: home, TEMP: home, TMP: home, CFFIXED_USER_HOME: home,
    XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, npm_config_cache: join(home, '.npm'),
    PATH: dirname(node) + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
}

let cancelled, stop
function cancel(signal) {
  cancelled ??= signal
  stop?.()
}
function signalGroup(pid, signal) {
  try { return process.kill(-pid, signal) } catch (e) {
    if (e.code === 'ESRCH') return false
    throw e
  }
}

// 超时、取消及组长先退都必须等到残余子进程退出后再删除 HOME。
export async function execute(argv, cwd, env, timeout) {
  assert(!stop && !cancelled, cancelled || '同一时间只能执行一条命令')
  const start = process.hrtime.bigint()
  const ns = () => Number(process.hrtime.bigint() - start)
  const child = spawn(argv[0], argv.slice(1), { detached: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = []
  let stderr = '', timedOut = false, force
  const stream = createInterface({ input: child.stdout, crlfDelay: Infinity })
  stream.on('line', line => lines.push({ line, monotonicNs: ns() }))
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  stop = () => {
    if (child.pid && !force && signalGroup(child.pid, 'SIGTERM')) {
      force = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 1200)
    }
  }
  const timer = setTimeout(() => { timedOut = true; stop() }, timeout)
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', stop)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    return { ...result, pid: child.pid, lines, stderr, elapsedNs: ns(),
      reason: cancelled || (timedOut ? '超时' : result.signal || (result.code ? '退出码 ' + result.code : undefined)) }
  } finally {
    clearTimeout(timer)
    try {
      if (force) {
        // macOS 在进程已接收 TERM 但尚未回收时，探活可能短暂报 EPERM。
        await delay(30)
        for (let i = 0; i < 120 && signalGroup(child.pid, 0); i++) await delay(20)
        assert(!signalGroup(child.pid, 0), '进程组未退出 ' + child.pid)
      }
    } finally {
      clearTimeout(force)
      stop = undefined
    }
  }
}

export async function temporary(fn) {
  const work = realpathSync(execFileSync('/usr/bin/mktemp', ['-d', '/private/tmp/lx04.XXXXXXXX'], { encoding: 'utf8' }).trim())
  try { return await fn(work) } finally { rmSync(work, { recursive: true, force: true }) }
}

function read(env, file, ...args) {
  const result = spawnSync(file, args, { env, encoding: 'utf8', timeout: 20000 })
  return result.status === 0 ? result.stdout.trim() : undefined
}
function environment(env, onlyPower) {
  const power = process.getuid() === 0 ? undefined : read(env, '/usr/bin/powermetrics', '-n', '1', '-i', '100')
  const templates = read(env, '/usr/bin/xcrun', 'xctrace', 'list', 'templates')
  const powerInfo = {
    powermetrics: power ? '无特权探测成功，未计入测量' : '无特权探测不可用，未提权',
    xctrace: /Power Profiler/i.test(templates ?? '') ? '列出 Power Profiler，录制权限未核验' : '未发现 Power Profiler 或 xctrace 不可用',
    powerReason: (power ? '仅探测工具' : '无可用的无特权 powermetrics 读数') + '，未取得配对的 15 分钟校准功率及空载读数',
  }
  if (onlyPower) return powerInfo
  const displays = read(env, '/usr/sbin/system_profiler', 'SPDisplaysDataType')
  const lid = read(env, '/usr/sbin/ioreg', '-r', '-k', 'AppleClamshellState', '-d', '1')
  return { ...powerInfo, macOS: read(env, '/usr/bin/sw_vers', '-productVersion') ?? 'unknown',
    kernel: release(), arch: arch(), chip: cpus()[0]?.model, memoryBytes: totalmem(),
    battery: read(env, '/usr/bin/pmset', '-g', 'batt') ?? 'unknown',
    thermal: read(env, '/usr/bin/pmset', '-g', 'therm') ?? 'unknown',
    AppleClamshellState: lid?.match(/"AppleClamshellState"\s*=\s*(Yes|No)/)?.[1] ?? 'unknown',
    displays: displays?.split('\n').filter(s => /Resolution:|Refresh Rate:|Hz|Brightness:/.test(s)).map(s => s.trim()) ?? [],
    refreshRate: displays?.match(/[\d.]+\s*Hz/g) ?? 'unknown',
    node: process.version, npm: read(env, 'npm', '-v'), xctraceVersion: read(env, '/usr/bin/xcrun', 'xctrace', 'version') ?? 'unknown',
    clock: '父进程 spawn 前 hrtime.bigint 归零，收到 stdout 行时记点，包含送达耗时。子进程内只取同钟差，未换算跨进程绝对时间。',
    attribution: 'app.getAppMetrics，系统共享服务无独占归属证据，未计入。CPU 为累计 CPU 秒差，唤醒为各段速率积分估算。' }
}

function audioDevice(env) {
  const result = read(env, '/usr/bin/osascript', '-e', 'get volume settings') ?? ''
  const volume = result.match(/output volume:(\d+)/)?.[1]
  const unmuted = /output muted:false/.test(result)
  const audio = read(env, '/usr/sbin/system_profiler', 'SPAudioDataType') ?? ''
  const name = audio.match(/^\s*([^:\n]+):\s*\n(?:\s*Default Input Device: Yes\s*\n)?\s*Default Output Device: Yes/m)?.[1]?.trim()
  return { volume, unmuted, deviceHash: name && createHash('sha256').update(name).digest('hex'),
    available: !!name && unmuted && Number(volume) > 0 }
}

export function legacyEvents(lines, metadata) {
  const events = []
  for (const { line, monotonicNs } of lines) {
    const first = line.match(/^50000 首合成歌单，点击至首行进入 DOM ([\d.]+) ms$/)
    if (!first && !/^\{.*"(label|firstMs|resumedSearchMs|manual|p1)":/.test(line)) continue
    const data = first ? { firstOpenMs: Number(first[1]) } : JSON.parse(line)
    if (data.p1) assert(data.commit?.length >= 7 && commit.startsWith(data.commit), 'P1 基线不符')
    events.push({ kind: 'legacy', monotonicNs, ...metadata[events.length], data })
  }
  assert(events.length && events.length === metadata.length, '旧版日志缺少进程信息或记录数量不符')
  return events
}

export function probeEvents(lines, metadata) {
  const marks = lines.filter(({ line }) => line.startsWith('LX04:'))
  assert.equal(marks.length, metadata.length, '探针事件和时钟数量不符')
  return marks.map(({ line, monotonicNs }, i) => {
    assert.equal(line.slice(5), metadata[i].kind, '探针时钟顺序不符')
    return { ...metadata[i], monotonicNs }
  })
}

function saveLog(dir, phase, result) {
  const sanitize = s => s.replace(/(?:https?:\/\/|data:text\/html)[^\s"']+/gi, '[地址已省略]')
  const log = result.lines.map(({ line }) => line).join('\n')
  for (const [stream, data] of [['stdout', log], ['stderr', result.stderr]]) {
    writeFileSync(join(dir, phase + '.' + stream), sanitize(data), { flag: 'wx' })
  }
}
async function build(plan, work, env, manifest) {
  for (const [i, command] of plan.commands.entries()) {
    const cwd = i === 0 ? work : plan.repo
    const result = await execute(command, cwd, env, 1200000)
    saveLog(plan.out, 'build-' + i, result)
    if (result.reason) throw Error('构建步骤 ' + i + ' ' + result.reason)
    if (i === 1) assert.equal(git(plan.repo, 'rev-parse', 'HEAD'), commit)
  }
  if (plan.commands.length) {
    const pkg = name => JSON.parse(readFileSync(join(plan.repo, name, 'package.json'))).version
    assert.equal(pkg('.'), '0.0.13')
    manifest.electron = pkg('node_modules/electron')
    manifest.mainSHA256 = hash(join(plan.repo, 'dist/main.js'))
    manifest.lockSHA256 = hash(join(plan.repo, 'package-lock.json'))
    copyFileSync(join(here, probe), join(plan.repo, probe))
  }
}

async function collect(plan, job, round, work, manifest) {
  const home = job.home.replace('{n}', round)
  const outputPath = job.outputPath.replace('{n}', round)
  const dir = join(plan.out, outputPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const env = { ...isolated(home), LX04_SCENARIO: job.scenario, LX04_ROOT: work, LX_LIBRARY_DIR: home }
  const raw = { commit, scenario: job.scenario, legacy: job.legacy, round, outputPath,
    powerReason: manifest.powerReason, events: [], status: job.reason ? 'unmeasured' : 'ok', reason: job.reason,
    elapsedNs: 0, argv: [], steps: [], startedAt: new Date().toISOString() }
  try {
    if (job.steps.length && !job.legacy && !['emptyStartup', 'coldLaunch', 'firstInstall', 'open50k', 'search20', 'pasteCold', 'scroll120', 'scroll60'].includes(job.scenario)) {
      raw.device = audioDevice(env)
      env.LX04_DEVICE = raw.device.available ? 'yes' : 'no'
    }
    for (const step of job.steps) {
      if (step.phase === 'measure' && job.scenario === 'coldLaunch') {
        const config = JSON.parse(readFileSync(join(home, 'LxDatas/config_v2.json')))
        assert(config.setting?.['common.isAgreePact'] === true, '未找到已初始化的隔离配置')
      }
      if (step.phase === 'measure' && job.scenario === 'firstInstall') assert(!readdirSync(home).length, '首次安装目录非空')
      const argv = step.argv.map(arg => arg.replace('{n}', round))
      env.LX04_PHASE = step.phase
      env.LX04_METADATA = join(home, step.phase + '.jsonl')
      if (job.nodeOptions) env.NODE_OPTIONS = job.nodeOptions
      const result = await execute(argv, plan.repo, env, job.legacy ? 750000 : 300000)
      const { code, pid, signal, elapsedNs, lines } = result
      raw.steps.push({ phase: step.phase, argv, pid, code, signal, elapsedNs })
      Object.assign(raw, { elapsedNs, argv })
      saveLog(dir, step.phase, result)
      const metadata = existsSync(env.LX04_METADATA) ? readFileSync(env.LX04_METADATA, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : []
      if (!job.legacy) {
        for (const event of probeEvents(lines, metadata)) {
          if (event.kind === 'stop') Object.assign(raw, { status: event.status, reason: event.reason })
          else raw.events.push(event)
        }
      } else if (job.legacy === 'unit') {
        raw.status = 'unmeasured'
        raw.reason = 'Node 单元回归无 Electron 首行或呈现时钟，原始统计见 legacy.stdout'
      } else if (metadata.length) raw.events = legacyEvents(lines, metadata)
      if (result.reason) throw Error(step.phase + ' ' + result.reason + (raw.reason ? ' ' + raw.reason : ''))
      if (raw.status !== 'ok') break
    }
    if (raw.device && raw.status === 'ok') {
      raw.deviceAfter = audioDevice(env)
      if (JSON.stringify(raw.device) !== JSON.stringify(raw.deviceAfter)) {
        Object.assign(raw, { status: 'unmeasured', reason: '输出设备、静音状态或系统音量变化' })
      }
    }
  } catch (error) {
    Object.assign(raw, { status: cancelled ? 'cancelled' : 'failed', reason: cancelled || error.message })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  let rows
  try {
    rows = convert(raw)
    const scroll = raw.events.find(e => e.kind === 'scroll')
    if (scroll && raw.status === 'ok') raw.frameStats = frames(scroll.hz, scroll.intervals)
  } catch (error) {
    Object.assign(raw, { status: 'failed', reason: '转换失败 ' + error.message })
    rows = convert(raw)
  }
  write(join(dir, 'raw.json'), raw)
  write(join(dir, 'environment.json'), { ...manifest, home, device: raw.device, steps: raw.steps, finishedAt: new Date().toISOString() })
  writeSamples(rows, join(dir, 'samples.jsonl'))
  console.log(outputPath, raw.status, raw.reason ?? '', rows.length + ' 行')
  const queries = raw.events.filter(e => e.kind === 'list').map(e => e.requests)
  return { outputPath, status: raw.status, reason: raw.reason, rows, listQueryCounts: queries.length ? queries : undefined }
}

// 预热与连续换词分开。P1 的 opId 跨轮保持不变，避免合并不同缓存和取址路径。
export function latencyStats(rows) {
  const groups = new Map()
  for (const row of rows) {
    if (row.metric !== 'latency' || /^(input|launch|click)(\/|$)/.test(row.point)) continue
    const point = row.scenario === 'search20' && row.point.startsWith('firstRow/') ? 'firstRow/1-20' : row.point
    const key = row.scenario + ' ' + point
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups].map(([key, group]) => {
    const values = group.filter(r => r.status === 'ok').map(r => r.value).sort((a, b) => a - b)
    const percentile = p => values[Math.ceil(values.length * p) - 1]
    return { key, ...counts(group), p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: values.at(-1) }
  })
}
const counts = rows => Object.fromEntries(['ok', 'failed', 'cancelled', 'unmeasured'].map(status =>
  [status, rows.filter(r => r.status === status).length]))

async function baseline(config, work) {
  const env = isolated(work)
  if (config.power) return console.log(JSON.stringify(environment(env, true), null, 2))
  const out = config.out ?? mkdtempSync('/private/tmp/lx-electron-results-')
  const schedule = plan(config, work, out)
  assert(process.platform === 'darwin' && process.getuid() !== 0, '真实采集需在非 root macOS 图形会话执行')
  mkdirSync(out, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(out), out)
  assert(!readdirSync(out).length, '输出目录必须为空')
  console.log('output=' + out)
  write(join(out, 'plan.json'), schedule)
  copyFileSync(join(here, probe), join(out, probe))
  const manifest = { commit, ...environment(env), startedAt: new Date().toISOString(), probeSHA256: hash(join(here, probe)) }
  const results = []
  try {
    await build(schedule, work, env, manifest)
    for (const job of schedule.jobs) {
      for (let round = 1; round <= config.rounds && !cancelled; round++) {
        const result = await collect(schedule, job, round, work, manifest)
        results.push(result)
        if (result.status === 'failed' || (!job.legacy && result.rows.some(r => r.status === 'failed'))) process.exitCode = 1
      }
    }
    const rows = results.filter(r => r.outputPath.startsWith('electron/')).flatMap(r => r.rows)
    if (rows.length) {
      console.log(writeSamples(rows, join(out, 'samples.jsonl')))
      write(join(out, 'latency.json'), latencyStats(rows))
    }
  } catch (error) {
    manifest.failure = error.message
    throw error
  } finally {
    write(join(out, 'environment.json'), { ...manifest, finishedAt: new Date().toISOString(), cancelled,
      results: results.map(({ rows, ...summary }) => ({ ...summary, counts: counts(rows) })) })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => cancel(signal))
  try {
    const config = options(process.argv.slice(2))
    if (config.test) execFileSync(node, [join(here, 'verify_collectors.mjs')], { stdio: 'inherit' })
    else if (config.dry) console.log(JSON.stringify(plan(config, '/private/tmp/lx04.XXXXXXXX',
      config.out ?? '/private/tmp/lx-electron-results-XXXXXX'), null, 2))
    else await temporary(work => baseline(config, work))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
  if (cancelled) process.exitCode = cancelled === 'SIGINT' ? 130 : 143
}

