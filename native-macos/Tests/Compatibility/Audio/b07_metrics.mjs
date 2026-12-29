import assert from 'node:assert/strict'

export function summary(ms) {
  assert.ok(ms.length && ms.every(n => Number.isFinite(n) && n >= 0))
  const sorted = ms.toSorted((a, b) => a - b)
  const p = q => sorted[Math.ceil(q * ms.length) - 1]
  return { p50: p(0.5), p95: p(0.95), max: p(1) }
}

// 离线首帧、Node 替身和 Electron playing 的起止点不同，禁止生成跨口径差值。
export function eventDiagnostics(releaseSession, plugin, app, electron) {
  return {
    releaseSession, plugin, app, electron: electron.events ?? { status: 'unmeasured' },
    electronVersion: electron.version, vsNodeProxyP95: 'unmeasured', vsElectronEventP95: 'unmeasured',
    reason: '离线 PCM 首帧、Node 媒体替身及 Electron 静默播放事件仅作各自诊断',
  }
}

export function mediaComparison(native, electron, route, sha256) {
  assert(route && native.device === route && electron.device === route, '默认设备或采样率发生变化')
  const profile = sample => {
    assert.equal(sample.output, 'default')
    assert.equal(sample.sha256, sha256)
    assert.equal(sample.starts, 21)
    assert.equal(sample.thresholdMs, 50)
    assert.equal(sample.pollMs, 10)
    assert.equal(sample.positions.length, 20)
    assert(sample.positions.every(p => Number.isFinite(p) && p >= 15.1 && p < 15.35), '手动切歌位置超出范围')
    assert.equal(sample.ms.length, 20)
    return { ...sample, ...summary(sample.ms) }
  }
  const a = profile(native), b = profile(electron)
  if (a.dispatchMs !== undefined || a.startedMs !== undefined) {
    assert.equal(a.dispatchMs?.length, 20)
    assert.equal(a.startedMs?.length, 20)
    a.dispatch = summary(a.dispatchMs)
    a.started = summary(a.startedMs)
    assert(a.ms.every((end, i) => a.dispatchMs[i] <= a.startedMs[i] && a.startedMs[i] <= end), '切换阶段时序错误')
  }
  return { status: 'ok', boundary: 'manualPreloadedToClock50ms', native: a, electron: b,
    p95DeltaMs: a.p95 - b.p95, noWorse: a.p95 <= b.p95 }
}
