import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { footprint } from './footprint.mjs'
import { app, run } from './runner.mjs'

const contents = dirname(dirname(app)) + '/'
const now = process.hrtime.bigint
const ok = value => ({ status: 'ok', value })
const missing = reason => ({ status: 'unmeasured', reason })

// launchd 启动的 XPC 不一定与主程序同组。只保留归属进程，不归档系统进程表。
export function appProcesses(table, pid) {
  const rows = table.trim().split('\n').map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/.exec(line)
    if (!match) throw new Error('无法解析 ps 进程表')
    return { id: +match[1], parent: +match[2], group: +match[3], path: match[4] }
  })
  if (!rows.some(row => row.id === pid && row.group === pid)) throw new Error('缺少主进程或进程组不匹配')
  const ids = new Set([pid])
  let size
  do {
    size = ids.size
    for (const row of rows) {
      if (row.group === pid || ids.has(row.parent) || row.path.startsWith(contents) ||
          row.path === 'LXSourceHost') ids.add(row.id)
    }
  } while (ids.size !== size)
  return [...ids].map(id => {
    const name = basename(rows.find(row => row.id === id).path)
    return { pid: id, type: id === pid ? 'main' : name === 'LXSourceHost' ? 'LXSourceHost.xpc' : 'helper' }
  })
}

export function checkLinks(binary = app) {
  const linked = execFileSync('/usr/bin/otool', ['-L', binary], { encoding: 'utf8' })
  const imports = execFileSync('/usr/bin/nm', ['-u', binary], { encoding: 'utf8' })
  if (/JavaScriptCore\.framework/.test(linked) ||
      /JSContext|JSEvaluateScript|JSGlobalContext|JSObjectCallAsFunction/.test(imports)) throw new Error('主程序直接引入了脚本运行时')
}

export function usageDelta({ before, after }, elapsedNs) {
  const delta = key => {
    const a = before[key], b = after[key]
    if (a === undefined || b === undefined) return
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < a) throw new Error('无效计数 ' + key)
    return b - a
  }
  const user = delta('cpuUserMs'), sys = delta('cpuSysMs'), wakeups = delta('wakeups')
  const elapsedMs = elapsedNs / 1e6
  if (wakeups !== undefined && !Number.isSafeInteger(wakeups)) throw new Error('无效唤醒次数')
  return {
    cpu: user === undefined || sys === undefined ? missing('getrusage 不可用') : ok((user + sys) / elapsedMs * 100),
    wakeups: wakeups === undefined ? missing('TASK_POWER_INFO 不可用') : ok(wakeups),
  }
}

function snapshot(record, point, elapsed) {
  const table = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,comm='],
    { encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024 })
  const processes = appProcesses(table, record.pid)
  record.snapshots.push({ point, monotonicNs: elapsed(), processes })
  if (processes.length !== 1) throw new Error('空窗口出现额外进程 ' + JSON.stringify(processes.slice(1)))
  return processes
}

export async function measureStartup(scenario, work, record) {
  const data = join(work, '隔离 数据')
  if (scenario === 'coldLaunch') mkdirSync(data, { mode: 0o700 })
  const hide = scenario === 'emptyStartup'
  const args = ['--startup-probe']
  if (hide) args.push('--hide-seconds', '6')
  record.launchArguments = args
  record.directory = scenario === 'coldLaunch' ? '已有空配置目录' : '由应用首次创建'
  record.snapshots = []
  const readings = {}
  const start = now()
  const elapsed = () => Number(now() - start)
  const result = await run([app, ...args], {
    env: { LX_NATIVE_DATA_DIR: data, LX_NATIVE_PROBE_CONTROL: '1' }, timeout: 40000,
    async interact(child) {
      record.pid = child.pid
      let sent, offset, monitor, monitorError
      child.once('close', () => clearInterval(monitor))
      const lines = createInterface({ input: child.stdout })
      for await (const line of lines) {
        const received = elapsed()
        const mark = JSON.parse(line)
        if (mark.pid !== child.pid) throw new Error('启动探针 PID 不匹配')
        if (sent === undefined) {
          record.mark = mark
          sent = elapsed()
          child.stdin.write('sync\n')
          continue
        }
        if (record.mark.processStartNs !== mark.processStartNs || record.mark.interactiveNs !== mark.interactiveNs) {
          throw new Error('启动探针时间戳不一致')
        }
        const sync = BigInt(mark.syncNs)
        if (offset === undefined) {
          const midpoint = Math.floor((sent + received) / 2)
          offset = BigInt(midpoint) - sync
          record.calibration = { sent, received, offsetNs: String(offset), uncertaintyNs: received - midpoint }
          record.mark = mark
          const interactive = Number(BigInt(mark.interactiveNs) + offset)
          if (BigInt(mark.processStartNs) > BigInt(mark.interactiveNs) || BigInt(mark.interactiveNs) > sync ||
              interactive <= 0 || interactive > received) throw new Error('启动探针时序异常')
          const processes = snapshot(record, 'interactive', elapsed)
          readings.launch = { ...ok(0), monotonicNs: 0, processes }
          readings.interactive = { ...ok(interactive / 1e6), monotonicNs: interactive, processes }
          if (hide) {
            child.stdin.write('hide\n')
            monitor = setInterval(() => {
              try {
                snapshot(record, 'hidden', elapsed)
              } catch (error) {
                monitorError = error
                clearInterval(monitor)
              }
            }, 1000)
            continue
          }
        } else {
          clearInterval(monitor)
          if (monitorError) throw monitorError
          if (!hide || readings.footprint || mark.syncNs !== record.mark.syncNs) throw new Error('启动探针事件顺序异常')
          record.mark = mark
          const hidden = BigInt(mark.hiddenCompleteNs), sample = BigInt(mark.hiddenSampleNs)
          const duration = Number(sample - hidden)
          if (hidden < sync || duration < 6e9 || duration > received) throw new Error('隐藏采样时间异常')
          const processes = snapshot(record, 'hidden6', elapsed)
          const monotonicNs = elapsed()
          readings.footprint = { ...await footprint(processes, work), monotonicNs }
          record.footprintEndNs = elapsed()
          snapshot(record, 'afterFootprint', elapsed)
          for (const [key, reading] of Object.entries(usageDelta(mark, duration))) {
            readings[key] = { ...reading, monotonicNs: Number(sample + offset), processes }
          }
        }
        child.stdin.end('finish\n')
      }
    },
  })
  if (result.code === 77) return missing('当前无可用图形会话')
  if (result.code) throw new Error(result.stderr.trim().split('\n').at(-1) || '应用退出码 ' + result.code)
  if (!readings.interactive || (hide && !readings.footprint)) throw new Error('启动探针缺少观测点')
  return { readings }
}
