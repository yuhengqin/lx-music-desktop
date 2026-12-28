import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sdk, root, reusedFiles, reusedLines } from './legacy.mjs'

const lines = text => text.split('\n').length - Number(text.endsWith('\n'))
const codeFiles = dir => readdirSync(dir, { recursive: true }).filter(file => /\.(?:[cm]?js|ts|swift)$/.test(file))
const read = path => readFileSync(path, 'utf8')

function size(files) {
  return { files: files.length, lines: files.reduce((sum, path) => sum + lines(read(path)), 0) }
}

export function inventory(routes) {
  const totals = []
  for (const platform of ['kw', 'kg', 'tx', 'wy', 'mg']) {
    const dir = join(sdk, platform)
    const files = codeFiles(dir)
    const all = files.map(path => join(dir, path))
    totals.push(...all)
    const subset = files.filter(path => !/^(?:api-(?:temp|test)\.js|temp\/)/.test(path))
    const imports = new Set(), host = new Set(), network = [], auth = []
    for (const file of subset) {
      const src = read(join(dir, file)).replace(/^\s*\/\/.*$/gm, '')
      for (const [, name] of src.matchAll(/^(?:import|export) .+ from ['"]([^'"]+)['"]/gm)) {
        if (!name.startsWith('./')) imports.add(name)
      }
      for (const [, api] of src.matchAll(/\b(Buffer\.\w+|crypto\.\w+|createCipheriv|createDecipheriv|inflate|URL|BigInt|toMD5|decodeKrc|decodeQrc|weapi|eapi|infSign)\s*\(/g)) {
        host.add(api)
      }
      if (/\b(?:httpFetch|createHttpFetch|eapiRequest|signRequest)\s*\(/.test(src)) network.push(file)
      if (/\b(?:toMD5|wbdCrypto|signatureParams|infSign|createSignature|signRequest|zzcSign|eapi|weapi|eapiRequest)\b/.test(src)) auth.push(file)
    }
    console.log(platform, JSON.stringify({
      ...size(all), subset: size(subset.map(file => join(dir, file))),
      imports: [...imports].sort(), calls: [...host].sort(), requestFiles: network.length, signatureFiles: auth.sort(),
    }))
  }
  console.log('五平台合计', size(totals))
  for (const route of routes) {
    const own = codeFiles(join(root, route)).map(file => join(root, route, file))
    const shared = route === 'route1-swift' ? ['Native.swift']
      : route === 'route2-jsc' ? ['Native.swift', 'adapter.js'] : ['adapter.js']
    console.log(route, '专属', size(own), '含共用运行代码', size([...own, ...shared.map(path => join(root, path))]))
  }
  console.log('两条 JS 路线各复用旧实现', reusedFiles.size, '个文件的片段共', reusedLines, '行')
  const tooling = ['main.swift', 'legacy.mjs', 'generate_fixtures.mjs', 'run_experiment.mjs', 'inventory.mjs']
  console.log('实验驱动和基准工具', size(tooling.map(file => join(root, file))))
}
