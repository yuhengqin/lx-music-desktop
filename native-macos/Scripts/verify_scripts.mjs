import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sumFootprint } from './footprint.mjs'
import { commit, contracts, run, runTest, signalGroup } from './runner.mjs'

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
  assert.throws(() => sumFootprint(targets, { processes: report.processes.slice(1) }), /缺失 PID/)
  assert.throws(() => sumFootprint([...targets, { pid: 1, type: 'gpu' }], report), /角色冲突/)
  assert.throws(() => sumFootprint(targets, { processes: [{ pid: 1 }] }), /无效 footprint/)
}

async function checkEntries(work) {
  const bench = 'Scripts/bench.sh'
  for (const command of [['Scripts/test.sh', 'unknown'], [bench, 'unknown'], [bench, 'effects', '--round', '0']]) {
    const result = await run(command, { capture: true })
    assert.equal(result.code, 2)
    assert.match(result.stderr, /用法/)
  }
  const scenarios = read(join(contracts, 'benchmark-sample.schema.json')).properties.scenario.enum
  assert.equal(scenarios.length, 19)
  const files = []
  for (const id of scenarios) {
    const dir = join(work, '第 2 轮', id)
    const result = await run([bench, id, '--round', '2', '--out', dir], { capture: true, timeout: 60000 })
    assert.equal(result.code, 0, result.stderr + result.stdout)
    const manifest = read(join(dir, 'environment.json'))
    assert.equal(manifest.commit, commit)
    if (id === 'emptyStartup') {
      const probe = manifest.footprintProbe
      assert.ok(probe.status === 'ok' || (probe.status === 'unmeasured' && probe.reason))
      assert.equal(new Set(probe.processes.map(p => p.pid)).size, 2)
      for (const { pid } of probe.processes) gone(pid)
      console.log('footprint 双进程冒烟（仅检查采样器）', JSON.stringify(probe))
    }
    const file = join(dir, 'samples.jsonl')
    const rows = lines(readFileSync(file, 'utf8'))
    for (const row of rows) {
      assert.equal(row.scenario, id)
      assert.equal(row.round, 2)
      assert.equal(row.outputPath, id)
      assert.equal(row.status, 'unmeasured')
      assert.ok(row.reason && !('value' in row))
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
else {
  const work = mkdtempSync(join(tmpdir(), 'lx-verify-'))
  try {
    await control('pass', null, 'ok', 0)
    await control('fail', null, 'failed', 23)
    await control('wait', 'SIGINT', 'cancelled', 130)
    await control('wait', 'SIGTERM', 'cancelled', 143)
    checkFootprint()
    await checkEntries(work)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
