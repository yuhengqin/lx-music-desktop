import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join, resolve } from 'node:path'
import crypto from 'node:crypto'
import { constants, inflate } from 'node:zlib'

export const root = import.meta.dirname
export const sdk = resolve(root, '../../../../src/renderer/utils/musicSdk')
const read = file => readFileSync(join(sdk, file), 'utf8')

// 只拼入纯函数。边界消失就报错，不加载渲染器、账号、请求或页面初始化。
export const reusedFiles = new Set()
export let reusedLines = 0
function part(file, start, end) {
  const text = read(file)
  const from = text.indexOf(start)
  const to = end ? text.indexOf(end, from + start.length) : text.length
  if (from < 0 || to < 0) throw Error('旧版入口已变更 ' + file + ' ' + start)
  const code = text.slice(from, to).replace(/^export /gm, '')
  reusedFiles.add(file)
  reusedLines += code.trimEnd().split('\n').length
  return file.endsWith('.ts') ? stripTypeScriptTypes(code) : code
}

const common = '../../../common/utils/common.ts'
const qrc = part('tx/qrcDecode.js', 'const DES_ENCRYPT')
const sources = [
  part(common, 'export const sizeFormate', '/**'),
  part(common, 'const numFix', '\n'),
  part(common, 'export const formatPlayTime =', 'export const formatPlayTime2'),
  part('../../../common/utils/lyricUtils/util.ts', 'const encodeNames'),
  part('utils.js', 'export const formatSingerName'),
  part('utils.js', 'export const readSearchPage', '// 排序'),
  part('tx/utils/index.js', 'export const isCompleteSnapshot', 'export const signRequest'),
  part('tx/utils/crypto.js', 'const PART_1'),
  qrc,
  part('tx/lyric.js', 'const parseTools', 'export default'),
  'const search = {\n' + part('tx/musicSearch.js', '  handleResult(', '  search(') + '}',
  'const playlist = {\n' + part('tx/songList.js', '  filterListDetail(', '  getTags(') + '}',
]
export const core = sources.join('\n') + '\n' + readFileSync(join(root, 'adapter.js'), 'utf8')

export function reference() {
  return Function('crypto', 'Buffer', 'nativeInflate', 'constants', core)(crypto, Buffer, inflate, constants)
}

// 固定协议表只取自本仓库。生成的 Swift 常量与 JS 包只在临时构建目录使用。
export const tables = Function('Buffer', qrc + `
  return { sbox, key_rnd_shift, key_perm_c, key_perm_d, key_compression,
    keyBytes: Array.from(QRC_KEY),
    encrypt(bytes) {
      const out = Buffer.alloc(Math.ceil(bytes.length / 8) * 8)
      bytes.copy(out)
      const schedule = tripledes_key_setup(QRC_KEY, DES_ENCRYPT)
      for (let i = 0; i < out.length; i += 8) {
        const block = out.subarray(i, i + 8)
        tripledes_crypt(block, schedule, block)
      }
      return out.toString('hex')
    },
  }
`)(Buffer)

export function swiftTables() {
  return Object.entries(tables).filter(([name]) => name !== 'encrypt').map(([name, array]) =>
    'let ' + name + ': ' + (name === 'sbox' ? '[[Int]]' : '[Int]') + ' = ' + JSON.stringify(array)
  ).join('\n') + '\n'
}
