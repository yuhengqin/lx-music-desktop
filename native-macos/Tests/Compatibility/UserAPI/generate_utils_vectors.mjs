// 用项目 Electron 的 Node 模式运行，标准输出重定向至 utils-vectors.json。
// ELECTRON_RUN_AS_NODE=1 <Electron> generate_utils_vectors.mjs > utils-vectors.json
import { readFileSync } from 'node:fs'
import { constants, createCipheriv, createHash, createPublicKey, getCiphers, publicEncrypt, randomBytes } from 'node:crypto'
import zlib from 'node:zlib'

if (!process.versions.electron) throw new Error('请用项目 Electron 的 ELECTRON_RUN_AS_NODE=1 模式生成')
const source = readFileSync(new URL('../../../../src/main/modules/userApi/renderer/preload.js', import.meta.url), 'utf8')
const literal = source.match(/^    utils: (\{[\s\S]*?^    \}),\n    currentScriptInfo:/m)?.[1]
if (!literal) throw new Error('找不到旧版 lx.utils')
// 仅提取工具对象，使用真实内置模块，不启动窗口、IPC、网络或用户脚本。
const bindings = { constants, createCipheriv, createHash, publicEncrypt, randomBytes, zlib, Buffer }
const utils = Function(...Object.keys(bindings), 'return ' + literal)(...Object.values(bindings))

// 临时生成的 1024 位测试密钥只保留公钥。
const pem = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDOo3YjUbxi/5e8p9wWl8HghTUj
l3ykAqsCubx3fNGAFHQ6idDBOpcAqG58MFvL0qjVRzzaIglz5bznTJ1cwhCGHdD5
qza79ZRPONs3+NySrtn58zT72go2pBFP9IJBFX1/HeSW1zZeHekRc8cVN1rm9uZC
bFmfvDTuDZHsiZ7zLwIDAQAB
-----END PUBLIC KEY-----
`
const pkcs1 = createPublicKey(pem).export({ format: 'pem', type: 'pkcs1' })
const longPem = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyF79x9s7hv6sB4F5Qn/5
+YFVUzO/sa8K6hCjY5FXYeqD1kO8yS/FL1cckszoCtTmqAmy98BzmoU7B0aChvdB
nq3Vvc3DgF8ZzZ1s7mlgfzMCaYOOwGjumOmfYqm/3L5kbncgAzuyRgApoW8xWVHW
8blorgmPvS7zhlG4qNgaIMIgce16ccn9G6G6BxB7E/e8wpYx9F3a8MOv+NMD1OYi
ZSC+pUNYRjIP9aWvDBsk5WSSFuFCKM0lKlV9+ihzRYNWV+KlHNj5TMxJqdGi0uG8
ro5U9B7bqA39/P86VMyjgV0uI51oFpzs6cbAZuOiMLVwjbDvRrb2I1jS2zworJ7p
uQIDAQAB
-----END PUBLIC KEY-----
`
const bytes = hex => ({ hex })
const sequence = n => bytes(Buffer.from(Array.from({ length: n }, (_, i) => i)).toString('hex'))
const expand = input => {
  if (input?.hex != null) return Uint8Array.from(Buffer.from(input.hex, 'hex'))
  if (typeof input?.repeat === 'number') return input.text.repeat(input.repeat)
  return input
}
const cases = []
async function sample(method, ...args) {
  const [group, name] = method.split('.')
  const row = { method, args }
  try {
    const value = await utils[group][name](...args.map(expand))
    if (method === 'crypto.randomBytes') row.byteLength = value.byteLength
    else if (typeof value === 'string') row.string = value
    else row.hex = value.toString('hex')
  } catch (error) {
    row.error = error.name
    row.message = error.message
  }
  cases.push(row)
}

const binary = bytes('00ff80fe4100')
for (const data of ['', 'abc', '中文', 'a\u{20000}b', { text: 'lx中', repeat: 100000 }, binary, 42, null]) {
  await sample('crypto.md5', data)
}
for (const mode of getCiphers().filter(m => m.startsWith('aes-')).sort()) {
  const [, bits, algorithm] = mode.split('-')
  const iv = sequence(algorithm === 'ecb' ? 0 : algorithm === 'gcm' ? 12 : 16)
  for (const n of [0, 16, 37]) await sample('crypto.aesEncrypt', sequence(n), mode, sequence(bits / 8), iv)
  if (algorithm === 'gcm') {
    for (let n = 1; n < 12; n++) await sample('crypto.aesEncrypt', sequence(37), mode, sequence(bits / 8), sequence(n))
  }
}
const key = '0123456789abcdef'
await sample('crypto.aesEncrypt', '中文\u0000\u{20000}', 'AES-128-CBC', key, key)
await sample('crypto.aesEncrypt', binary, 'aes-128-ecb', key, null)
await sample('crypto.aesEncrypt', binary, 'aes-128-ecb', key, '')
await sample('crypto.aesEncrypt', binary, 'aes-128-gcm', key, key)
for (const [mode, k, iv] of [['aes-128-cbc', 'bad', key], ['aes-128-cbc', key, 'bad'],
  ['aes-128-ecb', key, key], ['aes-128-gcm', key, ''], ['aes-192-cfb', sequence(24), key], ['bad', key, key]]) {
  await sample('crypto.aesEncrypt', binary, mode, k, iv)
}
for (const input of [sequence(0), bytes('616263'), sequence(128), sequence(129), bytes('ff'.repeat(128)), 'abc']) {
  await sample('crypto.rsaEncrypt', input, pem)
}
await sample('crypto.rsaEncrypt', binary, pkcs1)
await sample('crypto.rsaEncrypt', binary, longPem)
await sample('crypto.rsaEncrypt', binary, 'invalid')
for (const size of [-1, '16', -0.1, 1.1, 0.9]) await sample('crypto.randomBytes', size)

for (const enc of ['utf8', 'UTF-8', 'latin1', 'binary', 'ascii', 'utf16le', 'ucs-2', 'hex', 'base64', 'base64url']) {
  const text = enc === 'hex' ? '00ffFe41' : enc.startsWith('base64') ? 'AP+A/kEA' : 'a\u0000ÿ中\u{20000}'
  await sample('buffer.from', text, enc)
  await sample('buffer.bufToString', binary, enc)
}
for (const [text, enc] of [['abc', 'hex'], ['abq123', 'hex'], ['x0', 'hex'], ['a b_!-/g=', 'base64'],
  ['YQ', 'base64'], ['Zg=more', 'base64'], ['abc', 'invalid']]) await sample('buffer.from', text, enc)
await sample('buffer.from', [0, -1, 256, 511, 1.9])
await sample('buffer.from', '中文')
await sample('buffer.from', 12)
await sample('buffer.bufToString', 'ÿ中', 'hex')
await sample('buffer.bufToString', bytes('efbbbf41e4b8'))
await sample('buffer.bufToString', binary, 'invalid')

const streams = []
for (const input of ['', 'abc', binary, { text: '重复内容\u0000', repeat: 20000 }]) {
  const compressed = await utils.zlib.deflate(expand(input))
  const output = await utils.zlib.inflate(compressed)
  if (!output.equals(Buffer.from(expand(input)))) throw new Error('旧版压缩往返失败')
  streams.push({ input, compressed: compressed.toString('base64') })
}
for (const hex of ['', 'deadbeef', '789c4b4c4a0600024d01', '789c4b4c4a0600024d0128',
  '4b4c4a0600', '1f8b08000000000000034b4c4a0600c241243503000000']) await sample('zlib.inflate', bytes(hex))
const dictionary = Buffer.from('lx dictionary')
const withDictionary = zlib.deflateSync('lx dictionary sample', { dictionary })
await sample('zlib.inflate', bytes(withDictionary.toString('hex')))
const bomb = await utils.zlib.deflate(new Uint8Array(10 * 1024 * 1024 + 1))
const { electron, node, zlib: version } = process.versions
console.log(JSON.stringify({ electron, node, zlib: version, cases, streams, bomb: bomb.toString('base64') }, null, 2))
