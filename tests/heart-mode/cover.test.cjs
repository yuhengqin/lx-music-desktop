const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const { getMusicFilePic } = require('@renderer/worker/main/music')

const fixture = async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-cover-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  t.mock.method(os, 'tmpdir', () => dir)
  const file = path.join(dir, '试听 #1 100%.mp3')
  await fs.copyFile(require.resolve('@renderer/assets/medias/Silence02s.mp3'), file)
  return file
}

const checkFile = async(url, expected) => {
  for (const page of ['http://localhost:9080/', 'file:///dist/index.html']) {
    const src = new URL(url, page)
    assert.equal(src.protocol, 'file:')
    assert.equal(src.hash, '')
    assert.ok((await fs.readFile(fileURLToPath(src))).equals(expected))
  }
}

for (const size of [400_000, 400_001]) {
  test(`内嵌封面 ${size} 字节时保持图片内容和正确的地址类型`, async t => {
    const file = await fixture(t)
    const { updateFile } = await import('music-metadata/node')
    const data = Buffer.alloc(size)
    const jpg = await fs.readFile(require.resolve('@renderer/assets/images/defaultUser.jpg'))
    jpg.copy(data)
    await updateFile(file, { picture: [{ format: 'image/jpeg', data, type: 'Cover (front)' }] })
    const pic = await getMusicFilePic(file)
    if (size > 400_000) await checkFile(pic, data)
    else assert.ok(pic === 'data:image/jpeg;base64,' + data.toString('base64'))
  })
}

test('无封面时返回空值，同名 PNG 和 JPG 在开发、生产页面均能按原路径读取', async t => {
  const file = await fixture(t)
  assert.equal(await getMusicFilePic(file), '')
  const png = await fs.readFile(require.resolve('@common/theme/images/landingMoon.png'))
  const jpg = await fs.readFile(require.resolve('@renderer/assets/images/defaultUser.jpg'))
  await fs.writeFile(file.replace(/\.mp3$/, '.png'), png)
  await checkFile(await getMusicFilePic(file), png)
  await fs.writeFile(file.replace(/\.mp3$/, '.jpg'), jpg)
  await checkFile(await getMusicFilePic(file), jpg)
})

test('不同目录下同名歌曲的大封面在切歌和回退后仍分别对应原图', async t => {
  const first = await fixture(t)
  const second = path.join(path.dirname(first), '另一张专辑', path.basename(first))
  await fs.mkdir(path.dirname(second))
  await fs.copyFile(first, second)
  const { updateFile } = await import('music-metadata/node')
  const jpg = await fs.readFile(require.resolve('@renderer/assets/images/defaultUser.jpg'))
  const [a, b] = [1, 2].map(byte => Buffer.concat([jpg, Buffer.alloc(400_001, byte)]))
  for (const [file, data] of [[first, a], [second, b]]) {
    await updateFile(file, { picture: [{ format: 'image/jpeg', data, type: 'Cover (front)' }] })
  }
  const firstUrl = await getMusicFilePic(first)
  await checkFile(firstUrl, a)
  const secondUrl = await getMusicFilePic(second)
  await checkFile(secondUrl, b)
  assert.notEqual(firstUrl, secondUrl)
  await checkFile(firstUrl, a)
  await checkFile(await getMusicFilePic(first), a)
  await checkFile(secondUrl, b)
})
