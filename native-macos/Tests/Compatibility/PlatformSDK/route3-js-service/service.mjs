import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import crypto from 'node:crypto'
import { constants, inflate } from 'node:zlib'

const core = readFileSync(process.argv[2], 'utf8')
const run = Function('crypto', 'Buffer', 'nativeInflate', 'constants', core)(crypto, Buffer, inflate, constants)
const idleMs = Number(process.argv[3])
if (!Number.isSafeInteger(idleMs) || idleMs <= 0) throw Error('无效空闲期限')

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
function onIdle() {
  lines.close()
  process.stdin.destroy()
}

// 顺序处理，避免多个 QRC 任务交错写入同一个压缩字节观测点。
let timer = setTimeout(onIdle, idleMs)
for await (const line of lines) {
  clearTimeout(timer)
  let id = null
  try {
    const request = JSON.parse(line)
    if (!Number.isSafeInteger(request.id) || typeof request.input !== 'string') throw Error('无效请求')
    id = request.id
    const result = await run(request.input)
    process.stdout.write(JSON.stringify({ id, result }) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, error: error.message }) + '\n')
  }
  timer = setTimeout(onIdle, idleMs)
}
clearTimeout(timer)
