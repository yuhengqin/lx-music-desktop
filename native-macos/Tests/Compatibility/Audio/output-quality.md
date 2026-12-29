# B07 输出质量对照

## 验收修正与默认输出时钟

原生离线消费首帧、旧插件 Node 替身和 Electron 静默 `playing` 的起止点不同。旧归档中的事件 `noWorse` 结论作废，保留原始值供诊断。输入 PCM 的接缝只验证拼接样本。空输入块仍占用渲染时间，AudioWorklet 只有在渲染帧号真的跳变时才计时钟不连续。

在 `native-macos/` 运行 `node --test Tests/Compatibility/Audio/b07_metrics.test.mjs` 检查事件隔离、计时边界和丢块判定。运行 `node Tests/Compatibility/Audio/b07_compare.mjs --electron --device-clock` 加测两端默认输出设备。两端播放同一 20 秒全零 WAV，每次在 12 秒定位后等到 15.1 秒，手动接管已就绪的下一首。从发出切换到新曲媒体时钟到达 50 ms，每 10 ms 轮询。共 20 次接管，核验音频摘要、默认设备及采样率、位置、起播次序和样本数。

**同设备媒体时钟 P95 通过，实际输出间隙仍未测。** 开盖、内置扬声器、macOS 27.0，使用同一分段探针。每次等预载完成后再读取旧曲位置。表中各列都从手动切歌开始计时，派发结束和起播确认仅用于定位开销，最终比较边界仍为新曲时钟到达 50 ms。

| 本机实测，每组 20 次，单位 ms | 派发结束 P95 | 起播确认 P95 | 原生 P50 / P95 / 最大 | 同轮 Electron P50 / P95 / 最大 |
| --- | ---: | ---: | --- | --- |
| 重建 `cf741686`，仅原生 | 0.78 | 136.89 | 168.89 / 176.92 / 179.39 | 未采 |
| AVPlayer 预热试验，未采用 | 0.75 | 135.31 | 170.04 / 178.58 / 180.15 | 111.00 / 113.60 / 118.90 |
| 已校验 WAV，分块引擎初测 | 14.87 | 69.55 | 94.22 / 99.54 / 102.89 | 111.30 / 112.70 / 121.00 |
| 最终构建 `30e49b13`，含曲尾保护 | 16.40 | 67.94 | 93.47 / 100.31 / 102.85 | 146.20 / 155.50 / 155.70 |

原有路径主要耗时发生在派发后到确认起播之间。单独预热 AVPlayer 没有改善。C03 会话对已验证的本地 PCM16 WAV 复用有界文件播放器，最多排队 3 块，每块 4096 帧。候选先绑定设备并启动空引擎，接管前排程帧数和媒体进度均为 0。接管时复核设备和意图，确认真实 IO。网络直出及其他容器的结果不能由此推断。两次分块版的 `mediaClock.noWorse` 均为 true。P95 分别比同轮 Electron 低 13.16、55.19 ms。Electron 两轮时延有波动，保留两组同轮结果。

分块引擎初测的整条命令退出 1。独立的 Electron 静默 PCM 采集发生 2 次时钟跳变，丢弃该项间隙结果。仅重跑 `--electron` 退出 0，24 段内部 PCM 的 P50 / P95 / 最大为 0 / 14.5625 / 14.5833 ms，时钟跳变、非有限样本和削波均为 0，重叠 7416 帧。两次分别保留。设备媒体时钟、内部 PCM 都不能替代系统混音后的输出间隙。缺数字回环及物理录音，B07 仍待验收。

最终构建执行 `--electron --device-clock` 退出 0，`errors=[]`，两端时钟各 20 次有效。独立的 Electron 静默采集 24 段，P50 / P95 / 最大为 0 / 14.5625 / 14.5833 ms，时钟跳变、非有限样本和削波均为 0，重叠 8162 帧。原始记录见 `perf-raw/validation-358f41b8/` 下的 `orig.json`、`B07/`、`B07-pcm/`、`B07-worklet/` 和 `B07-final/`。初测后已补上本地分块播放器在曲尾等待末块播完的保护。

此前报告记录的默认输出时钟为原生 172.27 / 184.28 / 185.64 ms、Electron 72.20 / 156.20 / 156.20 ms，P95 慢 28.08 ms。现有历史归档缺该轮时钟原始值，以上重建与同轮对照均为新测。

## 历史静默采集复测（`perf-raw/B07-fixed-final2/`，跨口径事件排名已撤销）

此前将 Electron 静默输出失败归因于“合盖无音频 IO”并不准确。根因是 `b07_electron.cjs` 使用非安全上下文 `about:blank`（Chromium 拒绝 `new AudioContext({ sinkId: { type: 'none' } })`）且主线程 `ScriptProcessorNode` 受事件循环抖动影响。改用本地 `127.0.0.1` HTTP 安全上下文页与音频渲染线程 **`AudioWorkletNode`**（含 `Number.isFinite` 非有限样本检测）后，重跑 `LX_B07_OUT=... node Tests/Compatibility/Audio/b07_compare.mjs --electron`（基于最终 Release 主程序 `9564fe9a4dd326fd262569670cccf6aaefa25d01cc2a8a3d5127493fc6484f52`）：

- **退出码 `0`、`errors: []`、`swiftExit: 0`、`signals.checks: "matched"`**。
- **应用事件（24 次交接）**：原生 Release `PlayerSession` P50/P95/max 为 **`0.018 / 0.041 / 0.051 ms`**（`0.018209 / 0.04075 / 0.051125 ms`）；隔离 **Electron 43.8.13** 实测为 **`0.600 / 1.100 / 1.200 ms`**（`overlap: 0`、`interruptions: 0`），`vsElectronEventP95` 为 **`-1.059 ms`（`noWorse: true`）**。
- **Electron Web Audio 内部 PCM（`AudioWorkletNode`）**：**`discontinuities: 0`**、**`nonFiniteSamples: 0`**，间隙 P50/P95/max 为 **`0 / 14.5625 / 14.5625 ms`**，`clips: 0`，同时如实测得 Electron 基线自身存在 **`overlappingFrames: 8952`**（已记录于 `baselineAnomalies`）。
- **未测项保持诚实**：`outputGapP95`、`cDigitalLoopback` 与 `dPhysicalOutput` 因本机无虚拟/物理数字回环设备，仍保持 `unmeasured`，不宣称物理无缝播放。

---

## 首轮历史记录（2026-12-27）

2026-12-27 在 macOS 27.0（26A428）arm64、Swift 6.4.4、Node 26.15.0 上**宿主机安静窗口串行采集**。原生源码基于 `e39ca70a`，旧版为 v0.0.13（`262f1c353ce1953c74d5bd5550178dcfce9cba6c`）。主表取宿主机归档 `perf-raw/B07/b07-grJFAD/compare.json`（UTC `2026-12-28T02:53:32.809Z`）。

**结论为部分验证（宿主机原生 6/6 测试函数、8/8 用例全部通过）。** 24 次交接的原生 Release 会话事件 P95 高于 Node 代理重放 **`0.016376 ms`**（`+16.38 µs`），未达到该代理对照的“不劣于”目标（两者事件工作量不同）。离线拼接 PCM 的接缝静音 P95 与同输入参考相同（`0 ms`），未检出削波、旧实例终止后残余输出或意外中断。隔离 Electron 在合盖无音频 IO 下报 `无可用的静默 Web Audio 输出`，记为 `unmeasured`。没有物理无缝播放结论。

| 证据层 | 原生 | 旧版或参考 | 判定范围 |
| --- | --- | --- | --- |
| (a) 应用事件 | Release `PlayerSession` 24 次交接 | 固定提交播放器插件加 Node 媒体替身 24 次 | 事件 P95 高出 `16.38 µs`（工作量不同）；真实 Electron 媒体事件 `unmeasured` |
| (b) 媒体时钟、DSP 与离线 PCM | B06 交接及节拍读取、B05 EQ、卷积与 3 组 `TimePitch` 全通过 | 同一 WAV 原始样本参考，Node 直接执行旧版 `phase-vocoder` | 接缝静音 P95 均为 `0 ms`；程序阻塞、系统混音和设备缓冲不写入该离线 PCM |
| (c) 数字回环 | `unmeasured` | `unmeasured` | 无虚拟或硬件回环设备，Web Audio 内部采样也不属于系统回环 |
| (d) 物理输出 | `unmeasured` | `unmeasured` | 本次 `ioreg` 返回 `AppleClamshellState=Yes`，合盖无有效 IO 周期，未向扬声器送音 |

## 复测与归档

从 `native-macos/` 执行。默认命令自行运行 Swift 测试、编译独立 Release 探针并运行 C03 无窗口探针，无需先生成 JSON。需有旧版 Git 对象、支持 `node:module.stripTypeScriptTypes` 的 Node 和已打包的 C03。优先查找本工作树和主工作树的 `.derived-data/Build/Products/Release/LXMusic.app`，也可用 `LX_B07_APP` 指定应用包绝对路径。打包方法见 [C03](../../Integration/minimal-player.md)。

```sh
export CLANG_MODULE_CACHE_PATH="$PWD/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
swift test --disable-sandbox --filter "LXAudioTests.OutputQuality" \
  -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete \
  --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security
node Tests/Compatibility/Audio/b07_compare.mjs
```

宿主机安静窗口只需执行下行，`ORCH` 须为已设置的绝对路径。此模式包含默认采集和隔离 Electron。优先查找工作树或主仓库中已安装的 Electron，可用 `LX_B07_ELECTRON` 指定可执行文件。结果须与旧版锁文件的 Electron 43.8.13 一致。

```sh
LX_B07_OUT="${ORCH:?}/perf-raw/B07" node Tests/Compatibility/Audio/b07_compare.mjs --electron
```

- [Swift 测试](../../../Packages/LXAudio/Tests/OutputQualityTests.swift) 独立运行时打印逐项 JSON，设置 `LX_B07_OUT` 后直接写入指定目录。独立复测请给出新目录。
- [汇总脚本](b07_compare.mjs) 每次新建 `b07-*` 子目录，保存 `swift.log`、七份分项 JSON 和 `compare.json`，向标准错误打印目录。未指定目录时只向标准输出交付汇总，退出时清理临时文件。脚本使用独立数据目录和临时样本，不构建 Electron 分发包。
- 测试失败仍汇总可用项，进程返回非零。查看 `errors`、`swiftExit`、`aEvents`、`bMediaDSP`、`cDigitalLoopback` 和 `dPhysicalOutput`。仅同口径的手动接管媒体时钟单列 `noWorse`，不能从退出码推断音质验收通过。缺项保留错误或 `unmeasured`。
- 宿主机脱离沙盒运行 `OutputQualityTests`：**6/6 测试函数、8/8 参数用例全部通过**（0 警告、0 跳过），`b07_compare.mjs --electron` 退出码 0（其中 Electron 子项因合盖无音频 IO 报 `无可用的静默 Web Audio 输出`，诚实记录为 `unmeasured`）。Codex 沙盒内 `AudioComponentCount == 0` 导致的 `timePitch` 失败与 Electron `SIGABRT` 仅作受限环境说明，不替代宿主机结论。

## 交接与间隙

沿用 [B02](online-playback.md) 和 C03 的 `runtime/20.wav`，8 kHz 单声道 PCM16，160,000 帧。每个曲目身份独立，内容相同。用 WAV 内字节偏移 i 生成 `trunc(300 × sin(0.1 × i))`。生成器、Swift 内存夹具、P0 清单及 C03 应用包的 SHA-256 均为 `36a06e3d56543a0735ec22f06688be83baec46f5fa69d2703942acc58ed1b511`。

从首曲起播开始，依次在第 88,064 帧后手动切歌、消费满 160,000 帧自然结束、在 88,064 帧后定位至 15 秒再播放 4,096 帧后切歌，循环 8 轮。共 25 次起播、24 次切歌及 8 次额外定位。均为已就绪预载。P50、P95 取升序第 `ceil(q × n)` 位，每一组 8 次的 P95 等于该组最大值。

| 指标，单位 ms | P50 | P95 | 最大 |
| --- | ---: | ---: | ---: |
| 原生 Release 会话事件 | 0.018125 | 0.032584 | 0.047667 |
| 旧版插件 Node 事件 | 0.003834 | 0.016208 | 0.021209 |
| 原生 B06 终止旧流至取得下一块 | 0.247875 | 0.316166 | 0.603459 |
| B06 定位至取得第一块 | 0.593541 | 0.896417 | 0.896417 |
| B06 接缝静音与原始 WAV 拼接参考 | 0 | 0 | 0 |

- [B04](preload-handoff.md) 通过 [独立探针](b07_session.swift) 链接当前工作树的 Release `libLXPlayback.a`。按旧请求 `superseded/ended` 到新请求 `started` 的单调时钟差计算。三类切歌（手动 / 自然 / 定位后切）P95 分别为 `0.032584`、`0.047667`、`0.026584 ms`，P50 分别为 `0.017625`、`0.018083`、`0.020583 ms`。旧实例终止后残余可渲染与意外中断（`.failed`/`.cancelled`）均为 0（注：实际混音重叠与 `.waiting` 恢复频次需在回环/非阻塞交接层单列复测）。
- [旧版采集器](b07_legacy.mjs) 经 `git show` 读取指定提交的 [播放器](../../../../src/renderer/plugins/player/index.ts)，三类 P95 为 `0.021209`、`0.016208`、`0.013750 ms`，P50 为 `0.002833`、`0.004667`、`0.003125 ms`。替身不解码，不执行完整歌单或浏览器缓冲逻辑。两端事件工作量不同，不能由此差值推断用户听感。
- [B06](online-effects.md) 交接测试使用阻塞式 `nextBlock()`，因此其 `underruns == 0` 记为 `unmeasured`（真正非阻塞欠载检测由下方 `paced()` 承担）。25 首共 `2,722,304` 帧，接缝最大 `|Δsample|` 为 `0.002166748`，全程最大为 `0.012390137`，峰值 `0.009124756`，削波 0 次，旧实例终止后仍可渲染 0 次（非实际混音重叠）。
- 正常流欠载另用非阻塞消费验证。沿用 B06 的 48 kHz 双声道 PCM16 夹具（96,013 帧，左右 440/330 Hz，整数幅值 1000/800），开启 pop EQ、扩展器混响、环绕、频谱及 0.55 音量。首块后按累计帧数计时。1 次 GET，含尾音 180,012 帧，峰值 0.03774029，削波、中断和欠载均为 0。此项只验证原生组合路径。

## 同信号变调与倍速

48 kHz、非交错 Float32、左 440 Hz、右 330 Hz、幅值 0.2、相位从 0 开始、每声道 96,000 帧。按整数采样点取模后求正弦。左右依次拼接的 SHA-256 为 `d7836517c20dd29da5dea187c2976765c47641ecc1d66461d0e99f0a5e49c05d`，三组 Swift 输入与 Node 一致。

[旧版处理器](../../../../src/renderer/plugins/player/pitch-shifter/phase-vocoder.js) 与同目录 `fft.js`、`ola-processor.js` 从指定提交直接加载到 Node VM。仅替换模块接线，提供处理器基类、消息端口和注册回调。按原始 4096 点窗、128 帧步进调用 `process`，`pitchFactor = 2^(7/12)`，输入结束后送空声道排尾。原生调用 [B05](sound-effects.md) 的 `SoundEffectGraph.startOffline/renderBlock`。两边均观察 163,840 帧，未按目标时长裁剪。

| 模式 | 预期左右基频 Hz | 旧版实测 | 原生宿主机实测（左 / 右） |
| --- | --- | --- | --- |
| 1 倍、+7 半音、保调 | 659.255 / 494.441 | 见下表（`phase-vocoder`） | `659.25515 / 494.44150 Hz`（误差 `+0.00003 / +0.00016 Hz`），首窗 `0 ms`，峰值 `0.2178 / 0.2150`，削波 `0`，SNR `74.44 / 59.99 dB` |
| 1.5 倍、0 半音、保调 | 440 / 330 | 媒体元素 `unmeasured` | `439.33234 / 330.00123 Hz`（误差 `-0.66766 / +0.00123 Hz`），`1340 ms`，首窗 `0 ms`，峰值 `0.2012 / 0.2020`，削波 `0`，SNR `-4.98* / 56.76 dB` |
| 1.5 倍、0 半音、关闭保调 | 660 / 495 | 媒体元素 `unmeasured` | `660.00154 / 495.00226 Hz`（误差 `+0.00155 / +0.00227 Hz`），`1340 ms`，首窗 `0 ms`，峰值 `0.2001 / 0.2049`，削波 `0`，SNR `61.02 / 56.42 dB` |

| 旧版 +7 半音 | 基频 Hz | 偏差 Hz | 有效时长 ms | 首窗 ms | 峰值 | 削波 | 最大跳变 | 有效窗 | 拟合信噪比 dB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 左 | 662.65625 | +3.40114 | 2010 | 80 | 0.206145 | 0 | 0.016828 | 100% | 129.29 |
| 右 | 494.06250 | −0.37884 | 2010 | 80 | 0.210011 | 0 | 0.012735 | 100% | 116.83 |

`*` 审查独立复算确认：`fitSNRdB` 采用整段 1 秒固定频率正余弦最小二乘拟合，对非平稳相位极度敏感。仅对纯 440 Hz 正弦施加无谐波的平滑相位变化（约 0.667 周期累积偏移），即可产生 **`-4.9764 dB`** 与实测 `-4.9763 dB` 几乎一致的结果。因本次归档未保存原生输出 PCM，尚不能判定 `preserve` 左声道 `-4.98 dB` 属于相位调制还是真实谐波失真，留待后续保存 PCM 并补测 THD/短窗拟合。

以 10 ms 不重叠窗、RMS 大于 0.032 检测首尾和区间内有效窗比例。原生 `AVAudioUnitTimePitch` 在 `+7st` 上基频精度远高于旧版 `phase-vocoder`（误差 `0.00003 Hz` vs `+3.40 Hz`）、首窗延迟低 `80 ms`，而旧版在稳态纯正弦的相干拟合信噪比更高（`129.29 / 116.83 dB` vs `74.44 / 59.99 dB`）。

本次宿主机运行 `b07_compare.mjs --electron` 时，隔离 Electron（43.8.13）因合盖无物理音频 IO 返回 `无可用的静默 Web Audio 输出`，记为 `unmeasured`。

[隔离 Electron 入口](b07_electron.cjs) 使用独立临时配置、无 Node 权限的隐藏窗口、内存 WAV 和静默 Web Audio 输出。24 次事件由相同插件接管，按目标位置加速定位，记录实际位置，另用同一采样时钟下的 25 路单声道检测首尾和重叠帧。采集时钟不连续或信号缺失时不计算 PCM 间隙。两组倍速采集媒体元素的双声道输出，起点还包含浏览器调度和采集缓冲。该分支在本沙盒仅完成语法检查和启动尝试，实际采样待宿主机验证。

## EQ 与卷积

原生 9 组预设各测 10 段。48 kHz 下叠加幅值各 0.00025 的十个正弦，取末 48,000 帧作正交投影，90 点相对 Q=1.4 级联理论响应的最大误差为 3.575e-7 dB。下表为实测增益，单位 dB。

| 预设 / Hz | 31 | 62 | 125 | 250 | 500 | 1000 | 2000 | 4000 | 8000 | 16000 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| rock | 8.22 | 7.73 | 3.44 | 0.97 | −3.34 | −4.06 | 1.48 | 1.88 | 4.53 | 5.29 |
| classical | 7.41 | 8.39 | 2.89 | 2.30 | −0.54 | −0.11 | −5.18 | −7.93 | −8.66 | −8.60 |
| vocal | −6.31 | −7.76 | −5.72 | −3.26 | 3.19 | 5.46 | 6.43 | 4.56 | −2.40 | −3.13 |

只测旧版注册的 13 组真实 IR，排除 `medium-room1.wav`。48 kHz 下左右分别输入单位脉冲，纯湿增益 1，压缩前共测 32 条路径。每条记录峰值、削波、有效响应后半段能量、最后超过 1e-7 的样本时间及与重采样后 IR 的最大误差。整体最大误差为 2.98e-8，削波 0 次。

| 文件 | 路径顺序 | 峰值 | 最后有效样本 ms |
| --- | --- | --- | --- |
| `spreader50-65ms.wav` | LL、LR、RL、RR | 0.03429、0.13381、0.08995、0.02993 | 156.75、195.10、186.21、158.23 |
| `s2_r4_bd.wav` | LL、RR | 0.03413、0.07060 | 3923.31、3881.06 |

EQ 及 IR 只对齐旧版注册表，并测量原生响应。未测 Chromium 实际 EQ、卷积、压缩链的逐样本差异。真机多曲长播、外网波动、真实设备换路、数字回环、扬声器或耳机物理输出仍待验证。
