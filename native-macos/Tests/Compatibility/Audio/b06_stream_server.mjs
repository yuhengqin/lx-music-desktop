// 只向一次受控回环请求发送测试信号。收到解码端回执之前，末段不会进入 TCP。
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const body = readFileSync(process.argv[2])
const split = Math.floor(body.length * 2 / 3)
const deadline = setTimeout(() => process.exit(1), 15000)
const server = createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/signal') return res.writeHead(404).end()
  server.close()
  res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': 'application/octet-stream', Connection: 'close' })
  res.write(body.subarray(0, split))
  process.stdin.once('data', bytes => {
    if (bytes.length !== 1 || bytes[0] !== 1) return process.exit(1)
    process.stdin.pause()
    res.end(body.subarray(split))
  })
  process.stdin.once('end', () => {
    if (!res.writableEnded) process.exit(0)
  })
})
server.on('close', () => clearTimeout(deadline))
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
