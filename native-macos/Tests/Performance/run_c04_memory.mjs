#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { arch, release, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { footprint, sumFootprint } from '../../Scripts/footprint.mjs'
import { preparePlaylistDatabase } from '../../Scripts/playlist_fixture.mjs'
import { adapterKind, listReadings } from '../../Scripts/list.mjs'
import { cancellation, commit, contracts, native, run } from '../../Scripts/runner.mjs'
import { commit as electronCommit, footprint as electronBytes, safePath } from './electron_to_jsonl.mjs'

const { values: args } = parseArgs({ options: {
  app: { type: 'string' }, out: { type: 'string' }, 'electron-raw': { type: 'string' },
  commit: { type: 'string', default: commit },
  quick: { type: 'boolean' }, check: { type: 'boolean' }, 'with-window': { type: 'boolean' },
} })
const seconds = [5, 60, 150]
const hold = args.quick ? 8 : 155
const MiB = 1048576
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const json = value => JSON.stringify(value, null, 2) + '\n'
const missing = reason => ({ status: 'unmeasured', reason })
const now = process.hrtime.bigint
const exec = (file, ...argv) => execFileSync(file, argv, {
  encoding: 'utf8', timeout: 30000, maxBuffer: 16 * MiB, stdio: ['ignore', 'pipe', 'pipe'],
}).trim()

function references(directory) {
  const md = directory ? undefined : readFileSync(new URL('P0-04-electron-baseline.md', import.meta.url), 'utf8')
  const legacy = {}
  for (const name of ['paused', 'playingNoSearch', 'playing']) {
    if (directory) {
      const raw = JSON.parse(readFileSync(join(directory, 'legacy', name, 'round-1/raw.json')))
      assert(raw.commit === electronCommit && raw.round === 1 && raw.legacy === name, 'Electron 基线身份不符')
      legacy[name] = seconds.map(s => {
        const hits = raw.events.filter(e => e.data?.label === 'hidden-' + s)
        assert.equal(hits.length, 1, name + ' 基线缺失或重复')
        const [{ data, bytes }] = hits
        assert(data.processes.length === 6 && bytes?.length === 6, '缺少六进程字节明细')
        return electronBytes({ ...data, bytes }) / MiB
      })
    } else {
      const line = md.split('\n').find(line => line.startsWith('| `legacy/' + name + '`'))
      const values = line?.split('|')[2]?.match(/\d+\.\d+/g)
      assert.equal(values?.length, 3, '缺少 P0-04 基线 ' + name)
      legacy[name] = values.map(Number)
    }
    assert(legacy[name].every(n => n > 0), '无效 Electron 整组基线')
  }
  return { commit: electronCommit, source: directory ? 'legacy/*/round-1/raw.json' : 'P0-04-electron-baseline.md',
    legacyMiB: legacy, pairedCount: 0, reason: 'legacy 静音、未加载同一音源，P0-04 合盖 hidden=false、trims=0' }
}

// 只接受受控代理的固定资源。拒绝多段、越界 Range，不转发上游。
function media(request, response, wav, requests) {
  if (request.method !== 'GET' || request.headers.host !== 'media.example.invalid' ||
      !['/media.wav', 'http://media.example.invalid/media.wav'].includes(request.url)) {
    return response.writeHead(404).end()
  }
  const range = request.headers.range
  const match = /^bytes=(\d+)-(\d*)$/.exec(range)
  const start = match ? Number(match[1]) : 0
  const end = match?.[2] ? Math.min(Number(match[2]), wav.length - 1) : wav.length - 1
  if (range !== undefined && (!match || start > end)) {
    return response.writeHead(416, { 'Content-Range': 'bytes */' + wav.length }).end()
  }
  const headers = { 'Content-Type': 'audio/wav', 'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes', ETag: '"C04-180"' }
  if (match) headers['Content-Range'] = `bytes ${start}-${end}/${wav.length}`
  const entry = { start, end, status: match ? 206 : 200 }
  requests.push(entry)
  response.writeHead(entry.status, headers)
  let cursor = start
  // 重新定位后余下 5 秒 PCM，分块重放，留出在线阶段的整组采样窗口。
  const timer = setInterval(() => {
    if (response.writableNeedDrain) return
    const next = Math.min(end + 1, cursor + (match ? 1024 : 8192))
    response.write(wav.subarray(cursor, next))
    cursor = next
    if (cursor > end) { clearInterval(timer); response.end() }
  }, 5)
  response.once('close', () => { clearInterval(timer); entry.closed = true })
}

function processTable() {
  const table = exec('/bin/ps', '-axww', '-o', 'pid=,ppid=,pgid=,rss=,comm=')
  return table.split('\n').map(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    assert(m, '无法解析 ps 进程表')
    return { pid: +m[1], parent: +m[2], group: +m[3], rssBytes: +m[4] * 1024, path: m[5] }
  })
}

// 不按全局同名进程归属。launchd 可能只显示短名，须有本次握手 PID 或唯一副本路径。
function owned(table, record, contents, tracked) {
  const ids = new Set()
  for (const p of table) {
    if (p.group === record.pid || p.path.startsWith(contents + '/') || tracked?.get(p.pid) === p.path ||
        (record.peers.includes(p.pid) && basename(p.path) === 'LXSourceHost')) ids.add(p.pid)
  }
  let size
  do {
    size = ids.size
    for (const p of table) if (ids.has(p.parent)) ids.add(p.pid)
  } while (size !== ids.size)
  return table.filter(p => ids.has(p.pid)).map(({ pid, path, rssBytes }) => {
    tracked?.set(pid, path)
    const name = basename(path)
    const type = pid === record.pid ? 'main' : name === 'LXSourceHost' ? 'LXSourceHost.xpc'
      : /gpu/i.test(name) ? 'gpu' : /audio/i.test(name) ? 'audio' : 'helper'
    return { pid, type, rssBytes }
  })
}

async function reap({ record, contents, tracked }) {
  // runner 先回收独立进程组。对 launchd 接管的 XPC 再查身份、等待、终止、复核。
  for (let i = 0; i <= 60; i++) {
    const table = processTable()
    const left = owned(table, record, contents, tracked)
    if (!left.length) {
      assert(!table.some(p => record.peers.includes(p.pid)), '登记的 XPC PID 仍存在且身份已改变')
      return
    }
    if (i === 10 || i === 40) {
      for (const { pid } of left) {
        try { process.kill(pid, i === 10 ? 'SIGTERM' : 'SIGKILL') }
        catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    }
    if (i === 60) throw new Error('未能回收进程 ' + left.map(p => p.pid).join(','))
    await delay(50)
  }
}

async function sample(ctx, point, dueNs) {
  const { elapsed, record, contents, work, out } = ctx
  const shot = { point, processes: [], enumeratedNs: elapsed(), dueNs }
  record.shots.push(shot)
  const raw = join(work, 'footprint.json')
  rmSync(raw, { force: true })
  try {
    const group = owned(processTable(), record, contents, ctx.tracked)
    shot.processes = group.map(({ pid, type }) => ({ pid, type }))
    assert(group.some(p => p.pid === record.pid), '采样时缺少主进程')
    if (record.xpc) {
      assert(record.peers.length === 1 && group.some(p => p.pid === record.peers[0] && p.type === 'LXSourceHost.xpc'),
        '未登记或缺少本次 LXSourceHost.xpc')
    }
    if (dueNs) await waitUntil(ctx, dueNs)
    shot.monotonicNs = elapsed()
    if (dueNs) {
      shot.lateNs = shot.monotonicNs - dueNs
      assert(shot.lateNs < 250e6, '错过隐藏采样时间')
    }
    Object.assign(shot, await footprint(shot.processes, work))
    shot.endNs = elapsed()
    if (shot.status === 'ok') {
      const report = JSON.parse(readFileSync(raw))
      if (/^(hidden|released|reopen)/.test(point)) {
        const after = owned(processTable(), record, contents, ctx.tracked)
        assert.deepEqual(new Set(after.map(p => p.pid)), new Set(group.map(p => p.pid)), '内存采样期间进程组发生变化')
      }
      shot.details = group.map(p => ({ ...p, bytes: report.processes.find(row => row.pid === p.pid).footprint }))
      shot.rssBytes = group.reduce((sum, p) => sum + p.rssBytes, 0)
      shot.file = 'footprints/' + record.id + '-' + record.shots.length + '.txt'
      writeFileSync(join(out, shot.file), json({ ...shot, report }), { flag: 'wx' })
    }
  } catch (error) {
    delete shot.value
    Object.assign(shot, { status: cancellation ? 'cancelled' : 'failed', reason: error.message })
  }
  shot.monotonicNs ??= elapsed()
  shot.endNs ??= elapsed()
  return shot
}

async function waitUntil({ elapsed, child }, target) {
  while (elapsed() < target) {
    if (cancellation || child.exitCode !== null || child.signalCode) throw new Error('播放器提前退出')
    await delay(Math.min(100, Math.max(1, Math.floor((target - elapsed()) / 1e6))))
  }
}

function calibrate(sent, received, sync) {
  const mid = Math.floor((sent + received) / 2)
  return { sent, received, offsetNs: String(BigInt(mid) - BigInt(sync)), uncertaintyNs: received - mid }
}

async function startup(ctx) {
  const { child, record, elapsed } = ctx
  let sent
  for await (const line of createInterface({ input: child.stdout })) {
    const received = elapsed()
    const mark = JSON.parse(line)
    assert.equal(mark.pid, child.pid)
    if (sent === undefined) {
      sent = elapsed()
      child.stdin.write('sync\n')
    } else if (!record.calibration) {
      record.calibration = calibrate(sent, received, mark.syncNs)
      record.visible = await sample(ctx, 'interactive')
      child.stdin.write('hide\n')
    } else {
      assert(BigInt(mark.hiddenSampleNs) - BigInt(mark.hiddenCompleteNs) >= 6_000_000_000n, '隐藏不足 6 秒')
      record.mark = mark
      record.hidden6 = await sample(ctx, 'hidden6')
      record.hidden6.sinceHideNs = record.hidden6.monotonicNs -
        Number(BigInt(mark.hiddenCompleteNs) + BigInt(record.calibration.offsetNs))
      child.stdin.end('finish\n')
    }
  }
}

// 首开在报告后保留窗口，等待驻留采样。换词仍仅在操作期间取样。
async function list(ctx) {
  const { child, record, elapsed } = ctx
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const first = await lines.next()
  if (first.done) return
  assert.equal(first.value, '准备就绪')
  const sent = elapsed()
  const retain = record.id === 'open50k'
  if (retain) child.stdin.write('sync-memory\n')
  else child.stdin.end('sync\n')
  const sync = await lines.next()
  record.calibration = calibrate(sent, elapsed(), sync.value)
  let done
  const report = lines.next().then(result => { done = { ...result, received: elapsed() } },
    error => { done = { error } })
  do {
    await sample(ctx, 'foreground50k')
    await delay(25)
  } while (!done && !cancellation)
  await report
  if (done.error) throw done.error
  if (done.done) return
  record.mark = JSON.parse(done.value)
  listReadings(record.id, record, done.received)
  const relative = t => Number(BigInt(t) + BigInt(record.calibration.offsetNs))
  record.window = { startNs: relative(record.mark.opening.firstRowNs), endNs: done.received,
    warmupNs: record.mark.warmup && relative(record.mark.warmup.startNs) }
  if (retain) {
    record.window.residentNs = elapsed()
    for (let i = 0; i < 3; i++) {
      await waitUntil(ctx, record.window.residentNs + i * 200e6)
      await sample(ctx, 'foreground50k')
    }
    record.window.endNs = elapsed()
    child.stdin.end('finish\n')
  }
  record.frameReason = record.mark.frameReason
}

function listStats(record, beforeSearch = false) {
  const { startNs, endNs, warmupNs } = record.window
  const window = record.shots.filter(s => s.monotonicNs >= startNs && s.endNs <= (beforeSearch ? warmupNs : endNs))
  const issue = window.find(s => s.status !== 'ok')
  if (issue) return { steady: issue, peak: issue }
  if (!window.length) {
    const absent = missing('首行就绪后到探针退出前没有完整采样窗口')
    return { peak: absent, steady: absent }
  }
  const peak = window.reduce((a, b) => a.value > b.value ? a : b)
  const sorted = window.filter(s => s.monotonicNs >= (record.window.residentNs ?? startNs))
    .sort((a, b) => a.value - b.value)
  // 稳定值使用同一窗口的中位数。偶数时保留两个原始点，派生字节取整。
  const a = sorted[Math.floor((sorted.length - 1) / 2)], b = sorted[Math.floor(sorted.length / 2)]
  const steady = sorted.length < 2 ? missing('完整驻留采样点不足两个，稳定值证据不足')
    : { status: 'ok', processes: b.processes, monotonicNs: b.monotonicNs,
      value: Math.round((a.value + b.value) / 2), rssBytes: Math.round((a.rssBytes + b.rssBytes) / 2),
      middleFiles: [a.file, b.file] }
  return { count: sorted.length, peak, steady }
}

function observe(child, stderr, ctx) {
  const { record, elapsed } = ctx
  const end = stderr.lastIndexOf('\n') + 1
  for (const line of stderr.slice(ctx.cursor, end).split('\n')) {
    const match = /^LX_PLAYER_XPC_PID=(\d+)$/.exec(line)
    if (match) {
      const pid = Number(match[1])
      if (pid > 1 && pid <= 2147483647 && pid !== child.pid && !record.peers.includes(pid)) record.peers.push(pid)
    }
    if (!line.startsWith('{') || !line.includes('hidden')) continue
    try {
      const mark = JSON.parse(line)
      if (mark.point !== 'hidden') continue
      assert(!record.hidden && Number(mark.pid) === child.pid && /^\d+$/.test(mark.monotonicNs), '隐藏标记异常')
      record.hidden = { ...mark, receivedNs: elapsed() }
    } catch (error) { ctx.markerError = error }
  }
  ctx.cursor = end
}

async function nextWindowMark(ctx, lines, point) {
  const { done, value } = await lines.next()
  if (done) {
    // stdout 与 stderr 可以先后关闭。让 run 等待进程退出，再使用完整的探针诊断。
    ctx.missingWindowMark = '窗口在第 ' + (ctx.record.reopens.length + 1) + ' 次 ' + point + ' 前退出'
    return
  }
  const mark = JSON.parse(value)
  assert(mark.point === point && Number(mark.pid) === ctx.child.pid, '窗口标记无效')
  return mark
}

function checkWindowExit(ctx, result) {
  if (!ctx.missingWindowMark) return
  const diagnostic = result.stderr.split('\n').findLast(line => line.startsWith('播放探针失败，'))
  throw new Error(ctx.missingWindowMark + '，' + (diagnostic || '探针退出码 ' + result.code))
}

async function player(ctx) {
  const { record, child, elapsed } = ctx
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  while (!record.hidden && !ctx.markerError && child.exitCode === null && !child.signalCode && !cancellation) {
    const range = record.requests.find(r => r.status === 206 && !r.closed)
    if (range && !record.streaming) {
      record.streaming = await sample(ctx, 'mediaReady')
      record.streaming.duringRange = !range.closed && !record.hidden
    }
    await delay(10)
  }
  if (ctx.markerError) throw ctx.markerError
  if (record.hidden) {
    // 单向标记仅使用接收端的相对时钟，不跨时钟原点相减。各点独立定时，提前枚举 PID。
    for (const s of seconds.filter(s => s < hold)) {
      const due = record.hidden.receivedNs + s * 1e9
      await waitUntil(ctx, due - 50e6)
      const shot = await sample(ctx, 'hidden' + s, due)
      shot.sinceMarkerNs = shot.monotonicNs - record.hidden.receivedNs
      assert(elapsed() < record.hidden.receivedNs + hold * 1e9, '采样超出驻留窗口')
    }
  }
  if (record.withWindow && record.hidden) {
    record.reopens = []
    for (let i = 1; i <= 20; i++) {
      if (!await nextWindowMark(ctx, lines, 'released')) return
      const released = await sample(ctx, 'released/' + i)
      child.stdin.write('reopen\n')
      const mark = await nextWindowMark(ctx, lines, 'reopen')
      if (!mark) return
      assert(/^\d+$/.test(mark.durationNs) && Number.isSafeInteger(+mark.durationNs), '窗口重开时长无效')
      const visible = await sample(ctx, 'reopen/' + i)
      record.reopens.push({ released, visible, latencyMs: +mark.durationNs / 1e6 })
      child.stdin.write(i === 20 ? 'finish\n' : 'hide\n')
    }
  }
  const { value } = await lines.next()
  if (value) record.mark = JSON.parse(value)
}

function verifyPlayer(record) {
  const m = record.mark
  assert(m && m.pid === record.pid && m.adapterKind === 'prototypeFixtureAdapter' && m.loadedRows === 50000 && m.matches === 33335,
    '播放探针样本不符')
  assert(m.sourceMode === (record.xpc ? 'xpc' : 'memory') && m.sourceRequests === 2 &&
    m.transport === (record.stream ? 'OnlineStreamPlayer' : 'memory'), '音源或流模式异常')
  if (record.xpc) assert(m.hostFault === 'killed' && record.peers.length === 1 && record.peers[0] === m.hostPID,
    'XPC 握手、驻留与退出报告不一致')
  assert(m.initialOutput === 'offline' && m.output === 'offline' && m.renderedFrames > m.streamFrames &&
    m.streamFrames > 0 && m.pcmPeak > 0 && m.driverStarts === 4, '离线 PCM 或起播校验失败')
  assert(record.hidden && m.hiddenNs === String(record.hidden.monotonicNs) &&
    BigInt(m.resumedNs) - BigInt(m.hiddenNs) >= BigInt(hold) * 1_000_000_000n, '驻留时长或标记错误')
  if (record.stream) assert.deepEqual(record.requests.map(r => [r.status, r.start]),
    [[200, 0], [206, 2800044], [200, 0], [206, 2800044]], '180 秒 WAV 请求或定位偏移不符')
  assert.equal(m.window, Boolean(record.withWindow), '实际窗口模式不符')
}

async function measure(record, work, out, contents) {
  const fixtures = join(contents, 'Resources/Fixtures')
  const ctx = { record, work, out, contents, cursor: 0, tracked: new Map() }
  let server
  try {
    let probe, flags
    if (record.id === 'emptyStartup') {
      probe = startup
      flags = ['--startup-probe', '--hide-seconds', '6']
    } else if (record.id === 'open50k' || record.id === 'search20') {
      probe = list
      flags = ['--list-probe', '--scenario', record.id, '--round', '1', '--fixtures', join(work, 'pages')]
    } else {
      probe = player
      flags = ['--player-probe', '--source-mode', record.xpc ? 'xpc' : 'memory', '--hold-seconds', String(hold)]
      if (!record.withWindow) flags.push('--headless')
      if (record.stream) {
        const wav = readFileSync(join(fixtures, 'runtime/180.wav'))
        server = createServer((req, res) => media(req, res, wav, record.requests))
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        flags.push('--stream-port', String(server.address().port))
      }
    }
    record.flags = flags.map(arg => arg === join(work, 'pages') ? 'pages' : arg)
    const start = now()
    ctx.elapsed = () => Number(now() - start)
    const result = await run([join(contents, 'MacOS/LXMusicNative'), ...flags], {
      timeout: (probe === player ? hold + 70 : 40) * 1000,
      env: { TMPDIR: work + '/', LX_NATIVE_DATA_DIR: join(work, record.id), LX_NATIVE_PROBE_CONTROL: '1' },
      onStderr: (child, stderr) => observe(child, stderr, ctx),
      async interact(child) {
        ctx.child = child
        record.pid = child.pid
        await probe(ctx)
      },
    })
    record.exitCode = result.code
    checkWindowExit(ctx, result)
    if (result.code === 77) return missing('当前无可用图形会话')
    if (record.mark?.hostFault === 'hostUnavailable') return missing('真实 XPC 不可用，探针只执行了本地隔离检查')
    if (result.code) throw new Error(result.stderr.trim().split('\n').at(-1) || '探针退出码 ' + result.code)
    assert(record.mark, '探针缺少完成报告')
    if (probe === player) {
      if (record.withWindow && record.mark.window === false) return missing('窗口探针回落到无头模式')
      verifyPlayer(record)
    } else if (probe === list) {
      record.stats = listStats(record)
      if (record.id === 'search20') record.beforeSearch = listStats(record, true)
    } else {
      assert(record.hidden6, '空库未完成隐藏')
      assert(record.shots.every(s => s.processes.length === 1), '空库存在额外进程或未能确认归属')
    }
    return { status: 'ok' }
  } catch (error) {
    if (cancellation) return { status: 'cancelled', reason: cancellation.signal }
    if (error.syscall === 'listen' && ['EPERM', 'EACCES'].includes(error.code)) return missing('回环端口不可用')
    return { status: 'failed', reason: error.message }
  } finally {
    server?.close()
    server?.closeAllConnections()
    record.elapsedNs = ctx.elapsed?.() ?? 0
    if (record.pid) {
      await reap(ctx)
      record.exitVerified = true
    }
  }
}

function plan() {
  const jobs = [
    { id: 'emptyStartup' }, { id: 'open50k' }, { id: 'search20' },
    { id: 'memory' }, { id: 'xpc', xpc: true }, { id: 'stream', xpc: true, stream: true },
  ]
  if (args['with-window']) jobs.push({ id: 'window', xpc: true, stream: true, withWindow: true })
  return jobs.map(job => ({ ...job, round: 1, peers: [], requests: [], shots: [] }))
}

function reading(record, shot) {
  if (record.status !== 'ok') return { status: record.status, reason: record.reason }
  return shot ?? missing('冒烟模式未覆盖该时点')
}

function summarize(runs, electron, out) {
  const rows = []
  const [empty, open, search, memory, xpc, stream, window] = runs
  function add(record, scenario, point, shot, metric = 'footprint') {
    const { status, value, reason } = reading(record, shot)
    rows.push({ schemaVersion: 1, scenario, build: 'native-macos Release', commit: args.commit, round: 1,
      point, monotonicNs: shot?.monotonicNs ?? record.elapsedNs ?? 0,
      cache: scenario === 'search20' || point.startsWith('reopen/') ? 'warm' : 'cold', audioOutput: 'none',
      outputPath: basename(out), processGroup: 'C04-' + record.id, processes: shot?.processes ?? [],
      metric, unit: metric === 'footprint' ? 'bytes' : 'ms', status,
      ...(status === 'ok' ? { value } : { reason }) })
  }
  add(empty, 'emptyStartup', 'interactive', empty.visible)
  add(empty, 'emptyStartup', 'hidden6', empty.hidden6)
  for (const record of [open, search]) {
    for (const point of ['steady', 'peak']) add(record, record.id, point, record.stats?.[point])
  }

  const differences = {}
  function delta(name, left, right) {
    if (left?.status === 'ok' && right?.status === 'ok') {
      differences[name] = { footprintBytes: left.value - right.value, rssBytes: left.rssBytes - right.rssBytes }
    } else differences[name] = missing('缺少有效对照点')
  }
  const visible = reading(empty, empty.visible)
  delta('visibleMinusHidden6', visible, reading(empty, empty.hidden6))
  const listOnly = reading(open, open.stats?.steady)
  const preSearch = reading(search, search.beforeSearch?.steady)
  delta('open50kMinusVisible', listOnly, visible)
  delta('preSearch50kMinusVisible', preSearch, visible)
  delta('search20MinusPreSearch', reading(search, search.stats?.steady), preSearch)
  const comparisons = []
  const hidden = (record, s) => record.shots.find(shot => shot.point === 'hidden' + s)
  for (const [index, record] of runs.slice(3).entries()) {
    for (const s of seconds) {
      // 离线消费端不等于数字回环。用 localPlayback 记录真实负载，变体编号只用于区分进程。
      add(record, 'localPlayback', 'hidden' + s + (record === stream ? '' : '/' + (index + 1)), hidden(record, s))
    }
    if (record.stream) {
      const active = record.streaming
      add(record, 'controlledOnline', record === stream ? 'mediaReady' : 'mediaReady/2',
        active?.duringRange || active?.status === 'failed' ? active : missing('没有完整落在 Range 传输内的读数'))
    }
  }
  const gap = 'C03 固定搜索 Track，隐藏时为 local_5、离线 PCM，缺少未搜索且持续实际输出的负载'
  const active = stream.streaming
  if (active?.duringRange) {
    delta('rangeMinusHidden5', reading(stream, active), reading(stream, hidden(stream, 5)))
  } else differences.rangeMinusHidden5 = missing('缺少传输中完整采样窗口')
  for (const s of seconds) {
    const base = reading(memory, hidden(memory, s))
    const host = reading(xpc, hidden(xpc, s))
    const player = reading(stream, hidden(stream, s))
    const point = 'hidden' + s
    delta(point + '.xpcMinusOpen50k', host, listOnly)
    delta(point + '.xpcMinusMemory', host, base)
    delta(point + '.streamMinusXpc', player, host)
    if (window) delta(point + '.windowMinusHeadless', reading(window, hidden(window, s)), player)
    if (s > 5) delta(point + '.streamMinusHidden5', player, reading(stream, hidden(stream, 5)))
    for (const [name, values] of Object.entries(electron.legacyMiB)) {
      const referenceMiB = values[seconds.indexOf(s)]
      const row = { name, point, referenceMiB, paired: false }
      if (name !== 'paused' && player.status === 'ok') {
        const nativeMiB = player.value / MiB
        const savingPercent = 100 * (1 - nativeMiB / referenceMiB)
        Object.assign(row, { nativeMiB, savingPercent, referenceOnly: true,
          ...(s === 150 ? { atLeast50Percent: savingPercent >= 50, atMost100MiB: nativeMiB <= 100 } : {}) })
      } else row.reason = name === 'paused' ? '缺少暂停驻留' : player.reason
      comparisons.push(row)
    }
    add(stream, 'backgroundSource', point, missing(gap))
    add(stream, 'pausedHidden', point, missing('探针短暂停后立即恢复，无暂停隐藏驻留窗口'))
  }
  if (window?.reopens?.length) {
    for (const [index, { released, visible, latencyMs }] of window.reopens.entries()) {
      const point = 'reopen/' + (index + 1)
      add(window, 'localPlayback', point, visible)
      add(window, 'localPlayback', point, { status: 'ok', value: latencyMs,
        processes: visible.processes, monotonicNs: visible.monotonicNs }, 'latency')
      delta(point, reading(window, visible), reading(window, released))
    }
  } else {
    for (const metric of ['footprint', 'latency']) {
      add(window ?? stream, 'localPlayback', 'reopen', missing('未完成带窗口的释放重开测量'), metric)
    }
  }
  const targets = {}
  for (const [scenario, point, limitMiB] of [['emptyStartup', 'hidden6', 60], ['search20', 'steady', 150],
    ['backgroundSource', 'hidden150', 100]]) {
    const row = rows.find(r => r.scenario === scenario && r.point === point)
    targets[scenario] = { point, limitMiB, status: row.status, ...(row.status === 'ok'
      ? { measuredMiB: row.value / MiB, withinLimit: row.value <= limitMiB * MiB } : { reason: row.reason }) }
  }
  const foreground50k = {
    scenario: 'search20', adapterKind, window: search.window, count: search.stats?.count,
    steady: reading(search, search.stats?.steady), peak: reading(search, search.stats?.peak),
    frameReason: search.frameReason,
  }
  return { rows, foreground50k, differences, comparisons, targets }
}

function archive(out, runs, electron, metadata) {
  const { rows, ...summary } = summarize(runs, electron, out)
  const file = join(out, 'samples.jsonl')
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' })
  writeFileSync(join(out, 'summary.json'), json({ ...metadata, electron, ...summary, runs }), { flag: 'wx' })
  console.log(exec(process.execPath, join(contracts, 'validate_benchmark_jsonl.mjs'), file))
  return rows
}

function stage(work, source) {
  assert.equal(basename(source), 'LXMusic.app', '请指定规范化的 Release LXMusic.app')
  const app = join(work, 'LXMusic.app')
  exec('/usr/bin/ditto', resolve(source), app)
  exec('/usr/bin/codesign', '--verify', '--deep', '--strict', app)
  const contents = join(app, 'Contents')
  const service = join(contents, 'XPCServices/LXSourceHost.xpc')
  const rights = exec('/usr/bin/codesign', '-d', '--entitlements', '-', '--xml', service)
  const entitlements = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: rights }))
  assert.deepEqual(entitlements, { 'com.apple.security.app-sandbox': true })
  execFileSync(process.execPath, ['Scripts/player_fixtures.mjs', join(contents, 'Resources/Fixtures')], { cwd: native })
  return contents
}

async function check(work, electron) {
  const table = [
    [50, 1, 50, '/copy/MacOS/LXMusicNative'], [51, 1, 51, 'LXSourceHost'],
    [52, 51, 52, 'GPU'], [53, 1, 53, 'LXSourceHost'], [54, 50, 50, 'audio'],
  ].map(([pid, parent, group, path]) => ({ pid, parent, group, path, rssBytes: 10 }))
  const runs = plan()
  const r = runs[5]
  r.pid = 50
  const ctx = { cursor: 0, record: r, elapsed: () => 100 }
  observe(r, 'LX_PLAYER_XPC_PID=5', ctx)
  observe(r, 'LX_PLAYER_XPC_PID=51\n{"point":"hidden","pid":"50","monotonicNs":"99"}\nLX_PLAYER_XPC_PID=51\n', ctx)
  assert.equal(r.hidden.receivedNs, 100)
  assert.deepEqual(r.peers, [51])
  const windowProbe = { child: { pid: 50 }, record: { reopens: Array(8) } }
  const lines = { next: async () => ({ done: true }) }
  assert.equal(await nextWindowMark(windowProbe, lines, 'reopen'), undefined)
  assert.throws(() => checkWindowExit(windowProbe, { code: 1, stderr: '播放探针失败，缺少重开指令\n' }),
    /第 9 次 reopen 前退出，播放探针失败，缺少重开指令/)
  assert.throws(() => checkWindowExit(windowProbe, { code: 0, stderr: '' }),
    /第 9 次 reopen 前退出，探针退出码 0/)
  const group = owned(table, r, '/copy')
  assert.deepEqual(group.map(p => p.pid), [50, 51, 52, 54])
  const processes = group.map(({ pid, type }) => ({ pid, type }))
  const report = { processes: group.map(p => ({ pid: p.pid, footprint: 20 * MiB, dirty: 456, swapped: 789 })) }
  const total = sumFootprint([...processes, processes[0]], report)
  assert.equal(total.value, 80 * MiB)
  assert.throws(() => sumFootprint(processes, { processes: [] }), /缺失 PID/)
  const wav = Buffer.alloc(2880044)
  wav.writeUInt32BE(1234, 2800044)
  const chunks = []
  const sink = new Writable({ write(chunk, _, next) { chunks.push(chunk); next() } })
  sink.writeHead = code => assert.equal(code, 206)
  media({ method: 'GET', headers: { host: 'media.example.invalid', range: 'bytes=2800044-' },
    url: 'http://media.example.invalid/media.wav' }, sink, wav, [])
  await once(sink, 'finish')
  assert.deepEqual(Buffer.concat(chunks), wav.subarray(2800044))
  for (const [range, status] of [[undefined, 200], ['bytes=2800044-', 206], ['bytes=0-1', 206],
    ['bytes=2880044-', 416], ['bytes=2-1', 416], ['bytes=1-2,4-5', 416]]) {
    let close, code, headers
    const response = { writeHead(c, h) { code = c; headers = h; return this }, end() {}, once(_, cb) { close = cb } }
    media({ method: 'GET', headers: { host: 'media.example.invalid', range }, url: '/media.wav' }, response, wav, [])
    close?.()
    assert.equal(code, status)
    if (range === 'bytes=2800044-') {
      assert.equal(headers['Content-Length'], 80000)
      assert.equal(headers['Content-Range'], 'bytes 2800044-2880043/2880044')
    }
  }
  for (const run of runs) {
    run.status = 'ok'
    run.shots = seconds.map(s => ({ ...total, point: 'hidden' + s, monotonicNs: s * 1e9, rssBytes: 100 }))
  }
  runs[0].hidden6 = runs[0].visible = total
  runs[1].status = 'failed'
  runs[1].reason = '合成失败'
  runs[2].window = { startNs: 0, endNs: 10 }
  runs[2].shots = [2, 6, 4, 12].map(value => ({ ...total, value, monotonicNs: 1, endNs: 2, rssBytes: 30 }))
  runs[2].stats = listStats(runs[2])
  assert.equal(runs[2].stats.steady.value, 5)
  assert.equal(runs[2].stats.peak.value, 12)
  const open = { ...runs[2], window: { startNs: 0, residentNs: 3, endNs: 10 }, shots: [...runs[2].shots] }
  assert.equal(listStats(open).steady.status, 'unmeasured')
  open.shots.push({ ...total, monotonicNs: 4, endNs: 5, value: 6, rssBytes: 30 })
  assert.equal(listStats(open).steady.status, 'unmeasured')
  open.shots.push({ ...total, monotonicNs: 6, endNs: 7, value: 8, rssBytes: 30 })
  assert.equal(listStats(open).steady.value, 7)
  assert.equal(listStats(open).peak.value, 12)
  const { comparisons } = summarize(runs, electron, work)
  const window = { ...runs[5], id: 'window', withWindow: true,
    reopens: [{ released: { ...total, rssBytes: 77 }, visible: { ...total, value: 90 * MiB, rssBytes: 88 },
      latencyMs: 7.25 }] }
  const reopened = summarize([...runs.slice(0, 6), window], electron, work)
  const points = reopened.rows.filter(row => row.point === 'reopen/1')
  assert.deepEqual(points.map(row => [row.metric, row.value]), [['footprint', 90 * MiB], ['latency', 7.25]])
  assert.equal(reopened.differences['reopen/1'].footprintBytes, 10 * MiB)
  assert(summarize(runs.slice(0, 6), electron, work).rows.filter(row => row.point === 'reopen')
    .every(row => row.status === 'unmeasured'))
  assert(comparisons.find(c => c.name === 'playingNoSearch' && c.point === 'hidden150').savingPercent > 50)
  const rows = archive(work, runs, electron, { synthetic: true })
  assert(rows.filter(row => row.scenario === 'backgroundSource').every(row => row.status === 'unmeasured'))
  console.log('C04 离线自检通过，合成读数仅供验证')
}

async function main() {
  const root = realpathSync(tmpdir())
  assert(!root.split('/').some(s => s.toLowerCase() === 'lx-music-desktop'), '请先将 TMPDIR 设为独立系统临时目录')
  assert(/^[a-f0-9]{7,40}$/.test(args.commit), '请提供构建提交哈希')
  assert(!args.check || args.out === undefined, '自检不写正式归档')
  const electron = references(args['electron-raw'])
  const work = mkdtempSync(join(root, 'lx-native-c04-'))
  try {
    if (args.check) {
      if (args.app) stage(work, args.app)
      return await check(work, electron)
    }
    const contents = stage(work, args.app ?? join(native, '.derived-data/Build/Products/Release/LXMusic.app'))
    const out = args.out === undefined ? mkdtempSync(join(root, 'lx-c04-results-')) : safePath(args.out)
    mkdirSync(out, { recursive: true, mode: 0o700 })
    assert.equal(readdirSync(out).length, 0, '输出目录必须为空')
    mkdirSync(join(out, 'footprints'))
    console.log('output=' + out)
    const metadata = {
      startedAt: new Date().toISOString(), commit: args.commit, collectorCommit: commit,
      executableSHA256: hash(join(contents, 'MacOS/LXMusicNative')),
      fixtureManifestSHA256: hash(join(native, 'Tests/Fixtures/manifest.json')),
      node: process.version, kernel: release(), arch: arch(), macOS: exec('/usr/bin/sw_vers', '-productVersion'),
      databaseSHA256: preparePlaylistDatabase(join(contents, 'Resources/Fixtures'), join(work, 'pages')),
      adapterKind, playerAdapterKind: 'prototypeFixtureAdapter', holdSeconds: hold, quick: Boolean(args.quick),
      clock: '各进程拉起前 hrtime.bigint 取零点。播放器按 stderr 完整行到达起算，单向管道延迟未知。',
      output: '离线 PCM，无设备输出。隐藏前已搜索 Track 并切换至本地 local_5。',
    }
    const runs = plan()
    let blocked
    try { processTable() } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOENT'].includes(error.code)) throw error
      blocked = '无法完整枚举进程 ' + error.code
    }
    for (const record of runs) {
      record.startedAt = new Date().toISOString()
      try {
        const result = cancellation ? { status: 'cancelled', reason: cancellation.signal }
          : blocked ? missing(blocked) : await measure(record, work, out, contents)
        Object.assign(record, result)
      } catch (error) {
        blocked = '清理复核失败，停止后续启动 ' + error.message
        Object.assign(record, { status: 'failed', reason: blocked })
      }
      console.log(record.id, record.status, record.reason ?? '')
    }
    const rows = archive(out, runs, electron, metadata)
    if (blocked || rows.some(row => row.status === 'failed') || !rows.some(row => row.status === 'ok')) process.exitCode = 1
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  if (cancellation) process.exitCode = cancellation.code
}
