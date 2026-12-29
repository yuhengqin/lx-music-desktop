import { createHash } from 'node:crypto'
import { preparePlaylist } from './playlist_fixture.mjs'
import { copyFileSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const [root, destination] = process.argv.slice(2)
const { sha256 } = JSON.parse(readFileSync('Tests/Fixtures/manifest.json', 'utf8'))
const required = [
  ...['0', '1000', '10000', '50000', 'releases'].map(name => 'library/' + name + '.json'),
  'scripts/valid.js', 'runtime/20.wav', 'runtime/180.wav',
]
function verify(directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error('样本目录无效')
  for (const name of required) {
    const path = join(directory, name)
    if (!lstatSync(dirname(path)).isDirectory() || !lstatSync(path).isFile() ||
        createHash('sha256').update(readFileSync(path)).digest('hex') !== sha256[name]) {
      throw new Error('样本校验失败 ' + name)
    }
  }
}
verify(root)
if (destination) {
  for (const name of required) {
    const target = join(destination, name)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(root, name), target)
  }
  verify(destination)
  preparePlaylist(root, join(destination, 'Paged'), { benchmark: false })
}
