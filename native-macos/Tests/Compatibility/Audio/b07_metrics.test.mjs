import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { eventDiagnostics, mediaComparison } from './b07_metrics.mjs'

test('离线首帧、事件和替身保持分列', () => {
  const result = eventDiagnostics({ p95: 0.01 }, { p95: 0.1 }, {}, { events: { p95: 2 } })
  assert.equal(result.vsElectronEventP95, 'unmeasured')
  assert.equal(result.vsNodeProxyP95, 'unmeasured')
  assert(!JSON.stringify(result).includes('noWorse'))
})

test('只比较完整的同设备、同信号、相同边界手动切歌时钟', () => {
  const sample = { device: 'route', output: 'default', sha256: 'signal', pollMs: 10, thresholdMs: 50,
    starts: 21, positions: Array(20).fill(15.12), ms: Array.from({ length: 20 }, (_, i) => i + 50) }
  const compare = changes => mediaComparison(sample, { ...sample, ...changes }, 'route', 'signal')
  assert.equal(compare({}).noWorse, true)
  assert.equal(compare({}).native.p95, 68)
  assert.equal(compare({ ms: Array(20).fill(67) }).noWorse, false)
  for (const bad of [{ device: 'other' }, { output: 'offline' }, { sha256: 'other' }, { pollMs: 20 },
    { thresholdMs: 0 }, { starts: 20 }, { positions: [] }, { positions: Array(20).fill(5) },
    { ms: sample.ms.slice(1) }, { ms: Array(20).fill(NaN) }]) assert.throws(() => compare(bad))
})

test('原生切换分段不能漏轮、倒序或越过 50 ms 观测时刻', () => {
  const sample = { device: 'route', output: 'default', sha256: 'signal', pollMs: 10, thresholdMs: 50,
    starts: 21, positions: Array(20).fill(15.12), ms: Array(20).fill(95) }
  const stages = { dispatchMs: Array(20).fill(2), startedMs: Array(20).fill(70) }
  const compare = changes => mediaComparison({ ...sample, ...stages, ...changes }, sample, 'route', 'signal')
  for (const bad of [{ dispatchMs: [] }, { startedMs: Array(20).fill(1) },
    { startedMs: Array(20).fill(96) }, { dispatchMs: Array(20).fill(NaN) }]) assert.throws(() => compare(bad))
  assert.equal(compare({}).native.started.p95, 70)
  assert.equal(compare({}).native.dispatch.p50, 2)
  assert.equal(compare({}).native.p95, 95)
})

test('AudioWorklet 将空输入计为静音，仍检测实际丢块和非有限样本', () => {
  const source = readFileSync(new URL('b07_electron.cjs', import.meta.url), 'utf8')
  const processor = source.slice(source.indexOf('class SeamMeter'), source.indexOf('class SpeedCapture'))
  const context = { AudioWorkletProcessor: class { port = {} }, currentFrame: 0 }
  const meter = runInNewContext(processor + '\nnew SeamMeter()', context)
  const block = new Float32Array(128).fill(0.2)
  meter.process([[block]])
  context.currentFrame += 128
  meter.process([[]])
  context.currentFrame += 128
  meter.process([[block]])
  assert.equal(meter.discontinuities, 0)
  assert.equal(meter.tracks[0].last, 383)
  context.currentFrame += 256
  block[0] = NaN
  meter.process([[block]])
  assert.equal(meter.discontinuities, 1)
  assert.equal(meter.nonFiniteSamples, 1)
})
