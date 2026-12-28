import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const native = fileURLToPath(new URL('../', import.meta.url))
export const contracts = join(native, 'Tests/Compatibility/Contracts')
export const app = join(native, '.derived-data/Build/Products/Release/LXMusicNative.app/Contents/MacOS/LXMusicNative')
export const git = (...args) => execFileSync('git', args, { cwd: native, encoding: 'utf8' }).trim()
export const commit = git('rev-parse', 'HEAD')
export const cache = join(native, '.clang-module-cache')

export let cancellation
const running = new Set()
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    cancellation ??= { signal, code }
    for (const stop of running) stop()
  })
}

// 应用和采样工具各用独立进程组，取消时一起回收。
export function signalGroup(pid, signal) {
  try {
    return process.kill(-pid, signal)
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

export async function run(command, { env, capture = false, timeout, onOutput, onStderr, onStderrChunk, interact } = {}) {
  if (cancellation) throw new Error(cancellation.signal)
  const [file, ...args] = command
  const child = spawn(file, args, {
    cwd: native, detached: true,
    env: { ...process.env, CLANG_MODULE_CACHE_PATH: cache, SWIFTPM_MODULECACHE_OVERRIDE: cache, ...env },
    stdio: interact ? 'pipe' : capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
  })
  let stdout = '', stderr = '', timedOut = false, force
  if (!interact) child.stdout?.setEncoding('utf8').on('data', data => {
    stdout += data
    onOutput?.(child, stdout)
  })
  child.stderr?.setEncoding('utf8').on('data', data => {
    // 长测可独占流式消费，默认仍保留累计回调和完整返回值。
    if (onStderrChunk) return onStderrChunk(child, data)
    stderr += data
    onStderr?.(child, stderr)
  })
  const stop = () => {
    if (!child.pid || force) return
    if (signalGroup(child.pid, 'SIGTERM')) {
      force = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 1500)
    }
  }
  running.add(stop)
  const timer = timeout && setTimeout(() => { timedOut = true; stop() }, timeout)
  try {
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', stop)
      child.once('close', (code, signal) => {
        if (cancellation) reject(new Error(cancellation.signal))
        else if (timedOut) reject(new Error(file + ' 超时'))
        else if (signal) reject(new Error(file + ' 收到 ' + signal))
        else resolve(code)
      })
    })
    let interactionError
    const abort = error => { interactionError ??= error; stop() }
    child.stdin?.on('error', abort)
    const interaction = interact?.(child).catch(abort)
    const [result] = await Promise.allSettled([closed, interaction])
    if (interactionError && !cancellation && !timedOut) throw interactionError
    if (result.status === 'rejected') throw result.reason
    return { code: result.value, stdout, stderr, pid: child.pid }
  } finally {
    clearTimeout(timer)
    try {
      if (child.pid && force) {
        for (let i = 0; i < 100 && signalGroup(child.pid, 0); i++) await delay(20)
        if (signalGroup(child.pid, 0)) throw new Error('进程组未退出 ' + child.pid)
      }
    } finally {
      clearTimeout(force)
      running.delete(stop)
    }
  }
}

export async function runTest(task, configuration, commands) {
  const log = fields => console.log(JSON.stringify({ task, commit, configuration, time: new Date().toISOString(), ...fields }))
  let code = 0, reason, work, command
  try {
    work = mkdtempSync(join(tmpdir(), 'lx-test-'))
    for (command of commands) {
      log({ command, status: 'running' })
      const result = await run(command, { env: { TMPDIR: work + '/' } })
      code = result.code
      if (code) {
        reason = basename(command[0]) + ' 退出码 ' + code
        break
      }
      if (command !== commands.at(-1)) log({ command, status: 'ok', exitCode: code })
    }
  } catch (error) {
    code = 1
    reason = error.message
  } finally {
    try {
      if (work) rmSync(work, { recursive: true, force: true })
    } catch (error) {
      code = 1
      reason = '清理失败 ' + error.message
    }
  }
  process.exitCode = cancellation?.code ?? code
  log({ command, status: cancellation ? 'cancelled' : code ? 'failed' : 'ok',
    exitCode: process.exitCode, reason: cancellation?.signal ?? reason })
}
