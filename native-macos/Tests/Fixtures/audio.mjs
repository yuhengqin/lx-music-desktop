import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ffmpeg = args => execFileSync('/opt/homebrew/bin/ffmpeg', [
  '-nostdin', '-v', 'error', '-n', ...args,
])
const exact = ['-bitexact', '-fflags', '+bitexact', '-map_metadata', '-1', '-threads', '1']

// 与 tests/runtime-perf.cjs 的 signal 一致。直接导入该模块会启动 Electron 依赖。
function runtimeSignal(seconds) {
  const wav = Buffer.alloc(44 + 16000 * seconds)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.sin(i * 0.1) * 300, i)
  return wav
}

const rates = [44100, 48000, 96000]
const formats = [
  ['wav', 'pcm_s16le', 'pcm_s16le', rates],
  ['mp3', 'mp3', 'libmp3lame', [44100, 48000]],
  ['flac', 'flac', 'flac', rates],
  ['m4a', 'aac', 'aac', rates],
]
for (const ext of ['ogg', 'oga']) {
  formats.push([ext, 'vorbis', 'vorbis', rates], [ext, 'opus', 'libopus', [48000]], [ext, 'flac', 'flac', rates])
}

export function generateAudio(out) {
  const audio = name => join(out, 'audio', name)
  mkdirSync(audio(''))
  mkdirSync(join(out, 'runtime'))
  const index = []
  for (const seconds of [20, 120, 180]) {
    const path = 'runtime/' + seconds + '.wav'
    writeFileSync(join(out, path), runtimeSignal(seconds))
    index.push({ path, codec: 'pcm_s16le', rate: 8000, channels: 1, frames: 8000 * seconds })
  }
  for (const [ext, codec, encoder, supported] of formats) {
    for (const rate of supported) {
      const path = 'audio/' + codec + '-' + rate + '.' + ext
      ffmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=' + rate + ':duration=1',
        ...exact, '-ac', '2', '-c:a', encoder, ...(codec === 'vorbis' ? ['-strict', 'experimental'] : []),
        ...(ext === 'oga' || ext === 'ogg' ? ['-f', 'ogg'] : []), join(out, path),
      ])
      index.push({ path, codec, rate, channels: 2, frames: rate })
    }
  }
  const wav = audio('pcm_s16le-48000.wav')
  for (const name of ['中文 空格 #1', '编码', '逐字', '复合']) copyFileSync(wav, audio(name + '.wav'))
  writeFileSync(audio('empty.wav'), '')
  writeFileSync(audio('broken.flac'), 'invalid fixture')
  writeFileSync(audio('truncated.wav'), readFileSync(wav).subarray(0, 4096))
  for (const name of ['中文 空格 #1.jpg', '编码.png']) {
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=32x32', ...exact, '-frames:v', '1', audio(name)])
  }
  const line = '[00:00.00]这是用于检测中文编码的本地合成测试文字，包含文件名称、歌曲信息和时间标记。\n'
  writeFileSync(audio('中文 空格 #1.lrc'), line)
  writeFileSync(audio('编码.lrc'), execFileSync('/usr/bin/iconv', ['-f', 'UTF-8', '-t', 'GBK'], { input: line }))
  // 旧版 KRC 格式的固定合成数据，解码为 [0,1000]<0,500,0>测<500,500,0>试
  writeFileSync(audio('逐字.krc'), Buffer.from('a3JjMTjb6kGOA0B3Yb6EHB7jW1mQdtEM6IevQZW0wXNiTaRsQONXfXs=', 'base64'))
  const word = Buffer.from('[00:00.000]<0,500>测<500,500>试').toString('base64')
  const lyrics = '[00:00.000]测试\n[awlrc:awlrc:' + word + ']\n'
  writeFileSync(audio('复合.lrc'), lyrics)
  ffmpeg(['-i', audio('flac-48000.flac'), '-i', audio('编码.png'), ...exact,
    '-map', '0:a', '-map', '1:v', '-c', 'copy', '-disposition:v', 'attached_pic',
    '-metadata', 'title=内嵌测试', '-metadata', 'LYRICS=' + lyrics, audio('内嵌.flac')])
  index.push({ path: 'audio/内嵌.flac', codec: 'flac', rate: 48000, channels: 2, frames: 48000 })
  writeFileSync(audio('index.json'), JSON.stringify(index, null, 2) + '\n')
}
