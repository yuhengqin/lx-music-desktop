import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import { verifyHTTP } from './verify_http.mjs'
import { verifyScripts } from './verify_scripts.mjs'

const source = import.meta.dirname
const read = (dir, file) => readFileSync(join(dir, file))
const json = (dir, file) => JSON.parse(read(dir, file))
const hash = data => createHash('sha256').update(data).digest('hex')
const generator = join(source, 'generate_fixtures.mjs')
const seed = ['--seed', '20261226']
const reference = json(source, 'manifest.json')

function verifyArguments(dir) {
  for (const args of [['--full'], ['--seed', '0', '--full'], [...seed, '--size=-1'],
    [...seed, '--size', '1e3'], [...seed, '--size', '1000', '--full']]) {
    const run = spawnSync(process.execPath, [generator, '--out', dir, ...args], { encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /用法/)
    assert.deepEqual(readdirSync(dir), [])
  }
  console.log('缺失种子、错误种子、非法规模和冲突参数均被拒绝')
}

function generate(dir) {
  execFileSync(process.execPath, [generator, '--out', dir, ...seed, '--full'], { stdio: 'inherit' })
  const hashes = {}
  let bytes = 0
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    assert.ok(entry.isFile())
    const file = join(entry.parentPath, entry.name).slice(dir.length + 1)
    const data = read(dir, file)
    hashes[file] = hash(data)
    bytes += data.length
  }
  const manifest = json(dir, 'manifest.json')
  const { 'manifest.json': manifestHash, ...files } = hashes
  assert.equal(manifest.seed, 20261226)
  assert.deepEqual(files, manifest.sha256)
  console.log('共', bytes, '字节，清单 SHA-256', manifestHash)
  return hashes
}

function verifyLibrary(dir, events) {
  for (const size of [0, 1000, 10000, 50000]) {
    const { list } = json(dir, 'library/' + size + '.json')
    assert.equal(list.length, size)
    assert.equal(new Set(list.map(t => t.id)).size, size)
    if (!size) continue
    assert.equal(list[0].id, 'kw_0')
    assert.equal(list.at(-1).meta.songId, String(size - 1))
    assert.deepEqual(Object.keys(list[0].meta), ['songId'])
    assert.equal(list[5].source, 'local')
    assert.deepEqual(list[22].meta.qualitys, [])
    for (const scenario of events.playback) {
      if (scenario.target) assert.ok(list.some(t => t.id === scenario.target))
      const starts = scenario.events.filter(event => event.startsWith('started'))
      assert.equal(starts.length, scenario.events.includes('failed') ? 0 : 1)
    }
  }
  const [first, second] = json(dir, 'library/releases.json')
  const track = first.list[1]
  assert.equal(track.id, second.list[1].id)
  assert.notEqual(track.meta.albumName, second.list[1].meta.albumName)
  const { tracks, insertions } = json(dir, 'library-edge-cases.json')
  assert.deepEqual(tracks.slice(0, 3).map(t => t.id), [7, '7', '7.0'])
  assert.ok(!('interval' in tracks[1]) && !('albumName' in tracks[2].meta))
  assert.deepEqual(insertions.map(item => item.entryId), events.queue.consume)
  assert.deepEqual(insertions.map(item => item.listId), [first.id, first.id, second.id])
  assert.ok(insertions.every(item => item.id === track.id))
}

function verifyAudio(dir) {
  const index = json(dir, 'audio/index.json')
  const matrix = index.filter(item => item.channels === 2 && item.path !== 'audio/内嵌.flac')
  assert.equal(new Set(matrix.map(item => item.path)).size, 25)
  const pcm = {}
  for (const { path, codec, rate, channels, frames } of index) {
    const file = join(dir, path)
    const probe = JSON.parse(execFileSync('/opt/homebrew/bin/ffprobe', [
      '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
    ]))
    const ext = extname(path).slice(1)
    assert.ok(probe.format.format_name.split(',').includes(ext === 'oga' ? 'ogg' : ext), path)
    const stream = probe.streams.find(s => s.codec_type === 'audio')
    assert.deepEqual([stream.codec_name, Number(stream.sample_rate), stream.channels], [codec, rate, channels], path)
    // Opus 的容器时长包括预跳帧。实际解码长度必须精确相等。
    const duration = frames / rate + (codec === 'opus' ? 312 / 48000 : 0)
    assert.ok(Math.abs(Number(stream.duration) - duration) < 0.00001, path)
    const decoded = execFileSync('/opt/homebrew/bin/ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-i', file, '-map', '0:a:0', '-f', 's16le', '-',
    ], { maxBuffer: 4 * 1024 * 1024 })
    assert.equal(decoded.length / (2 * channels), frames, path)
    assert.ok(decoded.some(byte => byte !== 0), path)
    pcm[path] = hash(decoded)
    if (codec === 'flac') assert.equal(pcm[path], pcm['audio/pcm_s16le-' + rate + '.wav'], path)
    if (ext === 'oga') assert.equal(pcm[path], pcm[path.replace(/oga$/, 'ogg')], path)
    if (path === 'audio/内嵌.flac') {
      assert.equal(probe.format.tags.LYRICS, read(dir, 'audio/复合.lrc').toString())
      assert.ok(probe.streams.some(s => s.codec_name === 'png' && s.disposition.attached_pic))
    }
  }
  assert.equal(new TextDecoder('gbk').decode(read(dir, 'audio/编码.lrc')), read(dir, 'audio/中文 空格 #1.lrc').toString())
  const word = read(dir, 'audio/复合.lrc').toString().match(/\[awlrc:awlrc:([^\]]+)]/)[1]
  assert.equal(Buffer.from(word, 'base64').toString(), '[00:00.000]<0,500>测<500,500>试')
  assert.equal(read(dir, 'audio/逐字.krc').subarray(0, 4).toString(), 'krc1')
  assert.equal(read(dir, 'audio/empty.wav').length, 0)
  assert.equal(existsSync(join(dir, 'audio/missing.wav')), false)
  const truncated = read(dir, 'audio/truncated.wav')
  assert.ok(truncated.readUInt32LE(4) + 8 > truncated.length)
  assert.ok(!read(dir, 'audio/broken.flac').subarray(0, 4).equals(Buffer.from('fLaC')))
  console.log('音频通过：矩阵', matrix.length, '项、内嵌 FLAC、3 个播放基准及边界附件')
  return pcm
}

const dirs = []
try {
  for (let i = 0; i < 2; i++) dirs.push(execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim())
  const [a, b] = dirs
  assert.notEqual(a, b)
  verifyArguments(a)
  console.log('目录 A')
  const first = generate(a)
  console.log('目录 B')
  const second = generate(b)
  assert.deepEqual(verifyAudio(a), verifyAudio(b))
  assert.deepEqual(first, second)
  assert.deepEqual(json(a, 'manifest.json'), reference)
  assert.equal(first['manifest.json'], hash(read(source, 'manifest.json')))
  console.log('双次 SHA-256 完全一致，含清单', Object.keys(first).length, '个文件，匹配仓库基准')
  const events = json(a, 'expected-events.json')
  verifyLibrary(a, events)
  await verifyScripts(a, events.cancel)
  await verifyHTTP(a)
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}
