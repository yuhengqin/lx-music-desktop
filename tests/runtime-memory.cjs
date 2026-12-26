// 仅在 --memory 采样进程中安装。macOS footprint 将压缩页和常驻页按归属进程统计。
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { getHeapStatistics } = require('node:v8')
const threads = require('node:worker_threads')
const { app } = require('electron')

const mib = bytes => +(bytes / 1048576).toFixed(3)
const heap = info => ({
  used: mib(info.used_heap_size),
  committed: mib(info.total_physical_size),
  external: mib(info.external_memory),
})

function footprint(dir) {
  const metrics = app.getAppMetrics()
  const file = path.join(dir, 'footprint.json')
  execFileSync('/usr/bin/footprint', ['-f', 'bytes', '-j', file, ...metrics.flatMap(p => ['-p', String(p.pid)])])
  const { processes } = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.unlinkSync(file)
  return metrics.map(({ pid, type, name }) => {
    const proc = processes.find(p => p.pid === pid)
    if (!proc) throw new Error('无法采样进程 ' + pid)
    const categories = {}
    for (const [key, value] of Object.entries(proc.categories)) {
      // footprint 的 dirty 已包含 swapped，重复相加会把压缩页算两遍。
      if (value.dirty) categories[key] = mib(value.dirty)
    }
    return { type: name || type, total: mib(proc.footprint), categories }
  })
}

module.exports = () => {
  let db
  const Worker = threads.Worker
  threads.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options)
      if (String(url).includes('dbService.worker')) db = this
    }
  }
  const queries = {}
  return {
    record(name, data) {
      if (name === 'player_list_query') queries[data.type] = (queries[data.type] ?? 0) + 1
    },
    async sample(dir, js) {
      const browser = heap(getHeapStatistics())
      const database = heap(await db.getHeapStatistics())
      const renderer = heap(await js("require('node:v8').getHeapStatistics()"))
      const elements = await js("document.getElementsByTagName('*').length")
      const processes = process.platform === 'darwin' ? footprint(dir) : undefined
      return { browser, database, renderer, elements, queries, processes }
    },
  }
}
