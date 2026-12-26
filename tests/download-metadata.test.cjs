const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs/promises')
const { renameSync } = require('node:fs')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const { parseFile } = require('music-metadata/node')

const meta = { title: '标题', artist: '歌手', album: '专辑', lyrics: '歌词', APIC: 'https://p1.music.126.net/cover.png?size=1' }
const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const original = Buffer.from('已有的同名图片')

// 三个空的 MPEG 帧和一个仅含 STREAMINFO 的 FLAC 容器，读写均走实际元数据库。
const mp3 = Buffer.alloc(417 * 3)
for (let i = 0; i < mp3.length; i += 417) mp3.writeUInt32BE(0xfffb9000, i)
const flac = Buffer.alloc(42)
flac.write('fLaC')
flac.writeUInt32BE(0x80000022, 4)
flac.writeUInt32BE(0x10001000, 8)
flac.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (15n << 36n) | 4096n, 18)

async function fixture(t, ext, data) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-meta-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, '歌曲.' + ext)
  const sidecar = path.join(dir, '歌曲.png')
  await fs.writeFile(file, data)
  await fs.writeFile(sidecar, original)
  const before = await fs.stat(sidecar, { bigint: true })
  const verify = async() => {
    assert.deepEqual((await fs.readdir(dir)).sort(), [path.basename(file), path.basename(sidecar)].sort())
    assert.deepEqual(await fs.readFile(sidecar), original)
    const after = await fs.stat(sidecar, { bigint: true })
    assert.equal(after.ino, before.ino)
    assert.equal(after.ctimeNs, before.ctimeNs)
  }
  return { dir, file, verify }
}

// 只替换传输层，精确控制何时返回响应、何时更换目标文件。
async function startCover(t, write, file) {
  const ready = Promise.withResolvers()
  const request = new EventEmitter()
  t.mock.method(https, 'request', options => {
    request.end = () => ready.resolve(options)
    return request
  })
  const done = write(file, meta)
  const options = await Promise.race([ready.promise, done])
  assert.ok(options, '未发起封面请求')
  assert.equal(options.path, '/cover.png?size=1&param=500y500')
  const respond = (data = cover, statusCode = 200, complete = true) => {
    const response = Object.assign(Readable.from(Array.isArray(data) ? data : [data]), { statusCode, complete })
    request.emit('response', response)
  }
  return { done, respond, request }
}

for (const [ext, audio] of Object.entries({ mp3, flac })) {
  const write = require('@common/utils/musicMeta/' + ext + 'Meta')
  for (const success of [true, false]) {
    test(ext + ' 封面下载' + (success ? '成功时嵌入图片' : '失败时仍写入文字') + '并保留原同名图', async t => {
      const { file, verify } = await fixture(t, ext, audio)
      const { done, respond, request } = await startCover(t, write, file)
      if (success) respond()
      else {
        t.mock.method(console, 'warn', () => {})
        request.emit('error', new Error('offline'))
      }
      await done
      await verify()
      const { common } = await parseFile(file)
      assert.equal(common.title, meta.title)
      assert.equal(common.artist, meta.artist)
      assert.equal(common.album, meta.album)
      assert.equal(common.lyrics[0].text, meta.lyrics)
      if (success) {
        assert.equal(common.picture[0].format, 'image/png')
        assert.deepEqual(Buffer.from(common.picture[0].data), cover)
      } else assert.equal(common.picture, undefined)
    })
  }

  test(ext + ' 元数据写入失败不破坏原文件与同名图片', async t => {
    const invalid = Buffer.from('损坏的音频')
    const { file, verify } = await fixture(t, ext, invalid)
    const { done, respond } = await startCover(t, write, file)
    respond()
    await assert.rejects(done, /Unsupported audio format/)
    assert.deepEqual(await fs.readFile(file), invalid)
    await verify()
  })

  test(ext + ' 重复写入相同标签保留原文件身份', async t => {
    const { file, verify } = await fixture(t, ext, audio)
    const text = { ...meta, APIC: null }
    await write(file, text)
    const before = await fs.stat(file, { bigint: true })
    await write(file, text)
    const after = await fs.stat(file, { bigint: true })
    assert.equal(after.ino, before.ino)
    assert.equal(after.ctimeNs, before.ctimeNs)
    await verify()
  })

  test(ext + ' 工作线程核验后、标签编辑器接手前替换成品，不能重新认领同名文件', async t => {
    const { file, dir, verify } = await fixture(t, ext, audio)
    const replacement = Buffer.from(audio)
    replacement[replacement.length - 1] = 1
    const other = path.join(dir, 'replacement.' + ext)
    await fs.writeFile(other, replacement)
    const { writeMeta } = require('@renderer/worker/download/common')
    let writing
    t.mock.method(require('@common/utils/musicMeta'), 'setMeta', (...args) => {
      renameSync(other, file)
      writing = write(...args)
    })
    writeMeta({
      ...meta,
      APIC: null,
      filePath: file,
      fileVersion: require('@common/utils/musicMeta/fileVersion')(file),
    }, { lyric: meta.lyrics })
    await writing
    assert.ok((await fs.readFile(file)).equals(replacement), '替换文件被写入了下载标签')
    await verify()
  })

  for (const stage of ['加载模块', '等待封面', '写入标签']) {
    test(ext + ' 在' + stage + '期间被同名音频替换，不给新文件写旧标签', async t => {
      const { file, dir, verify } = await fixture(t, ext, audio)
      const other = path.join(dir, 'replacement.' + ext)
      const replacement = Buffer.from(audio)
      replacement[replacement.length - 1] = 1
      await fs.writeFile(other, replacement)
      const swap = () => renameSync(other, file)
      if (stage === '等待封面') {
        const { done, respond } = await startCover(t, write, file)
        swap()
        respond()
        await done
      } else {
        if (stage === '写入标签') {
          // 元数据库已经准备好新标签，尚未提交其临时文件。
          const rename = fs.rename
          t.mock.method(fs, 'rename', (...args) => {
            swap()
            return rename(...args)
          }, { times: 1 })
        }
        const done = write(file, { ...meta, APIC: null })
        if (stage === '加载模块') swap()
        await done
      }
      assert.ok((await fs.readFile(file)).equals(replacement), '替换文件的字节发生变化')
      await verify()
    })
  }
}

for (const [failure, response] of [
  ['返回 HTTP 错误', [cover, 503]],
  ['响应不完整', [cover, 200, false]],
  ['内容不是图片', [Buffer.from('invalid image')]],
  ['分块传输超限', [[cover, ...Array(256).fill(Buffer.alloc(64 * 1024))]]],
]) {
  test('封面' + failure + '时仍完成歌曲信息写入，不改动同名图', async t => {
    const { file, verify } = await fixture(t, 'mp3', mp3)
    const { done, respond } = await startCover(t, require('@common/utils/musicMeta/mp3Meta'), file)
    t.mock.method(console, 'warn', () => {})
    respond(...response)
    await done
    const { common } = await parseFile(file)
    assert.equal(common.title, meta.title)
    assert.equal(common.picture, undefined)
    await verify()
  })
}

test('等待封面时成品被原地等长改写，同一文件号也不能继续写标签', async t => {
  const { file, verify } = await fixture(t, 'flac', flac)
  const { done, respond } = await startCover(t, require('@common/utils/musicMeta/flacMeta'), file)
  const replacement = Buffer.from(flac)
  replacement[replacement.length - 1] = 1
  await fs.writeFile(file, replacement)
  await fs.utimes(file, 1, 1)
  respond()
  await done
  assert.deepEqual(await fs.readFile(file), replacement)
  await verify()
})
