import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import fixture from '../../../tests/library-perf-fixture.cjs'
import { generateAudio } from './audio.mjs'

const { values } = parseArgs({ options: {
  out: { type: 'string' }, seed: { type: 'string' }, size: { type: 'string' }, full: { type: 'boolean' },
} })
const sizes = [0, 1000, 10000, 50000]
const out = values.out
if (!out || values.seed !== '20261226' || fixture.seed !== 20261226 ||
    (values.full ? values.size !== undefined : !sizes.map(String).includes(values.size))) {
  throw new Error('用法：--out 空目录 --seed 20261226 (--full 或 --size 0|1000|10000|50000)')
}
mkdirSync(out, { recursive: true })
if (readdirSync(out).length) throw new Error('输出目录必须为空')
const json = (file, data) => writeFileSync(join(out, file), JSON.stringify(data) + '\n', { flag: 'wx' })
mkdirSync(join(out, 'library'))
for (const size of values.full ? sizes : [Number(values.size)]) {
  const start = performance.now()
  const file = 'library/' + size + '.json'
  json(file, fixture.b0List(size))
  const ms = (performance.now() - start).toFixed(1)
  console.log(file, ms + ' ms', statSync(join(out, file)).size + ' B')
}
json('library/releases.json', [fixture.b0List(12, 'ordinary', false), fixture.b0List(12, 'ordinary', false, 1)])
for (const file of ['library-edge-cases.json', 'http-scenarios.json', 'script-scenarios.json', 'expected-events.json']) {
  copyFileSync(join(import.meta.dirname, file), join(out, file))
}

mkdirSync(join(out, 'scripts'))
const sources = Object.fromEntries(['kw', 'kg', 'tx', 'wy', 'mg'].map(source =>
  [source, { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] }]))
sources.local = { type: 'music', actions: ['musicUrl', 'lyric', 'pic'], qualitys: [] }
for (const { id, init, body } of JSON.parse(readFileSync(join(out, 'script-scenarios.json')))) {
  if (!/^[a-z-]+$/.test(id)) throw new Error('非法脚本名')
  const header = `/**
 * @name LX 合成测试 ${id}
 * @version 1
 */
`
  const code = init ?? `lx.on('request', async ({ action, info }) => {
  ${body}
})
lx.send('inited', ${JSON.stringify({ sources })})`
  writeFileSync(join(out, 'scripts', id + '.js'), header + code + '\n', { flag: 'wx' })
}
generateAudio(out)
const sha256 = {}
for (const file of readdirSync(out, { recursive: true }).sort()) {
  if (statSync(join(out, file)).isDirectory()) continue
  sha256[file] = createHash('sha256').update(readFileSync(join(out, file))).digest('hex')
}
const manifest = { version: 1, seed: fixture.seed, sha256 }
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
