import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commit, convert, footprint, frames, scenarios, scriptHash, validate, writeSamples } from './electron_to_jsonl.mjs'
import { execute, isolated, latencyStats, legacyEvents, options, probeEvents, temporary } from './run_electron_baseline.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const node = process.execPath
let positives = 0, negatives = 0
const pass = condition => { assert(condition); positives++ }
const reject = (fn, message) => { assert.throws(fn, message); negatives++ }
const processes = [{ pid: 7, type: 'Browser' }, { pid: 8, type: 'Tab' }, { pid: 9, type: 'Tab' }]
const bytes = processes.map(({ pid }) => ({ pid, footprint: pid * 1024 })).reverse()
const detail = { processes: processes.map(({ type }, i) => ({ type, total: 1.25 + i,
  categories: { dirty: 1200, swapped: 500 }, heap: 90 })) }
const output = { kind: 'output', device: true, muted: false, audible: true, sourceLoaded: true, sourcePid: 9,
  scriptHash, mediaStart: 1, mediaTime: 151, stayed: true, searches: 0, continuous: true, elapsedMs: 150001, size: 50000,
  sourceRequests: 1, mediaRequests: 2 }
const memory = [5, 60, 150].map(s => ({ kind: 'memory', label: 'hidden-' + s, bytes, elapsedMs: s * 1000,
  hidden: true, playing: true, sourcePid: 9 }))
const proxy = { kind: 'proxy', cpu: 3.5, wakeups: 42 }
const list = { kind: 'list', correct: true, requests: 1, startAt: 0.25, readyAt: 2.5 }
const play = { kind: 'play', outcome: 'success', opId: 1, clickAt: 2, requestCount: 1, mediaRequests: 2,
  events: ['selectionDone', 'urlStart', 'urlDone', 'canplay', 'playbackStarted', 'clockAdvance'].map((name, i) => ({ name, at: 3 + i })) }
const p1 = { commit: commit.slice(0, 8), p1: { online: { raw: [play, { opId: 2, events: [], outcome: 'failed',
  reason: 'media-error', requestCount: 2, mediaRequests: 1 }] } } }
function sample(scenario, events, extra) {
  return { commit, scenario, outputPath: 'synthetic/' + scenario, status: 'ok', round: 1, argv: [], elapsedNs: 200e9,
    events: events.map((e, i) => ({ processes, monotonicNs: (i + 1) * 1e9, ...e })), ...extra }
}
function scroll(hz) {
  const intervals = Array(20 * hz).fill(1000 / hz)
  intervals[intervals.length - 1] += 1
  return [{ kind: 'scroll', hz, height: 400, max: 8000, finalY: 0, intervals }]
}
const cases = {
  emptyStartup: [{ kind: 'interactive' }, { kind: 'memory', label: 'hidden-6', bytes }],
  coldLaunch: [{ kind: 'interactive' }], firstInstall: [{ kind: 'interactive' }],
  open50k: [list], pasteCold: [list], search20: Array.from({ length: 21 }, (_, index) => ({ ...list, index })),
  localPlayback: [play, output], controlledOnline: [{ kind: 'legacy', data: p1 }],
  backgroundSource: [...memory, proxy, output], backgroundAfterSearch: [...memory, proxy, { ...output, searches: 21 }],
  pausedHidden: [...memory, proxy], desktopLyrics: [{ kind: 'memory', label: 'steady', bytes }, output],
  effects: [proxy, output], spectrum: [proxy, output], effectsSpectrum: [proxy, output],
  scroll60: scroll(60), scroll120: scroll(120),
  operationLoop: [], continuous8h: [],
}
const background = sample('backgroundSource', cases.backgroundSource)
const rows = []
let scratch
await temporary(async dir => {
  scratch = dir
  const dry = (...args) => JSON.parse(execFileSync(node, [join(here, 'run_electron_baseline.mjs'), '--dry-run', ...args], { encoding: 'utf8' }))
  const plan = dry('--scenario', 'all', '--out', dir)
  pass(plan.commit === commit && plan.jobs.filter(j => j.legacy).length === 7 && plan.commands.at(-1).join(' ') === 'npm run build')
  pass(new Set(plan.jobs.map(j => j.scenario)).size === 19 && scenarios.length === 19)
  pass(plan.jobs.every(j => j.home.startsWith('/private/tmp/') && !j.home.includes(root)) && !readdirSync(dir).length)
  pass(dry('--scenario', 'legacy').jobs.length === 7)
  const cold = dry('--scenario', 'coldLaunch', '--rounds', '20')
  pass(cold.rounds === 20 && cold.jobs.length === 1 && cold.jobs[0].steps.map(s => s.phase).join() === 'prepare,measure')
  for (const id of scenarios) {
    const job = plan.jobs.find(j => j.scenario === id && j.outputPath.startsWith('electron/'))
    pass(job && (job.reason || job.steps.length) && !job.steps.some(s => s.argv.includes('--mute-audio')))
    const subset = convert(sample(id, cases[id], job.reason ? { status: 'unmeasured', reason: job.reason } : { legacy: job.legacy }))
    pass(subset.length && subset.every(row => row.scenario === id && row.build === 'Electron v0.0.13 Release'))
    rows.push(...subset)
  }
  const get = (scenario, metric, point) => rows.find(r => r.scenario === scenario && r.metric === metric && r.point === point)
  pass(get('backgroundSource', 'footprint', 'hidden150').value === 24 * 1024)
  pass(get('backgroundSource', 'cpu', 'window').value === 3.5 && get('backgroundSource', 'wakeups', 'window').value === 42)
  pass(get('search20', 'latency', 'firstRow/20').value === 2.25 && get('pasteCold', 'latency', 'firstRow').cache === 'cold')
  const changed = latencyStats(rows).find(g => g.key === 'search20 firstRow/1-20')
  pass(changed.ok === 20 && changed.p50Ms === 2.25 && changed.p95Ms === 2.25)
  pass(get('controlledOnline', 'latency', 'mediaClock/1').value === 6 && get('controlledOnline', 'latency', 'started/2').status === 'failed')
  pass(get('scroll120', 'missedFrames', 'window').value === 1 && get('scroll60', 'frames', 'window').value === 1200)
  pass(frames(60, [0.5, 16, 17, 33]).ratio === 0.5)
  for (const metric of ['energy', 'idleEnergy', 'power']) {
    const matches = rows.filter(r => r.metric === metric)
    pass(matches.length === 6 && matches.every(r => r.status === 'unmeasured' && r.reason && !('value' in r)))
  }
  pass(footprint({ processes, detail }) === 6.75 * 1048576)
  const old = [
    ['playingNoSearch', 'localPlayback', { label: 'hidden-150', processes, detail }],
    ['view', 'open50k', '50000 首合成歌单，点击至首行进入 DOM 12.25 ms'],
    ['p1', 'controlledOnline', p1],
    ['handoff', 'desktopLyrics', { coldMs: 50, requests: 11, manual: { samples: 10 } }],
    ['paused', 'pausedHidden', { label: 'hidden-5', processes, detail }],
    ['playing', 'localPlayback', { firstMs: 1, nextMs: 2, coldMs: 3 }],
  ]
  const controls = []
  for (const [legacy, scenario, report] of old) {
    const events = legacyEvents([{ line: typeof report === 'string' ? report : JSON.stringify(report), monotonicNs: 12 }], [{ processes }])
    const converted = convert(sample(scenario, events, { legacy }))
    pass(converted.every(r => r.audioOutput === 'muted' && r.scenario !== 'backgroundSource'))
    controls.push(...converted)
  }
  pass(controls[0].value === 6.75 * 1048576)
  for (const status of ['failed', 'cancelled', 'unmeasured']) {
    const partial = convert({ ...background, events: [], status, reason: 'synthetic' })
    pass(partial.every(r => r.status === status && !('value' in r)) && partial.some(r => r.point === 'hidden150'))
    controls.push(...partial)
  }
  const invalid = (patch, message) => reject(() => convert({ ...background, ...patch }), message)
  pass(probeEvents([{ line: 'LX04:interactive', monotonicNs: 12 }], [{ kind: 'interactive' }])[0].monotonicNs === 12)
  reject(() => probeEvents([], [{ kind: 'list' }]), /数量不符/)
  invalid({ steps: [{ argv: ['--mute-audio'] }] }, /静音/)
  invalid({ argv: ['--mute-audio'] }, /静音/)
  invalid({ argv: ['--mute-audio=false'] }, /静音/)
  invalid({ audioOutput: 'muted' }, /静音/)
  invalid({ events: [] }, /静音/)
  for (const patch of [{ sourceLoaded: false }, { scriptHash: 'b'.repeat(64) }, { mediaTime: 5 }, { sourcePid: 80 }, { mediaRequests: 0 }, { sourceRequests: 0 },
    { muted: true }, { audible: false }, { searches: 1 }, { continuous: false }, { size: 49999 }, { elapsedMs: 149999 }]) {
    invalid({ events: [...background.events.slice(0, -1), { ...background.events.at(-1), ...patch }] }, /主对照|后台负载/)
  }
  invalid({ events: background.events.filter(e => e.label !== 'hidden-150') }, /隐藏采样/)
  invalid({ round: 2147483648 }, /轮号/)
  invalid({ commit: '1234567' }, /提交/)
  invalid({ outputPath: '../outside' }, /outputPath/)
  invalid({ elapsedNs: 2 ** 53 }, /时钟/)
  invalid({ status: 'failed' }, /原因/)
  reject(() => footprint({ processes: [...processes, processes[0]], detail }), /重复 PID/)
  reject(() => footprint({ processes, bytes: [bytes[0], bytes[0], bytes[1]] }), /重复 PID/)
  reject(() => footprint({ processes, bytes: bytes.slice(1) }), /缺少 PID/)
  reject(() => footprint({ processes, bytes: [{ pid: 21, footprint: 10 }, ...bytes.slice(1)] }), /不匹配/)
  reject(() => footprint({ processes, detail: { processes: detail.processes.toReversed() } }), /不匹配/)
  reject(() => footprint({ processes, detail: { processes: detail.processes.map(p => ({ ...p, total: 2 ** 52 })) } }), /超限/)
  reject(() => convert(sample('open50k', [{ ...list, requests: 0 }])), /校验失败/)
  reject(() => convert(sample('open50k', [{ ...list, readyAt: -1 }])), /超限/)
  reject(() => convert(sample('coldLaunch', [{ kind: 'interactive', processes: [] }])), /缺少进程/)
  reject(() => convert(sample('search20', [list])), /缺少必需/)
  reject(() => frames(120, []), /无目标帧/)
  reject(() => frames(60, [-5]), /超限/)
  reject(() => convert(sample('scroll120', cases.scroll60)), /刷新率/)
  for (const change of [{ max: 500 }, { finalY: 12 }, { intervals: [16] }]) {
    reject(() => convert(sample('scroll60', [{ ...cases.scroll60[0], ...change }])), /滚动轨迹/)
  }
  reject(() => legacyEvents([{ line: JSON.stringify(p1) }], []), /进程信息/)
  reject(() => options(['--rounds', '0']), /超限/)
  reject(() => options(['--scenario', 'missing']), /未知场景/)
  const main = dirname(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim())
  symlinkSync(main, join(dir, 'linked'))
  for (const arg of ['--copy', '--out']) {
    for (const path of [root, main, join(dir, 'linked/dist'), join(process.env.HOME, 'Library/Application Support/lx-music-desktop')]) {
      reject(() => options([arg, path]), /拒绝/)
    }
  }
  const file = join(dir, 'samples.jsonl')
  const checked = writeSamples([...rows, ...controls], file)
  const raw = join(dir, 'raw.json')
  writeFileSync(raw, JSON.stringify(background))
  const archive = join(dir, 'converted.jsonl')
  execFileSync(node, [join(here, 'electron_to_jsonl.mjs'), raw, archive])
  pass(readFileSync(archive, 'utf8').trim().split('\n').length === convert(background).length)
  pass(readFileSync(file, 'utf8').trim().split('\n').length === rows.length + controls.length)
  const paired = join(dir, 'paired.jsonl')
  writeFileSync(paired, rows.flatMap(r => [r, { ...r, build: 'native-macos Release' }]).map(r => JSON.stringify(r) + '\n').join(''))
  const pairedResult = validate(paired, true)
  pass(pairedResult.includes('双端配对'))
  reject(() => writeSamples([{ ...rows[0], unexpected: 1 }], join(dir, 'invalid')), /未知字段/)
  pass(!existsSync(join(dir, 'invalid')))
  const env = isolated(dir)
  const failed = await execute([node, '-e', "require('node:child_process').spawn('/bin/sleep',['30'],{stdio:'ignore'});process.exit(23)"], dir, env, 3000)
  pass(failed.code === 23)
  reject(() => process.kill(-failed.pid, 0), /ESRCH/)
  const timeout = await execute(['/bin/sleep', '10'], dir, env, 60)
  pass(timeout.reason === '超时')
  console.log('合成数据 ' + checked + '，' + pairedResult)
})
pass(!existsSync(scratch))
let abandoned
await assert.rejects(temporary(async dir => { abandoned = dir; throw Error('故意失败') }), /故意失败/)
pass(!existsSync(abandoned))
console.log('19/19 场景，7/7 旧入口，正例 ' + positives + ' 项，负例 ' + negatives + ' 项，清理通过，未启动 Electron')
