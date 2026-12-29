# 音频验证索引

- [B01 本地音频与格式矩阵](local-format-matrix.md)
- [B02 在线播放与受控传输](online-playback.md)
- [B03 输出设备与旧版迁移](output-devices.md)
- [B04 连续播放与预载交接](preload-handoff.md)
- [B05 原生音效与分段卷积](sound-effects.md)
- [B06 在线音效组合与量化测量](online-effects.md)
- [B07 输出质量对照与四层证据分离](output-quality.md)

# B01 本地音频复测

在仓库根目录以 Xcode 的 Swift 工具链运行。P0-03 使用 Node.js、系统 iconv 和 Homebrew FFmpeg 生成测试信号，Swift 播放与解码代码只使用系统音频框架。测试另调用相同的 FFmpeg 生成临时双音调信号。临时目录需要能被测试进程和它启动的 Swift 进程访问。

下面的命令会**向系统默认设备播放 440 Hz 合成音并覆盖本目录的矩阵报告**，请先保存原始证据并确认输出设备与音量。测试不改系统音量。请在允许使用音频组件的宿主机运行，macOS 14.0 需要单独复测。只运行静音探测时去掉 `LX_AUDIO_DEVICE=1`，此时 AVPlayer 静音且跳过设备模式的 Engine，保留离线渲染。

首轮 macOS 27.0 arm64 宿主机采集时合盖，内置扬声器没有有效 IO 周期。后续开盖结果见[本地矩阵](local-format-matrix.md)与[输出质量对照](output-quality.md)。AVPlayer 的 `-66681` 和最小设备探针的 `-10863` 归为物理环境待复测，不能据此判定编码不支持。报告生成器按原始 JSON 的 SHA-256 关联本轮独立诊断及双音调实测，重新采集后需按当时的环境和测试日志判读。

```sh
(
  set -eu
  NATIVE="$PWD/native-macos"
  FIX_DIR="$(mktemp -d)"
  trap 'rm -rf "$FIX_DIR"' EXIT
  node "$NATIVE/Tests/Fixtures/generate_fixtures.mjs" --out "$FIX_DIR" --seed 20261226 --full
  cmp "$NATIVE/Tests/Fixtures/manifest.json" "$FIX_DIR/manifest.json"
  LX_AUDIO_FIXTURES_DIR="$FIX_DIR" LX_AUDIO_REPORT=1 LX_AUDIO_DEVICE=1 \
  CLANG_MODULE_CACHE_PATH="$NATIVE/.clang-module-cache" \
  SWIFTPM_MODULECACHE_OVERRIDE="$NATIVE/.clang-module-cache" \
  swift test --package-path "$NATIVE" --scratch-path "$NATIVE/.build" \
    --cache-path "$NATIVE/.swiftpm-cache" --config-path "$NATIVE/.swiftpm-config" \
    --security-path "$NATIVE/.swiftpm-security" --disable-sandbox \
    -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXAudioTests
  node "$NATIVE/Tests/Compatibility/Audio/report.mjs" --host
)
```

- `LX_AUDIO_REPORT=1` 会覆盖本目录的 JSON，最后一步据此重建 Markdown。保留当前证据时，请先保存原有两份报告。在受限环境生成 Markdown 时使用 `--sandbox`。只运行测试时去掉报告变量和最后一条命令。无夹具时 Swift Testing 跳过依赖夹具的测试。
- `--disable-sandbox` 用于 SwiftPM，外层进程的权限仍然有效。AVAudioEngine 在设备模式等待输出节点的采样时钟推进。macOS 27 起使用 `try node.playAudio()`。macOS 14–26 通过 Objective-C 捕获旧版节点的起播异常，设备与离线共用。详见 [B03 输出设备与旧版迁移](output-devices.md)。AVAudioFile 的原生 Seek 始终由独立的 `Seek.swift` 进程执行，防止异常终止整批验证。
- 测试通过表示数据校验及断言通过。每种系统 API 的兼容性以报告中的逐项结果为准。核对 `file.length`、`full.frames`、`full.matchesFixture`、`seek`、`engine`、`device`。特别检查 OGG 和 OGA 的三档 FLAC。设备节点的采样时钟和 AVPlayer 的处理链均不能证明扬声器实际出声。物理听测或回环采集需单独记录。
- 普通播放使用 `LocalPlayer`。实验用 `LocalPCMPlayer` 将实际解码的短片段保存在内存，按帧重新排程，上限 64 MiB PCM。它与设置 `AVAudioFile.framePosition` 的探测分开。长音轨的流式处理和设备路由不在 B01 范围内。

## 结果判读

- 旧 JSON 中的 `player` 是带 Tap 的播放记录。新版 `schemaVersion = 2` 将无 Tap 的就绪、时长、时钟与中点推进写入 `player`。就绪和 Seek 各轮询至多 800 ms，无 Tap 起播观察至多 650 ms。时钟推进超过 50 ms 且中点偏差不超过 20 ms 才确认 Seek 后推进。系统调用本身的耗时另计。
- 可选地在上述测试命令的环境变量中加入 `LX_AUDIO_TAP=1`。25 项基线全部完成并保存后，使用另一批 AVPlayer 安装 MTAudioProcessingTap，逐项更新 `tap`。首次播放失败时保留错误并跳过该项的 Tap Seek。Tap 的错误与时钟不参与基线判定。静音时 Tap 可能没有 PCM。
- 仅 AVAssetReader 的 MP3、原生 FLAC 全量读取允许多出至多 4096 帧，额外帧数记为 `paddingFrames`。中点要求首帧偏差至多一帧、余量精确、信号和格式匹配。AVAudioFile 和离线引擎保持严格帧数。已知长度的提前 EOF、Ogg FLAC 校验错误均失败。未知长度时 `granuleVerified` 表示已核对容器与解码结果，`unverified` 表示无法独立确认完整性。
- 双音调测试在独立的临时文件上运行，保持 P0-03 的 25 项不变。七种编码的前半秒为 440 Hz，后半秒为 880 Hz。原生 Seek 在首声道 2048 帧窗口中检查上升过零率，允许 55 Hz 偏差。离线引擎按后半段检查，允许 25 Hz 偏差。沙盒缺少系统组件时，参考 WAV 只核对夹具内容，不计入原生结果。
- 双音调 Reader 按编码记录实际帧数、相对 24000 帧的差额、首帧时间和过零率估计主频。精确余量要求中点误差至多一帧、主频偏差小于 25 Hz。仅接受 FLAC +128、MP3 +576（首窗偏移）、OGG Vorbis −2512、OGG Opus −1272 四种已知帧差，仍须有后段信号。仅 OGG FLAC 的 `AVFoundationErrorDomain -11800` 且底层为 `-12780` 记作已知不支持，其他 Reader 错误均使双音调测试失败。
- 无 BOM 歌词优先严格 UTF-8，失败后尝试 GB18030。此策略与旧版 jschardet 4.1.0 对测试歧义字节的选择一致，未移植通用语言置信度模型。外挂、内嵌歌词输入小于 10 MiB。KRC 最多 2 万行、10 万个标签起始符、16 个语言项、6 万个语言片段，输出合计至多 10 MiB。复合标签最多 64 个字段，Base64 接受空白和省略的填充，非法字段跳过。
