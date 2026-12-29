import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { native, run } from './runner.mjs'
import { checkLinks } from './startup.mjs'

const { values: args } = parseArgs({ options: {
  xpc: { type: 'boolean' }, stream: { type: 'boolean' }, headless: { type: 'boolean' },
  'output-uid': { type: 'string' }, 'switch-output-uid': { type: 'string' },
} })
const firstUID = args['output-uid']
const secondUID = args['switch-output-uid']
if (firstUID !== undefined) assert.ok(firstUID)
if (secondUID !== undefined) assert.ok(firstUID && secondUID && firstUID !== secondUID, '切换需要两个不同的设备 UID')
const bundle = join(native, '.derived-data/Build/Products/Release/LXMusic.app/Contents')
const exe = join(bundle, 'MacOS/LXMusicNative')
const xpc = args.xpc
const transport = args.stream
const ranges = []
// 主仓路径含 lx-music-desktop，隔离数据目录须放在不含该段名的系统临时目录中并在 finally 清理。
const work = mkdtempSync(join(tmpdir(), 'lx-native-player-check-'))
let server
const peers = new Set()
let report

function recordPeer(child, stderr) {
  for (const match of stderr.matchAll(/^LX_PLAYER_XPC_PID=(\d+)\n/gm)) {
    const pid = Number(match[1])
    if (Number.isSafeInteger(pid) && pid > 1 && pid <= 2147483647 && pid !== child.pid) peers.add(pid)
  }
}

async function verifyExit(pid) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
    await delay(30)
  }
  throw new Error('已记录的 XPC 未退出，PID=' + pid)
}

// B02 Release 只向指定的回环代理请求固定 WAV。此服务不访问上游，不代理其他地址。
async function serve() {
  const wav = readFileSync(join(bundle, 'Resources/Fixtures/runtime/20.wav'))
  server = createServer((request, response) => {
    if (request.method !== 'GET' || request.headers.host !== 'media.example.invalid' ||
        !['http://media.example.invalid/media.wav', '/media.wav'].includes(request.url)) {
      return response.writeHead(404).end()
    }
    const range = request.headers.range
    if (range && !/^bytes=\d+-$/.test(range)) return response.writeHead(416).end()
    const offset = range ? Number(range.slice(6, -1)) : 0
    if (offset >= wav.length) return response.writeHead(416).end()
    ranges.push(offset)
    response.setHeader('Content-Type', 'audio/wav')
    response.setHeader('Content-Length', wav.length - offset)
    response.setHeader('ETag', '"C03"')
    if (range) {
      response.statusCode = 206
      response.setHeader('Content-Range', `bytes ${offset}-${wav.length - 1}/${wav.length}`)
    }
    let cursor = offset
    const timer = setInterval(() => {
      const next = Math.min(wav.length, cursor + 8192)
      response.write(wav.subarray(cursor, next))
      cursor = next
      if (cursor === wav.length) { clearInterval(timer); response.end() }
    }, 5)
    response.once('close', () => clearInterval(timer))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return String(server.address().port)
}

try {
  checkLinks(exe)
  const env = { LX_NATIVE_DATA_DIR: join(work, '隔离数据') }
  const invoke = (...flags) => run([exe, '--player-probe', ...flags], { env, timeout: 60000, capture: true, onStderr: recordPeer })
  for (const flag of ['--list-probe', '--startup-probe', '--lifecycle-check', '--source-host-check']) {
    const conflict = await invoke(flag)
    assert.equal(conflict.code, 1)
    assert.match(conflict.stderr, /不能同时运行/)
  }
  const flags = ['--source-mode', xpc ? 'xpc' : 'memory']
  if (args.headless) flags.push('--headless')
  if (firstUID) flags.push('--output-uid', firstUID)
  if (secondUID) flags.push('--switch-output-uid', secondUID)
  if (transport) flags.push('--stream-port', await serve())
  const result = await invoke(...flags)
  assert.equal(result.code, 0, result.stderr)
  report = JSON.parse(result.stdout)
  if (xpc) assert.ok(peers.has(report.hostPID), '强杀前未登记 XPC PID')
  assert.equal(report.window, !args.headless)
  assert.equal(report.initialOutput, firstUID ? 'uid:' + firstUID : 'offline')
  assert.equal(report.output, firstUID ? 'uid:' + (secondUID ?? firstUID) : 'offline')
  assert.equal(report.outputGeneration, 1)
  assert.equal(report.pid, result.pid)
  assert.equal(report.adapterKind, 'prototypeFixtureAdapter')
  assert.equal(report.loadedRows, 50000)
  assert.equal(report.matches, 33335)
  assert.equal(report.hostFault, xpc ? 'killed' : 'unavailable')
  assert.equal(report.transport, transport ? 'OnlineStreamPlayer' : 'memory')
  assert.equal(report.driverStarts, 4)
  assert.equal(report.sourceRequests, 2)
  if (!firstUID) assert.ok(report.renderedFrames > report.streamFrames && report.streamFrames > 0 && report.pcmPeak > 0)
  assert.deepEqual(Object.values(report.startedCounts), [1, 1, 1, 1])
  const { events } = report
  const targets = events.filter(e => e.phase === 'selected')
  const starts = events.filter(e => e.phase === 'started')
  assert.deepEqual(targets.map(e => JSON.parse(e.intent.target.track.id.token)), ['kg_2', 'mg_4', 'local_5', 'local_17'])
  assert.deepEqual(starts.map(e => e.intent), targets.map(e => e.intent))
  for (const event of starts) assert.equal(report.startedCounts[event.intent.attemptId], 1)
  assert.ok(starts[1].intent.preloadId && starts[2].intent.preloadId)
  assert.equal(events.filter(e => e.phase === 'ended').length, 1)
  const controls = events.filter(e => ['paused', 'resumed'].includes(e.phase))
  assert.deepEqual(controls.map(e => e.phase), ['paused', 'resumed', 'paused', 'resumed'])
  assert.ok(controls.every(e => e.intent.attemptId === starts[2].intent.attemptId))
  assert.equal(events.at(-1).phase, 'stopped')
  assert.ok(events.every((e, i) => !i || e.monotonicNs >= events[i - 1].monotonicNs))
  const darwinMajor = Number(release().split('.')[0])
  if (transport) {
    const expectedRanges = firstUID && darwinMajor < 26 ? [0, 0] : [0, 240044, 0, 240044]
    assert.deepEqual(ranges, expectedRanges)
  }
  assert.throws(() => process.kill(result.pid, 0), { code: 'ESRCH' })
} finally {
  server?.close()
  server?.closeAllConnections()
  try {
    // XPC 由 launchd 管理，应用进程组退出并不能证明宿主也已退出。
    await Promise.all([...peers].map(verifyExit))
  } finally {
    rmSync(work, { force: true, recursive: true })
  }
}
console.log(JSON.stringify(report))
