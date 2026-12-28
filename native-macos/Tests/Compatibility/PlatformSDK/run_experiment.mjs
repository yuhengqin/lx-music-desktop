import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { footprint } from '../../../Scripts/footprint.mjs'
import { run, commit } from '../../../Scripts/runner.mjs'
import { core, reference, root, swiftTables } from './legacy.mjs'
import { inventory } from './inventory.mjs'

const measure = process.argv.includes('--measure-footprint')
assert.ok(process.argv.slice(2).every(arg => arg === '--measure-footprint'), '仅支持 --measure-footprint')
const command = 'node native-macos/Tests/Compatibility/PlatformSDK/run_experiment.mjs --measure-footprint'
const read = path => readFileSync(join(root, path), 'utf8')
const routes = ['route1-swift', 'route2-jsc', 'route3-js-service']
const [swift, jsc, service] = routes
const { input, output } = JSON.parse(read('golden-fixtures.json'))
assert.deepEqual(input.map(item => item.kind),
  ['sign', 'search', 'playlist', 'qrc', 'sign', 'sign', 'search', 'playlist', 'playlist'])
assert.equal(output.length, input.length)
const labels = ['整批', ...input.slice(0, 4).map(item => item.kind)]
const inputs = [input, ...input.slice(0, 4).map(item => [item])].map(batch => JSON.stringify(batch))
const expected = [output, ...output.slice(0, 4).map(item => [item])]
const packed = output[3].packed
assert.match(packed, /^(?:[0-9a-f]{16})+$/)
assert.equal(packed.length, input[3].hex.length)

function verify(result, index = 0) {
  assert.deepStrictEqual(result, expected[index])
  if (index === 0 || index === 4) {
    const item = result[index === 0 ? 3 : 0]
    assert.deepStrictEqual(Buffer.from(item.packed, 'hex'), Buffer.from(packed, 'hex'))
    for (const key of ['xml', 'lyric', 'lxlyric', 'rlyric', 'tlyric']) {
      assert.deepStrictEqual(Buffer.from(item[key]), Buffer.from(output[3][key]))
    }
  }
}

// 最近秩，输入为单次调用的纳秒数。
function stats(values) {
  assert.ok(values.length && values.every(ns => Number.isSafeInteger(ns) && ns > 0))
  const sorted = values.toSorted((a, b) => a - b)
  const ms = p => (sorted[Math.ceil(sorted.length * p) - 1] / 1e6).toFixed(4)
  return [values.length, ms(0.5), ms(0.95), ms(1)].join(' / ')
}

function build(work) {
  writeFileSync(join(work, 'inputs.json'), JSON.stringify(inputs))
  writeFileSync(join(work, 'Tables.swift'), swiftTables())
  writeFileSync(join(work, 'core.js'), core)
  const factory = 'function(crypto, Buffer, nativeInflate, constants) {\n' + core + '\n}'
  writeFileSync(join(work, 'jsc.js'), '((...args) => (' + read('route2-jsc/bridge.js') + ')(' + factory + ', ...args))')
  for (const route of routes) {
    const files = ['main.swift', route + '/Route.swift']
    if (route !== service) files.push('Native.swift')
    if (route === swift) files.push(route + '/QRC.swift', join(work, 'Tables.swift'))
    execFileSync('swiftc', ['-swift-version', '6', '-warnings-as-errors', '-O', '-module-cache-path',
      join(work, 'cache'), ...files, '-o', join(work, route)], { cwd: root, stdio: 'inherit', timeout: 120000 })
  }
}

function args(work, route, mode) {
  const argv = [join(work, route), join(work, 'inputs.json'), mode]
  if (route === jsc) argv.push(join(work, 'jsc.js'))
  if (route === service) argv.push(process.execPath, join(root, service, 'service.mjs'), join(work, 'core.js'),
    mode === 'idle' ? '200' : '60000')
  return argv
}

function checkFirst(first, route) {
  if (route === service) assert.ok(Number.isInteger(first.child) && first.child > 0)
  else assert.equal(first.child, null)
  verify(first.result)
}

async function execute(work, route, mode) {
  const { stdout, stderr, code } = await run(args(work, route, mode), { capture: true, timeout: 30000 })
  assert.equal(code, 0, route + ' ' + mode + ' ' + stderr)
  const rows = stdout.trimEnd().split('\n').map(line => JSON.parse(line))
  const first = rows.shift(), last = rows.pop()
  checkFirst(first, route)
  assert.ok(Number.isSafeInteger(last.close) && last.close >= 0)
  if (mode === 'idle') {
    assert.equal(rows.length, 1)
    assert.ok(rows[0].restart > 0 && rows[0].restart !== first.child)
    verify(rows[0].result)
  } else if (mode === 'hot') {
    assert.equal(rows.length, labels.length * 130)
    for (const [i, label] of labels.entries()) {
      const samples = []
      for (let iteration = -10; iteration < 120; iteration++) {
        const row = rows[i * 130 + iteration + 10]
        assert.equal(row.index, i)
        assert.equal(row.iteration, iteration)
        verify(row.result, i)
        if (iteration >= 0) samples.push(row.ns)
      }
      console.log(route, '热', label, stats(samples))
    }
  } else assert.equal(rows.length, 0)
  return { cold: first.cold, close: last.close }
}

async function checkRejections(work) {
  const invalid = [
    [{ kind: 'qrc', hex: '00'.repeat(8) }, /解压失败|无效的合成 QRC/],
    [{ kind: 'search', body: { code: 0, req: { code: 0, data: { meta: { sum: 1 } } } } }, /搜索结果列表缺失/],
  ]
  const file = join(work, 'invalid.json')
  for (const [item, reason] of invalid) {
    const batch = JSON.stringify([item])
    await assert.rejects(reference()(batch), reason)
    writeFileSync(file, JSON.stringify([batch]))
    for (const route of routes) {
      const argv = args(work, route, 'cold')
      argv[1] = file
      const { code, stderr } = await run(argv, { capture: true, timeout: 10000 })
      assert.equal(code, 1, route + ' 应拒绝 ' + item.kind)
      assert.match(stderr, reason)
    }
  }
  console.log('旧版与三条路线均拒绝损坏的 QRC 和非空搜索页缺失列表')
}

async function memory(work, route, sampleGroup) {
  const stages = route === service ? ['驻留', '回收后'] : ['驻留']
  let first, closed = false
  const { code, stderr } = await run(args(work, route, 'memory'), {
    timeout: 45000,
    async interact(child) {
      for await (const line of createInterface({ input: child.stdout })) {
        const row = JSON.parse(line)
        if (!first) {
          checkFirst(row, route)
          first = row
        } else if ('close' in row) {
          closed = true
        } else {
          assert.equal(row.sample, stages.shift())
          assert.equal(closed, row.sample === '回收后')
          assert.equal(row.child, closed ? null : first.child)
          const targets = [{ type: 'Swift', pid: child.pid }]
          if (row.child) targets.push({ type: 'Node', pid: row.child })
          await sampleGroup(route, row.sample, targets)
          child.stdin.write('继续\n')
        }
      }
    },
  })
  assert.equal(code, 0, stderr)
  assert.ok(first && closed && stages.length === 0, '采样握手不完整')
}

console.log('A08', commit, process.arch, process.version, execFileSync('swiftc', ['--version'], { encoding: 'utf8' }).trim())
inventory(routes)
verify(JSON.parse(await reference()(inputs[0])))
console.log('旧版回放通过，QRC 含填充', packed.length / 2, '字节，XML', Buffer.byteLength(output[3].xml), '字节')
const work = mkdtempSync(join(root, '.experiment-'))
try {
  build(work)
  const results = new Map(routes.map(route => [route, []]))
  console.log('时延以毫秒计，依次为次数 / P50 / P95 / max')
  for (let i = 0; i < 20; i++) {
    for (const route of routes) {
      results.get(route).push(await execute(work, route, i === 19 ? 'hot' : 'cold'))
    }
  }
  for (const [route, rows] of results) {
    console.log(route, '整批冷调用', stats(rows.map(row => row.cold)))
    if (route === service) console.log(route, '完成关闭', stats(rows.map(row => row.close)))
  }
  await execute(work, service, 'idle')
  console.log('三路线逐字段和字节检查通过，固定样本各 9/9，服务按需启动、复用、关闭、空闲退出与重启通过')
  await checkRejections(work)
  if (measure) {
    let skipped
    const sampleGroup = async (route, stage, targets) => {
      if (skipped) return
      const sample = await footprint(targets, work)
      if (sample.status === 'ok') {
        console.log(route, stage, '整组物理内存（字节）', sample.value, sample.processes)
      } else {
        skipped = sample.reason
        console.warn('跳过未完成的内存采样，' + skipped + '。待宿主机实测，运行 ' + command)
      }
    }
    for (const route of routes) await memory(work, route, sampleGroup)
    console.log('三条路线采样握手检查通过')
  } else console.log('footprint 待宿主机实测，运行 ' + command)
} finally {
  rmSync(work, { recursive: true })
}
