#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const local = name => new URL(name, import.meta.url)
const schema = JSON.parse(readFileSync(local('benchmark-sample.schema.json'), 'utf8'))
const fields = schema.properties
const units = new Map(schema.oneOf.flatMap(({ properties }) =>
  properties.metric.enum.map(metric => [metric, properties.unit.const])))
const pointPattern = new RegExp(fields.point.pattern)
const commitPattern = new RegExp(fields.commit.pattern)
const text = value => typeof value === 'string' && value.length > 0
const positiveInt = value => Number.isInteger(value) && value > 0 && value <= schema.definitions.positiveInt.maximum

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function object(value, rule, name) {
  check(value && typeof value === 'object' && !Array.isArray(value), name + ' 应为对象')
  for (const key of rule.required) check(Object.hasOwn(value, key), name + ' 缺少 ' + key)
  for (const key of Object.keys(value)) check(Object.hasOwn(rule.properties, key), name + ' 未知字段 ' + key)
}

// 只实现 BenchmarkSample v1 的逐行约束，枚举、正则和单位直接取自随附 Schema。
function validateRow(row) {
  object(row, schema, '样本')
  for (const [key, rule] of Object.entries(fields)) {
    if (rule.enum) check(rule.enum.includes(row[key]), '非法枚举 ' + key)
  }
  check(row.schemaVersion === fields.schemaVersion.const, '非法 schemaVersion')
  check(text(row.commit) && commitPattern.test(row.commit), '非法 commit')
  check(positiveInt(row.round), '非法 round')
  check(Number.isSafeInteger(row.monotonicNs) && row.monotonicNs >= 0, '非法 monotonicNs')
  check(text(row.outputPath) && text(row.processGroup), '非法 outputPath/processGroup')
  check(text(row.point) && pointPattern.test(row.point), '非法 point')
  check(units.get(row.metric) === row.unit, '指标与单位不匹配')
  const base = row.point.split('/')[0]
  const idle = base === 'idle'
  if (row.metric === 'energy') check(base === 'window', 'energy 需要 window')
  if (row.metric === 'idleEnergy') check(idle, 'idleEnergy 需要 idle')
  check(Array.isArray(row.processes), '非法 processes')
  if (idle) {
    check(['idleEnergy', 'duration'].includes(row.metric), '非法空载指标')
    check(row.processes.length === 0, '空载进程必须为空')
  }
  const pids = new Set()
  for (const process of row.processes) {
    object(process, fields.processes.items, '进程')
    check(positiveInt(process.pid) && text(process.type), '非法 pid/type')
    check(!pids.has(process.pid), '重复 PID')
    pids.add(process.pid)
  }
  if (row.status === 'ok') {
    check(idle || pids.size > 0, '负载缺少进程')
    if (row.scenario === 'backgroundSource') {
      check(['device', 'loopback'].includes(row.audioOutput), '主对照 audioOutput 无实际输出')
    }
    check(!Object.hasOwn(row, 'reason') && Number.isFinite(row.value) &&
      row.value >= 0 && row.value <= Number.MAX_SAFE_INTEGER, '非法成功读数')
    if (['bytes', 'count'].includes(row.unit)) check(Number.isInteger(row.value), '需要整数读数')
  } else {
    check(!Object.hasOwn(row, 'value') && text(row.reason), '非成功样本需要原因且不得附读数')
  }
}

function parseLine(line) {
  const row = JSON.parse(line)
  // 语法已由 JSON.parse 检查。回看原文，跳过字符串内部的括号，按对象分别核对解码后的键。
  const objects = []
  for (const [token, quoted, colon] of line.matchAll(/[{}]|("(?:[^"\\]|\\.)*")(\s*:)?/g)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (colon) {
      const keys = objects.at(-1)
      const key = JSON.parse(quoted)
      check(!keys.has(key), '重复属性 ' + key)
      keys.add(key)
    }
  }
  validateRow(row)
  return row
}

function readRows(path) {
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)).split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  check(lines.length, String(path) + ' 无样本')
  return lines.map((line, index) => {
    try {
      return parseLine(line)
    } catch (error) {
      throw new Error(String(path) + ':' + (index + 1) + ' ' + error.message)
    }
  })
}

// 配对与文件顺序无关。每个序号的两端各有独立的负载和空载窗口。
function validatePairs(rows) {
  const pairs = new Map()
  const windows = new Map()
  const background = new Map()
  const batchFields = ['commit', 'processGroup', 'outputPath']
  for (const row of rows) {
    const group = row.scenario + '#' + row.round
    const batch = group + ' ' + row.build
    const [base, index] = row.point.split('/')
    if (row.scenario === 'backgroundSource') {
      if (!background.has(batch)) background.set(batch, { first: row, footprint: false, energy: false })
      const current = background.get(batch)
      for (const field of batchFields) {
        check(current.first[field] === row[field], batch + ' 主对照批次不一致 ' + field)
      }
      if (base === 'hidden150' && row.metric === 'footprint') current.footprint = true
      if (row.metric === 'energy') current.energy = true
    }
    const key = group + ' ' + row.point + ' ' + row.metric
    if (!pairs.has(key)) pairs.set(key, new Map())
    const pair = pairs.get(key)
    check(!pair.has(row.build), key + ' 重复构建 ' + row.build)
    pair.set(row.build, row)

    if (row.metric === 'energy' || row.metric === 'idleEnergy' ||
        (row.metric === 'duration' && (base === 'idle' || base === 'window'))) {
      const id = batch + (index ? '/' + index : '')
      if (!windows.has(id)) windows.set(id, new Map())
      windows.get(id).set(base + ' ' + row.metric, row)
    }
  }
  for (const [batch, current] of background) {
    check(current.footprint, batch + ' 缺少 hidden150 footprint')
    check(current.energy, batch + ' 缺少主对照能耗窗口')
  }
  for (const [id, window] of windows) {
    if (window.size === 1 && window.has('window duration')) continue
    const load = window.get('window energy')
    for (const key of ['window energy', 'window duration', 'idle idleEnergy', 'idle duration']) {
      const row = window.get(key)
      check(row, id + ' 缺少 ' + key)
      for (const field of [...batchFields, 'cache', 'audioOutput']) {
        check(load[field] === row[field], id + ' 窗口不一致 ' + field)
      }
      if (row.metric === 'duration' && row.status === 'ok') check(row.value >= 900000, id + ' 稳定窗口不足 15 分钟')
    }
    const duration = window.get('window duration')
    const idleDuration = window.get('idle duration')
    for (const [energy, time] of [[load, duration], [window.get('idle idleEnergy'), idleDuration]]) {
      check(energy.status !== 'ok' || time.status === 'ok', id + ' 能量缺少有效 duration')
    }
  }
  for (const [key, pair] of pairs) {
    check(pair.size === fields.build.enum.length, key + ' 缺少双端配对')
    const [left, right] = pair.values()
    if (left.status === 'ok' && right.status === 'ok') {
      check(left.cache === right.cache && left.audioOutput === right.audioOutput, key + ' 两端条件不一致')
    }
  }
}

function selfTest() {
  const rows = readRows(local('benchmark-paired-example.jsonl'))
  validatePairs(rows)
  check(rows.some(row => row.status === 'unmeasured'), '缺少未测示例')
  const sample = rows.find(row => row.metric === 'footprint')
  validateRow({ ...sample, point: 'hidden150/2', audioOutput: 'loopback' })
  validatePairs(rows.map(row => ({ ...row, point: row.point + '/2' })).reverse())
  let count = 0
  function reject(fn, reason) {
    assert.throws(fn, reason)
    count++
  }
  const line = JSON.stringify(sample)
  reject(() => parseLine(line.replace('"audioOutput":', '"audioOutput":"muted","audioOutput":')), /重复属性 audioOutput/)
  reject(() => parseLine('{"a":1,"\\u0061":2}'), /重复属性 a/)
  reject(() => parseLine(line.replace('"pid":', '"\\u0070id":1,"pid":')), /重复属性 pid/)
  parseLine(JSON.stringify({ ...sample, processGroup: '{"a":1,"a":2}' }))

  const scenarios = ['pausedHidden', 'operationLoop', 'backgroundAfterSearch']
  for (const scenario of scenarios) {
    const window = rows.filter(row => ['window', 'idle'].includes(row.point)).map(row => ({ ...row, scenario }))
    window.forEach(validateRow)
    validatePairs(window)
    validatePairs(window.filter(row => row.point === 'window' && row.metric === 'duration').map(row => ({ ...row, value: 1 })))
    for (const point of ['window', 'idle']) {
      reject(() => validatePairs(window.filter(row => row.point !== point || row.metric !== 'duration')),
        new RegExp('缺少 ' + point + ' duration'))
    }
  }
  reject(() => validatePairs(rows.filter(row => row !== sample)), /缺少 hidden150 footprint/)
  reject(() => validatePairs(rows.filter(row => row.metric !== 'footprint')), /缺少 hidden150 footprint/)
  for (const patch of [{ commit: '1234567' }, { processGroup: 'other' }, { outputPath: 'other' }]) {
    const changed = { ...sample, ...patch }
    validateRow(changed)
    reject(() => validatePairs(rows.map(row => row === sample ? changed : row)), /批次不一致/)
  }
  for (const status of ['unmeasured', 'failed', 'cancelled']) {
    const missing = { ...sample, status, reason: 'noReading' }
    delete missing.value
    validateRow(missing)
    validatePairs(rows.map(row => row === sample ? missing : row))
  }
  for (const [patch, reason] of [
    [{ audioOutput: 'muted' }, /audioOutput/], [{ audioOutput: 'none' }, /audioOutput/],
    [{ processes: [{ pid: 1, type: 'main' }, { pid: 1, type: 'gpu' }] }, /重复 PID/],
    [{ processes: [] }, /缺少进程/], [{ point: 'hidden-150' }, /非法 point/],
    [{ point: 'click/0' }, /非法 point/], [{ point: 'click/01' }, /非法 point/],
    [{ unit: 'ms' }, /单位/], [{ value: -1 }, /成功读数/], [{ value: 0.5 }, /整数读数/],
    [{ status: 'failed', reason: 'failed' }, /不得附读数/], [{ extra: true }, /未知字段/],
    [{ metric: 'idleEnergy', unit: 'joules', point: 'idle' }, /空载进程/],
  ]) reject(() => validateRow({ ...sample, ...patch }), reason)
  for (const point of ['window', 'idle']) {
    const time = rows.find(row => row.point === point && row.metric === 'duration')
    reject(() => validatePairs(rows.filter(row => row !== time)), /缺少 .* duration/)
    const missing = { ...time, status: 'unmeasured', reason: 'missingTimer' }
    delete missing.value
    validateRow(missing)
    reject(() => validatePairs(rows.map(row => row === time ? missing : row)), /缺少有效 duration/)
    for (const patch of [{ round: 2 }, { scenario: 'pausedHidden' }, { point: point + '/2' },
      { processGroup: 'other' }, { value: 899999 }]) {
      const changed = { ...time, ...patch }
      validateRow(changed)
      reject(() => validatePairs(rows.map(row => row === time ? changed : row)), /缺少|批次不一致|不足/)
    }
  }
  reject(() => validatePairs(rows.filter(row => row.metric === 'footprint')), /缺少主对照能耗窗口/)
  reject(() => validatePairs(rows.filter(row => row.build === sample.build)), /缺少双端配对/)
  reject(() => validatePairs([...rows, sample]), /重复构建/)
  console.log('配对样例 ' + rows.length + ' 行、带序号逆序配对及 ' + scenarios.length + ' 个跨场景窗口通过，负例 ' + count + ' 项均按预期拒绝')
}

try {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--self-test') selfTest()
  else {
    const paired = args[0] === '--paired'
    if (paired) args.shift()
    check(args.length && !args.some(path => path.startsWith('--')),
      '请运行 node validate_benchmark_jsonl.mjs --self-test 或 [--paired] 文件.jsonl ...')
    const rows = args.flatMap(readRows)
    if (paired) validatePairs(rows)
    console.log(rows.length + ' 行' + (paired ? '双端配对' : '单行格式与语义') + '校验通过')
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
