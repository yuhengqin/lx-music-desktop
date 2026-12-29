import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { arch, release, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { analyze, dualTone, playerSource, replay, runtimeWave, vocoder } from './b07_legacy.mjs'
import { eventDiagnostics, mediaComparison, summary } from './b07_metrics.mjs'

const { values: args } = parseArgs({ options: { electron: { type: 'boolean' }, 'device-clock': { type: 'boolean' } } })
const clock = args['device-clock']
assert(!clock || args.electron, '--device-clock 需要同时指定 --electron')
const native = resolve(import.meta.dirname, '../../..')
const cache = join(native, '.clang-module-cache')
const env = { ...process.env, CLANG_MODULE_CACHE_PATH: cache, SWIFTPM_MODULECACHE_OVERRIDE: cache }
const swift = ['--disable-sandbox', '--cache-path', '.swiftpm-cache', '--config-path', '.swiftpm-config',
  '--security-path', '.swiftpm-security']
const baseline = '262f1c353ce1953c74d5bd5550178dcfce9cba6c'
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const sha = data => createHash('sha256').update(data).digest('hex')
function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, { cwd: native, env, encoding: 'utf8', timeout: 180000,
    maxBuffer: 16 * 1024 * 1024, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(command + ' ' + (result.signal ?? result.status) + ' ' + result.stderr.slice(-800))
  return result.stdout.trim()
}
const git = (...argv) => run('git', ['-C', dirname(native), ...argv])
const primary = dirname(resolve(dirname(native), git('rev-parse', '--git-common-dir')))
const read = file => git('show', baseline + ':src/renderer/plugins/player/' + file) + '\n'
const wave = runtimeWave()
const silenceWave = Buffer.from(wave).fill(0, 44)
const tone = dualTone()
const hash = sha(Buffer.concat(tone.map(channel => Buffer.from(channel.buffer))))
const source = playerSource(read)
const output = process.env.LX_B07_OUT
if (output) {
  assert.ok(isAbsolute(output))
  let ancestor = resolve(output)
  while (!existsSync(ancestor)) ancestor = dirname(ancestor)
  const target = join(realpathSync(ancestor), resolve(output).slice(ancestor.length)).toLowerCase()
  assert.ok(!target.includes('/library/application support/lx-music-desktop'))
  for (const root of [primary, dirname(native)]) {
    for (const name of ['dist', 'build']) {
      assert.ok(!(target + '/').startsWith(join(root, name).toLowerCase() + '/'))
    }
  }
  mkdirSync(output, { recursive: true })
}
const work = mkdtempSync(join(tmpdir(), 'lx-b07-'))
let archive = work
const errors = []
function collect(name, fn) {
  try { return fn() } catch (error) {
    errors.push(name + ' ' + error.message)
    return { status: 'unmeasured', error: error.message }
  }
}

function events(raw) {
  assert.equal(raw.starts, 25)
  assert.equal(raw.ms.length, 24)
  assert.equal(raw.seekMs.length, 8)
  if (raw.overlap || raw.interruptions) errors.push('交接重叠或中断')
  return { ...raw, ...summary(raw.ms), seek: summary(raw.seekMs),
    byMode: Object.fromEntries(['manual', 'natural', 'seekSkip'].map((name, i) =>
      [name, summary(raw.ms.filter((_, j) => j % 3 === i))])) }
}

function session() {
  run('swift', ['build', ...swift, '-c', 'release', '--product', 'LXPlayback'])
  const product = join(native, '.build/release')
  const exe = join(work, 'session')
  run('swiftc', ['-swift-version', '6', '-warnings-as-errors', '-O', '-parse-as-library',
    '-I', product, '-I', join(product, 'Modules'), '-I', join(native, 'Packages/LXAudio/Guard/include'),
    join(import.meta.dirname, 'b07_session.swift'),
    join(product, 'libLXPlayback.a'), '-o', exe])
  const file = join(work, '20.wav')
  writeFileSync(file, wave)
  return events(JSON.parse(run(exe, [file])))
}

function releaseProbe() {
  const path = '.derived-data/Build/Products/Release/LXMusic.app'
  const app = env.LX_B07_APP ?? [join(native, path), join(primary, 'native-macos', path)].find(existsSync)
  if (!app) throw Error('未找到 C03 Release 包，可设置 LX_B07_APP')
  const exe = join(app, 'Contents/MacOS/LXMusicNative')
  const fixtures = join(work, 'fixtures')
  cpSync(join(app, 'Contents/Resources/Fixtures'), fixtures, { recursive: true })
  assert.equal(sha(readFileSync(join(fixtures, 'runtime/20.wav'))), sha(wave))
  const raw = JSON.parse(run(exe, ['--player-probe', '--headless', '--source-mode', 'memory', '--fixtures', fixtures],
    { env: { ...env, LX_NATIVE_DATA_DIR: join(work, 'data') }, timeout: 60000 }))
  assert.equal(raw.driverStarts, 4)
  assert.equal(raw.output, 'offline')
  assert.equal(raw.window, false)
  const gaps = []
  for (const [i, event] of raw.events.entries()) {
    if (!['ended', 'superseded'].includes(event.phase)) continue
    const next = raw.events.slice(i + 1).find(e => e.phase === 'started')
    if (next?.intent.preloadId) gaps.push((next.monotonicNs - event.monotonicNs) / 1e6)
  }
  assert.equal(gaps.length, 2)
  return { executableSHA256: sha(readFileSync(exe)), gaps, ...raw }
}

function tests() {
  const result = spawnSync('swift', ['test', ...swift, '--filter', 'LXAudioTests.OutputQuality',
    '-Xswiftc', '-warnings-as-errors', '-Xswiftc', '-strict-concurrency=complete'],
  { cwd: native, encoding: 'utf8', env: { ...env, LX_B07_OUT: archive }, timeout: 300000 })
  const log = result.stdout + '\n' + result.stderr
  if (output) writeFileSync(join(archive, 'swift.log'), log)
  if (result.error) throw result.error
  if (result.status !== 0) {
    errors.push('Swift 测试失败，退出状态 ' + (result.signal ?? result.status))
    console.error(log.split('\n').filter(line => !line.startsWith('B07 ')).slice(-20).join('\n'))
  }
  const profiles = {}
  for (const key of ['switches', 'paced', 'ir', 'eq', 'plus7', 'preserve', 'varispeed']) {
    profiles[key] = collect(key, () => json(join(archive, 'b07_' + key + '.json')))
  }
  return { exit: result.status, ...profiles }
}

// 按 IEEE Float32 WAV 封装，避免将双音调量化为 PCM16。
function floatWave() {
  const wav = Buffer.alloc(44 + tone[0].length * 8)
  wave.copy(wav, 0, 0, 44)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.writeUInt16LE(3, 20)
  wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(48000, 24)
  wav.writeUInt32LE(48000 * 8, 28)
  wav.writeUInt16LE(8, 32)
  wav.writeUInt16LE(32, 34)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (const [ch, samples] of tone.entries()) {
    for (const [i, x] of samples.entries()) wav.writeFloatLE(x, 44 + i * 8 + ch * 4)
  }
  return wav
}
function electron() {
  const path = 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
  const exe = env.LX_B07_ELECTRON ?? [join(dirname(native), path), join(primary, path)].find(existsSync)
  if (!exe) throw Error('请指定 LX_B07_ELECTRON 可执行文件')
  const profile = join(work, 'profile')
  mkdirSync(profile)
  const input = { source, wave: wave.toString('base64'), tone: floatWave().toString('base64'), analyze: String(analyze) }
  if (clock) input.clock = silenceWave.toString('base64')
  const route = clock && run(join(work, 'session'), ['--route'])
  writeFileSync(join(work, 'renderer.json'), JSON.stringify(input))
  run(exe, ['--user-data-dir=' + profile, join(import.meta.dirname, 'b07_electron.cjs')], {
    cwd: work, timeout: clock ? 165000 : 60000, killSignal: 'SIGKILL', env: { HOME: work, TMPDIR: work, PATH: env.PATH },
  })
  const result = json(join(work, 'browser.json'))
  if (clock) {
    assert.equal(run(join(work, 'session'), ['--route']), route)
    result.clock.device = route
  }
  const lock = JSON.parse(git('show', baseline + ':package-lock.json'))
  assert.equal(result.version, lock.packages['node_modules/electron'].version)
  if (result.pcm.ms?.length === 24 && !result.pcm.discontinuities && !result.pcm.nonFiniteSamples) {
    Object.assign(result.pcm, summary(result.pcm.ms))
  } else errors.push('Electron PCM 缺少目标信号、包含非有限样本或采集时钟不连续')
  // Electron 自身交接在音频线程上可能存在重叠帧或削波，作为基线实测现象记录，不判定采集失败。
  if (result.pcm.overlappingFrames || result.pcm.clips) result.pcm.baselineAnomalies = {
    overlappingFrames: result.pcm.overlappingFrames, clips: result.pcm.clips,
  }
  return { ...result, events: events(result.events) }
}

try {
  if (output) archive = mkdtempSync(join(output, 'b07-'))
  assert.equal(JSON.parse(git('show', baseline + ':package.json')).version, '0.0.13')
  assert.equal(sha(wave), json(join(native, 'Tests/Fixtures/manifest.json')).sha256['runtime/20.wav'])
  const legacy = await replay(source, wave)
  const silence = legacy.inputReference.seamSilence
  Object.assign(silence, summary(silence.ms))
  const plugin = events(legacy.events)
  const plus7 = vocoder(read, tone).map((samples, ch) => analyze(samples, [440, 330][ch] * 2 ** (7 / 12)))
  assert.ok(plus7.every(c => c.activeRatio >= 0.99 && Math.abs(c.durationMs - 2000) < 80 && !c.clips))
  const swift = collect('LXAudio', tests)
  const releaseSession = collect('LXPlayback', session)
  const app = collect('C03', releaseProbe)
  const nativeClock = clock && collect('原生媒体时钟', () => {
    const file = join(work, 'clock.wav')
    writeFileSync(file, silenceWave)
    return JSON.parse(run(join(work, 'session'), [file, '--device-clock']))
  })
  const browser = args.electron ? collect('Electron', electron) : { status: 'unmeasured' }
  const pcm = swift.switches
  const checks = collect('交接信号及注册表校验', () => {
    assert.equal(pcm.sha256, sha(wave))
    for (const [key, value] of Object.entries(legacy.inputReference)) assert.deepEqual(pcm[key], value, key)
    assert.deepEqual(swift.ir.map(row => row.file), legacy.registry.ir)
    assert.deepEqual(Object.keys(swift.eq.db).sort(), legacy.registry.eq.sort())
    assert.equal(releaseSession.frames + 511, pcm.frames)
    return 'matched'
  })
  const pitch = {}
  for (const key of ['plus7', 'preserve', 'varispeed']) {
    const current = swift[key]
    const previous = key === 'plus7' ? plus7 : browser.speed?.[key]
    const sameInput = current?.sha256 === hash
    if (!sameInput) errors.push(key + ' 输入摘要缺失或不匹配')
    const delta = current?.channels && previous && sameInput
      ? previous.map((ch, i) => Object.fromEntries(Object.keys(ch).map(k => [k, current.channels[i][k] - ch[k]])))
      : 'unmeasured'
    pitch[key] = { sameInput, native: current, legacy: previous ?? 'unmeasured', nativeMinusLegacy: delta }
  }
  const mediaClock = clock ? collect('媒体时钟对照', () =>
    mediaComparison(nativeClock, browser.clock, run(join(work, 'session'), ['--route']), sha(silenceWave)))
    : 'unmeasured'
  const report = {
    task: 'B07', time: new Date().toISOString(), nativeHead: git('rev-parse', 'HEAD'), baseline,
    os: release(), arch: arch(), node: process.version, swiftExit: swift.exit, errors,
    signals: { runtimeWavSHA256: sha(wave), planarFloat32SHA256: hash, checks },
    aEvents: eventDiagnostics(releaseSession, plugin, app, browser),
    bMediaDSP: { switches: pcm, inputReference: legacy.inputReference, paced: swift.paced, mediaClock,
      inputSeamMatches: checks === 'matched' ? pcm.seamSilence.p95 === silence.p95 : 'unmeasured',
      eq: swift.eq, ir: swift.ir, pitch, electronPCM: browser.pcm ?? 'unmeasured',
      outputGapP95: 'unmeasured' },
    cDigitalLoopback: 'unmeasured', dPhysicalOutput: 'unmeasured',
  }
  const serialized = JSON.stringify(report, null, 2)
  if (output) {
    writeFileSync(join(archive, 'compare.json'), serialized + '\n')
    console.error('B07 ' + archive)
  }
  console.log(serialized)
  if (errors.length) process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
