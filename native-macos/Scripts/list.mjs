import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import fixture from '../../tests/library-perf-fixture.cjs'
import { searchWord } from './playlist_fixture.mjs'
import { app, native, run } from './runner.mjs'
import { scrollFrames } from '../Tests/Performance/electron_to_jsonl.mjs'

export const isScroll = scenario => ['scroll60', 'scroll120'].includes(scenario)

export const adapterKind = 'sqliteLibraryAdapter'
export const listPoints = new Map([
  ['open50k', ['firstRow', 'firstFrame']],
  ['pasteCold', ['firstRow']],
  ['search20', Array.from({ length: 20 }, (_, i) => 'firstRow/' + (i + 1))],
])

export async function prepareFixtures(directory, generate) {
  const base = join(native, 'Tests/Fixtures')
  if (generate) {
    const result = await run([process.execPath, join(base, 'generate_fixtures.mjs'),
      '--seed', '20261226', '--full', '--out', directory], { capture: true, timeout: 60000 })
    if (result.code) throw new Error('共享样本生成失败 ' + result.stderr.trim())
  }
  const { sha256 } = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8'))
  const hashes = {}
  for (const [file, expected] of Object.entries(sha256)) {
    if (!file.startsWith('library/')) continue
    const hash = createHash('sha256').update(readFileSync(join(directory, file))).digest('hex')
    if (hash !== expected) throw new Error('共享样本与冻结清单不符 ' + file)
    hashes[file] = hash
  }
  return hashes
}

function check(condition, message) {
  if (!condition) throw new Error('列表探针校验失败，' + message)
}

function timestamp(value) {
  check(typeof value === 'string' && /^[0-9]+$/.test(value), '无效单调时钟')
  return BigInt(value)
}

// 时延只用进程内部的时间差。跨进程偏移仅用于把观测点换算到采集器的相对零点。
export function listReadings(scenario, record, received) {
  const { mark, pid, calibration } = record
  check(mark.pid === pid && mark.scenario === scenario && mark.round === record.round &&
    mark.adapterKind === adapterKind && mark.paged === true, '进程、场景、轮号或适配器不匹配')
  check(mark.firstPageRows === 100 && mark.firstOrder === 1024 && mark.lastOrder === 50000 * 1024 &&
    mark.maxResidentRows === 200, 'SQLite 分页、排序坐标或缓存行数错误')
  check(mark.loadedRows === 50000 && mark.lastID === fixture.b0Track(49999).id &&
    Number.isSafeInteger(mark.cancelled) && mark.cancelled >= 3 && mark.selectionStatus === 'valid' &&
    [mark.reusedRows, mark.reusedCells].every(n => Number.isSafeInteger(n) && n > 0) &&
    [mark.createdRows, mark.createdCells].every(n => Number.isSafeInteger(n) && n > 0 && n < 50000),
    '总数、尾行、取消、选择或复用计数有误')
  const processes = [{ pid, type: 'main' }]
  const relative = time => {
    const ns = Number(time + BigInt(calibration.offsetNs))
    check(Number.isSafeInteger(ns) && ns >= calibration.sent && ns <= received, '时间戳超出本轮范围')
    return ns
  }
  let previous = 0n
  function row(event, point, index) {
    const target = fixture.b0Track(index, true)
    const word = index ? searchWord(index) : ''
    check(event.point === point && event.firstID === target.id && event.keyword === word &&
      event.matches === (index ? 11 : 50000), '首行或关键词错误 ' + point)
    const start = timestamp(event.startNs), ready = timestamp(event.firstRowNs)
    relative(start)
    check(start >= previous && ready > start && event.firstRow === Number(ready - start) / 1e6 &&
      Number.isFinite(event.queryMs) && event.queryMs >= 0 && event.queryMs <= event.firstRow, '首行时序错误 ' + point)
    previous = ready
    return { processes, monotonicNs: relative(ready), status: 'ok', value: event.firstRow }
  }
  const opening = row(mark.opening, 'firstRow', 0)
  check(mark.opening.matches === 50000 && [mark.databaseOpenMs, mark.metadataMs].every(ms => Number.isFinite(ms) && ms > 0) &&
    mark.metadataMs + mark.opening.queryMs <= opening.value, '装载耗时或首屏总数错误')
  if (isScroll(scenario)) {
    check(!mark.warmup && !mark.searches.length && mark.scroll, '滚动场景负载错误')
    const { reason } = mark.scroll
    const counts = reason ? undefined : scrollFrames(scenario, mark.scroll)
    return Object.fromEntries(['frames', 'missedFrames'].map(key => [key, {
      processes, monotonicNs: received, ...(reason ? { status: 'unmeasured', reason } : { status: 'ok', value: counts[key] }),
    }]))
  }
  const points = listPoints.get(scenario)
  check(mark.searches.length === (scenario === 'open50k' ? 0 : points.length), '搜索次数错误')
  if (scenario === 'open50k') {
    let frame
    if (mark.frameReason) {
      check(!('firstFrameNs' in mark) && !('firstFrame' in mark), '未测首帧附带数值')
      frame = { processes, monotonicNs: received, status: 'unmeasured', reason: mark.frameReason }
    } else {
      const time = timestamp(mark.firstFrameNs)
      check(time >= previous && mark.firstFrame === Number(time - timestamp(mark.opening.startNs)) / 1e6, '首帧时序错误')
      frame = { processes, monotonicNs: relative(time), status: 'ok', value: mark.firstFrame }
    }
    return { firstRow: opening, firstFrame: frame }
  }
  const warm = scenario === 'search20'
  check(warm === Boolean(mark.warmup), '预热状态错误')
  if (warm) row(mark.warmup, 'firstRow', 4567)
  return Object.fromEntries(points.map((point, i) =>
    [point, row(mark.searches[i], point, (warm ? 4568 : 4567) + i)]))
}

export async function measureList(scenario, directory, work, record) {
  const args = ['--list-probe', '--scenario', scenario, '--round', String(record.round), '--fixtures', directory]
  record.launchArguments = args.slice(0, -1).concat('共享样本目录')
  const start = process.hrtime.bigint()
  const elapsed = () => Number(process.hrtime.bigint() - start)
  const result = await run([app, ...args], {
    timeout: 40000, env: { LX_NATIVE_DATA_DIR: join(work, '隔离 数据'), LX_NATIVE_PROBE_CONTROL: '1' },
    async interact(child) {
      record.pid = child.pid
      let sent
      for await (const line of createInterface({ input: child.stdout })) {
        const received = elapsed()
        if (sent === undefined) {
          check(line === '准备就绪', '握手顺序错误')
          sent = elapsed()
          child.stdin.end('sync\n')
        } else if (!record.calibration) {
          const midpoint = Math.floor((sent + received) / 2)
          record.calibration = { sent, received, syncNs: line, offsetNs: String(BigInt(midpoint) - timestamp(line)),
            uncertaintyNs: received - midpoint }
        } else {
          check(!record.mark, '重复报告')
          record.mark = JSON.parse(line)
          record.receivedNs = received
        }
      }
    },
  })
  if (result.code === 77) return { reason: '当前无可用图形会话' }
  if (result.code) throw new Error(result.stderr.trim().split('\n').at(-1) || '列表探针退出码 ' + result.code)
  check(record.mark, '缺少报告')
  return { readings: listReadings(scenario, record, record.receivedNs) }
}
