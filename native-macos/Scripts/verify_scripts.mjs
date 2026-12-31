import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { probeFootprint, sumFootprint } from './footprint.mjs'
import { adapterKind, isScroll, listPoints, listReadings } from './list.mjs'
import fixture from '../../tests/library-perf-fixture.cjs'
import { appProcesses, usageDelta } from './startup.mjs'
import { app, commit, contracts, native, run, runTest, signalGroup } from './runner.mjs'

const self = [process.execPath, 'Scripts/verify_scripts.mjs']
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const lines = text => text.trim().split('\n').map(line => JSON.parse(line))
const gone = pid => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })

async function worker(mode) {
  assert.match(tmpdir(), /\/lx-test-[^/]+$/)
  writeFileSync(join(tmpdir(), 'probe'), mode, { flag: 'wx' })
  const sleeper = spawn('/bin/sleep', [mode === 'wait' ? '30' : '0.1'])
  await once(sleeper, 'spawn')
  console.log(JSON.stringify({ ready: true, worker: process.pid, sleeper: sleeper.pid, work: tmpdir() }))
  await once(sleeper, 'close')
  if (mode === 'fail') {
    console.error('P0-06 故意失败')
    process.exitCode = 23
  }
}

async function control(mode, signal, expected, code) {
  let sent = false
  const result = await run([...self, '--case', mode], {
    capture: true, timeout: 8000,
    onOutput(child, text) {
      if (signal && !sent && text.includes('"ready":true')) sent = child.kill(signal)
    },
  })
  const logs = lines(result.stdout)
  const ready = logs.find(log => log.ready)
  const last = logs.at(-1)
  assert.equal(result.code, code, result.stderr)
  assert.equal(last.exitCode, code)
  assert.equal(last.status, expected)
  assert.equal(last.commit, commit)
  if (code) assert.ok(last.reason.trim())
  if (signal) assert.ok(sent && last.reason === signal)
  if (mode === 'fail') assert.match(result.stderr, /故意失败/)
  assert.ok(ready)
  for (const pid of [result.pid, ready.worker, ready.sleeper]) gone(pid)
  assert.equal(signalGroup(ready.worker, 0), false)
  assert.equal(existsSync(ready.work), false)
  console.log(JSON.stringify({ ...last, mode, pids: [result.pid, ready.worker, ready.sleeper], remaining: 0, cleaned: true }))
}

function checkFootprint() {
  const targets = [{ pid: 1, type: 'main' }, { pid: 2, type: 'xpc' }, { pid: 1, type: 'main' }]
  const report = { processes: [{ pid: 1, footprint: 9, categories: { heap: { dirty: 8, swapped: 3 } } },
    { pid: 2, footprint: 4 }, { pid: 3, footprint: 7 }] }
  assert.deepEqual(sumFootprint(targets, report), { processes: targets.slice(0, 2), status: 'ok', value: 13 })
  const reading = sumFootprint(targets, report, { breakdown: true })
  assert.deepEqual(reading.bytesByPID, { 1: 9, 2: 4 })
  assert.throws(() => sumFootprint(targets, { processes: report.processes.slice(1) }), /缺失 PID/)
  assert.throws(() => sumFootprint([...targets, { pid: 1, type: 'gpu' }], report), /角色冲突/)
  assert.throws(() => sumFootprint(targets, { processes: [{ pid: 1 }] }), /无效 footprint/)
}

function checkStartup() {
  const table = '7 1 7 /tmp/空 窗口\n8 7 8 child\n9 8 9 grandchild\n10 1 7 helper\n11 1 11 LXSourceHost\n12 1 12 other'
  const group = appProcesses(table, 7)
  assert.deepEqual(group.map(p => p.pid), [7, 8, 9, 10, 11])
  assert.equal(group.at(-1).type, 'LXSourceHost.xpc')
  assert.throws(() => appProcesses(table, 13), /缺少主进程/)
  const before = { cpuUserMs: 1, cpuSysMs: 3, wakeups: 2 }
  const after = { cpuUserMs: 41, cpuSysMs: 23, wakeups: 5 }
  const usage = usageDelta({ before, after }, 6e9)
  assert.equal(usage.cpu.value, 1)
  assert.equal(usage.wakeups.value, 3)
  assert.throws(() => usageDelta({ before: after, after: before }, 6e9), /无效计数/)
  assert.equal(usageDelta({ before, after: {} }, 6e9).wakeups.status, 'unmeasured')
}

// 仅构造管道协议样例，不运行应用，不计作性能测量。
async function checkListContracts(work) {
  const samples = []
  for (const [scenario, points] of listPoints) {
    const event = (index, point, start) => {
      const track = fixture.b0Track(index, true)
      return { point, keyword: index ? '曲目 ' + index : '', firstID: track.id,
        startNs: String(start), firstRowNs: String(start + 2000000), firstRow: 2,
        queryMs: 0.25, matches: index ? 11 : 50000 }
    }
    const mark = {
      scenario, pid: 42, round: 1, adapterKind: 'sqliteLibraryAdapter', paged: true, loadedRows: 50000,
      firstPageRows: 100, firstOrder: 1024, lastOrder: 51200000, maxResidentRows: 200,
      lastID: 'wy_49999', databaseOpenMs: 40, metadataMs: 1,
      cancelled: 3, selectionStatus: 'valid', createdRows: 16, createdCells: 64, reusedRows: 8, reusedCells: 32,
      opening: event(0, 'firstRow', 1000000), firstFrame: 4, firstFrameNs: '5000000',
      warmup: scenario === 'search20' ? event(4567, 'firstRow', 200000000) : undefined,
      searches: scenario === 'open50k' ? [] : points.map((point, i) =>
        event((scenario === 'pasteCold' ? 4567 : 4568) + i, point, 210000000 + i * 3000000)),
    }
    const record = { pid: 42, round: 1, mark, calibration: { sent: 1, offsetNs: '-10' } }
    const convert = () => listReadings(scenario, record, 300000000)
    const readings = convert()
    for (const [key, bad] of Object.entries({
      adapterKind: 'prototypeFixtureAdapter', firstPageRows: 50000,
      firstOrder: 0, lastOrder: 49999, maxResidentRows: 300, databaseOpenMs: 0, metadataMs: 3,
    })) {
      const good = mark[key]
      mark[key] = bad
      assert.throws(convert, /适配器|分页|装载/)
      mark[key] = good
    }
    assert.deepEqual(Object.keys(readings), points)
    for (const point of points) {
      assert.equal(readings[point].value, point === 'firstFrame' ? 4 : 2)
      samples.push({ schemaVersion: 1, scenario, commit, build: 'native-macos Release', round: 1,
        cache: scenario === 'search20' ? 'warm' : 'cold', audioOutput: 'none', outputPath: '合成协议自检',
        processGroup: '列表自检', point, metric: 'latency', unit: 'ms', ...readings[point] })
    }
    mark.lastID = '错误'
    assert.throws(convert, /尾行/)
    mark.lastID = 'wy_49999'
    if (scenario === 'open50k') {
      for (const hz of [60, 120]) {
        const key = 'scroll' + hz
        const intervals = Array(20 * hz).fill(1000 / hz)
        const scroll = { hz, height: 400, max: 8000, finalY: 0, intervals }
        const probe = change => listReadings(key, { ...record, mark: { ...mark, scenario: key,
          scroll: { ...scroll, ...change } } }, 21e9)
        assert.equal(probe({}).frames.value, 20 * hz)
        assert.equal(probe({}).missedFrames.value, 0)
        assert.equal(probe({ reason: '无屏幕' }).frames.status, 'unmeasured')
        assert.throws(() => probe({ hz: 75 }), /刷新率/)
        assert.throws(() => probe({ finalY: 20 }), /滚动轨迹/)
      }
      mark.frameReason = '未取得显示刷新回调'
      assert.throws(convert, /未测首帧/)
      delete mark.firstFrame
      delete mark.firstFrameNs
      assert.equal(convert().firstFrame.status, 'unmeasured')
    } else {
      const row = mark.searches.at(-1)
      row.matches--
      assert.throws(convert, /首行/)
      row.matches++
      const original = row.keyword
      row.keyword = 'Track 4567'
      assert.throws(convert, /首行/)
      row.keyword = original
      mark.searches.at(-1).firstID = '旧结果'
      assert.throws(convert, /首行/)
      mark.searches.pop()
      assert.throws(convert, /次数/)
    }
  }
  assert.equal(samples.length, 23)
  const path = join(work, '列表协议自检.jsonl')
  writeFileSync(path, samples.map(row => JSON.stringify(row) + '\n').join(''), { flag: 'wx' })
  const validation = await run([process.execPath, join(contracts, 'validate_benchmark_jsonl.mjs'), path])
  assert.equal(validation.code, 0)
}

// 工作树内的隔离自检使用 bench 自动分配的临时归档，保留正式 --out 的仓外限制。
async function verifyBench(work, args, directory, timeout, temp = work) {
  const automatic = work.startsWith(dirname(native) + '/')
  const output = automatic ? [] : ['--out', directory]
  const result = await run(['Scripts/bench.sh', ...args, ...output],
    { capture: true, env: { TMPDIR: temp }, timeout })
  if (!automatic) return { result, dir: directory }
  const dir = result.stdout.match(/^output=(.+)$/m)?.[1]
  assert.ok(dir && dirname(dir) === temp && basename(dir).startsWith('lx-bench-'), result.stderr)
  return { result, dir }
}

async function checkDirectoryErrors(work) {
  if (!existsSync(app)) return
  const blocked = join(work, '只读')
  mkdirSync(blocked, { mode: 0o500 })
  try {
    for (const dir of ['relative', blocked]) {
      const result = await run([app, '--startup-probe'], { capture: true, env: { LX_NATIVE_DATA_DIR: dir } })
      assert.equal(result.code, 1)
      assert.match(result.stderr, /LX_NATIVE_DATA_DIR 初始化失败/)
      gone(result.pid)
    }
  } finally {
    chmodSync(blocked, 0o700)
  }
  const link = join(work, '链接')
  symlinkSync(work, link)
  const { result, dir } = await verifyBench(work, ['firstInstall'], join(work, '启动失败'), 15000, link)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  const [record] = read(join(dir, 'environment.json')).rounds
  gone(record.pid)
  assert.equal(signalGroup(record.pid, 0), false)
  for (const row of lines(readFileSync(join(dir, 'samples.jsonl'), 'utf8'))) {
    assert.equal(row.status, 'failed')
    assert.match(row.reason, /LX_NATIVE_DATA_DIR 初始化失败/)
    assert.ok(!('value' in row))
  }
  console.log('非法路径、只读路径、符号链接失败归档及进程清理通过')
}

async function checkLifecycle(work) {
  if (!existsSync(app)) return
  const result = await run([app, '--lifecycle-check'], {
    capture: true, timeout: 15000, env: { LX_NATIVE_DATA_DIR: join(work, '全新 数据') },
  })
  gone(result.pid)
  if (result.code === 77) {
    assert.match(result.stderr, /无可用图形会话/)
    console.log('生命周期自检未测，当前无可用图形会话')
    return
  }
  assert.equal(result.code, 0, result.stderr)
  const events = ['数据目录已就绪', 'NSApplication 已初始化', '主窗口可见', '主窗口已关闭', '通过菜单重开', '应用即将退出']
  const output = result.stdout.trim().split('\n')
  assert.ok(events.every((event, i) => output[i]?.startsWith(event)), result.stdout)
  const fixtures = join(dirname(app), '../Resources/Fixtures')
  for (const command of ['finish', 'abort']) {
    const directory = join(work, '列表退出-' + command)
    let report = ''
    const probe = await run([app, '--list-probe', '--scenario', 'open50k', '--fixtures', fixtures], {
      timeout: 40000, env: { LX_NATIVE_DATA_DIR: directory, LX_NATIVE_PROBE_CONTROL: '1' },
      async interact(child) {
        child.stdin.end('sync-memory\n' + command + '\n')
        child.stdout.setEncoding('utf8')
        for await (const chunk of child.stdout) report += chunk
      },
    })
    gone(probe.pid)
    assert.equal(probe.code, command === 'finish' ? 0 : 1, probe.stderr)
    if (command === 'abort') assert.match(probe.stderr, /首开内存采样中断/)
    const mark = JSON.parse(report.trim().split('\n').at(-1))
    assert.equal(mark.adapterKind, adapterKind)
    assert.equal(mark.firstPageRows, 100)
    assert.deepEqual(readdirSync(directory), [])
  }
  console.log('生命周期自检通过')
}

async function checkEntries(work) {
  const bench = 'Scripts/bench.sh'
  for (const command of [['Scripts/test.sh', 'unknown'], [bench, 'unknown'], [bench, 'effects', '--round', '0'],
    [bench, 'coldLaunch', '--rounds', '0'], [bench, 'coldLaunch', '--round', '2147483647', '--rounds', '2']]) {
    const result = await run(command, { capture: true })
    assert.equal(result.code, 2)
    assert.match(result.stderr, /用法/)
  }
  const scenarios = read(join(contracts, 'benchmark-sample.schema.json')).properties.scenario.enum
  assert.equal(scenarios.length, 19)
  const files = []
  for (const id of scenarios) {
    const rounds = id === 'coldLaunch' ? 2 : 1
    const { result, dir } = await verifyBench(work, [id, '--round', '2', '--rounds', String(rounds)],
      join(work, '第 2 轮', id), 90000)
    assert.equal(result.code, 0, result.stderr + result.stdout)
    const manifest = read(join(dir, 'environment.json'))
    assert.equal(manifest.commit, commit)
    const file = join(dir, 'samples.jsonl')
    const rows = lines(readFileSync(file, 'utf8'))
    const startup = ['coldLaunch', 'firstInstall', 'emptyStartup'].includes(id)
    const list = listPoints.has(id)
    assert.deepEqual(manifest.rounds.map(r => r.round), rounds === 2 ? [2, 3] : [2])
    if (list) {
      assert.equal(manifest.adapterKind, adapterKind)
      assert.deepEqual(rows.map(row => row.point), listPoints.get(id))
      assert.equal(manifest.firstRow.requests, id === 'search20' ? 20 : 1)
      const valid = rows.filter(row => row.status === 'ok' && row.point.startsWith('firstRow'))
      assert.equal(manifest.firstRow.valid, valid.length)
      if (valid.length) assert.equal(manifest.firstRow.maxMs, Math.max(...valid.map(row => row.value)))
      if (id === 'open50k') assert.equal(manifest.firstFrame.requests, 1)
      for (const record of manifest.rounds) if (record.pid) gone(record.pid)
    }
    if (isScroll(id)) {
      assert.deepEqual(rows.map(row => row.metric), ['frames', 'missedFrames'])
      assert.equal(manifest.adapterKind, adapterKind)
      assert.equal(rows[0].status, rows[1].status)
      for (const record of manifest.rounds) if (record.pid) gone(record.pid)
    }
    if (startup) {
      assert.equal(manifest.interactive.requests, rounds)
      const valid = rows.filter(r => r.point === 'interactive' && r.status === 'ok')
      assert.equal(manifest.interactive.valid, valid.length)
      if (valid.length) assert.equal(manifest.interactive.maxMs, Math.max(...valid.map(r => r.value)))
      for (const record of manifest.rounds) {
        if (record.pid) gone(record.pid)
        const batch = rows.filter(row => row.round === record.round)
        assert.deepEqual(batch.map(row => row.metric), id === 'emptyStartup'
          ? ['latency', 'latency', 'footprint', 'cpu', 'wakeups'] : ['latency', 'latency'])
        if (batch[1].status === 'ok') {
          assert.equal(batch[0].value, 0)
          assert.ok(batch[1].value > 0 && batch[1].value === batch[1].monotonicNs / 1e6)
          if (id === 'emptyStartup') {
            assert.equal(batch[2].point, 'hidden6')
            assert.ok(BigInt(record.mark.hiddenSampleNs) - BigInt(record.mark.hiddenCompleteNs) >= 6000000000n)
          }
        } else assert.match(batch[1].reason, /图形会话|Release 应用|进程枚举/)
      }
    }
    for (const row of rows) {
      assert.equal(row.scenario, id)
      assert.equal(row.outputPath, basename(dir))
      if (row.status === 'ok') {
        assert.ok(startup || list || isScroll(id))
        const { pid } = manifest.rounds.find(record => record.round === row.round)
        assert.deepEqual(row.processes, [{ pid, type: 'main' }])
      } else {
        assert.equal(row.status, 'unmeasured')
        assert.ok(row.reason && !('value' in row))
      }
    }
    if (id === 'backgroundSource') {
      assert.deepEqual(rows.map(r => [r.point, r.metric]), [['hidden150', 'footprint'], ['window', 'energy'],
        ['window', 'duration'], ['idle', 'idleEnergy'], ['idle', 'duration']])
    }
    files.push(file)
  }
  const validation = await run([process.execPath, join(contracts, 'validate_benchmark_jsonl.mjs'), ...files])
  assert.equal(validation.code, 0)
  console.log('19/19 场景通过，未知任务、未知场景和非法轮号均已拒绝')
}

const [action, mode] = process.argv.slice(2)
if (action === '--worker') await worker(mode)
else if (action === '--case') await runTest('P0-06', 'probe', [[...self, '--worker', mode]])
else if (action === '--list-contracts') {
  const work = mkdtempSync(join(tmpdir(), 'lx-list-verify-'))
  try {
    await checkListContracts(work)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
} else {
  const work = mkdtempSync(join(tmpdir(), 'lx-verify-'))
  try {
    await control('pass', null, 'ok', 0)
    await control('fail', null, 'failed', 23)
    await control('wait', 'SIGINT', 'cancelled', 130)
    await control('wait', 'SIGTERM', 'cancelled', 143)
    checkFootprint()
    const probe = await probeFootprint(work)
    assert.ok(probe.status === 'ok' || (probe.status === 'unmeasured' && probe.reason))
    assert.equal(new Set(probe.processes.map(p => p.pid)).size, 2)
    for (const { pid } of probe.processes) gone(pid)
    console.log('footprint 双进程冒烟（仅检查采样器）', JSON.stringify(probe))
    checkStartup()
    await checkListContracts(work)
    await checkDirectoryErrors(work)
    await checkLifecycle(work)
    await checkEntries(work)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
