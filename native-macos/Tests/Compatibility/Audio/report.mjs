import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const mode = process.argv[2]
assert(['--host', '--sandbox'].includes(mode))
const file = ext => new URL('./local-format-matrix.' + ext, import.meta.url)
const raw = readFileSync(file('json'))
const { rows, os, arch, audible, deviceRequested, schemaVersion } = JSON.parse(raw)
// 合盖诊断和双音调来自同轮独立探针，不能把这次的物理环境套到以后的采集上。
const closedLidCapture = mode === '--host' && createHash('sha256').update(raw).digest('hex') ===
  '73d5b4c0bb0ee378fe5fd5c675e95723665ceb79b9255e11b82c786a1e3e14f3'
assert.equal(new Set(rows.map(r => r.sample.path)).size, 25)
assert.equal(rows.length, 25)

const legacy = schemaVersion == null
assert(legacy || schemaVersion === 2)
const tap = r => legacy ? r.player : r.tap
const padding = r => {
  const m = r.reader.full
  if (m.error || !/\.(mp3|flac)$/.test(r.sample.path)) return 0
  const extra = m.frames - r.sample.frames
  return extra > 0 && extra <= 4096 ? extra : 0
}
const n = x => Number(x.toFixed(6))
const count = predicate => rows.filter(predicate).length
const total = key => count(r => r[key].full.matchesFixture)
const seek = key => count(r => r[key].seek.seekMatched)
const format = r => r.sample.path.slice(6)
const time = t => t == null ? '未取得' : n(t)
const signal = m => m.rms == null ? '未采到 PCM' : [m.frames, n(m.rms), n(m.peak)].join(' / ')
const clock = m => m.clockStart == null ? '未启动' : time(m.clockStart) + ' → ' + time(m.clockEnd)
const result = m => m.error || m.end || '未完成'
const errors = new Map()
function brief(text) {
  if (!text) return ''
  if (!/^(system|decodeFailed|unsupportedCodec|failed)\(/.test(text)) return text
  if (!errors.has(text)) errors.set(text, 'E' + (errors.size + 1))
  return errors.get(text)
}
function position(m, matched = m.seekMatched) {
  if (m.error && m.firstTime == null) return brief(m.error)
  return time(m.firstTime) + ' 秒，' + (matched ? '命中' : '未证实')
}
const lines = [
  '# B01 本地音频实测',
  '',
  'macOS ' + os + '，' + arch + '，' + (mode === '--sandbox' ? '受限沙盒' : '宿主机') +
    '。' + (audible ? '已请求默认设备输出。' : deviceRequested ? '设备组件检查未通过，AVPlayer 静音。' : 'AVPlayer 静音，未请求设备输出。') +
    '未验证物理出声。' + (!os.includes('14.0 ') ? '本轮未在 macOS 14.0 上运行。' : ''),
  '',
  'P0-03 固定种子 20261226，25 个双声道 440 Hz 合成样本，每个 1 秒。文件名含编码、采样率（Hz）及扩展名。' +
    '每声道期望帧数等于采样率。PCM 三个数依次为帧数、全声道 RMS 和绝对峰值，幅度归一化到浮点满刻度。' +
    '无 PCM 时 JSON 的 frames 为观测到的 0 帧，无 RMS、峰值或可推算时长。系统未提供的数据省略。[完整 JSON](local-format-matrix.json) · [复测步骤](README.md)',
  '',
  ...closedLidCapture ? [
    '## 宿主机诊断与复测范围',
    '',
    '**设备播放归类为物理环境待复测。** 采集时 MacBook Air 合盖（`AppleClamshellState=Yes`、`ACLidAwake`），' +
      '`coreaudiod` 的内置扬声器 `BuiltInSpeakerDevice` 无有效 IO 周期。开盖或切换至有有效 IO 的输出设备后需复测播放与实际出声。',
    '',
    '无 Tap 矩阵中，25 项 AVPlayer 均就绪但首次播放超时，' +
      count(r => r.player.seek.error?.includes('-66681')) + ' 项中点探测记录 `-11800 / -66681`。' +
      '设备模式的 25 项在起点和中点均因采样时钟未推进而超时，未进入节点起播。',
    '',
    '宿主机独立最小探针也复现了故障。AVPlayer 播放 `pcm_s16le-44100.wav` 报 `-11800 / -66681`，' +
      'AVAudioEngine 报 `-10863 player did not see an IO cycle.`。这两种设备错误不能判定为解码不支持。',
    '',
  ] : [],
  '## 结果概览',
  '',
  legacy ? '这是修复前的记录。AVPlayer 全程挂载 Tap，未测无 Tap 基线。下表按实际帧数另列 Reader 填充和中点缺帧，保留原始 JSON。' :
    'AVPlayer 基线不挂 Tap，只测时钟。独立 Tap 读取自身处理链。完整 PCM 校验含采样率、声道、信号强度和首声道 440 Hz 过零率（误差小于 25 Hz）。',
  '',
  'AVAudioFile 完整 PCM 匹配 ' +
    total('file') + '/25，AVAudioEngine 离线 ' + total('engine') + '/25，AVAssetReader 精确 ' +
    count(r => r.reader.full.matchesFixture && !padding(r)) + '/25，另有 ' + count(r => padding(r) > 0) +
    ' 项在填充范围内。Tap 完整 PCM ' + count(r => tap(r)?.full.matchesFixture) + ' 项，共探测 ' + count(r => tap(r)) + ' 项。',
  '',
  'AVAudioFile 中点逐样本比较通过 ' + seek('file') + '/25，AVAudioEngine 离线 ' + seek('engine') +
    '/25，AVAssetReader 首帧时间、剩余帧数和信号 ' +
    count(r => r.reader.seek.seekMatched && r.reader.seek.frames === r.sample.frames / 2) + '/25。',
  '',
  'AVAudioFile 中点逐样本最大误差为零的有 ' + count(r => r.file.seek.delta === 0) + '/25 项。' +
    '其中 length 为 0 的 OGG/OGA FLAC 有 ' + count(r => r.oggFLAC && r.file.length === 0) + ' 项，' +
    count(r => r.oggFLAC && r.file.length === 0 && r.file.full.matchesFixture && r.file.seek.delta === 0) +
    ' 项完整解码且中点最大误差为零。',
  '',
  (legacy ? '带 Tap 的 AVPlayer' : '无 Tap 的 AVPlayer') + ' 就绪 ' + count(r => r.player.ready) +
    ' 项，首次时钟推进 ' + count(r => r.player.full.clockAdvanced) + ' 项，中点位置命中且随后推进 ' +
    count(r => r.player.seek.seekMatched && r.player.seek.clockAdvanced && !r.player.seek.error) +
    ' 项。设备节点两次均推进 ' + count(r => r.device?.full.clockAdvanced && r.device.seek.clockAdvanced) +
    ' 项，共探测 ' + count(r => r.device) + ' 项。时钟和结束通知不能证明完整解码或出声。',
  '',
  ...closedLidCapture ? [
    '## 宿主机双音调实测',
    '',
    '以下来自同轮独立测试，未计入 25 项单音矩阵。48 kHz 样本前半秒为 440 Hz，后半秒为 880 Hz。' +
      'AVAudioFile 原生 Seek **7/7 命中**。2048 帧窗口的过零率估计值如下。',
    '',
    '| 编码 | AVAudioFile 起点 → 中点（Hz） | AVAssetReader 中点起读帧数（相对 24000 帧） |',
    '|---|---|---|',
    '| WAV、M4A | 421.875 → 867.1875 | 未单列 |',
    '| FLAC | 421.875 → 867.1875 | 24128（+128） |',
    '| MP3 | 421.875 → 867.1875 | 24576（+576，首窗偏移） |',
    '| OGG Vorbis | 421.875 → 890.625 | 21488（−2512） |',
    '| OGG Opus | 421.875 → 890.625 | 22728（−1272） |',
    '| OGG FLAC | 421.875 → 867.1875 | 已知不支持，`-11800 / -12780` |',
    '',
    'Reader 的帧对齐偏差单独记录，不计为精确 Seek。OGG FLAC 的 Reader 错误仅限该读取路径。',
    '',
  ] : [],
  '## AVAudioFile',
  '',
  '每次读取至空缓冲或音频域 eofErr，已知长度不足或未读出帧均为失败。时长列依次为 length 换算值和实际 PCM 秒数。' +
    '原生 Seek 设置 framePosition 后最多读取 2048 帧，比较顺序解码相同区间，最大绝对误差须小于 0.001。仅此 API 有 file.length。',
  '',
  '| 文件 | length | 时长（秒） | 全量 PCM | 结束或错误 | 中点 | Seek PCM | 最大误差 |',
  '|---|---:|---|---|---|---|---|---|',
]
const row = (...cells) => lines.push('| ' + cells.join(' | ') + ' |')
for (const r of rows) {
  const { full: f, seek: s, length, duration } = r.file
  row(format(r), length ?? '未打开', time(duration) + ' / ' + time(f.pcmSeconds), signal(f), brief(result(f)),
    position(s), signal(s), s.delta == null ? '无法比较' : n(s.delta))
}
lines.push('', '## AVAssetReader', '',
  '仅 MP3 和原生 FLAC 的全量读取允许多出 1 至 4096 帧。中点从 0.5 秒开始，首帧偏差不超过一帧，须有信号并完整读出后半段。差额单位为帧。',
  '', '| 文件 | AVAsset 秒数 | 全量 PCM | 填充 | 结束或错误 | 中点 | Seek PCM | 剩余帧差额 | Seek 结束 |',
  '|---|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  const { full: f, seek: s, duration, durationError } = r.reader
  const delta = s.frames - r.sample.frames / 2
  row(format(r), brief(durationError) || time(duration), signal(f), padding(r) || '—', brief(result(f)),
    position(s, s.seekMatched && delta === 0), signal(s), s.error ? '—' : delta, brief(result(s)))
}
lines.push('', '## AVPlayer 无 Tap 基线', '')
if (legacy) lines.push('本次未运行。')
else {
  lines.push('时钟单位为秒，推进阈值为 50 ms。中点要求位置偏差不超过 20 ms，且随后时钟继续推进。',
    '', '| 文件 | 就绪 | 秒数 | 时钟 | 结束或错误 | 中点 | Seek 后时钟 | Seek 结束 |',
    '|---|---|---|---|---|---|---|---|')
  for (const r of rows) {
    const { ready, duration, full: f, seek: s } = r.player
    row(format(r), ready ? '是' : '否', time(duration), clock(f), brief(result(f)), position(s), clock(s), brief(result(s)))
  }
}
lines.push('', '## MTAudioProcessingTap', '')
if (!rows.some(tap)) lines.push('本次未请求独立探测。')
else {
  lines.push('中点列只在位置命中且继续推进时标记成功，实际采到的 PCM 另列。',
    '', '| 文件 | 就绪 | 秒数 | PCM | 时钟 | 结束或错误 | 中点 | Seek PCM | Seek 后时钟 | Seek 结束 |',
    '|---|---|---|---|---|---|---|---|---|---|')
  for (const r of rows.filter(tap)) {
    const { ready, duration, full: f, seek: s } = tap(r)
    row(format(r), ready ? '是' : '否', time(duration), brief(f.pcmError) || signal(f), clock(f), brief(result(f)),
      position(s, s.seekMatched && s.clockAdvanced && !s.error), brief(s.pcmError) || signal(s), clock(s), brief(result(s)))
  }
}
lines.push('', '## AVAudioEngine 与 Ogg FLAC 时长', '',
  '离线模式按实际 PCM 总帧数的中点重新排程。设备列为从开头、从中点分别调用 play 后约 200 ms 的节点采样位置。' +
    'outputUnavailable 表示混音或输出组件、输出格式不可用。容器时长独立取自 Ogg FLAC 首包 STREAMINFO 采样率及末页累计帧数。',
  '', '| 文件 | Ogg FLAC 容器帧 / 秒 | 离线 PCM | 中点 PCM | 设备节点（起点 / 中点） |',
  '|---|---|---|---|---|')
for (const r of rows) {
  const { engine: e, device: d, oggFLAC: t } = r
  row(format(r), t ? t.frames + ' / ' + n(t.frames / t.rate) : '不适用',
    brief(e.full.error) || signal(e.full), brief(e.seek.error) || signal(e.seek),
    d ? [brief(d.full.error) || d.full.frames, brief(d.seek.error) || d.seek.frames].join(' / ') : '未请求')
}
lines.push('', '## 错误对照与后续取舍', '')
for (const [text, id] of errors) lines.push('- ' + id + '  ' + text)
if (mode === '--sandbox') lines.push('',
  '沙盒缺少可用音频组件，结果不能外推到宿主机。' +
  '即使能取得 Ogg FLAC 容器时长，也必须在宿主机复核 length 为 0 时的完整 PCM、原生 Seek、Engine 排程及 AVPlayer 进度。')
lines.push('', '保留系统路径。仅当目标系统上可复现解码或定位缺口，且系统替代路径也无法满足播放需求时，再评估第三方解码器。')
writeFileSync(file('md'), lines.join('\n') + '\n')
