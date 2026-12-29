import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './runner.mjs'

function unique(targets) {
  const roles = new Map()
  for (const { pid, type } of targets) {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647 || typeof type !== 'string' || !type) {
      throw new Error('无效进程')
    }
    if (roles.has(pid) && roles.get(pid) !== type) throw new Error('PID 角色冲突 ' + pid)
    roles.set(pid, type)
  }
  if (!roles.size) throw new Error('缺少目标进程')
  return [...roles].map(([pid, type]) => ({ pid, type }))
}

// 仅取目标 PID 的整项字节数。dirty、swapped、堆等均不再加入。
export function sumFootprint(targets, report, { breakdown = false } = {}) {
  const processes = unique(targets)
  const bytesByPID = {}
  let value = 0
  for (const { pid } of processes) {
    const proc = report.processes.find(item => item.pid === pid)
    if (!proc) throw new Error('footprint 缺失 PID ' + pid)
    if (!Number.isSafeInteger(proc.footprint) || proc.footprint < 0) throw new Error('无效 footprint ' + pid)
    bytesByPID[pid] = proc.footprint
    value += proc.footprint
  }
  if (!Number.isSafeInteger(value)) throw new Error('整组 footprint 超出安全整数范围')
  return { processes, status: 'ok', value, ...(breakdown && { bytesByPID }) }
}

// 调用方在观测点提供完整归属清单和独占的临时目录。采样器本身不属于应用组。
export async function footprint(targets, work, options) {
  const processes = unique(targets)
  const file = join(work, 'footprint.json')
  try {
    const result = await run(['/usr/bin/footprint', '-f', 'bytes', '-j', file,
      ...processes.flatMap(({ pid }) => ['-p', String(pid)])], { capture: true, timeout: 15000 })
    if (result.code) {
      if (/not permitted|permission denied/i.test(result.stderr)) {
        return { processes, status: 'unmeasured', reason: 'footprint 权限不足' }
      }
      throw new Error('footprint 退出码 ' + result.code)
    }
    return sumFootprint(processes, JSON.parse(readFileSync(file, 'utf8')), options)
  } catch (error) {
    if (['ENOENT', 'EPERM', 'EACCES'].includes(error.code) && error.syscall?.startsWith('spawn')) {
      return { processes, status: 'unmeasured', reason: 'footprint 不可用 ' + error.code }
    }
    throw error
  }
}

// 在生命周期检查结束后探测权限。独立的冒烟进程不能计入应用样本。
export async function probeFootprint(work) {
  const sleepers = [spawn('/bin/sleep', ['30']), spawn('/bin/sleep', ['30'])]
  const closed = sleepers.map(child => once(child, 'close'))
  try {
    const group = sleepers.map(({ pid }) => ({ pid, type: 'probe' }))
    const { processes, status, reason } = await footprint(group, work)
    return { processes, status, reason }
  } finally {
    for (const child of sleepers) child.kill()
    await Promise.all(closed)
  }
}
