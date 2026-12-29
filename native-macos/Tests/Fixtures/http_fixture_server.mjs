import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

// 仅处理单段字节范围，包括开放末尾和后缀范围。无效范围返回 416。
function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start <= end ? [start, end] : null
}

export function fixtureServer(dir) {
  const config = JSON.parse(readFileSync(join(dir, 'http-scenarios.json')))
  const media = readFileSync(join(dir, config.media))
  const cover = readFileSync(join(dir, config.cover))
  return createServer((req, res) => {
    const path = req.url.split('?')[0]
    const route = Object.hasOwn(config.routes, path) ? config.routes[path] : { status: 404 }
    res.sendDate = false
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
    if (route.location) res.setHeader('Location', route.location)
    if (route.status !== 200) return res.writeHead(route.status).end()

    let body = media
    let type = 'audio/wav'
    if (route.bytes) {
      body = Buffer.alloc(route.bytes, 65)
      type = 'application/octet-stream'
    } else if (route.text) {
      body = Buffer.from(route.text)
      type = 'text/plain'
    } else if (route.image) {
      body = cover
      type = 'image/png'
    }
    res.setHeader('Content-Type', type)
    if (route.range) res.setHeader('Accept-Ranges', 'bytes')
    if (route.range && req.headers.range !== undefined) {
      const range = byteRange(req.headers.range, body.length)
      if (!range) return res.writeHead(416, { 'Content-Range': 'bytes */' + body.length }).end()
      const [start, end] = range
      res.statusCode = 206
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + body.length)
      body = body.subarray(start, end + 1)
    }
    if (!route.chunkBytes || route.intervalMs) res.setHeader('Content-Length', body.length)
    let timer
    res.once('close', () => clearTimeout(timer))
    const send = () => {
      if (req.method === 'HEAD') return res.end()
      // 首次中断后，允许客户端在同一 URL 按偏移继续下载。
      if (route.cutAfter && !req.headers.range) {
        res.setHeader('Connection', 'close')
        // 即刻断连时 URLSession 可以丢弃尚未交付的首块。分开验证该竞态和明确的部分续传。
        const prefix = body.subarray(0, route.cutAfter)
        if (req.url === '/interrupted?immediate') return res.end(prefix)
        res.write(prefix)
        timer = setTimeout(() => res.end(), 50)
        return
      }
      if (!route.chunkBytes) return res.end(body)
      let offset = 0
      const write = () => {
        while (offset < body.length) {
          const chunk = body.subarray(offset, offset + route.chunkBytes)
          offset += chunk.length
          const ready = res.write(chunk)
          if (route.intervalMs) {
            timer = setTimeout(write, route.intervalMs)
            return
          }
          if (!ready) return void res.once('drain', write)
        }
        res.end()
      }
      write()
    }
    if (route.delayMs) timer = setTimeout(send, route.delayMs)
    else send()
  })
}

export async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('用法：node http_fixture_server.mjs 生成目录')
  const server = fixtureServer(process.argv[2])
  console.log('http://127.0.0.1:' + await listen(server))
  const close = () => {
    server.close()
    server.closeAllConnections()
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}
