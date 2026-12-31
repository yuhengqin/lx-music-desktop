# LX Music macOS 原生版重构计划

以 Apple Silicon Mac 为唯一运行目标。保留 Electron v0.0.13（`262f1c35`）作为行为参照和回退版本。**先用可播放的原型验证自定义音源、音频输出、内存和功耗，再决定是否全面迁移。** 现有功能默认保留，重大兼容差异和高成本功能单独讨论。

本文是执行计划。共 **8 个阶段、53 项任务**，前 27 项验证技术路线，后 26 项迁移功能并验收。[原生验证工程](../native-macos/README.md) 已可运行。任务行保留历次构建记录，勾选按当前验收证据更新。环境检查和历史性能数据不计作任务完成。

**前两阶段已验收 27/27（一层必过门禁全部通过），C06 路线评审通过。** C04 同负载、带窗口隐藏 150 秒已有 3 对有效样本，整组内存降幅中位数 61.92%（通过 50% 相对目标；原生中位数 102.81 MiB，仍高于 100 MiB 绝对目标，留待 Z02）。C05 暂停驻留 15 分钟整组 CPU 为单核 0.00148%（通过 < 0.5%），2 对交替等价硬件播放中原生 CPU 降 59.1%–62.1%、空闲唤醒降 32.1%–38.7%、`steady` 内存降 63.8%–68.2%。C06 30 分钟带窗口高频交互（−2.06 MiB/h）与 7 分钟真机硬件直出（`420.12 s`、零故障零残留）全部通过。**已进入正式迁移。**

阶段三本批覆盖 `D01`、`F01`、`D02`、`E01`、`F03`，复跑 `A08`。`D02` 已补齐跨歌单事务、C02 的 SQLite 窗口接入和仓内双端对照。任务勾选对应下文限定的交付范围。五平台与在线内容仍缺外网或交互证据，在[功能矩阵](../native-macos/Tests/Compatibility/features.md)中按部分通过记录。`E01` 为独立状态机，尚未替换最小播放器。见[本批交付的宿主机复验](#本批交付的宿主机复验)。`D03` 至 `D05`、正式用户库迁移与回退、完整界面仍待验。

本文采用“**一层必过自动化门禁 + 二层环境受限/可选补测（`env-deferred`）**”分层验收口径。下表保留各任务的二层环境受限或可选补测缺口，不判定达标或不达标，也不阻塞进入 `D01`。

| 任务 | 一层必过验收结论 | 二层环境受限/可选补测留档（不阻塞进入 D01） |
|---|---|---|
| P0-04 | 已通过：完成开盖基线、20 轮短时延与双端 60 Hz 滚动（3,833 行通过复核）。 | 120 Hz 滚动、独占桌面可靠功率基线、数字回环与物理输出录音。 |
| B07 | 已通过：默认设备各 20 次预载切歌，原生媒体时钟 P95 100.31 ms 优于 Electron 155.50 ms，离线 PCM 通过。 | 数字回环（如 BlackHole 2ch）与物理输出录音（未测时仍禁止宣称物理无缝）。 |
| C05 | 已通过：暂停 15 分钟整组 CPU 0.00148%（< 0.5%），2 对交替等价代理复核原生 CPU 降 59.1%–62.1%、唤醒降 32.1%–38.7%、内存降 63.8%–68.2%。 | 安静独占桌面下 3×15 分钟 `powermetrics` 真实瓦特/焦耳配对（未测时仍禁止宣称已节能 30%）。 |
| C06 | 已通过：30 分钟带窗口高频交互（−2.06 MiB/h）+ 7 分钟真机硬件直出（420.12 秒、2 首自然接管、零故障零残留），路线评审通过。 | 8 小时硬件连播（可选人工夜间值守，可接耳机或虚拟设备）。 |

| 阶段 | 任务 | 数量 | 阶段交付 |
|---|---|---:|---|
| [一、基线与工程](#一基线与工程) | P0-01 至 P0-06 | 6 | 功能矩阵、共享样本、统一测量规范与双端测量基础设施 |
| [二、技术验证](#二技术验证) | A01 至 A08、B01 至 B07、C01 至 C06 | 21 | 可运行的最小播放器、兼容报告、性能对照和路线决定 |
| [三、曲库与持久化](#三曲库与持久化) | D01 至 D05 | 5 | 兼容 SQLite v7 的曲库、备份恢复和回退演练 |
| [四、播放业务](#四播放业务) | E01 至 E05 | 5 | 播放状态机、队列、取址和续播 |
| [五、在线服务与账号](#五在线服务与账号) | F01 至 F05 | 5 | 五平台、聚合搜索、账号、红心和心动模式 |
| [六、原生界面](#六原生界面) | G01 至 G05 | 5 | 主窗口、歌曲列表、播放详情、桌面歌词和设置 |
| [七、下载同步与系统集成](#七下载同步与系统集成) | H01 至 H04 | 4 | 下载、跨版本同步、系统控制和外部接口 |
| [八、验收与切换](#八验收与切换) | Z01、Z02 | 2 | 功能对照、完整版本性能报告、安装与回退验证 |

## 架构与执行约定

### 工程边界

建议在当前仓库的 `native-macos/` 内独立构建，沿用旧版代码、测试和文档作为对照。原型和正式版共用通过验证的模块。开发期间独立使用 Bundle ID、进程锁、数据目录、测试端口和更新配置，不抢占旧版的快捷键、URL Scheme 和同步服务。

| 拟建位置（相对 `native-macos/`） | 职责和技术选型 |
|---|---|
| `LXMusic.xcodeproj`、`App/` | Swift 6、AppKit 生命周期、窗口和系统集成，应用持有播放会话，关窗不销毁播放 |
| `Packages/LXDomain/` | 歌曲、发行、音质、播放意图、队列、版本及错误类型，不依赖界面 |
| `SourceHost/`、`Packages/LXSource/` | 独立 XPC 服务运行 JavaScriptCore，桥接 `lx`，主程序校验请求和结果 |
| `Packages/LXNetwork/` | URLSession、代理、取消、超时、平台适配。受信的平台代码与用户脚本隔离 |
| `Packages/LXAudio/` | AVFoundation 播放，Core Audio 设备管理，AVAudioEngine 及解码方案按 B 组实验决定 |
| `Packages/LXPlayback/` | 选曲、取址、队列、预载接管、进度、最近播放、心动会话，以及无头歌词解析与时间轴引擎（LRC/KRC/QRC/内嵌 `[awlrc:...]`、逐字进度、偏移与简繁转换），供 `G03` 播放详情、`G04` 桌面歌词、`H03` 状态栏歌词和 `H04` OpenAPI 共用同一歌词状态源 |
| `Packages/LXLibrary/` | SQLite v7、分页、索引、事务、备份和数据迁移 |
| `Packages/LXDownload/`、`Packages/LXSync/` | 下载任务和文件归属、设备同步及旧协议兼容 |
| `Packages/LXInterface/` | AppKit、SwiftUI、NSTableView、NSPanel 和 Core Animation。高频绘制按实测决定是否采用 Metal |
| `Tests/{Fixtures,Compatibility,Integration,Performance,UI}/`、`Scripts/` | 双端共享样本、契约测试、集成与界面自动化、基准入口 |

用 Swift 并发隔离曲库写入、播放决策和界面更新。实时音频回调不执行数据库访问、网络请求、同步 IPC 或阻塞等待。优先用系统框架，若需要额外解码库、WebKit、Node.js 或其他运行时，先验证必要性、许可、体积和常驻成本。

### 每项任务如何执行

任务行中的括号列出直接依赖。完成依赖后可独立领取，同一文件或同一契约的变更串行整合。跨模块尚未上线时用 P0 的固定样本或测试替身验收，组合行为由 C03、Z01 和 Z02 复验。

1. 读相应旧版入口和测试，写明输入、期望结果和旧版已知限制。缺陷先写失败用例，性能实验先保存基线。
2. 实现该项最小交付，补充正常、失败和边界测试。按影响运行 Swift Testing、XCTest、XCUITest 或实机检查。
3. 留下任务编号、构建版本、命令、样本、结果、差异及未测项。测试数据只用隔离副本、合成信号和获准样本。日志不记录脚本正文、账号凭据、完整媒体地址或个人曲库。
4. 检查差异并本地原子提交。满足该项验收条件后勾选并附证据。部分通过、缺设备、待讨论或实验未采纳都要明确记录，不能把未测项记成通过。

涉及删减功能、破坏持久化兼容性、明显增加维护负担或改变主视觉时，先提交[取舍说明](#高成本功能的讨论条件)。只暂停相关决定，其余独立任务继续。

### 分层验收与长测预检

1. **一层必过门禁与二层 `env-deferred` 分离**：凡涉及本机硬件、外部设备、多版本系统或独占桌面环境的任务，开工前先执行 1 分钟环境体检（合盖状态、显示器刷新率、音频回环与外设、系统版本，涉及功耗时附 60 秒空载功率方差）。本机不具备条件的指标直接标记为二层 `env-deferred` 并记录缺口，不阻塞阶段评审与下一阶段启动；严禁在明知缺条件时用降级/离线路径跑完长测再作废。
2. **长测前 60 秒等价性预检**：任何单次超过 15 分钟或通宵运行的测试，正式启动前必须先通过 30–60 秒短测自动校验双端脚本摘要、播放曲目队列、请求次数、窗口真实挂载、采样器进程存活及（涉及功耗时）空载功率方差处于可用范围。未过预检立即中止。
3. **人工手测与自动化解耦**：系统真实睡眠唤醒、物理拔插显示器/外设、真机跨端同步、正式公证等无法安全自动化的项目，自动化阶段通过系统通知模拟或协议夹具验收；真机操作收拢为阶段末简短人工手测清单，不阻塞自动流转。

## 一、基线与工程

规划时实机为 Apple M5、16 GiB、macOS 27.0。已通过 Mac App Store 安装 Xcode 27.3（27C47），首次初始化成功。Swift 6.4.4、macOS SDK 27.3、Instruments 和 `xctrace` 可用。临时 arm64 程序完成 JavaScriptCore 脚本执行、SQLite 3.54.0 内存库建表与读写，检查了 AppKit、SwiftUI、AVFoundation、Core Audio 及 XPC 的编译链接。尚未验证 XPC 服务部署、实际播放或能耗。SQLite 引擎版本和项目数据库结构版本 v7 分开记录。工程声明最低编译目标为 `minos 14.0`，因本机仅运行 macOS 27.0，macOS 14–26 的旧系统实机验证统一归入发布前二层专项，不阻塞日常阶段验收。

- [x] **P0-01 冻结功能矩阵**（无）。提交 `7ebe95ee`。交付 [features.md](../native-macos/Tests/Compatibility/features.md) 与 [check_features_matrix.py](../native-macos/Tests/Compatibility/check_features_matrix.py)。独立运行校验退出码 0：452 行、未分配 0、引用其余全部 52 项任务（默认配置 135/135、新年覆盖 2/2、快捷键 19/19、语言 4/4、URL Scheme 13/13、OpenAPI 13/13、EQ 预设 9/9、混响预设 13/13 [目录共 14 个 WAV，`medium-room1.wav` 未注册]、Electron 套件 7/7、测试文件 80/80）。在 `native-macos/Tests/Compatibility/features.md` 按用户入口列出功能、默认值、旧实现、对照用例、迁移编号、状态和已知差异。对照 [README](../README.md)、[默认设置](../src/common/defaultSetting.ts)、[快捷键](../src/common/hotKey.ts)、[语言清单](../src/lang/languages.json)和 [Electron 测试入口](../tests/run-electron-tests.cjs)。逐项核对菜单、快捷操作和配置，未分配项为零。仅其他系统适用的设置注明原因并保留导入兼容性。
- [x] **P0-02 建立原生工程**（无）。提交 `31723460`。交付 [native-macos/](../native-macos/README.md)（`LXMusic.xcodeproj`、七个 Swift 6 模块骨架、`SourceHost/` 占位及隔离 `DataDirectory`）。独立核验：`swift test` 7/7 通过（`arm64e-apple-macos14.0`）；Release `arm64` `xcodebuild` 成功（`minos 14.0`、`sdk 27.3`）；`CFBundleIdentifier = com.lxmusic.native.validation`，无 `CFBundleURLTypes`；`LXDomain` 无 AppKit/SwiftUI 依赖；宿主机真实图形会话 `--lifecycle-check`（中文空格路径）通过启动、关窗存活、菜单重开与正常退出（退出码 0），异常路径拒绝，旧版 Electron 目录未变更。创建 arm64 App 和可单独测试的 Swift 包，明确本机验证系统与拟支持的最低 macOS 版本，记录依赖及最低 API 要求。Release 构建可从干净目录启动、关窗、重开和退出，原版仍可独立启动，测试不写原版目录。
- [x] **P0-03 固定共享样本**（P0-01）。提交 `01576f70`。交付 [native-macos/Tests/Fixtures/](../native-macos/Tests/Fixtures/README.md)（共 64 KiB 确定性生成器、边界 JSON、清单与自检脚本）。宿主机独立运行 `node native-macos/Tests/Fixtures/verify_fixtures.mjs` 退出码 0：异常参数均拒绝；双次生成各 25,510,245 字节且 64/64 文件 SHA-256 一致（清单 `b743d9458fbdbe25225c227ce937c7ad069c0bba621e3173e485a0049ba3ec24`）；音频矩阵 25 项（含 OGG/OGA Vorbis/Opus/FLAC 及可用采样率；MP3 96 kHz 按编码器限制记录为不支持）+ 内嵌 FLAC + 3 个播放基准 + 边界附件通过；11 个脚本替身与真实 TCP 回环 HTTP 17 条路由（含 Range 206/416、`requestGuard`）通过。复用[曲库夹具](../tests/library-perf-fixture.cjs)和[播放基准](../tests/runtime-perf.cjs)，覆盖空库、1 千、1 万、5 万首，短长文本、混合语言、同 ID 不同发行、旧数字 ID、缺失字段和重复插播。加入本地合成音频、受控 HTTP 服务、脚本及网络错误样本。固定种子重复生成两次，业务数据和预期事件一致。
- [x] **P0-04 重测 Electron 基线**（P0-03、P0-05）。**按一层必过门禁验收通过（二层 `env-deferred` 留档）。** 阶段一采集器已合入（`d1063796`）；阶段二已完成首轮合盖实测（`perf-raw/P0-04/`，142 行）、**开盖完整复测（`2026-12-28`，`perf-raw/P0-04-openlid/`，退出码 `0`、`3,653` 行 JSONL 全过契约校验、`NO_LEFTOVER`）** 及 **20 轮短时延补测（`2026-12-29`，`perf-raw/P0-04-openlid-20r/`，`80/80 ok`、`NO_LEFTOVER`）**：`emptyStartup hidden6` `189.04 MiB`（5 进程）、`coldLaunch` 20 轮 P50 **`665.49 ms`**（单样本 `428.47 ms`）、`firstInstall` 20 轮 P50 **`665.19 ms`**（单样本 `401.49 ms`）、`open50k` 20 轮 P50 **`20.60 ms`**（SQLite，单样本 `23.10 ms`）、`pasteCold` 20 轮 P50 **`176.90 ms`**（单样本 `151.80 ms`）、`search20` 热搜索 20 次 P50 **`35.00 ms`**（预热 `38.50 ms` 单列，已勘误）、`backgroundSource hidden150` **`246.84 MiB`**（7 进程，CPU `1.877%`）、`backgroundAfterSearch hidden150` `266.68 MiB`（7 进程）、`pausedHidden hidden150` `222.68 MiB`（6 进程，CPU `0.404%`）、`desktopLyrics` `329.10 MiB`（7 进程）、`effects/spectrum/effectsSpectrum` CPU `6.96%/25.49%/25.35%`（完整结果见 [P0-04-electron-baseline.md](../native-macos/Tests/Performance/P0-04-electron-baseline.md)）。已在内置 60 Hz 屏完成双端 20 秒滚动轨迹，开盖基线和短时延归档共 3833 行通过复核。可靠功率、数字回环、物理输出录音及 120 Hz 仍待补测。在独立副本构建 v0.0.13，按 P0-05 冻结的共享测量规范与[对照方法](#性能对照与验收目标)逐场景保存原始数据、失败次数和环境信息。职责边界：`P0-05` 冻结共享测量规范、`P0-04` 跑通 Electron 基线、`P0-06` 搭建原生测量基础设施、`C03` 接通原生最小播放器、`C04` 与 `C05` 执行双端实际对照。仓库现有 `--handoff --full` 已覆盖自定义音源隔离窗口与桌面歌词窗口采样，但 `--memory` 后台长测未加载自定义音源窗口，且 `library-view.electron.cjs` 各入口默认带 `--mute-audio`。本任务除重跑现有回归命令外，须在 Electron 侧补齐“加载同一音源、实际输出音频、持续后台播放”的等价功耗/输出基线，以及冷启动、120 Hz 滚动、音效/频谱基线。缺失的功耗或物理输出数据标为未测，不能用旧版静音事件代替。**分层验收口径**：一层必过门禁为当前设备最高可用刷新率（60/75 Hz）滚动、20 轮短时延及完整功能/内存/CPU 代理基线；120 Hz 滚动、物理回环录音和独占 `powermetrics` 功率基线归入二层 `env-deferred`，不阻塞后续阶段。
- [x] **P0-05 固定跨模块契约**（P0-01、P0-02）。提交 `6bcb4acb`。交付 `LXDomain` 六份契约源码与三份测试，以及 [Contracts/](../native-macos/Tests/Compatibility/Contracts/README.md)（`benchmark-spec.md`、`benchmark-sample.schema.json`、`validate_benchmark_jsonl.mjs`、`validate_source_ipc.mjs` 及黄金样本）。经独立只读 Codex 两轮审查与终审、并应用 `Identity.swift` 完整投影一致性补丁后，宿主机独立验证通过：`swift test -warnings-as-errors -strict-concurrency=complete` 全包 7 模块 0 错误 0 警告（`LXDomainTests` 33/33 通过）；`validate_benchmark_jsonl.mjs --self-test`（12 行配对、3 个跨场景窗口通过，44 负例全拒）；19/19 跨场景能耗配对与主场景 `hidden150` 校验通过；`validate_source_ipc.mjs` 通过真实 `toOldMusicInfo` 对照；无 UI 框架依赖、无 emoji。在 `LXDomain` 和 `Tests/Compatibility/` 建立下表类型、序列化和错误样本，并同时冻结**双端共享的测量规范与输出结构**（固定场景定义、字段格式与统计口径，对应 `BenchmarkSample` 契约），作为 `P0-04` 与 `P0-06` 的共同前置，避免长时基线测量阻塞原生测量基础设施搭建。旧版 JSON 解码再编码时业务值、缺省与空值、数字与字符串身份保持一致。按同步协议需要另验字段顺序及字节。
- [x] **P0-06 建立测试与性能入口**（P0-02、P0-03、P0-05）。提交 `f5eeb643`。交付 [Scripts/](../native-macos/Scripts/README.md)（`test.sh`/`bench.sh`/`footprint.mjs`/`runner.mjs`/`verify_scripts.sh`）及 `App/` 七个 `OSSignposter` 生命周期阶段埋点。宿主机独立验证通过：`verify_scripts.sh` 验证正常通过（0/`ok`）、故意失败（23/`failed`）、`SIGINT`（130/`cancelled`）、`SIGTERM`（143/`cancelled`）全部 `remaining=0` 且 `cleaned=true`；真实 `footprint` 双进程冒烟成功；19/19 场景、85 行 JSONL 通过冻结校验；`test.sh P0-01` 与 `bench.sh emptyStartup` 通过；Release `arm64` `xcodebuild` 成功并检出 `OSSignposter` 符号，宿主机 `--lifecycle-check` 通过。在 `Scripts/` 按 P0-05 共享测量规范构建原生测量基础设施（`test.sh <任务编号>`、`bench.sh <场景>`），与 P0-04 并行，供 C04、C05 做双端对照。统一输出版本、轮次、时间点、进程清单和失败原因。用一项通过、一项故意失败和一次取消验证退出码与清理逻辑。Release 构建可用 OSSignposter 标记关键阶段。

### P0-05 的交接约定

| 契约 | 必须交换的信息 | 首批消费者 |
|---|---|---|
| `TrackIdentity`、`ReleaseIdentity` | 平台、原始 ID 及类型（保留历史数字 ID 与 `.0` 文本键的区分）、本地文件曲目身份（`source = 'local'`）、发行、音质、本地文件或下载身份。保留同曲不同发行。跨端同步与兼容层另需保留旧版字段顺序及缺省值元信息 | A01、B01、D01 |
| `SourceRequest`、`SourceResult` | 请求 ID、脚本版本和加载代次、动作、目标曲目、账号范围、结果、可空过期时间、明确错误及取消 | A02、A05、E04 |
| `PlaybackIntent`、`PlaybackEvent` | 播放尝试 ID、目标发行、队列版本、设备和预载身份。分开记录选曲、取址、媒体就绪、实际起播、暂停、结束与失败 | B02、B04、E01、E05 |
| `PlaylistPage`、`PlaybackAnchor` | 歌单 ID、版本、总数、游标、摘要行和排序坐标。失效时可识别并重新定位 | C02、D02、E02 |
| `BenchmarkSample` | 场景、构建、单调时钟、缓存状态、输出路径、失败状态、进程归属和指标单位 | P0-04、P0-06、C04、C05 |

### 基线复测入口

以下是现有 Electron 命令。构建会清理 `dist/` 和 `build/`，仅在隔离副本运行。各项基准串行执行，避免并发构建干扰时延。

```sh
npm run build
npm run test:perf -- --full
node tests/library-view.electron.cjs --full
npm run test:perf:runtime -- --p1-stages --full
npm run test:perf:runtime -- --handoff --full
# 暂停，搜索后关框，留在原歌单
npm run test:perf:runtime -- --memory --full --long --stay
# 持续播放，未搜索，留在原歌单
npm run test:perf:runtime -- --memory --full --long --stay --playing --no-search
# 持续播放，搜索后关框，留在原歌单
npm run test:perf:runtime -- --memory --full --long --stay --playing
```

以上现有 Electron 性能入口中，`--handoff --full` 已覆盖自定义音源隔离窗口与桌面歌词窗口采样，但 `--memory` 后台长测未加载自定义音源窗口，且 `library-view.electron.cjs` 各入口默认带 `--mute-audio`。第一轮决策所需的“同音源实际输出音频并持续后台播放”等价功耗基线、冷启动、120 Hz 滚动与音效/频谱基线，由 P0-04 按 P0-05 共享规范在 Electron 侧补齐，原生测量基础设施由 P0-06 并行构建，双端实际对照在 C04、C05 完成。

原生工程及脚本由 P0-02、P0-06 创建。第一批并行任务为 P0-01 和 P0-02。P0-05 的播放身份和取消语义确定后，音源和音频小组即可分别用样本开发。

## 二、技术验证

A、B、C 三组可并行起步。脚本采用固定响应和本地合成信号，音频组使用固定的取址结果，界面组使用只读样本。C03 首次将三者接通。原型界面只需能导入并选择音源、查找和选择歌曲、播放、暂停、切歌、定位、选择设备和隐藏窗口。

### A 组　自定义音源

对照[脚本宿主](../src/main/modules/userApi/main.ts)、[预加载桥](../src/main/modules/userApi/renderer/preload.js)、[请求限制](../src/main/modules/userApi/renderer/requestGuard.js)和[音源选择](../src/renderer/utils/musicSdk/api-source.js)。平台 SDK 和用户脚本分别测试，不能用平台搜索成功推断自定义源取址成功。

在原版同配置 Electron（`contextIsolation: true` + [user-api.html](../src/main/modules/userApi/renderer/user-api.html)）中，上下文隔离不会移除页面 DOM，因此 `window`、`document`、`fetch`、`XMLHttpRequest`、`WebSocket` 对象均存在，但网络连接受 `CSP: default-src 'none'` 在执行期阻断；Node `Buffer` 等 Node API 则不存在。本机裸 `JSContext` 实测有 `Promise`、`Uint8Array`、`BigInt` 和 `globalThis`，但无上述浏览器对象，也无 `AsyncContext` / `AsyncLocalStorage`。必须区分“对象是否存在”与“网络请求是否允许执行”，并分三类处理：

1. 旧版脚本世界允许使用、原生按需补齐的无副作用标准接口：`setTimeout`/`setInterval`、`TextEncoder`/`TextDecoder`、`URL`、`atob`/`btoa`、`AbortController`、`crypto.getRandomValues` 等。
2. 存在性探测 vs 网络执行：原生 `JSContext` 继续**禁止暴露任何可绕过 `requestGuard`（SSRF 拦截、5 MiB 响应上限、禁重定向、代理）直连网络的能力**；同时须区分脚本仅探测 `window`/`document` 等浏览器对象存在性，还是实际依赖 DOM/网络全局对象执行，避免误判现有音源兼容性。
3. 异步请求上下文绑定：旧版 [preload.js](../src/main/modules/userApi/renderer/preload.js) 依赖 Node `AsyncLocalStorage` 实现并发 `async` 请求跨 `await` 精准取消（见 [user-api-cancel.electron.cjs](../tests/user-api-cancel.electron.cjs)），而本机 macOS 27.0 的 `JavaScriptCore` 无 `AsyncContext`。按实际脚本依赖逐项补齐并验证，不因存在同名对象就宣称兼容。

- [x] **A01 提取脚本协议**（P0-05）。提交 `fd659630`。交付 [UserAPI/](../native-macos/Tests/Compatibility/UserAPI/protocol-spec.md)（`protocol-spec.md`、`golden-samples.json`、`verify_user_api_protocol.mjs`）。宿主机独立运行 `node native-macos/Tests/Compatibility/UserAPI/verify_user_api_protocol.mjs`：208/208 项全部通过（协议常量 8、事件名 16、工具方法 8、inited/on/send 11、updateAlert 11、平台/动作/IPC 21、URL 长度与非法返回值 22、歌词 UTF-16 规范化与拒绝 20、requestGuard 73、HTTP 回调/代理/取消 8、宿主/隔离/取源超时 10）；确认 `lxlyric` 达到 8192 置 `null`（`tlyric`/`rlyric` 为 5120）、本地 `musicUrl` 传入 `type: null`（`lyric`/`pic` 为 `type: "music"`），以及旧版初始化过滤而直投 IPC 不复检动作的差异。为 `lx.version`、`env`、`currentScriptInfo`、`EVENT_NAMES`、`on`、`send`、`request` 和 `utils` 建立旧版输入输出样本。核对 `2.0.0`、`desktop`、原始脚本文本、初始化及更新提醒次数。五个平台按声明开放 `musicUrl`，本地源另测 `lyric`、`pic`。未知动作、无效音质和非法返回值按旧版拒绝。
- [x] **A02 建立隔离宿主**（P0-05）。提交 `f847954e`。交付 `SourceHost/`（`LXSourceHost.xpc`、App Sandbox、`SandboxCheck.h`、`verify_xpc.sh`）与 `Packages/LXSource/`（隔离 `JSContext` 引擎、强制握手绑定 `instanceId`、`ContinuousClock` 绝对截止时间、actor 外异步 JSON 解析、回包 `generation`/`requestId`/`instanceId` 校验及强杀自动重连）。经独立只读 Codex 两轮审查与终审（`PASS_WITH_NOTES`），宿主机独立验证通过：`swift test -warnings-as-errors -strict-concurrency=complete --filter LXSourceTests` 22/22 通过；`verify_xpc.sh` 验证原始未签名产物与无权限副本均被拒绝（`sandboxRequired`）、沙盒重签副本（仅 `com.apple.security.app-sandbox=true`）OS 级 `open` 被拒（`errno=1`）、300 ms 死循环超时实测 `0.3042 s`（PID `9874 -> 9989`）、`SIGKILL` 后返回 `hostUnavailable` 并自动重连（`9989 -> 10228`）；主程序未直接链接 `JavaScriptCore`；GUI `--lifecycle-check` 回归通过。保留说明：PID 身份检查与 `kill()` 间存在极短非原子窗口，引擎拆分已在 `815e1866` 完成，见[宿主边界](../native-macos/SourceHost/README.md#客户端与宿主依赖)。在 `SourceHost/` 启动独立 [XPC 服务](https://developer.apple.com/documentation/xpc)和 [JavaScriptCore 上下文](https://developer.apple.com/documentation/javascriptcore/jscontext)。只暴露约定能力，单独验证沙盒和宿主权限。测试加载、卸载、脚本异常、无响应、宿主崩溃和重连。失败只结束相关请求，主程序仍可播放本地文件，脚本不能直接读曲库或账号凭据。
- [x] **A03 补齐脚本运行环境**（A02）。提交 `cd6e5f17`。交付 `LXSource` 运行环境补齐、`SourceHostCheck.swift` 同步及 [runtime-env-matrix.md](../native-macos/Tests/Compatibility/UserAPI/runtime-env-matrix.md)。经独立只读 Codex 两轮审查（修复 `WebAssembly` 延迟任务脱离队列与执行限时盲区、每请求 VM 独占执行线程上限 8、清空 `context.exception` 防引用环、URL/URLSearchParams/`options.signal`/假 `document` Proxy 反射陷阱），宿主机独立验证通过：`swift test -warnings-as-errors -strict-concurrency=complete --filter LXSourceTests` 50/50 通过（TSAN 15/15 零竞争；A 取消排序 120 万浮点时 A=0.029 ms、B 5 ms 定时器 7.8 ms、C 25 ms 定时器 26.9 ms）；Release `arm64` 构建主程序未直接链接 JSC；真实 `verify_xpc.sh` 全通（OS `open` 拒读 `errno=1`、定时器探针通过、300 ms 超时 `0.3096 s` PID `23837 -> 23845`、`SIGKILL` 重连 `23845 -> 23920`）。`WebAssembly` 已锁定为不可写/不可配置 `undefined`；跨 `await` 隔离推荐每请求独立 VM（不共享模块状态）。仅按需补齐无副作用标准接口（定时器、取消、字符编码、`URL`、`atob`/`btoa`、`crypto.getRandomValues` 及已确认需要的对象），记录每个样本的缺失能力。**不得暴露任何可绕过 `requestGuard` 直连网络的能力。** 针对原版存在但裸 `JSContext` 缺失的浏览器对象（`window`、`document`、`fetch`、`XMLHttpRequest`、`WebSocket`），增补存在性探测与实际依赖区分测试，避免误判兼容性。同时针对 `JavaScriptCore` 无 `AsyncContext` 的限制，设计并验证跨 `await` 的请求上下文隔离方案（如并发隔离上下文池或可验证的异步上下文绑定，明确与脚本共享状态的边界）。对照回调次序、异步异常和卸载后定时器清理。依赖真实 DOM 的样本单列，不能静默忽略调用。
- [x] **A04 兼容工具接口**（A01、A03）。提交 `287f6fca`。交付 `SourceHostEngine.swift` 中 `lx.utils`（`crypto`/`buffer`/`zlib` 共 3 组 8 个方法）、`UtilsTests.swift`、`generate_utils_vectors.mjs`、`utils-vectors.json` 及 `SourceHostCheck.swift` 隔离探针同步。经独立只读 Codex 审查并完成首轮修复（更新 XPC 探针检查 `lx.utils` 冻结且唯一、AES 模式保存可信大小写函数并加原生 UTF-16 长度复核、`randomBytes` 小数向零截断、TypedArray 按真实 `byteLength` 校验、显式映射 `Z_NEED_DICT` → `Missing dictionary`），宿主机独立验证通过：`swift test -warnings-as-errors -strict-concurrency=complete --filter LXSourceTests` 60/60 通过（0 警告；对齐 Electron 43.8.13 共 156 个黄金向量与 4 组压缩流，解压输出限额 10 MiB 拒绝 10 MiB+1 炸弹）；Release `arm64` 构建成功且主程序未直接链接 `JavaScriptCore`；真实 `verify_xpc.sh` 全通（未签名与无沙盒副本被拒 `sandboxRequired`、沙盒重签副本 OS `open` 拒读 `errno=1`、隔离探针通过、300 ms 超时 `0.3097 s` PID `32755 -> 32771`、`SIGKILL` 重连 `32771 -> 32778`）。未验证项：Electron GUI `contextBridge` 跨世界传输细节（审查 P2-4）留待后续核验，本轮修复后未重跑 TSAN。覆盖 `lx.utils.crypto`、`buffer`、`zlib`。用固定非敏感输入对照旧版编码、摘要、加密和压缩接口，核对二进制边界、解压结果及错误。对合法非确定输出验证长度和往返行为。
- [x] **A05 实现请求桥**（A01、A03）。提交 `1722fa84`。交付 `LXNetwork`（`RequestGuard.swift`、`ScriptHTTPRequest.swift`、`ScriptHTTPClient.swift`）、`LXSource` 反向 XPC 准入与跨 `await` 请求桥、`SourceHost/` 最小同步及 [request-bridge.md](../native-macos/Tests/Compatibility/UserAPI/request-bridge.md)。经两轮独立只读 Codex 安全审查与修复（关闭解码前额度限流每归属 16 / 每连接 64 / 总字节 32 MiB、控制通道解耦、`supersede()` 同步撤权、取消回包不绕过 10 ms 预算、加载归属授权隔离、单调登记令牌防 UUID 复用、500 ms 清理确认及 `P1-01`/`P2-01`..`P2-03`）及主代理两处边界收口（`ping` 绕开共享 VM 队列、空闲卸载超时优先上报 `.terminationFailed`），宿主机独立验证通过：严格并发 `LXSourceTests` 80/80、`LXNetworkTests` 6/6（0 警告）；真实 `http_fixture_server.mjs` TCP 回环 `tcpFixture` 1/1 通过（`0.818 s`）；Release `arm64` 构建成功且主程序未直接链接 `JavaScriptCore`/`AVFoundation`/`AVFAudio`、`LXSourceHost.xpc` 独立链接 `JavaScriptCore`；真实 `verify_xpc.sh` 全通（未签名与无沙盒拒读 `sandboxRequired`、OS `open` 拒读 `errno=1`、反向 HTTP 与 **B 同步计算 800 ms 期间跨 `await` 取消 A、B/C 同宿主完成**、300 ms 超时 `0.3083 s` PID `52472 -> 52495`、`SIGKILL` 重连 `52495 -> 52506`、代次切换与卸载）。保留说明：DNS 重绑定与同 XPC 进程失陷后的跨 VM 冒用边界已在 `request-bridge.md` 诚实披露；真实代理隧道、外网 TLS 与第三方脚本尚未验证。覆盖请求头、请求体、表单、代理、回调和取消函数。分别验证现有脚本 HTTP 请求超时上限 60 秒、5 MiB 响应上限、分块超限、禁用自动重定向和地址限制。落实 A03 验证过的异步上下文隔离机制（不假设单 `JSContext` 天然具备 `AsyncLocalStorage`），并发请求跨 `await` 取消时只终止目标任务，回调不重复。测试网络替身必须保留实际校验入口。
- [x] **A06 管理音源生命周期**（A04、A05）。提交 `1a2219bf`。交付 `SourceStorage`、`SourceDownload`、`SourceActions`、`SourceManager`、`LifecycleTests` 及 [lifecycle-spec.md](../native-macos/Tests/Compatibility/UserAPI/lifecycle-spec.md)。经独立只读 Codex 两轮审查与修复（关闭候选先在独立会话校验再原子替换、目录级 `flock` 排他租约与共享宿主独占、Darwin 扩展 ACL 写权限检查、临时文件 `dev`/`ino` 核验、显式 `encoding: "plain"` 消除 `gz_` 前缀歧义、共享 PID 双连接常规取消/超时/交接不互杀、更新入口单调序号防慢下载抢占、托管初始化前异步异常占用失败标记）及主代理收口双会话撤权顺序（停用/删除/切换前先同步撤销 `host`/`standby` HTTP 授权再等清理回执），宿主机独立验证通过：严格并发 `LXSourceTests` **112/112 通过**（0 警告）；Release `arm64` 构建成功且主程序未直接链接 `JavaScriptCore`/`AVFoundation`/`AVFAudio`、`LXSourceHost.xpc` 独立链接 `JavaScriptCore`；真实 `verify_xpc.sh` 全通（含 800 ms 并发取消、反向 HTTP、300 ms 超时 `0.3073 s`、`SIGKILL` 重连及卸载）。**保留说明**：托管 Promise 拒绝追踪使用 `JSContextRefPrivate.h` 私有符号（macOS 26.5/27.2/27.3 SDK 均导出，缺失时安全拒绝 `.hostUnavailable`），涉及 Mac App Store 审核指南 2.5.1 分发考量与 macOS 14/15 实机待测；DNS 重绑定、初始化后异步 `updateAlert` 丢失边界已诚实记录并列入 `A07`/后续网络层专项核验。实现本地与在线导入、原文和旧压缩格式读取、启用、更新、删除、切源和缓存失效。单次取源沿用 20 秒超时。验证 A→B→A、同标识同版本换脚本、保存失败和删除失败，旧结果不污染新会话，失败不丢失已保存脚本。
- [x] **A07 逐脚本兼容验收**（A06、P0-03）。提交 `8c1af5cd`。交付 `ScriptCompatMatrixTests.swift`、`script-compat-matrix.json` 与 [script-compat-matrix.md](../native-macos/Tests/Compatibility/UserAPI/script-compat-matrix.md)。宿主机独立验证通过：严格并发 `LXSourceTests.ScriptCompat` **7/7 通过**（0 警告，`21.353 s`），JSON 解析、唯一标识及与 Markdown 计数一致性核验通过。当前共 **116 条矩阵记录**（`pass 97 / diff 5 / unavailable 5 / unmeasured 9`）：其中 `P0-03` 全部 11 份固定脚本重放 22 条（`17 pass / 1 diff / 4 unavailable`）、合成边界探针 85 条（`80 pass / 4 diff / 1 unavailable`）、真实生态缺口 9 条诚实单列 `unmeasured`（未计入通过率）。**实测确认的关键差异**：（1）无在途动作时，`inited` 结束后 40 ms 的定时提醒仍缺常驻上下文。动作 HTTP 回调、同代重复请求和宿主重连已覆盖。（2）每请求独立 VM 无法保留跨请求模块状态（`1, 1` vs 旧版 `1, 2`）；（3）裸 `JSContext` 浏览器对象存在性探测分支与 Electron 不同，DOM/直连网络不可用且无绕过 `requestGuard`；（4）仅返回超限 `Content-Length` 且缺 MIME、无正文时，内存 `URLProtocol` 替身观测到超时（带 MIME 则正确拒收）。**未测缺口（9 项）**：真实第三方常用脚本、外网 TLS、真实代理隧道、旧版亦失败外部服务、DNS 重绑定、Electron `contextBridge`、macOS 14/15 实机与 App Store 分发验证。脚本宿主仍依赖两项非公开 JavaScriptCore 符号，缺符号时的行为和替代方案见[分发风险](../native-macos/Tests/Compatibility/UserAPI/script-compat-matrix.md#gap-store)。按已获准的常用脚本、平台、发行、音质以及网络场景列出通过、差异、不可用和未测。先重放固定响应，再用获准的真实脚本和合法测试资源复核。没有代表性样本时明确缺口。旧版也失败的外部服务单列，不计为兼容通过。
- [x] **A08 平台 SDK 路线实验**（A04、A05、P0-05）。提交 `df532a1c`。交付 [PlatformSDK/](../native-macos/Tests/Compatibility/PlatformSDK/report.md)（含五平台盘点 `inventory.mjs`、固定黄金向量、`route1-swift`/`route2-jsc`/`route3-js-service` 及统一基准 `run_experiment.mjs`）。实际盘点五平台共 **75 文件 / 10,200 行**（子集 66 文件 / 8,881 行）；以 `tx` 平台（含**非标准 DES S-box QRC 解密解压** `248 B` / XML `289 B`）为代表，宿主机 Apple M5 16 GiB 安静窗口实测三条路线 **9/9（100%）** 一致（原始数据 `perf-raw/A08/experiment.json`）：**Swift 原生**（专属 236 行）`footprint` **`3.55 MiB`**、冷 P50 `2.29 ms` / 热 P50 `0.90 ms`（QRC `0.40 ms`）；**系统 `JavaScriptCore` + JS 复用**（专属 88 行 + 复用 637 行 JS）`footprint` **`11.24 MiB`**、冷 P50 `9.23 ms` / 热 P50 `4.84 ms`（搜索 `0.016 ms`、歌单 `0.012 ms`、QRC `4.68 ms`）；**Node 子进程 NDJSON**（专属 106 行 + 复用 637 行 JS）驻留 `footprint` **`25.25 MiB`**（退出回收后 `2.86 MiB`）、冷 P50 `42.90 ms` / 热 P50 `0.22 ms` / 关闭 `66.59 ms`。**建议结论**：优先以**路线二（系统 JSC 复用纯 JS）**进入 `C06` 原型评审（低维护面、无需随包分发 Node、内存仅为 Node 路线 44%），并保留 Swift QRC 作为长歌词/切歌热路径候选；路线三仅作需要 Node 专属能力时的备选。选取一个复杂度较高的代表平台（如 `kg` 或 `tx`，结合五平台总计约一万行规模及上游接口变动特征），对照实验三种路线——**Swift 原生实现**、**`JavaScriptCore` 复用现有纯 JS 逻辑 + Swift 宿主桥**（复用 A04/A05 能力）、**按需启动的独立 JS 兼容服务**——综合比较内存、时延、代码量、长期维护成本与兼容性，确定平台 SDK 迁移路线。若候选方案包含独立 JS 兼容进程，交由 C06 纳入整组内存与功耗复测。
  - 阶段三复跑 `run_experiment.mjs --measure-footprint`，三条路线分开记录结果与整组内存。F01 采用路线二，平台 JS 由 `LXSourceHost.xpc` 执行。详见[本轮证据](#本批交付的宿主机复验)。

验收对照包括 [安全边界](../tests/user-api-security.test.cjs)、[存储](../tests/user-api-storage.test.cjs)、[删除](../tests/user-api-removal.test.cjs)、[生命周期](../tests/user-api-lifecycle.test.cjs)和[异步取消](../tests/user-api-cancel.electron.cjs)。只有运行环境差异已复现时才试验隔离 WebKit 或 Node.js，所有额外进程纳入 C04、C05。

### B 组　音频播放与输出

对照[现有播放器](../src/renderer/plugins/player/index.ts)、[预载逻辑](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)和[选曲入口](../src/renderer/core/player/action.ts)。分别验证 [AVPlayer](https://developer.apple.com/documentation/avfoundation/avplayer) 的普通播放和 [AVAudioEngine](https://developer.apple.com/documentation/avfaudio/avaudioengine) 的 PCM 处理链。B06 需要独立解决流式解码，不能假设两者可直接串接。

- [x] **B01 本地播放**（P0-03、P0-05）。提交 `acf7848c`。交付 `Packages/LXAudio/`（无第三方 OGG 解码库）及 [local-format-matrix.md](../native-macos/Tests/Compatibility/Audio/local-format-matrix.md)。宿主机 macOS 27.0 (`arm64`) 独立运行 `swift test -warnings-as-errors -strict-concurrency=complete --filter LXAudioTests` 41/41 通过：`AVAudioFile` **25/25 精确帧数解码**（含 6/6 `length == 0` OGG/OGA FLAC），17/25 逐采样 Seek `delta = 0`（含 6/6 OGG/OGA FLAC），7/7 双音调 440→880 Hz 原生 Seek 全命中；`AVAudioEngine` 离线模式 **25/25 精确渲染与 Seek**；`AVAssetReader` 14 精确、5 填充（+128..+1404）、6 OGG/OGA FLAC 失败（`-11800/-12780`）。已关闭 `OggFLAC` CRC32/帧采样率/最小块长/伪造 EOS 校验、UTF-16LE/BE BOM、有界 KRC 防放大、父目录不可枚举回退与 Core Audio `fmt?`/`typ?` 分类。**待复测/未测**：宿主机采集时合盖（`AppleClamshellState=Yes` + `ACLidAwake`）导致内置扬声器无 IO 周期（`AVPlayer` `-66681`、设备模式 `-10863`），物理出声待开盖或接耳机/声卡复测；macOS 14.0 实机未测；macOS 14–26 的节点起播异常保护见 B03。旧版[本地文件导入](../src/renderer/views/List/MyList/actions.ts)支持 `mp3`、`flac`、`ogg`、`oga`、`wav`、`m4a`。本机 macOS 27.0 复测 6 个 48 kHz 1 秒合成静音样本：`AVAudioFile` 对 OGG/OGA 的 Vorbis、Opus、FLAC **均完整解码出 48,000 帧**（读完后继续读取才抛 `OSStatus -39` / `eofErr`；其中 OGG/OGA FLAC 的 `AVAudioFile.length` 返回 `0` 但仍可完整读出）；`AVAssetReader` 对 OGG/OGA Vorbis 与 Opus 读出 48,000 帧，对 OGG/OGA FLAC 失败。因此**不预先引入第三方 OGG 解码库**，须按**容器 × 编码（含 OGG/OGA 下的 Vorbis、Opus、FLAC）× 播放/解码 API（`AVPlayer`、`AVAudioFile`、`AVAssetReader`）× 拟支持的最低 macOS 版本**分别验证，及可用的 44.1、48、96 kHz 样本；验收标准须**核对实际解码帧数与输出内容、区分正常到达文件末尾（`eofErr`）与解码中断、不单独用 `length == 0` 判定不可播放、分别验证实际播放、定位（Seek，重点测 `length == 0` 样本）与时长获取**。仅对实测不支持的编码或系统版本再走额外解码评估。同时验证[本地音轨元数据与内嵌封面/歌词](../src/renderer/utils/music.ts)读取（含同名 `.jpg`/`.png`、`.lrc` 编码检测、`.krc` 及 `[awlrc:...]` 复合标签）。路径含空格及特殊字符、文件缺失或损坏时有可诊断结果。
- [x] **B02 在线播放**（B01）。提交 `a464350d`。新增 `MediaDownloader`、`OnlineWAV`、`OnlineStreamPlayer` 与 [online-playback.md](../native-macos/Tests/Compatibility/Audio/online-playback.md)。经独立只读 Codex 两轮审查与修复（关闭 416 `Content-Range` 严格校验、直接抛出 `SourceErrorCode.superseded` 统一终止不换源、`#if DEBUG` 收窄测试钩子、非成功 HTTP 状态优先于 5 MiB 拦截、等待者与共享下载解耦、`pause()` 拦截未发 GET/自动换源/断流退避、`Route.bytes` 分块超限与恶意 WAV 覆盖）及主代理收口两项 P2（`N-01` 首次 206 保存可信 ETag/validator、`N-02` 进入 `.ended` 清除暂停标志并守卫终态 `resume()`），宿主机独立验证通过：严格并发 `LXAudioTests.Online` **31/31 通过**（0 警告、0 跳过，含真实 `http_fixture_server.mjs` TCP 回环 `0.970 s`）；Release `LXAudio` 构建成功（`4.85 s`）；此前全量回归 `LXAudioTests` **58/58 通过**（含 `B01` 41 项）；严格核对 `expected-events.json`（冷播 `1/1`、缓存命中 `0/1`、首源失败换源 `2/1`、410 终止 `1/1`、快速切歌 A→B→C 代次隔离）。**未测/边界**：当前在线解码限于标准 PCM16 WAV / 5 MiB 上限；宿主机合盖（`AppleClamshellState=Yes`）无物理音频 IO 周期，物理出声与 `AVPlayer` 真机播放待开盖/接耳机复测。用受控 HTTP 服务验证首字节、缓冲、Range 拖动、重定向、代理、超时、断流恢复和过期地址。区分脚本取址请求和媒体数据请求。对照冷播、缓存命中和首源失败的请求数及播放目标。
- [x] **B03 输出设备**（B01）。提交 `299438ee`。交付 `AudioDeviceManager.swift`、`CoreAudioBackend.swift`、`OutputDeviceTests.swift` 与 [output-devices.md](../native-macos/Tests/Compatibility/Audio/output-devices.md)，并更新 `LocalPCMPlayer.swift` 与 `AssetPlayback.swift`。经独立只读 Codex 审查、一轮修复及复审（关闭 `P1-1`..`P1-3`、`P2-1`..`P2-3`），并由主代理收口 `P1-4`（首次绑定期间收到无关默认/列表通知时保留共享 `preparation` 且不阻塞通知处理器）与回归用例，宿主机独立验证通过：严格并发 `LXAudioTests.OutputDevice` **25/25 通过**（0 警告，含本机只读 Core Audio 枚举 `id=71 builtIn 2ch 48000 Hz default=true`）、`LXAudioTests.Online` **31/31 通过**（0 警告，TCP 回环未设开关按预期跳过）、Release `LXAudio` 构建成功（`4.83 s`）。**保留说明**：宿主机合盖（`AppleClamshellState=Yes`）且无外置 USB/蓝牙/回环音频设备，物理出声、USB/蓝牙切换、拔插重连与睡眠唤醒真实硬件路径待复测；macOS 14–26 的节点起播已接入 [Objective-C 异常保护](../native-macos/Packages/LXAudio/Guard/LXAudioGuard.m)，旧系统实机仍待测。用 Core Audio 设备标识验证系统默认输出、应用指定输出、耳机、蓝牙、可用的 USB 声卡以及 `player.isMaxOutputChannelCount`（最大输出声道数）。验证 `AVAudioEngine` 切换设备（`kAudioOutputUnitProperty_CurrentDevice`）与 `AVAudioEngineConfigurationChange` 恢复。绑定失败保留选择并阻止误播，切换中旧响应不夺回设备。旧版配置若为 `'default'` 则沿用系统默认；若为**用户明确指定的非默认输出设备**，因 Chromium `mediaDeviceId` 哈希值与 macOS Core Audio `DeviceUID` 不互通，迁移时**保留原选择记录并暂停/阻止自动起播，提示用户重新选择目标输出设备**，禁止静默回退默认扬声器导致意外外放。拔出暂停、重连和睡眠唤醒分别实测。缺设备的场景保留为未测。
- [x] **B04 连续播放与预载**（B02、B03）。提交 `20cc55f9`。交付 `PlaybackHandoff.swift`、`PreloadHandoffCoordinator.swift`、四份测试文件及 [preload-handoff.md](../native-macos/Tests/Compatibility/Audio/preload-handoff.md)。经两轮独立只读 Codex 审查（首轮 `CHANGES_REQUIRED` 查出 3 项 P1 / 3 项 P2；修复后复审 `PASS_WITH_NOTES`，6 项全部关闭，仅留 2 项非阻断 P3：自定义时钟副作用重入与 `Signal` 多等待者直接单测），宿主机独立验证通过：严格并发 `LXPlaybackTests` **30/30 项通过**（展开 **92/92 用例**，0 警告，含同步 `validateBeforeStart` 最终有效期复核、选曲代次防重入、`updateQueue` 播放尝试归属、回拖一致性与合作取消退出），Release `LXPlayback` 构建成功（`6.66 s`）。**保留说明**：与旧版两处已知收紧（自然结束仅接管 `ready` 不接管在途取址、未起播交接响应队列换版）及无自动刷新重试已在文档披露；`B03` 的 `prepareForPlayback`/`start(generation:)` 暂为 `LXAudio` 内部可见，真实音频驱动对接与物理无缝播放留待 `C03`/`B07`。以现有 10 秒预载窗口为对照，分别测试取址中、缓冲中、已就绪、失败和过期。手动切歌能接管有效任务，自然结束只接管合格资源。快速 A→B→C、回拖、插播、切源和切设备后旧任务不得抢播。绑定完成再校验有效期。
- [x] **B05 原生音效**（B01、B03）。提交 `bd47a237`。交付 `ImpulseResponse.swift`、`PartitionedConvolver.swift`、`SoundEffectDSP.swift`、`SoundEffectGraph.swift`、`SoundEffects.swift`、三份测试文件及 [sound-effects.md](../native-macos/Tests/Compatibility/Audio/sound-effects.md)。经两轮独立只读 Codex 审查与修复（关闭 P1-1..P1-3、P2-1..P2-6，并由主代理终修：已选混响预设且 `dry=1` 时 `wet` 归零保留联动压缩器，消除约 `19.09 dB` 稳态跳变；仅未选预设且其他音效全关时保持逐样本直通），宿主机脱离沙盒独立验证通过：严格并发 `LXAudioTests` **120/120 通过**（0 警告，`2.429 s`，含 9/9 EQ 预设共 90 点最大误差 `3.57e-7 dB`、7 组双声道 `TimePitch` 含 `preservesPitch = false` `660/495 Hz` 与 `989.19/741.66 Hz`、13/13 真实 WAV IR 脉冲 SNR `134.58–135.71 dB` 且明确排除 `medium-room1.wav`、动态环绕完整旋转与复位、全路径非有限 PCM 拒绝、换路混响排空与稳态连续性），Release `LXAudio` 构建成功（`5.32 s`）。**保留说明**：物理出声、真机 CPU/延迟压测、macOS 14.0 实机及与旧版 `phase-vocoder` 同信号对照留待 `B06`/`B07`；真实跨线程无锁图移交与回收留待 `B06`/`C03` 联调；极端有限浮点（如 `Float.greatestFiniteMagnitude`）内部溢出边界仅记录为 P2 非阻断说明。逐项验证十段均衡器（`Q = 1.4`、9 组内置预设及自定义预设）、变速保调、独立变调（`AVAudioUnitTimePitch` 对照旧版 `phase-vocoder`）、卷积混响、空间定位、增益和频谱。macOS `AVAudioUnitReverb` 仅支持内置算法混响，不支持加载旧版 13 个自定义 `.wav` 脉冲响应文件（[filters](../src/renderer/assets/medias/filters/)），卷积混响须验证 Accelerate/`vDSP` 分段卷积或自定义 `AUAudioUnit`（含干湿增益与动态压缩）。用相同测试信号比较频率、时长、声道和峰值，覆盖开关组合、输出切换、静音和音量恢复。关闭音效后停止不必要的处理。
- [x] **B06 在线音效组合**（B02、B05）。提交 `775663d4`。交付 `OnlineEffectPipeline.swift`、`OnlineEffectTests.swift`、`OnlineEffectMeasurements.swift` 及 [online-effects.md](../native-macos/Tests/Compatibility/Audio/online-effects.md)，并更新 `MediaDownloader`/`OnlineStreamPlayer`/`OnlineWAV`/`SoundEffectGraph`。经两轮独立只读 Codex 审查与修复（关闭 `P0-1` 非整数采样率/换路浮点负偏移越界 `-4`、`P1-1` 满缓冲超时唤醒、`P1-3` 44 字节首部拒绝 8 声道/越界采样率、`P1-4` TimePitch 离线引擎与预读容量前移预检、`P2-1`/`P2-4` 短流残余与双声道测试），宿主机脱离沙盒实测定位 `timePitchSeek` 前 `2048` 帧严格为零（无旧排程泄漏）、`frame=3377` 起出现约 `2.1e-5`（`-93.6 dBFS`）的 `AVAudioUnitTimePitch` overlap=8 前瞻预振铃。宿主机默认并发验证通过：`LXAudioTests` **138/138 通过**（0 警告，`13.751 s`，含 `onlineTimePitch` `AudioComponentCount=137`、`cpuRTF=0.062`、`process RTF=0.057`、`p50=0.358 ms / p95=1.279 ms`、双声道 `659.25 / 494.46 Hz`、`GET=1 extra=0 underrun=0`），Release `LXAudio` 构建成功（`5.57 s`）。**保留说明**：在线音效入口仍限标准 PCM16 WAV（5 MiB 上限）。`358f41b8` 在 macOS 27 用系统分包解码接 B05，9 组 MP3、FLAC、前置 moov 的 M4A 及 OGG/OGA 样本都在下载完成前产生有效输出。压缩流定位、断流恢复、硬件出声和真实外网长时待测。对具有效果处理的媒体验证下载、解码、缓冲、定位和取消，记录 CPU、峰值内存、额外请求、欠载和输出延迟。给出各格式的默认播放路径、音效路径及缺口。若需额外解码器先走取舍评估。
- [x] **B07 输出质量**（B04、B06）。**按一层必过门禁验收通过（二层 `env-deferred` 留档）。** `7a2326d8` 补修 Electron 静默采集，`4f06d667` 为已校验的本地 PCM16 WAV 预热空引擎并等待末块播放回调。原始离线事件、Node 代理事件、静默 playing 的边界不同，撤销早期优劣排名。同默认设备各 20 次手动预载接管到新曲媒体时钟 50 ms，最终构建 `30e49b13` 原生 P95 100.31 ms，Electron 155.50 ms。静默 PCM 采集初测有 2 次时钟跳变，独立补测和最终完整命令均通过。详见[输出质量对照](../native-macos/Tests/Compatibility/Audio/output-quality.md)。设备实际输出间隙仍未测。对比旧版和原生版的测试信号，记录切歌间隙、突变、削波、重叠和播放中断。为避免被 Electron 长时内存/功耗基线阻塞，**由本项在同一设备与同一音频输出链路下，使用相同合成测试信号现场采集隔离构建的旧版 v0.0.13（`262f1c35`）输出作为直接基线对照**。应用事件、媒体时钟、数字回环及物理输出分列。对同样本要求无新增异常，间隙 P95 不劣于基线。缺物理回环或设备时禁止宣称实际无缝。**分层验收口径**：一层必过门禁以同设备媒体时钟 P95 不劣于基线 + 离线 PCM 渲染波形无新增异常为准；数字回环（如安装 BlackHole 2ch）与物理输出录音归入二层可选补测。

验证入口包括[设备和音效](../tests/media-device-sound-effect.test.cjs)、[双实例交接](../tests/dual-instance-handoff.test.cjs)、[缓冲恢复](../tests/player-buffering-recovery.test.cjs)和[取址竞态](../tests/player-music-requests.test.cjs)。

### C 组　集成及资源测量

- [x] **C01 最小窗口**（P0-06）。提交 `29cc4d63`。交付 `LXInterface/Sources/MainWindow.swift`、`App/` 接入与 `--startup-probe`、`Scripts/startup.mjs`。宿主机 M5 16 GiB（macOS 27.0）实测通过：`LXInterfaceTests` 2/2 严格并发通过；Release `arm64` 构建成功且主程序未直接链接 `JavaScriptCore`/`AVFoundation`/`AVFAudio`；`verify_scripts.sh` 通过（19/19 场景、89 行 JSONL）；`emptyStartup` `hidden6` 整组 `footprint` 为 **`18,367,448` bytes（17.52 MiB）**、CPU `0.097%`（单核）、6 秒唤醒 `17` 次，进程清单仅含主进程（0 个 XPC/音频子进程）；`coldLaunch` 20 轮 **P50=`89.22 ms` / P95=`95.78 ms` / max=`95.87 ms`**（20/20 有效）；`firstInstall` `89.58 ms`。注：因合盖/命令行拉起不保证前台激活，`isInteractive` 判定不含 `isKeyWindow`/`isActive`。实现空窗口、隐藏、重开和退出，记录进程启动至首次可操作、空闲内存和线程唤醒。验证未用音源、未播放时无需常驻脚本及音频处理链。
- [x] **C02 原生大列表**（C01、P0-05）。提交 `63b40ece`。交付 `LXInterface` 只读样本适配器 `prototypeFixtureAdapter`（显式与 D02 正式 SQLite 耗时区分）、`NSTableView` 分页与行/单元格复用、预小写化 UTF-8 连续缓冲 + Darwin `memmem` 精确扫描索引、`--list-probe` 探针与 `Scripts/bench.mjs`（`open50k`/`pasteCold`/`search20`）。宿主机 M5 16 GiB 独立验证通过：`LXInterfaceTests` 12/12 严格并发通过（0 警告，含 `P0-03` 五万首逐词对照原字符串搜索结果全一致）；Release `arm64` 构建成功且主程序未直接链接 `JavaScriptCore`/`AVFoundation`/`AVFAudio`；`verify_scripts.sh` 通过（23+89 行 JSONL、生命周期与 19/19 场景）；安静窗口 20 轮实测（原始数据留存 `perf-raw/C02/`，共 460 行 JSONL 全部通过契约校验，0 失败 0 取消）：`open50k`（含 14 MiB 全量 JSON 解码，内存分页本身约 `0.02 ms`）`firstRow` 20/20 有效 **P50=`254.17 ms` / P95=`267.65 ms` / max=`273.58 ms`**、`firstFrame` 20/20 `unmeasured`（合盖/窗口不可见无有效显示刷新回调）；`pasteCold`（含首次冷建索引）20/20 有效 **P50=`141.38 ms` / P95=`145.19 ms` / max=`145.99 ms`**；`search20`（优化前 `63.9–98.8 ms` → 优化后预热搜索）400/400 有效 **P50=`6.55 ms` / P95=`9.40 ms` / max=`12.41 ms`**（优于 `≤ 25 ms` 目标）；`scroll120`/`scroll60` 在无有效显示刷新回调时诚实保留 `unmeasured`。新分页适配器在打开时只读取清单和首批行，准备耗时单列。[新进程 20 轮复测](../native-macos/Tests/Performance/P0-04-electron-baseline.md#c02-分页样本复测) 首行 P50 18.84 ms、首次刷新 51.05 ms、冷粘贴 30.17 ms、连续换词 400 次 P50 13.21 ms。行复用调整后同入口重测，首行中位数 21.20 ms，超过建议目标 1.20 ms，首次刷新 39.60 ms，热搜索 6.70 ms。用只读样本适配器驱动 NSTableView，分页载入摘要并复用行。五万首时测首屏、跨页滚动、选择和搜索，核对首尾、连续换单、取消旧请求与选择保持。区分原型适配器耗时和 D02 正式数据库耗时。
  - 上述数据来自只读原型。`776dc223` 将 `--list-probe` 和对应的列表基准接入 SQLite。当前切单、首行和滚动读数见 [D02 窗口复测](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#sqlite-窗口复测)。C03 播放器仍使用原型分片。
- [x] **C03 集成最小播放器**（A06、B04、C02）。提交 `c74e04c5`。交付 `PlayerSession`/`PlayerAudio`/`PlayerSource`/`PlayerFiles`、`PlayerPanel`/`PlayerOptions`/`PlayerProbe`、`package_player.sh`/`player_fixtures.mjs`/`verify_player.mjs` 与 [minimal-player.md](../native-macos/Tests/Integration/minimal-player.md)。经两轮独立只读 Codex 审查与修复（关闭 `P1-1` 业务校验原样抛出与异步起播后复核、`P1-2` 重签 `LXSourceHost.xpc` 仅含 `com.apple.security.app-sandbox = true`、`P1-3` 切源挂起解耦本地控制并先废弃旧在线预载、`P1-4` 双设备替身测试、`P1-5` 样本与脚本防符号链接穿透至 `lx-music-desktop`、`P2-1..P2-4` 与局部 `media.example.invalid` ATS 例外、无全局 `NSAllowsArbitraryLoads`），宿主机独立验证通过：`LXPlaybackTests` **39/39**、`LXInterfaceTests` **17/17**（0 警告）；`otool -L` 确认主程序无 `JavaScriptCore` 直接链接；`verify_player.mjs` 四种组合（`--headless`、`--xpc --headless`、`--stream --headless`、**`--xpc --stream --headless`**）全通过（真实沙盒 XPC 加载/取源/`SIGKILL` 强杀隔离后本地播放与重选正常、真实 TCP 回环 Range 分块正常、每目标恰好一次 `.started`、退出无残留 PID）；`verify_scripts.sh` **19/19 通过**。初测合盖，后续开盖补测已覆盖双设备切换、真实窗口操作和网络 PCM 直出。B06 音效和 A08 路线二在稳定性探针中单列。`2026-12-29` 已补齐 `AudioDeviceManager.start(generation:beforePlay:play:)` 与 `LocalPlayer.play(beforeStart:)` 同步起播前校验回调（`deviceManagerSyncBeforePlay` 回归通过），`d5cfcf75` 为旧系统增加 Objective-C 节点起播保护，解除 OGG/OGA 及网络 PCM 设备播放的版本限制，macOS 14–26 实机行为待测。在同一个 Release 应用中完成选源、搜索样本、点击起播、定位、手动及自然切歌、切设备、隐藏持续播放、暂停恢复和退出。验证仅目标歌曲产生一次起播事件，宿主异常时本地播放仍可用。
- [x] **C04 内存对照**（C03、P0-04）。[整组内存对照](../native-macos/Tests/Performance/C04-memory-comparison.md)保留 `ff694085` 单端历史数据。`c7674466` 独立采集后台内存，`a36e4da9` 验证窗口释放重开。使用 P0-04 的隔离 Electron 构建与原生 `358f41b8`，未搜索、同五万首快照、同脚本、同媒体、同默认输出、带窗口。隐藏 150 秒的 3 对全部有效，逐对降幅 63.89%、61.92%、48.17%，中位数达到 50% 目标。原生中位数 102.81 MiB，超过 100 MiB 绝对目标，留待 Z02。`30e49b13` 的 7 个单端场景均正常退出。空窗隐藏 21.84 MiB，分页首开及换词稳定值分别为 80.17 和 75.97 MiB。销毁后重开 20 次，P50 / P95 / 最大为 15.70 / 23.62 / 89.30 ms，保留会话与面板时整组增量中位数为 +0.008 MiB。此项仅验收原型内存。完整音效、频谱及后续平台负载另测，能耗由 C05 判断。逐场景汇总应用与所有辅助进程的物理内存，记录峰值、稳定值和隐藏后 5、60、150 秒数据。分离窗口、音源、音频、缓存和图形缓冲的影响，比较释放后重开的代价。
- [x] **C05 功耗对照**（C03、P0-04）。**按一层必过门禁验收通过（二层 `powermetrics` 留档 `env-deferred`）。** 提交 `cafd1946`（合入 `9cfc8bfb`）、`dd215b9b`（合入 `8e3133ed`，修复 Apple M5 `GPU Power` 解析与 `--native-soak`）及 `45ce589e`（`SourceHost` XPC 事务保活、`slicePower()` 全时间线精确整秒段连续性校验、`electronProbe()` 白名单标签与切歌过渡态等待，独立复审 `PASS`）。已核验实测：`pausedHidden 1×15m` 正式窗（`900.06s`）原生整组平均 CPU **`0.00148%`**（较 Electron `0.2266%` 降 `99.3%`，**达标 `< 0.5%`**）、唤醒 `175`（vs `1,630`）、`footprint` `157.83 MiB`（vs `219.63 MiB`）；`verify-handoff-235s`（`45ce589e`，`BuiltInSpeakerDevice` 音量 `50%` 非静音，双端全 `ok`）原生 `87.91 MiB` / `0.857%` / `859` 唤醒 vs Electron `328.96 MiB` / `1.971%` / `1,612` 唤醒；`formal-bg-3x15m-v2` 中 **`r1 native load`（`900.07s` 完整硬件长测）`status: "ok"`**（`15/15` 检查点、`5` 首、`5` 次自然接管、单个 XPC PID `71881` 全程保活、`footprint 98.44 MiB` vs 同轮 Electron `steady 300.23 MiB` 降 **`-67.2%`**、CPU `0.844%`、唤醒 `1,789`、`NO_LEFTOVER`）。**保持待测原因（两轮补证上限已到）**：两轮共 5/5 个 900s M5 `powermetrics` 空载窗均通过 `alignment: "timestamp"` 对齐（首轮 `1.024 W` / `2.775 W`，次轮 `3.181 W` / `6.699 W` / `1.918 W`，单轮波动高达 `4.78 W` / `286.8 J/min`），且次轮 `powermetrics`（PID `48455`）于 `22:50:38 PST` 停止、Electron `r1 load` 在 `659.4s` 触发 `AssertionError hidden`、外部启动 `/Applications/WorkBuddy AI.app`（PID `76509`）触发空载冲突护栏；**“后台播放每分钟增量能耗下降 ≥ 30%”的真实瓦特/焦耳正式配对仍诚实保留 `blocked / unmeasured`**。`2026-12-29` 已修复采集器 `backgroundSource` `hidden150`、有窗口 + 单平台 `kw` `180/120 ms` 对等延迟负载、`OnlineAudioDevicePlayer` 直接消费网络流到硬件设备及 `pair()` 请求数和完成曲数检查。连续对照两端共用按歌曲 ID 取址的脚本，以同一份完整五万首清单的 `kw` 顺序播放，校验曲库和脚本摘要、实际起播顺序，以窗口首尾计数差判定有效负载，另报 `hidden150` 和 `steady` 的有效配对及降幅（`--headless-native` 或 `--sdk-route2` 退回 `reference`；`--effects` 与 `--output-uid` 互斥），并通过 `--check` 及 5s `BuiltInSpeakerDevice` 冒烟。两轮原始功率文本已重放，仍为零有效对。停止同条件重试，`--memory-only` 不提供能耗证据。**`2026-12-29` 等价双端代理指标复核通过**（构建 `30e49b13`，`/private/tmp/c05-proxy-2pairs.YXIYvDKE`，`BuiltInSpeakerDevice` 音量 `50%` 非静音，2 对交替 `--pairs 2 --warmup-sec 10 --duration-sec 60`，`EXIT=0`、44 行配对契约校验通过、`NO_LEFTOVER`，两端同一 `scriptHash`、`trackIDs: ['kw_0']`、`sourceRequests/mediaRequests/completedTracks=1/1/0`、原生 `declaredSources: ['kw']` 且 `directNetworkAudio: true`）：Round 1（E→N）CPU `2.300% → 0.872%`（**−62.1%**）、唤醒 `644 → 437`（**−32.1%**）、`steady` 内存 `330.76 → 105.30 MiB`（**−68.2%**）；Round 2（N→E）CPU `2.206% → 0.902%`（**−59.1%**）、唤醒 `594 → 364`（**−38.7%**）、`steady` 内存 `332.87 → 120.49 MiB`（**−63.8%**）。`nettop` 与进程级 GPU 归属仍为 `unmeasured`，详见 [C05 功耗对照](../native-macos/Tests/Performance/C05-energy-comparison.md)。对齐输出设备、音量、播放时长及缓存状态。分别测暂停、后台连续播放和前台操作，记录单位时间能耗、CPU、唤醒、网络字节和 GPU 活动。缺少可靠的功耗数据时，单列代理指标并保留待测状态。**分层验收口径**：一层必过门禁为后台暂停 CPU < 0.5% + 同负载双端代理指标（CPU、线程唤醒、GPU 活动、内存 `footprint`）显著优于基线；3×15 分钟 `powermetrics` 真实瓦特/焦耳降幅 ≥ 30% 归入二层，仅在通过 60 秒空载方差体检的独占安静窗口补测。
- [x] **C06 稳定性与路线评审**（A07、A08、B07、C04、C05）。**按一层必过门禁验收通过，路线评审结论：通过，建议进入第三阶段（可并行启动 `D01` 与 `F01`）。**[稳定性与路线评审](../native-macos/Tests/Integration/C06-stability-and-route-review.md)保留 `a3a8d609` 的历史记录，旧 8 小时离线与 30 分钟无窗口测试仅作诊断。`85f51aa1` 保留每个进程的内存读数。`a6ee8e31` 修复全表重载造成的 AppKit 观察对象累积。修复后一次交互在第 6 分钟因 8 个节拍迟到退出。`30e49b13` 补充分场景延迟诊断并统一唤醒容差，保留原判据。完整带窗口复测 1800.51 秒、30 个有效点、372 轮、7812 次搜索、744 次起播，无停滞、欠载、重复起播或残留。整组斜率由 +34.61 降至 −2.06 MiB/h，峰值由 111.66 增至 127.85 MiB。旧无窗口增量无法从历史汇总确定原因。内置扬声器直出 30 秒及 7 分钟（`420.12 s`、`BuiltInSpeakerDevice`、`3,367,424` 帧直连网络流、`2` 首完整播放与 `2` 次自然接管、`3/3` HTTP 206、路线二 `15/0`、XPC PID `5320` 全程保活、整组 `footprint` 首/中/末/峰 `77.38 / 80.02 / 76.99 / 85.56 MiB`、零停滞/零欠载/零重复起播/零残留，归档 `/private/tmp/c06-hw-soak-7m.DBGGULRo`）均通过，8 小时硬件连播未测。**结合 C04/C05/C06 全部一层必过证据，路线评审通过，可进入 D01（建议与 F01 并行启动）；全部二层 `env-deferred` 项均已诚实留档。** **分层验收口径**：一层必过门禁为至少 30 分钟的搜索、切歌、切换歌单、隐藏与恢复带窗口高频交互循环 + 5–10 分钟真机硬件直出播放（无崩溃、欠载、重复起播或持续内存泄漏）；8 小时硬件连播降格为二层可选人工夜间验收项（可接耳机或虚拟设备），不阻塞路线评审。核对播放次数、内存趋势、未释放任务及异常退出。将最终候选的音效、脚本兼容进程及 A08 选定的平台 SDK 兼容进程（如有）接入原型，复测受影响的 C04、C05 场景。给出继续、针对缺口复验或暂停全面迁移的结论。

### 性能对照与验收目标

下表为建议目标。历史参考来自[运行时专项](runtime-optimization.md)和[歌单、播放与同步复测](playlist-playback-sync-plan.md)，使用过不同阶段的生产构建，正式对照统一采用 P0-04 重测值。

| 指标 | 历史参考 | 原生目标或判定方法 |
|---|---|---|
| 空库、未播放、隐藏约 6 秒 | 整组约 185 MiB | 整组 ≤ 60 MiB |
| 五万首长文本、未搜索、持续播放、隐藏 150 秒 | 整组约 260 MiB | 整组 ≤ 100 MiB |
| 五万首前台浏览与搜索 | 待统一复测 | 稳定占用 ≤ 150 MiB，另列峰值 |
| 冷启动至可操作 | 待统一复测 | 中位数 ≤ 500 ms，区分新进程和首次安装 |
| 五万首歌单首次打开 | 22.5 ms | 点击至首行就绪中位数 ≤ 20 ms，另列首帧呈现 |
| 五万首长文本连续换词 | 约 34 ms | 输入至首行就绪中位数 ≤ 25 ms，立即粘贴和预热后分开 |
| 后台播放能耗 | 待测 | 一层门禁：同负载下 CPU、线程唤醒、GPU 活动与内存代理指标显著优于 Electron；二层可选补测：安静独占环境下每分钟增量能耗下降 ≥ 30% |
| 后台暂停 CPU | 待测 | 整组平均低于单核的 0.5% |
| 列表滚动 | 待测 | 一层门禁：当前设备最高可用刷新率（本机 60/75 Hz）下，固定滚动脚本中错过目标呈现时限的帧占比 < 1%；120 Hz 为具备 ProMotion 设备时的二层补测 |
| 连续播放与数据 | 待测 | 一层门禁：30 分钟带窗口高频交互 + 5–10 分钟真机硬件直出无崩溃、异常停播、错误外放或持续内存泄漏，且已覆盖数据往返一致；8 小时连续播放为二层可选人工夜间验证 |

**对照方法**

1. 同一台 Mac、同一系统、Release 构建，无调试器。统一电源状态、屏幕亮度和刷新率、温度、网络条件、输出设备、音量和媒体。避免同时运行构建或压力测试。音频测量使用合成信号或获准的本地素材。
2. 固定场景包括空库启动、五万首首开、连续换词 20 次、本地播放、受控在线播放、音源宿主常驻播放、桌面歌词、音效及频谱、暂停隐藏 150 秒、连续操作循环。原型未实现的完整功能标为未测，G04、Z02 接入后补测，不能用关闭功能的版本替代等价负载。
3. 时延每项至少 20 个有效样本，报告 P50、P95、最大值、失败数和请求数。分别记录点击、选曲、取址、媒体就绪、起播和出声。网络延迟可重放，真实网络结果单列。未通过正确性核验的样本计入失败。
4. 复用[内存采样口径](../tests/runtime-memory.cjs)。枚举主程序、XPC、专用 GPU 和其他辅助进程，用 macOS `footprint` 按相同归属汇总，记录可归属的系统服务。避免重复累加共享页、压缩页或已包含的堆。不能拿两个进程的私有内存对比整组占用。
5. 运行 `powermetrics` 前须先过 60 秒空载方差前置体检。二层真实功耗对照须在独占安静环境下同机交替运行至少三对，每次预热后稳定测量至少 15 分钟，记录无应用时相同环境的空载值，按每轮扣除空载后的每分钟能耗比较并报告配对变化的中位数和范围。活跃桌面噪声过大、基线接近噪声或各轮方向相反时，直接记为二层 `env-deferred` 并改以一层代理指标作为常规验收依据。
6. 用 Instruments 和 `powermetrics` 分析 CPU、唤醒及功率，系统级采样需管理员权限。进程 Energy Impact 为相对指标，不能直接换算为瓦时或续航。没有可比功率或能量读数时，不能宣称已节能 30%。

### 第一轮决策

按以下顺序判定。主对照场景是五万首长文本歌单、未搜索、后台持续播放。内存取隐藏 150 秒的整组占用，能耗与代理指标按上述分层方法测量。音源服务使用同一脚本和相同请求负载，不能只在原生版关闭该服务。

1. **暂停全面迁移并讨论**。若已确认核心功能必须依赖完整 Chromium，主要音源或输出设备无法兼容，或针对性复验后仍没有实质资源收益，保留旧版与实验结果，比较替代方案。
2. **先补证据或局部修正**。常用脚本、主要格式、设备安全、音效可行性、稳定性或**一层必过门禁**证据不足，或整组内存降幅低于 50% 时，记录影响与复验任务。修正后再判定。**停止条件：针对性优化与补证最多进行两轮；两轮后若仍有指标未达预设门槛（例如内存降幅 45%），不再循环调优，直接基于实测收益、缺口原因和剩余改造成本重新讨论是否继续迁移、调整目标或暂停路线。**
3. **建议全面迁移**。前两项均不适用且**一层必过门禁**全部通过（核心行为达标、整组内存降幅 ≥ 50%、暂停 CPU < 0.5% 且同负载代理指标显著优于基线、30 分钟带窗口交互 + 5–10 分钟真机硬件直出通过）时，即可进入 D 组。二层 `env-deferred` 缺口如实记录并带入后续可选补测，不再作为启动 `D01` 的硬阻断。第一轮以相对降幅判断路线，表中的绝对性能目标用于后续调优。例如内存由 260 降至 120 MiB 达到相对目标，仍需在 Z02 复核与 100 MiB 目标的差距。差距和未测项均须记录，不能据此自行删减功能。

## 三、曲库与持久化

D01 及以下正式迁移任务以 C06 的路线评审通过为前提。保留 [SQLite v7 结构](../src/main/worker/dbService/tables.ts)、[曲库优化结果](library-optimization-plan.md)和[歌单同步契约](playlist-playback-sync-plan.md)。开发期间只用临时副本，正式试用也要先通过 D05。

- [x] **D01 备份及兼容读取**（C06）。提交 `d026a627`、验收缺陷修复 `940d8dfa`、`19601005`。交付 `LXLibrary`（`LegacyPathGuard`/`SQLiteDatabase`/`SQLiteSnapshotService`/`SQLiteV7Schema`/`LibraryModels`/`LibrarySnapshotReader`）、5 份测试及 [D01-backup-and-read.md](../native-macos/Tests/Compatibility/Library/D01-backup-and-read.md)。默认强制隔离复制主库与已有 `-wal`/`-shm` 后再做 SQLite Online Backup 或参数绑定 `VACUUM INTO`，源目录零连接、不执行 `PRAGMA optimize`；覆盖 `~/Library/Application Support/lx-music-desktop` 全路径（含符号链接与主库/侧车多硬链接拒绝，并在 `open` 后 `fstat` 复核防 TOCTOU）、原子替换及写前后容量与目录 `fsync`。`940d8dfa` 已补齐 `onlineBackup` 收尾 `PRAGMA journal_mode = DELETE`（产物头规范为 `(1,1)`）；`19601005` 新增 `.offlineVacuum` 模式并在无侧车隔离副本上按 `.offline`/`.offlineVacuum`（`?immutable=1`）兼容独立 WAL 文件头 `(2,2)` 数据库的两种策略备份，产物头均为 `(1,1)` 且可再备份并由 `D02` 打开读写冷重开。核对 12 张核心表与 7 个索引 DDL（归一化 SHA-256 与 `tables.ts` 完全一致）、保留 `isComplate` 原拼写、严格 Base64/UTF-8 解码的 `lyric` 表（`raw`/`edited` 按 `rowid ASC` 末条覆盖）及 D04 待核对下载摘要。宿主机连续两轮严格并发 `LXLibraryTests` **实际通过 61 项、跳过 0 项（0 警告，`3.432–3.472 s`，含 D01/D02 全部回归）**。注：物理磁盘写满采用注入模拟；真实旧版迁移与回退留待 `D05`。通过 SQLite Online Backup 或 `VACUUM INTO` 生成离线一致性快照再做只读校验与导入，避免直接打开旧版目录触发写锁或 `PRAGMA optimize` 改动原库，覆盖 WAL 中已提交但尚未写回主文件的数据。核对全部核心表完整性，包括歌单及来源快照、`my_list_music_info`/`order`、歌曲身份与排序、`dislike_list`（不喜欢规则）、`music_info_other_source`（已保存换源记录）、`music_url`/`music_url_cache`、下载记录、`lyric` 表（**含原始歌词与已编辑歌词**，见 [music.ts](../src/main/modules/winMain/rendererEvent/music.ts)）及最近播放。损坏、未知版本、空间不足和备份中断时保持原数据不变。
  - 本次用旧端 `tables.ts` 建立隔离 v7 样本，同时保留 WAL 中的已提交事务和未提交写入。`44a2e28a` Release 库的 Online Backup 与 `VACUUM INTO` 均只读出已提交的三张歌单，核对 19 个结构对象、独立的原始歌词与最后一条编辑歌词，产物文件头均为 `(1,1)`。主库、WAL、SHM 的 SHA-256 前后一致。
  - 本轮用旧端建表并向 12 张表分别写入样本，在 WAL 同时有已提交和未提交写入时复测两种备份。各自保留 19 个结构对象及可独立读取的原始、编辑歌词，源主库与两份侧车摘要未变。
  - `dbcb6e7a` 在进程主目录之外，按系统账户目录保护正式库及数据卷别名。下载任务的嵌套临时路径缺省、为 null 或空串时回读旧顶层路径。`5fcf3116` 保留文本键和歌词开头的 U+FEFF，JSON 列按原字节校验。仅用隔离文件和路径字符串核对，未访问用户库。
- [x] **D02 曲库读写和分页**（D01）。提交 `a708b392`、共享集成 `f9902e85`、验收缺陷修复 `940d8dfa` 及 `20852d04`（支持 `xm`/`bd` 历史行原生分页、打开前后文件身份与单硬链接复核）。交付 `LibraryDatabaseStore`（单文件 actor、WAL、无侧车 `offline` 预检、事务加锁前/后/提交前取消检查、`LegacyPathGuard` 只读校验保护）、`SparseOrderPlanner`（1024 步进稀疏排序与按需重建）、`PlaylistRepository`、`PlaylistPageQuery`、`LibraryRevisionTracker`、`SourceListRepository`（`LibrarySourceListRecord` 全量有序读取、原子 `createIncompleteSourcePlaylist` 和事务内版本核对）及 `SQLitePlaylistAdapter` / 生产级 `SQLiteSourceListStore`。`266453b7` 要求更新、保存来源快照和取消收藏都传入操作前的 `expectedVersion`。同名同曲删除重建后的合并、覆盖、快照写入、保留、移除五种旧请求全部被拒绝。`5625e7ee` 将取消检查保留在提交前，成功后发布版本。`f7c0083c` 补齐触发器执行后的目录、快照和有序成员回读。实际文件库中，触发器将时间从 `5` 改成 `777`，返回值、立即重读及后续更新冷重开均为 `777`。坏快照和缺失成员等七种异常均回滚。SQLite 提交回调中取消任务时，创建、合并和覆盖仍返回成功，冷重开一致。`20852d04` 记录的宿主机两轮全包严格并发 `swift test` **均通过（0 警告，框架总计 617 项、实际通过 580 项、跳过 37 项、0 失败）**：`LXSource` 132/0、`LXPlayback` 79/1、`LXNetwork` 102/1、`LXLibrary` 62/0、`LXInterface` 38/10、`LXDomain` 34/0、`LXAudio` 133/25；Debug 五万首两轮基准 `初次写入=673.306–826.702ms 重复添加=135.029–142.801ms 首屏100=10.329–11.932ms 游标续页100=10.249–11.879ms 定位43210=1.279–1.482ms 重开校验=63.709–71.057ms 冷读首屏100=17.304–18.551ms`（重复添加歌曲/排序/来源写入均为 `0`、版本保持 `true`）；`LXInterfaceTests` 中 `SQLitePlaylistAdapter` 的 C02 真实 SQLite 50k 长文本复测两轮 `write=699.438–762.075ms first100=20.196–25.393ms cursor100=19.098–22.185ms jump25k=19.026–19.785ms locate43210=1.157–1.351ms coldReopenFirst100=95.480–111.051ms`；Release `arm64` 构建成功并链接 `-lLXLibrary`、`-lsqlite3` 且零 `JavaScriptCore`/`JSContext`。这些是早期适配器单测读数。后续 `776dc223` 已将 `PlaylistViewModel` 和 `PlaylistProbe` 接入 SQLite 窗口。真实用户库、持续跨进程写入和物理断电仍未测。详见 [D02 说明](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md)。保留稀疏排序、首尾增量添加、按页读取、按 ID 定位、批量移动、删除、去重和来源歌单更新。验证并发读写、版本过期、事务回滚及重启后冷读。五万首重复添加零冗余排序写入，常规首屏不传整张歌单。用真实数据库替换 C02 适配器复测。
  - `01f440e6` 复核触发器改写后的远端基线、手动增删、排序、重置与完成状态。编辑和合并中清空手动加入集合都会回滚，文件库冷重开后仍能按用户意图保留重加的曲目。五万首同成员合并保留事务内回读，文件库 7 次中位数从 `2bc29955` 的 253.08 ms 降到 142.14 ms。`2797c28b` 在 `recordSourceEdit` 与 `updateSourceList` 落盘后补充 `verifiedSourceIDs` 回读，拦截触发器在不改 `state` 时删除曲目或排序行的脱节状态。测量边界见 [D02 验证说明](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md)。
  - `5e1fccc1` 对齐旧端的来源编号解释。没有同单、同平台、同原文同步记录时，数值绑定留下的 `42.0` 按 `42` 查重、更新，读取不改原文。两种备份都能合并旧单并阻止重复收藏。另建显式文本单 `42.0` 后，原生端和旧端都能区分两张单。旧端写入的 P0-03 五万首由 `SQLitePlaylistAdapter` 每页读 100 行，500 页逐个 ID 同序，定位第 43,210 行（从零计）和冷重开末页均正确。见 [双端对照](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#旧端来源编号与五万首逐页对照)。
  - `b506e468` 补齐跨歌单批量移动。双版本检查、首尾插入、来源删除、排序和两端快照在同一事务完成。目标已有曲目保留原发行。验证 503 首、六处故障回滚和双端冷读。`776dc223` 的真实 `NSTableView` 从隔离库读取首页 100 行，复用两页缓存。对照有效与过期游标、跳页、快速换单、筛选、选择和清理，详见[窗口与事务验证](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#跨歌单移动)。
  - `6260ccd9` 将[双端移动与逐页对照](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#跨歌单移动)固化为 `native-macos/Scripts/test.sh D02`。`dd307894`、`65192225`、`5fcf3116`、`18a98c25` 让精确筛选跳过损坏的元数据并提示数量，保留原位置与 UTF-8 字节，并降低首次扫描成本。普通分页仍报告损坏页。
- [ ] **D03 搜索与索引**（D02）。移植分块索引、精确与模糊匹配、输入法合成、粘贴、预热和后台回收。对照旧版逐项比较 ID、位置和同分顺序。覆盖 Unicode、长文本、高命中、改名、换封面及置顶，修改后的结果与全量重建一致。
- [ ] **D04 设置、缓存、备份与导出**（D01、D02）。保留当前活跃的 7 个 JSON store（`config_v2`、`data`、`heart_queue`、`hot_key`、`user_api`、`theme`、`sound_effect`，见 [constants.ts](../src/common/constants.ts)）的配置、主题、脚本、快捷键、音效预设和播放状态，以及 SQLite `lyric` 表中的歌词编辑。旧版 `lyrics`/`lyrics_edited` JSON 与 `sync.json` 仅属历史迁移兼容源（见 [migrate.ts](../src/main/utils/migrate.ts)、[sync/migrate.ts](../src/main/modules/sync/migrate.ts)）。同时核对两类非 SQLite/JSON 活跃状态：**（1）Electron `persist:win-main` 分区 `localStorage` 中的下载完成兜底凭据**（位于 `Partitions/win-main/Local Storage/`，见 [winMain/main.ts](../src/main/modules/winMain/main.ts)；凭据键 `lx.download.completed.*`，见 [completion.ts](../src/renderer/store/download/completion.ts)）。迁移时不直接解析 Chromium LevelDB 底层文件，按 [download/action.ts](../src/renderer/store/download/action.ts) 实际恢复机制执行三步门禁：先查 SQLite `download_list` 是否存在 `isComplate = 0` 且含 `tempPath` 的未完成任务（无则直接跳过）；若有，引导打开旧版 Electron 并**主动进入下载列表**（或在隔离会话中显式触发 `getDownloadList()`，普通启动不一定加载下载列表），等待异步 `saveCompletion()` 落盘并正常退出旧版后，**在迁移前重读 SQLite `download_list` 确认对应任务已变为 `isComplate = 1` 且清除 `tempPath`**（不能以 `initDownloadList()` 返回或界面显示已完成当作已写库）；无法运行旧版或重读 SQLite 仍无法确认的任务，一律标为状态未决并提示人工核对成品，严禁自动按未完成重下覆盖已有成品（滚动锚点、红心匹配缓存和提示标记属可重建缓存或提示状态）；**（2）`LxDatas/sync/client/` 与 `LxDatas/sync/server/` 同步配对、共同快照及兼容记录**。保留 [`.lxmc` 备份格式](../src/common/utils/backup.ts)（含 `allData`/`allData_v2`、`playList`/`playList_v2`、`playListPart`/`playListPart_v2`、`setting`/`setting_v2` 和历史 `defautlList` 兼容）的导入、覆盖与合并、文本及 CSV 导出。迁移时对用户明确指定的非默认 `mediaDeviceId` 保留选择记录并阻止自动起播、提示重选（禁止静默回退默认扬声器）。用旧版备份导入并往返复核。坏文件、目标同名、拒写和取消不能丢失原文件。临时缓存可按契约重建，不能把未读数据当成空列表。
- [ ] **D05 迁移与回退演练**（D02、D03、D04）。先测旧版副本→原生版写入→旧版隔离副本重新打开。对比新增、删除、重排、换源、设置、下载任务（覆盖 `persist:win-main` 分区下 `lx.download.completed.*` 主动触发下载列表加载、延迟落盘后重读 SQLite 确认，以及无法运行旧版或重读仍无法确认时标为未决不重下两条路径）、歌词编辑和续播。**覆盖原同步配对状态（`sync/client`、`sync/server`）下的迁移、离线编辑、回退及重新连接。** 模拟迁移中断、磁盘满和切换后回退。无法无损返回的状态单列保存及恢复路径，未解决前禁止替换日用版。

**首次写入前就要落实保护。** 旧版默认目录为两层路径：
- `~/Library/Application Support/lx-music-desktop/LxDatas/`：核心 SQLite（`lx.data.db`，含原始与已编辑歌词）、7 个活跃 JSON store，以及 `sync/client/` 与 `sync/server/` 同步配对与快照目录；
- `~/Library/Application Support/lx-music-desktop/`：`netease.session`（及 `.likes`、`.logout`）与 Electron `persist:win-main` 分区 `Partitions/win-main/Local Storage/`（含下载完成兜底凭据 `lx.download.completed.*`，见 [winMain/main.ts](../src/main/modules/winMain/main.ts)）。

迁移、只读保护与回退必须覆盖这两层路径。原生版建议使用 `~/Library/Application Support/LXMusicNative/` 或独立应用容器。两版不能同时写同一个数据库、下载临时文件、会话文件或同步配对记录。导入时记录源版本与校验结果，验证成功后再启用新副本。回退前先保存原生版新增编辑并在副本验证回放，不能只恢复迁移前旧快照。凭据通过受支持的安全存储迁移或重新认证，禁止明文中转。

对照[数据库迁移测试](../tests/library-migration.test.cjs)、[排序测试](../tests/library-order.test.cjs)、[查询测试](../tests/library-queries.test.cjs)、[备份测试](../tests/backup.test.cjs)和[来源歌单测试](../tests/source-list-sync-db.test.cjs)。

## 四、播放业务

将 B 组验证通过的音频路径接入 `LXPlayback`。按[播放队列规范](play-queue.md)和[现有控制逻辑](../src/renderer/core/player/action.ts)验收。业务状态由播放会话持有，界面重建不应改变播放顺序。

- [x] **E01 播放状态机**（B07、D01）。提交 `693ac05c`、验收缺陷修复 `940d8dfa`、`19601005`。交付 `LXPlayback` 播放意图代次控制、取址/缓冲/播放/暂停/停止/结束/出错与有限重试状态机、`PlaybackCursor` seek 修订隔离及本地曲目元数据/歌词加载衔接。经独立只读审查与两轮复核修复：分离 `cursorSequence`/`cursor`/`pendingSeekCursor` 并在 `driver.seek` 失败时保留原游标（`940d8dfa`）；`19601005` 进一步收口提交后取消竞争（`onCancel` 仅取消子任务，驱动正常返回新游标后先原子同步游标与位置再抛出取消，并补齐提交前/提交后取消两组回归）。`bb6c4fb8` 记录的两轮严格并发结果为 `LXPlaybackTests` **实际通过 79 项、跳过 1 项**（0 警告，`0.090–0.135 s`），全包 `swift test` **框架总计 596 项、实际通过 559 项、跳过 37 项、0 失败、0 警告**。后续修复了暂停定位期间请求恢复却因定位失败或提交前取消而丢失的情况。未被再次暂停、停止或切歌撤销时，恢复从最后确认的位置起播，调用方仍收到定位错误。新增 5 组意图交错用例，当时 `LXPlaybackTests` 80 通过、1 项真机交接跳过，详见 [E01 验证记录](../native-macos/Tests/Compatibility/Playback/E01-playback-state-machine.md)。未测真实长播、设备断连/回环、真实播放器端到端联调（待 E02/E05）与 G05 设置界面联动。实现取址、缓冲、播放、暂停、停止、结束、出错和有限重试，并衔接本地曲目元数据与歌词读取。覆盖请求交错、暂停后迟到成功、断流恢复及停止后超时。只有当前播放意图可以改变媒体和界面。
  - `a03de1c5` 修正定位期间丢失曲尾。失败或提交前取消时只结算原游标曲尾，成功或提交后取消只结算新游标曲尾。新增三项测试共九组输入，覆盖重复通知、缓冲计时、暂停、停止和切歌。独立 Release 驱动替身在原游标进度为 119.9 秒时发出曲尾，定位失败或提交前取消均停在 120 秒，各记一次 `ended` 并停止一次。成功回拖到 30 秒后新游标可推进至 31 秒。
  - `9256489d`、`88c74582` 使起播和定位期间的进度、故障与缓冲按实际生效的游标结算。监听器重入不能改写先到终态，同一游标再次断流时旧超时无效。独立 Release 驱动替身通过 11 种同步、50 次异步和 40 次重入回放。`5289b3cc` 另修复慢流测试在断言前已恢复的竞态，分别验证两种恢复顺序，保留完整 PCM 比对。
  - `dcd31817`、`f22b98f2`、`e28c7c8d` 和 `49040647` 补齐取址、准备、起播限时，媒体 429 退避、恢复时长修正及歌词降级测时。驱动先同步撤销输出，再按顺序完成异步暂停和停止。起播显式传入已确认位置。C03 仍使用 `PlayerSession`，实际队列、音源取址和续播接入分别按 E02、E04、E05 验收。见[控制与超时验证](../native-macos/Tests/Compatibility/Playback/E01-playback-state-machine.md#验证记录)。
- [ ] **E02 普通队列**（E01、D02）。实现顺序、列表循环、单曲循环、随机、禁止自动切歌和不喜欢规则（`@`/`#` 语法）过滤。预览、预载、手动下一首和曲尾共用同一顺序。覆盖历史回退、随机跨轮、屏蔽及全屏蔽、删除当前曲后紧接首尾增补。普通大单按需查相邻候选。
- [ ] **E03 临时队列与插播**（E02）。支持稍后播放、下一首播放、重复插播、拖动、跳播、移除、清空和撤销确认。预览不改历史，队列编辑不改歌单及下载文件。验证清空后重启不恢复，普通重启不带回临时排序。
- [ ] **E04 取址、换源与缓存**（E01、A07）。保留内存与 SQLite 地址缓存、过期判断、脚本及发行隔离、音质降档、预载接管与 `music_info_other_source` 读写。覆盖跨启动命中、手动刷新、切源、清缓存、同 ID 不同专辑及晚到写入。验证命中时不重复取址，失败后按原规则回退。跨平台自动换源先用固定候选替身验收，真实跨平台匹配（`findMusic`）的端到端联调统一在同时依赖 F01 与 E04 的 F02 中验收（若执行本项时 F01 已完成也可提前接入）。
- [ ] **E05 最近播放、进度和恢复**（E02、E03、E04）。本机最近播放保留 300 首，按现有身份去重。每次真实起播只计一次，预载、暂停恢复、缓冲重试和仅恢复到暂停状态不计。验证筛选播放、移除和清空、定时停止、启动自动播放、正常及异常退出后的恢复。同时验收无头歌词时间轴引擎随起播、暂停、拖动、倍速、切歌和停止同步推进与重置（供播放详情、桌面歌词、状态栏歌词与 OpenAPI 共享）。

对照[播放回归](../tests/heart-mode/playback.test.cjs)、[曲库播放](../tests/library-playback.test.cjs)、[地址缓存](../tests/music-url-cache.test.cjs)、[最近播放](../tests/recent-plays.test.cjs)和[进度持久化](../tests/play-progress-persistence.test.cjs)。

## 五、在线服务与账号

当前五平台 SDK 代码总计约一万行（`kw` 1,775、`kg` 2,952、`tx` 2,222、`wy` 1,558、`mg` 1,693），仅依赖 HTTP、压缩（`zlib.inflate`）、加解密（AES/RSA/MD5/SHA）及可选 DNS 缓存，但长期维护成本可能来自上游接口变更与第三方响应兼容，且搜索体验由网络延迟主导。**不宜过早确定五平台全部用 Swift 重写**；须先通过代表平台实验决定迁移方式。平台 SDK 只访问其业务所需的受信接口，用户脚本不直接持有账号凭据。

- [x] **F01 五平台服务**（C06、A07、A08、P0-05）。提交 `353fb0ff`、整合 `fbfef891`、验收缺陷修复 `940d8dfa`。按 A08 路线二交付 `kw`/`kg`/`tx`/`wy`/`mg` 五平台适配器、隔离临时会话 HTTP 传输层、`PlatformJSBridge`、`findMusic`（支持本地五平台搜索）、黄金夹具与 [F01-five-platforms.md](../native-macos/Tests/Compatibility/PlatformSDK/F01-five-platforms.md)；整合阶段已将 `PlatformJS` 拆为独立静态库 `LXPlatformJS`（平台 SDK 中仅此库导入 `JavaScriptCore`）并接入 `LXSourceHost.xpc`（`HostCommand.platformBridge` 1 MiB 上限、`SourceHostSession: PlatformJSBridge`），与用户脚本上下文和账号凭据隔离。`940d8dfa` 已在宿主协议/引擎/会话中增加有界 `platformFailure(PlatformError)` 透传，修复经过 `SourceHostSession` 时 `missingField("N_MINFO")` 被吞为 `bridgeFailed` 的问题（`f01PlatformBridgeMissingField` 回归通过）。`07683d56` 将平台命令输入超限映射为 `PlatformError.responseTooLarge`。离线酷我搜索响应为 1,048,705 字节，直连引擎和 `SourceHostSession` 测试连接返回相同错误，随后的正常搜索均返回 1 首。桥接仍限 1 MiB。`940d8dfa` 当时的 `verify_f01_fixtures.mjs` 通过（QQ QRC 非标准 DES S-box `S2[23]=15`、`S4[53]=10` 逐字节匹配 248 B 解密块与 289 B XML，两处标准 S-box 反例均不符，240/241 B 截断流可恢复，网易 RSA 128 B 一致，匹配排序 9 级一致）；全包严格并发 Swift Testing **框架总计 588 项、实际通过 551 项、跳过 37 项、0 失败、0 警告**（`LXSource` 132/0、`LXNetwork` 90/1）；Release `arm64` 构建与 `verify_xpc.sh` 全通，`otool -L` 与 `nm -u` 确认主程序零 `JavaScriptCore`/`JSContext`、`LXSourceHost.xpc` 独立链接 `JavaScriptCore`。未测/留档：`kw`/`kg`/`wy` 保留的 `http://` 域名有被默认 ATS 阻断的风险（已列明域名待外网联调核实 HTTPS 或最小例外），真实外网 TLS、代理隧道、macOS 14/15 实机未测。按 A08 经 C06 评审确认的路线，完成酷我、酷狗、QQ 音乐、网易云、咪咕五个平台适配器的正式迁移，各自交付固定响应并分别验收。对照[平台入口](../src/renderer/utils/musicSdk/index.js)核对歌曲、专辑、歌词、封面、来源、跨平台匹配（`findMusic`）及平台实际支持的动作。取消、代理、限流、空响应和字段缺失可区分，不跨请求污染状态。**注意高危实现细节：** QQ 音乐 QRC 歌词解密（[qrcDecode.js](../src/renderer/utils/musicSdk/tx/qrcDecode.js)）使用非标准 DES S-box（`S2[23]=15`、`S4[53]=10`），若采用 Swift 重写，不可直接替换为标准 CommonCrypto 3DES，须用固定密文样本逐字节比对。
  - `44a2e28a` 在五平台单曲详情入口核对请求身份，拒绝 11 组冲突和两组无效酷我编号，兼容旧酷狗哈希与咪咕版权编号。用固定响应、真实沙盒 XPC 和 Release 静态库回放五平台搜索。酷我缺字段及超限后可继续请求，网易 `104` 收到 `999` 时拒收，QQ `S02` 收到 `S01` 时不加载错歌评论。五平台的限流、空响应、缺字段及受控会话代理配置和取消分别通过，详见 [F01 复验](../native-macos/Tests/Compatibility/PlatformSDK/F01-five-platforms.md#单曲身份与真实-xpc-复验)。
  - `0c603512`、`13a4752a` 核对专辑、单曲发行、酷狗专辑音轨和并存业务码。酷我编号按 JSON 原文比较，保留旧单引号输入。真实 XPC 固定响应对照包含同号成功、错号拒绝、别名冲突及同曲同哈希错音轨，见 [F01 专辑复验](../native-macos/Tests/Compatibility/PlatformSDK/F01-five-platforms.md#专辑及音轨身份复验)。
  - `686be592` 核对 QQ 空专辑 mid、歌词补查和网易显式空权限。`2858ab32`、`815e1866`、`f62824a7` 将脚本引擎从客户端依赖中移出，平台计算取消或超时不再终止共享宿主，错号回包也不能阻塞队列。见[平台桥接与链接检查](../native-macos/Tests/Compatibility/PlatformSDK/F01-five-platforms.md#宿主与链接边界)。五平台结论限于离线固定响应和本地传输。
- [ ] **F02 聚合搜索与发行选择**（F01、D03、E04）。保留历史、热搜、输入建议、草稿、歌曲与歌单搜索、动态首批、分组、仅浏览发行、手选平台与音质。四快一慢时早到结果可操作，补齐后不丢选择。**并承接 E04 与 F01 的真实跨平台 `findMusic` 自动换源端到端联调**，核对首源失败回退、自动换源范围、`music_info_other_source` 读写与发行隔离，以及刷新失败保留旧结果和重启筛选规则。
- [x] **F03 排行榜、在线歌单与评论**（F01、D02）。验收范围为服务、会话及 SQLite 事务的离线行为，详见 [F03 验证说明](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md)。五平台支持榜单、在线歌单分类与标签、分页详情、外部链接、评论热评与最新、楼层回复、图片属地和游标隔离。覆盖榜单、分类、标签、分页、详情、收藏、手动及自动更新、合并与覆盖、评论游标和部分加载失败。迟到响应不覆盖新页，检测到远端残缺、失败状态或明确的目标冲突时，拒绝更新并保留本地歌曲。旧接口未声明编号时，无法单独验证列表归属。
  - 初版 `61d7c8f6` 和共享集成 `f9902e85` 接入来源同步与 `SQLiteSourceListStore`。`940d8dfa`、`19601005`、`1983a62f`、`f4f98fd8` 补齐 500/501/50k 合并、双连接锁竞争、版本和取消守卫、五平台发行身份、无独立总数拒收及酷狗转接和全局响应的已知冲突用例。
  - `f4f98fd8` 在酷狗榜单、酷狗码、普通分享、zlist、全局歌单、落地页与批量解码路径核对页码、数量和身份。部分 HTTP 响应、失败业务码和歧义赋值不得写入收藏。新增 `KGSongListSyncTests`，逐例验证首次收藏、合并、覆盖和自动更新，关库重开后核对两首来源歌曲、本地新增曲、快照与更新时间。独立离线回放 111 组输入（含重复复核），86 组异常拒收，25 组有效对照保留预期行为，四种操作共 444 次符合预期。
  - `f4f98fd8` 当时两轮严格并发 `swift test` 均为 613 项，576 通过、37 跳过、0 失败、0 警告，含 `LXNetwork` 101/1、`LXInterface` 37/10（通过/跳过）。此前全量运行中 `transferRaces` 与 `isolatedShortDeadlines` 曾分别失败，定向复测均通过。当时新增的酷狗用例共用一个宿主队列。两套 Node 黄金夹具通过。
  - `20852d04` 增加酷狗 JSON 状态检查和旧 QQ 字段兜底。该版本两轮各 617 项，580 通过、37 跳过。酷狗 HTML 提取仍遗漏 `status`，其余四平台也可能把另一歌单的空响应当成目标歌单。
  - `0c539f1e` 核对酷狗普通页和落地页的 `status`，逐页验证其余四平台声明的歌单编号，同时核对榜单、专辑、转接与备用接口的对应编号。`SourceListRejectionTests` 从 `KGSongListSyncTests` 扩展而来，新增 8 组异常响应，分别跑首次收藏、合并、覆盖和自动更新。32 次操作均拒收，SQLite 冷重开后未建错单或改写既有歌曲、同步快照和更新时间。`OnlineListIdentityTests` 同时验证五平台合法空单。
  - `20852d04` 曾将 `isolatedShortDeadlines` 的排序负载改为阻塞，并将 B/C 截止从 45/65 ms 放宽至 200/250 ms。现恢复 45/65 ms，排序和阻塞两组均执行，详见[脚本运行环境矩阵](../native-macos/Tests/Compatibility/UserAPI/runtime-env-matrix.md)。`transferRaces` 在四种路径下各发 8 个请求，逐个核对双重取消和唯一回调。请求超时仍为 20 ms，等待整组完成上限为 2 秒，另观察 30 ms。
  - `ab93bcb8` 时，宿主机三轮严格并发 `swift test` 每轮 624 项，587 通过、37 跳过、0 失败、0 Swift 警告。最后一轮还加强了快照和错误类型断言。各模块通过/跳过为 `LXSource` 132/0、`LXPlayback` 80/1、`LXNetwork` 106/1、`LXLibrary` 62/0、`LXInterface` 40/10、`LXDomain` 34/0、`LXAudio` 133/25。两套 Node 黄金夹具、452 行矩阵校验、Release arm64 构建和 XPC 自检均通过。构建有 1 条目标选择和 2 条 AppIntents 元数据警告。主程序无 JavaScriptCore 链接或 JSContext 导入，只有临时重签的 XPC 副本验过沙盒权限。
  - `b2e023c1` 将音频测试的解码器初始化移到启动服务之前，注入初始化失败时无 Node 子进程。`aab2b58a` 修复 Release 构建的循环依赖，两次 arm64 构建和完整 XPC 自检通过。主程序不链接 JavaScriptCore，无 JSContext 导入。仅临时重签的 XPC 副本通过沙盒检查。
  - `1c348da7` 和 `e7675849` 修复酷狗转接丢失歌单身份、普通页漏读 `window.global` 的问题。`SourceListRejectionTests` 新增 6 组身份冲突和 7 组静态赋值冲突。首次收藏、合并、覆盖和自动更新共 52 次全部拒收。冷重开验证首次收藏未建单，已有收藏保留原曲、本地新增曲、快照和更新时间。匹配的零首及两首列表仍可正常读取。
  - `c99ae3fc` 校验咪咕和网易云最新评论的前序游标。`A → B → A` 在第三页失败，咪咕连续补页遇 `A → B → C → A` 即停止。保留当前展示页，重试从最后有效位置继续，正常回退和刷新通过。
  - 截至 `c99ae3fc`，宿主机连续两轮严格并发 `swift test` 每轮登记 **634 项，597 通过、37 跳过、0 失败、0 Swift 警告**。通过/跳过分别为 `LXSource` 133/0、`LXPlayback` 80/1、`LXNetwork` 110/1、`LXLibrary` 64/0、`LXInterface` 43/10、`LXDomain` 34/0、`LXAudio` 133/25。两轮跳过项相同，涉及外部夹具、真实回环、设备和长测等条件。两套 Node 黄金夹具通过，均有 `stripTypeScriptTypes` 实验性提示。`check_features_matrix.py` 校验 452 行，未分配 0 行。
  - Release arm64 构建通过，有 1 条目标选择和 2 条 AppIntents 元数据警告。主程序 `otool -L` 与 `nm -u` 均未见 JavaScriptCore 或 JSContext，XPC 链接 JavaScriptCore，`LXNetwork/Sources` 无引擎依赖。`verify_xpc.sh` 验证原始未启用沙盒的产物拒绝加载和求值，临时 ad-hoc 重签副本通过进程隔离、超时和重连测试。
  - `91dc0d3d` 的 13 组异常未覆盖全部同类输入。`a55880dc` 统一 `global_collection_id` 与 `global_specialid` 的候选筛选、校验和转接。`9951525c` 在酷狗码选择全局接口前也核对歌单类型的 `id` 与 `specialid`。`311756f6` 和 `dde7fc1b` 补齐括号、计算属性、重复写入和作用域检查，保留合法空单、两首曲目及局部样例对照。解析仅提取受支持的静态数据，不执行页面脚本。
  - `9951525c` 新增 10 组身份冲突、15 组静态赋值异常、9 组作用域或分享页异常。首次收藏、合并、自动更新、覆盖共 136 次均拒收，文件库冷重开未新建错误歌单，已有收藏的来源曲、本地曲、快照与更新时间保持不变。另用 20 组输入独立回放，60 次异常操作拒收，20 次合法操作成功，80 次冷重开逐一核对。这些样本与回归测试有重合。
  - `9951525c` 连续两轮完整严格并发 `swift test` 每轮登记 **649 项，612 通过、37 跳过、0 失败、0 Swift 警告**。各模块通过/跳过为 `LXSource` 133/0、`LXPlayback` 80/1、`LXNetwork` 117/1、`LXLibrary` 65/0、`LXInterface` 50/10、`LXDomain` 34/0、`LXAudio` 133/25。两轮跳过清单相同，未更改环境条件、超时或原有断言。功能矩阵校验通过，452 行中未分配 0 行。
  - `9951525c` 的两套 Node 黄金夹具通过，均有 `stripTypeScriptTypes` 实验性提示。Release arm64 构建成功，有 1 条目标选择与 2 条 AppIntents 元数据警告。主程序 `otool -L` 和 `nm -u` 无 JavaScriptCore 或 JSContext 命中，XPC 单独链接 JavaScriptCore，`LXNetwork/Sources` 无引擎引用。原始构建缺少沙盒权限时按预期拒绝加载和求值，临时重签副本通过 XPC 隔离、超时和重连自检。
  - `2bc29955` 仍会漏掉片段链接、候选补充编号、等值数字类型、隐式调用和可选链等冲突，也会误拒部分合法读取。`eee53b38` 统一请求身份，`486a19b5` 和 `3ffa5917` 核对静态页面、标签模板调用和跨脚本全局对象别名，`01f440e6` 保护本地编辑意图。新增 19 组身份异常和 28 组页面异常，四种收藏操作共 188 次均拒收，文件库冷重开保持原状态。`28b2fa13` 排除无关脚本的误拒后，14 组合法读取取得有序的两首歌曲。另用复审时的 43 组混合样本独立回放，112 次拒收、60 次成功，172 次文件库冷重开一致。两套样本有重合。
  - `28b2fa13` 两轮完整严格并发 `swift test` 每轮登记 **661 项，624 通过、37 跳过、0 失败、0 Swift 警告**。各模块通过/跳过为 `LXSource` 133/0、`LXPlayback` 80/1、`LXNetwork` 121/1、`LXLibrary` 65/0、`LXInterface` 58/10、`LXDomain` 34/0、`LXAudio` 133/25。两轮跳过清单一致。原有断言、超时和环境条件均保留。
  - 两套 Node 黄金夹具通过，各有一条 `stripTypeScriptTypes` 实验性提示。功能矩阵 452 行，未分配 0 行。Release arm64 构建成功，有 1 条目标选择和 2 条 AppIntents 元数据警告。主程序依赖及未定义符号均无 JavaScriptCore 或 JSContext，XPC 单独链接 JavaScriptCore，`LXNetwork/Sources` 无引擎引用。未带沙盒权限的原始构建拒绝加载和求值，临时重签副本通过隔离、超时与重连检查。
  - `67f8f0f6` 独立复审又发现外层与片段路径冲突、路径与查询 `chain` 冲突、非斜杠身份片段、`select` 数值等价及派生 `listid` 后 `id` 别名漏检，以及 `KGScript` 的 `var self=this` 预筛退化（420 KB 179.548 ms）、`this[k]` 误拒、正则字面量吞行、全局根传参、逻辑别名、解构和 `pcHTML` 可选调用逃逸。`18b8cf16`、`5802b90b` 和 `2797c28b` 依次完成修复：贯通路径/片段/数值等价/zlist `id` 别名校验；重写有状态词法器并收紧白名单守卫与 `this` 预筛；在 `recordSourceEdit` 与 `updateSourceList` 落盘后补充 `verifiedSourceIDs` 回读。
  - `2797c28b` 这轮新增 38 组酷狗异常（13 组路径/片段/候选别名冲突 + 25 组词法/逃逸异常），四种收藏操作共 152 次均拒收，文件库冷重开保持原状态。新增 2 组增删触发器脱节用例均回滚。合法读取扩至 21 组（含 `this[k]`、`var self=this`、同块 URL 正则、ASI 换行常量、含 `global` 静态词模板与 `first.hash + "!"`）及负数字段 JSON 均通过。420 KB `var self=this` 中位耗时由 179.548 ms 降至 14.064 ms。
  - `2797c28b` 连续两轮完整严格并发 `swift test` 每轮登记 **666 项，629 通过、37 跳过、0 失败、0 Swift 警告**。各模块通过/跳过为 `LXSource` 133/0、`LXPlayback` 80/1、`LXNetwork` 122/1、`LXLibrary` 65/0、`LXInterface` 62/10、`LXDomain` 34/0、`LXAudio` 133/25。两轮跳过清单一致。两套 Node 黄金夹具通过（各有一条 `stripTypeScriptTypes` 实验性提示），功能矩阵 452 行、未分配 0 行。Release arm64 构建成功（1 条目标选择、2 条 AppIntents 元数据、1 条已签名 XPC 跳过 strip 警告），主程序依赖及未定义符号均无 JavaScriptCore 或 JSContext，`LXNetwork/Sources` 无引擎引用，临时重签副本通过 `verify_xpc.sh` 隔离、超时与重连检查。
  - `666a6ed3` 修复酷狗落地页仅核对内层目标的问题。沿包含目标的对象逐层复核状态、页码、数量和编号，忽略旁支。7 组异常分别覆盖首次收藏、合并、覆盖和自动更新，28 次均拒收，冷重开未建错单或丢失歌曲、快照及更新时间。独立真实 XPC 回放中，12 次异常操作只发一次请求即停止，4 次明确零首对照按预期完成。两组数据有重合，不累加。
  - `5e1fccc1` 的旧单查重和 `44a2e28a` 的详情校验同时覆盖 F03。QQ 热评、最新及咪咕旧版权编号补查冲突时均不提交评论页，重试能用正确编号取回评论。见 [F03 复验](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md#落地页旧单与评论复验)。
  - `95c8ab12`、`3d2d5578` 拒收路径和片段冲突、错误页码、矛盾曲数、专辑成员或用户身份错配，以及被另一业务码掩盖的失败。新增 14 组异常在四条写路径均拒收，关库复核未改写本地状态。独立 XPC 的 84 次操作含 56 次拒收和 28 次合法对照，详见 [F03 分层复验](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md#分层响应与写入复验)。
  - `2543c095`、`2cf4bdf3` 拒绝把酷狗复合表达式中的左侧对象当成有效空单。3 组输入在首次收藏、合并、覆盖、自动更新中共 12 次均拒收。另覆盖分组、解构、跨脚本改写和合法下标读取。见[酷狗读写对照](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md#酷狗普通页复合表达式和哈希写入)。
  - 尚未验证在线平台接口、明文 HTTP 域名的实际 ATS 兼容性及 G01/G02/G03 界面联动。
- [ ] **F04 网易云账号与红心**（F01、D04）。扫码登录，使用 Keychain 管理凭据，验证不可持久化时的会话提示、换号、退出、离线缓存和重新同步。跨平台匹配要尊重所选发行和歧义，红心与本地收藏互不混淆。写入结果不明时不得自动重发。
- [ ] **F05 心动模式**（F04、E05）。验证当前曲继续播放、选种、自动补充、换批、历史回退、插播、异常停止、退出恢复普通队列和跨启动续播。登录失效、换号以及迟到批次不能恢复旧账号会话。

参照[搜索结果](search-results.md)、[心动模式](heart-mode.md)、[分批搜索](../tests/search-staged-display.test.cjs)、[在线评论](../tests/online-comments.test.cjs)和[账号会话](../src/main/modules/netease/session.ts)。真实账号操作单独授权，自动验收用隔离会话和本地固定响应。

### 本批交付的宿主机复验

#### 2026-12-31 阶段三补充复验

核对 `96aa99c9..18a98c25` 的代码和实际差异。本次补充修复从 `18ac0542` 开始，验收使用 `feat/macos-native-validation` 在 `18a98c25` 的干净检出，后续仅同步文档。宿主为 Apple M5、16 GiB、macOS 27.0（26A428）、Xcode 27.3、Swift 6.4.4、Node.js 26.15.0。合成夹具种子为 `20261226`，仅用隔离文件、回环请求和固定响应。

**按交付范围判断**。D01 和 D02 验证 v7 数据、仓储、分页和单独的 SQLite 窗口。E01 验证独立状态机及媒体控制约定。F01 和 F03 验证离线服务及收藏事务。矩阵中五个平台、收藏、手动更新、评论等整项为部分通过。逐行复核发现 7 项原先误标通过，修正后将这 7 项状态改回通过的反例均触发检查。

在 `native-macos` 执行 `swift test -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete`，未关闭 SwiftPM 沙盒。完整配置设置 `LX_FIXTURES_DIR`、`LX_AUDIO_FIXTURES_DIR`，每轮新启 `Tests/Fixtures/http_fixture_server.mjs` 并设置 `LX_HTTP_FIXTURE_URL`。以实际完成、跳过事件计数，参数组不另加。

| 配置 | 登记 | 通过 | 跳过 | 失败 | Swift 警告 |
|---|---:|---:|---:|---:|---:|
| 默认 | 746 | 709 | 37 | 0 | 0 |
| 完整夹具，并行第 1 轮 | 746 | 745 | 1 | 0 | 0 |
| 完整夹具，并行第 2 轮 | 746 | 745 | 1 | 0 | 0 |
| 完整夹具，`--no-parallel` | 746 | 745 | 1 | 0 | 0 |

- 完整配置每轮仅跳过 AVPlayer 与本地分块 PCM 真机交接。旧端 `npm test` 1,643 项全过。`verify_fixtures.mjs` 核对两次生成的 64 个文件摘要、11 项脚本和 17 条回环路由。F01、F03 两套 Node 夹具通过，各有 TypeScript 类型剥离的实验性提示。
- Release arm64 构建成功，有两条 AppIntents 元数据提取提示。客户端静态库和主程序不含脚本引擎依赖。原构建和无沙盒权限的签名副本均拒绝执行。临时 ad-hoc 沙盒副本拒绝文件读取（errno 1）。`verify_xpc.sh` 在共享 PID 8238 上取消平台计算并让另一条超时，音源仍完成。用户脚本 300 毫秒超时实测 319.00 毫秒，PID 变为 8268。主动强杀后重连到 8289。
- 真实 XPC 重放五平台固定搜索及部分详情。QQ 空编号、网易空权限按预期补查。五平台均核对限流、空响应、缺字段、超时与取消，桥接超限后同宿主仍可成功查询。独立回放原 84 次收藏操作，56 次异常拒收、28 次合法对照通过。另验酷狗 40 次，28 次拒收后冷读未变、12 次合法对照一致。参见 [F01](../native-macos/Tests/Compatibility/PlatformSDK/F01-five-platforms.md#空字段和缺省值) 与 [F03](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md#酷狗普通页复合表达式和哈希写入)。
- E01 独立驱动重放 101 次同步、排队和重入通知。另用真实流 actor 和本地 HTTP 验证两次 429 后恢复、定位和 40 次快速暂停恢复，完整及定位后的 PCM 分别核对 320,000 和 300,000 字节。见 [E01 验证记录](../native-macos/Tests/Compatibility/Playback/E01-playback-state-machine.md#验证记录)。
- D01 两种备份均保留 12 张有数据的表及 7 个索引。未提交的 WAL 事务未进入副本，主库、WAL、SHM 摘要均未变化。另用旧端写入仅相差开头 U+FEFF 的两条记录，核对原生读取、按键筛选、跨单移动和旧端冷读。见 [D01 读取契约](../native-macos/Tests/Compatibility/Library/D01-backup-and-read.md#v7-读取契约)。
- D02 从仓库根运行 `native-macos/Scripts/test.sh D02`。两份副本各 500 页、50,000 个成员与旧端同序，按 ID 定位第 43,210 行和冷重开末页一致。种子 `2126907` 的 176 次移动、704 组歌单对照、16 次冷重开与旧端回读通过。另在真实窗口中用 3 条坏记录检验冷粘贴和连续换词，21 次均只命中对应的 11 条有效记录。
- 60 秒预检的 7 次记录均为开盖，接交流电，只有固定 60 Hz 内建屏幕。SQLite 五万首实窗 20 次首行 P50 为 16.57 ms，首帧回调 31.64 ms。立即粘贴 20 次 P50 为 286.45 ms，仍慢于采用逐行校验前的历史读数。预热后换词 400 次 P50 为 4.97 ms。滚动 1,201 个间隔中 6 个超时，约 0.50%。75 Hz 与 120 Hz 本轮未测。各档 P95、最大值、失败数及开库成本见 [D02 窗口实测](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#release-窗口实测)。
- `verify_scripts.sh` 的 19 个场景全部通过，两组 JSONL 分别核对 23 行和 89 行。`verify_player.mjs --xpc --stream` 有窗及无窗各测一轮，每轮 4 个意图各起播一次，强杀宿主后仍可本地播放，均使用离线输出。C04 快速检查的 7 个场景和 20 次窗口重开通过。此前一次在第 9 次重开前退出，未稳定复现，见[采样路径复核](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#采样路径复核)。

A08 的 `run_experiment.mjs --measure-footprint` 三路线逐项均为 9/9，保留路线二。每条路线冷调用 20 次、热调用 120 次，失败均为 0 次。整批时延按 P50、P95、最大值列出，单位为毫秒。驻留统计含辅助进程，独立服务退出后为 2.64 MiB。

| 路线 | 冷调用 | 热调用 | 驻留 MiB |
|---|---:|---:|---:|
| Swift | 2.48 / 3.75 / 3.98 | 0.89 / 0.99 / 1.09 | 3.44 |
| JavaScriptCore | 9.16 / 12.17 / 16.64 | 5.08 / 7.39 / 12.31 | 11.25 |
| 独立 JS 服务 | 39.81 / 45.20 / 59.39 | 0.22 / 0.28 / 0.33 | 24.83 |

**待验范围**。F01 和 F03 源码中分别有 10 和 17 个明文 HTTP 请求域名，重合 3 个。[去重后的 24 个域名](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md#明文-http-请求范围)均未验证线上 ATS 行为。外网 TLS、代理、限流、真实账号、物理输出与回环、旧版系统实机、正式签名和公证未测。未操作真实曲库或做断电、持续并发写入与迁移回退演练。D03 至 D05、E02 至 E05、F02、F04、F05 及 G、H 组仍按各自任务验收。

#### 2026-12-31 历史复验至 b7ef50e1

验收范围为 `96aa99c9..b7ef50e1`，本轮从 `61cb4a59` 开始修复。核对实际差异，在 `feat/macos-native-validation` 的干净克隆中构建，`git diff --check 96aa99c9..HEAD` 通过。宿主为 Apple M5、macOS 27.0 (26A428)、Xcode 27.3、Swift 6.4.4、Node.js 26.15.0。仅使用隔离 v7 文件、合成音频、本地 TCP 和固定平台响应。

**当轮离线自动化通过**。D01 备份和读取、D02 仓储及 SQLite 列表窗口、E01 独立状态机、F01 平台适配器、F03 在线内容及收藏同步均按当轮固定样本复验。每个缺陷都先用失败输入复现。原版分两步移动会在删除失败时留下目标写入，旧窗口也能只靠 JSON 显示正确首尾。复验继续发现监听器重入、旧断流计时、发行别名和分层响应冲突，分别补测后重新构建。`3d2d5578` 曾有一次慢流测试失败，定位为测试在两次 `await` 之间多消费了一块 PCM。`5289b3cc` 分别验证两种顺序，未改变播放器或放宽门槛。

在 `native-macos` 运行 `swift test -Xswiftc -strict-concurrency=complete -Xswiftc -warnings-as-errors`，构建、模块与 SwiftPM 缓存放在克隆之外，保留沙盒。完整配置指定相同的 `LX_FIXTURES_DIR`、`LX_AUDIO_FIXTURES_DIR`，并为每轮单独运行 `Tests/Fixtures/http_fixture_server.mjs`，通过 `LX_HTTP_FIXTURE_URL` 连接回环。按实际完成的测试项计数，参数组不重复累计。

| 配置 | 登记 | 通过 | 跳过 | 失败 | Swift 警告 |
|---|---:|---:|---:|---:|---:|
| 默认 | 722 | 685 | 37 | 0 | 0 |
| 完整夹具，并行第 1 轮 | 722 | 721 | 1 | 0 | 0 |
| 完整夹具，并行第 2 轮 | 722 | 721 | 1 | 0 | 0 |
| 完整夹具，`--no-parallel` | 722 | 721 | 1 | 0 | 0 |

- 完整配置各轮通过 `LXSource` 134、`LXPlayback` 94、`LXNetwork` 140、`LXLibrary` 72、`LXInterface` 89、`LXDomain` 34、`LXAudio` 158 项。唯一跳过项为 AVPlayer 与本地分块 PCM 的真机曲尾、暂停恢复、回拖和交接。
- `npm test` 1,643 项全过。`verify_fixtures.mjs` 两次生成 64 个摘要与冻结清单一致，11 份脚本替身和 17 条 HTTP 路由通过。`verify_f01_fixtures.mjs`、`verify_f03_fixtures.mjs` 通过，Node 提示 TypeScript 类型剥离为实验性功能。
- A08 三路线各 9/9。`run_experiment.mjs --measure-footprint` 各运行冷调用 20 次、热调用 120 次，失败 0 次。下表时延为整批毫秒，按 P50、P95、最大值排列。独立服务退出后整组为 2.64 MiB。平台 SDK 沿用路线二。

| 路线 | 冷调用 | 热调用 | 驻留 footprint |
|---|---:|---:|---:|
| Swift | 2.69 / 3.02 / 4.68 | 0.89 / 1.08 / 1.12 | 3.44 MiB |
| 系统 JSC | 9.58 / 10.39 / 19.51 | 4.54 / 4.63 / 5.04 | 11.22 MiB |
| Swift 与独立 Node 服务 | 39.67 / 42.83 / 65.47 | 0.22 / 0.28 / 0.32 | 24.86 MiB |

- `xcodebuild` 以 `Release`、`platform=macOS,arch=arm64`、`CODE_SIGNING_ALLOWED=NO` 构建通过。两条 AppIntents 元数据跳过提示。`lipo`、`otool -L`、`nm -u` 与源码检查确认主程序与 `LXNetwork/Sources` 未直接引用 JavaScriptCore 或 JSContext，服务单独链接引擎。`SourceHost/verify_xpc.sh` 验证原产物缺少沙盒权限时拒绝执行。临时 ad-hoc 沙盒签名副本通过真实 XPC、跨请求取消和进程中断后重连。300 ms 限时实测 311.6 ms，超时后宿主进程已更换。独立探针复核五平台限流、空响应、缺字段、超时和取消，1 MiB 超限后同一宿主仍可继续搜索。
- Release 独立探针用旧端 `tables.ts` 和 `better-sqlite3` 建库，两个备份各核对 500 页，来源编号和跨单结果由旧端再次冷读。双端执行相同的 176 次移动，逐步对照四张单得到 704 组相同结果。歌单收藏与更新回放 84 次、媒体时序回放 101 次。具体输入、结果和未测项见 [D02](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#sqlite-窗口复测)、[E01](../native-macos/Tests/Compatibility/Playback/E01-playback-state-machine.md#验证记录)、[F01](../native-macos/Tests/Compatibility/PlatformSDK/F01-five-platforms.md#专辑及音轨身份复验)、[F03](../native-macos/Tests/Compatibility/PlatformSDK/F03-online-content-and-comments.md#分层响应与写入复验)。
- `b7ef50e1` 调整空表首屏装载。五万首 SQLite 窗口 20 轮首行 P50 从 26.46 ms 降至 15.76 ms，首帧回调 29.54 ms。立即粘贴 P50 215.34 ms，首次建索引成本留到 D03 继续处理。预热后 400 次换词 P50 4.85 ms。60 Hz 6/1,201 个间隔超时，75 Hz 按显示回调给出的实际截止时间另测 2/1,499，均低于 1%。完整分位数、开库耗时和标称周期差异见[窗口实测](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#release-窗口实测)。
- `Scripts/verify_scripts.sh` 的 19 个场景全部通过，列表与通用协议分别校验 23 行、89 行。另以临时签名验证包运行 `verify_player.mjs --xpc --stream`，有窗口和无窗口各一轮，均走回环 TCP 和离线 PCM。每轮四个播放意图各起播一次，验证宿主中断后仍能本地播放。C04 另跑短时采集，七个场景均正常退出，14 行未测单列，见[采样路径复核](../native-macos/Tests/Compatibility/Library/D02-library-crud-and-paging.md#采样路径复核)。

**范围边界**。未使用真实用户库、账号或线上平台。真实 ATS、外网代理、物理回环、120 Hz 屏幕、低版本系统、正式签名与公证仍未验证。D03 正式索引、D05 迁移回退、E02/E05 实际队列和设备联动、G02 多选编辑等功能按原任务验收。

#### 历史复验至 5ad8b60f

原审计区间为 `96aa99c9..82e59e6b`，本次从 `82e59e6b` 开始修复。先用失败用例复现酷狗落地页误收、旧来源编号错配、定位丢失曲尾及单曲详情串歌，再分别修复。另在隔离副本保留 14 项新增业务回归，只将 6 个生产文件换回审计基线，13 项失败、1 项合法旧编号对照通过。换回修复版后 14 项全过。最终以 `git archive 5ad8b60f` 的干净副本在 macOS 27.0 arm64、Swift 6.4.4、Xcode 27.3、Node.js 26.15.0 上复验。数据仅来自隔离文件库、合成音频、固定响应及本地回环。

在 `native-macos` 下运行 `swift test -Xswiftc -strict-concurrency=complete -Xswiftc -warnings-as-errors`，缓存与 `--scratch-path` 均放在副本外，保留 SwiftPM 沙盒。完整配置按 [P0-03](../native-macos/Tests/Fixtures/README.md) 生成夹具，设置 `LX_FIXTURES_DIR`、`LX_AUDIO_FIXTURES_DIR` 和 `LX_HTTP_FIXTURE_URL`。下表按每轮的测试声明数统计，参数组合不另计。

| 配置 | 登记 | 通过 | 跳过 | 失败 | Swift 警告 |
|---|---:|---:|---:|---:|---:|
| 默认配置 | 681 | 644 | 37 | 0 | 0 |
| 完整夹具，连续两轮并行 | 681 | 680 | 1 | 0 | 0 |
| 完整夹具，`--no-parallel` | 681 | 680 | 1 | 0 | 0 |

- 完整夹具下各模块每轮的通过数和跳过数为 `LXSource` 134/0、`LXPlayback` 83/1、`LXNetwork` 129/0、`LXLibrary` 68/0、`LXInterface` 74/0、`LXDomain` 34/0、`LXAudio` 158/0。唯一跳过项是 AVPlayer 与本地分块 PCM 真机交接。两轮并行中，SQLite 适配器五万首首屏 100 行 18.621–19.464 ms，定位 1.138–1.185 ms，冷重开首屏 93.519–93.886 ms。重复添加的歌曲、排序和来源写入均为零。
- `bc0a0f2c` 将测试中的大歌单解码与搜索放到视图模型的后台任务。原测试并行时临时探针测到主线程等待 1.335 秒，调整后三轮最长为 0.347、0.893、0.782 秒，未改 C06 的 1 秒门槛。`5ad8b60f` 消除 12 项脚本测试对包内 `.build` 的依赖。审计时 `isolatedShortDeadlines` 曾偶发失败，本次四轮的排序和阻塞场景均通过，A/B/C 实测最大值分别为 0.054、28.790、37.433 ms，门槛保持 45/45/65 ms。
- `npm test` 旧端 1,643 项全部通过。`verify_fixtures.mjs` 双次生成 64 个文件摘要相同且符合冻结清单，17 条 TCP 回环路由通过。A08 `run_experiment.mjs` 三条路线各 9/9，未重测内存。`verify_f01_fixtures.mjs` 与 `verify_f03_fixtures.mjs` 均通过，Node 提示 `stripTypeScriptTypes` 为实验性接口。`check_features_matrix.py` 校验 452 行，未分配 0 行。
- `44a2e28a` 经 `xcodebuild` 构建 Release arm64，后两项提交仅改测试和测试说明。Xcode 有一条目标选择、两条 AppIntents 元数据提示。`otool -L`、`nm -u` 及源码检索确认主程序与 `LXNetwork/Sources` 无 JavaScriptCore 或 JSContext 引用，XPC 单独链接引擎。`SourceHost/verify_xpc.sh` 确认未带沙盒权限的产物拒绝加载和求值，临时重签副本通过隔离、超时与重连。没有验证正式签名、真实在线平台、硬件出声、用户库迁移和原生界面联动。

## 六、原生界面

沿用当前信息架构、操作习惯和视觉识别。优先复用原型中的窗口、歌曲表格及播放器。若需要改变整体视觉方向，先提供 2–3 版样稿，单独讨论后实施。

- [ ] **G01 主窗口与导航**（C02、D04）。用 AppKit 管理窗口、全屏、隐藏和重开。恢复页面、历史、筛选、滚动位置和输入草稿。覆盖首次协议、排行榜默认页、歌单详情返回、刷新、无历史和重新激活，验证取消刷新不改变播放。
- [ ] **G02 统一歌曲表格**（G01、D03、E03）。支持多选、连选、批量、行内快捷操作、右键菜单、拖放、换源、收藏、排序、去重、本地文件导入及元数据提取（[music.ts](../src/renderer/utils/music.ts)）、添加不喜欢规则及键盘导航。用样本覆盖所有歌曲列表变体，选区内外操作数量准确。复测大单首开和滚动。
- [ ] **G03 播放栏与详情**（G01、E05）。实现进度预览、拖动与取消、音量、静音、倍速、音效、封面、队列和设备选择。核对不同进度条样式、未知时长、拖出窗口、快速切歌和全屏。关闭详情后停止不可见动画。
- [ ] **G04 歌词与桌面歌词**（G03、F01）。复用 `LXPlayback` 的无头歌词时间轴引擎。保留普通和逐字歌词、本地同名 `.lrc`（含编码识别）、`.krc`、内嵌 `[awlrc:...]` 复合歌词、翻译、罗马音、简繁转换、时间偏移、编辑与 SQLite `lyric` 表持久化、选择与显示设置。独立 NSPanel 验证锁定、置顶、鼠标穿透、悬停隐藏、暂停隐藏、全屏隐藏、方向和频谱。多屏与 Spaces 结合系统通知模拟（`didChangeScreenParametersNotification`、`willSleepNotification`/`didWakeNotification`）完成自动验收；物理拔掉显示器及真机睡眠恢复归入阶段末人工手测清单，验证后确认窗口仍可找回。
- [ ] **G05 设置、主题与语言**（G01、D04）。对照配置矩阵实现所有适用项、默认值、即时生效、重启及导入恢复，并保留[不喜欢列表管理弹窗](../src/renderer/views/Setting/components/DislikeListModal.vue)与音效预设管理。保留字体、字号、动画、浅深色、自定义主题、网络代理及四种现有语言（简体中文、繁体中文、英语、韩语）。测试长文案与缺失字体。

对照[导航与刷新](toolbar-navigation.md)、[歌曲行与来源选择](search-results.md)、[歌词窗口](../tests/lyric-window-lifecycle.test.cjs)和[全屏验收](../tests/fullscreen.electron.cjs)。各页检查窄窗口、Retina 缩放、键盘焦点、VoiceOver 和减少动态效果。以本机最高可用刷新率（60/75 Hz）作为一层必过基线，120 Hz 归入具备 ProMotion 设备时的二层补测。使用实际画面与交互证据，缺少显示设备时记录未测。跨模块真实入口在 Z01 串联复验。

## 七、下载同步与系统集成

- [ ] **H01 下载与文件管理**（F01、D04、E04）。保留音质选择、并发限制、暂停续传、分组目录、命名、歌词与封面写入、磁盘恢复和任务重启。测试同名文件、磁盘满、远端版本变化、临时文件被替换、标签写入失败、完成记录拒写，以及与 D04 中旧版 `persist:win-main` 分区下载完成兜底凭据收敛策略的衔接（原生版自身改用独立原子小文件做数据库拒写兜底，不再依赖 Chromium 存储）。取消、重试、退出或移除任务不得误删已有成品，提交前复核内容归属和大小。
- [ ] **H02 设备同步**（D05）。实现原有同步传输与加密契约（HTTP 认证、WebSocket、AES-128-ECB、RSA-OAEP 与 `cg_` gzip 压缩），保留客户端与服务端、认证、普通及来源歌单、`dislike_list` 不喜欢规则、快照、备份和重连，保持与移动端及独立同步服务端的协议兼容。**分层验收口径**：一层自动必过门禁为同机隔离 v0.0.13 双向同步 + 基于 v0.0.10–v0.0.12 协议黄金样本的兼容性测试；真实移动端、独立同步服务端二进制、历史版本真机及跨机弱网归入二层有设备时人工复核，缺设备时标注未测且不阻塞 `H02` 通过。按下表交换双方角色，核对歌曲身份、列表顺序、来源状态及共同基线。只支持 Mac 客户端仍要保留跨设备同步。
- [ ] **H03 系统集成**（G03、G04、G05）。媒体键与控制中心通过 `MPNowPlayingInfoCenter` 与 `MPRemoteCommandCenter` 实现（无需沿用旧版[静音音频占位](../src/renderer/core/useApp/usePlayer/useMediaSessionInfo.ts)）；另接入菜单栏、状态栏歌词、应用菜单、Dock 图标点击恢复隐藏窗口（`applicationShouldHandleReopen`）、`player.powerSaveBlocker` 播放期间防休眠（`IOPMAssertion` / `ProcessInfo.beginActivity`）、全局和局部快捷键、睡眠与唤醒（自动化模拟系统通知验证状态与资源释放，阶段末人工手测真机合盖唤醒）。全局快捷键优先使用无需“辅助功能”系统权限的 macOS API（如 Carbon `RegisterEventHotKey`），避免无故引入系统权限申请。快捷键冲突时保留旧配置并反馈。暂停、停止、关窗和退出后验证系统媒体状态、唤醒和资源释放。
- [ ] **H04 外部控制**（E05、F02、F03、G01）。对照 [Scheme 分发](../src/renderer/core/useApp/useDeeplink/index.ts)和 [OpenAPI](../src/main/modules/openApi/index.ts)，验证音乐（含 `lxmusic://music/searchPlay`）、歌单和播放器唤起（含 `player/dislike`）、状态查询、复用无头歌词引擎的歌词输出、控制及订阅。覆盖启动前到达、重复链接、非法参数、端口占用、绑定范围、重配失败及退出关闭。测试不抢占日用协议和端口。

| H02 对端 | 验收层级与要求 |
|---|---|
| 原生版及 v0.0.13 | 一层必过：双向增删、重排、改名、换源，单张变更复用其余歌单快照，多设备确认不回退基线 |
| v0.0.10、v0.0.11、v0.0.12 | 一层以协议黄金样本校验客户端与服务端（数字、文本及带 `.0` 的字符串身份，冷读，离线编辑，来源歌单删后重加）；历史版本真机二进制对测归入二层 |
| 所有可用对端 | 认证失败、断线、回执中断、重启、缓存淘汰、备份导入和重新配对。旧协议无法判断增删时遵循已验证的保留策略 |

对照[下载调度](../tests/download-scheduler.test.cjs)、[文件归属](../tests/download-files.test.cjs)、[下载恢复](../tests/download-persistence.test.cjs)、[元数据](../tests/download-metadata.test.cjs)、[双实例同步](../tests/source-list-device-sync.electron.cjs)、[快照](../tests/sync-snapshots.test.cjs)和[服务生命周期](../tests/open-api-lifecycle.test.cjs)。同机隔离双实例（一层）与真实跨机弱网（二层）分别标注。

## 八、验收与切换

- [ ] **Z01 功能完整性审计**（D01 至 H04 全部通过或有逐项确认的处理决定）。逐行关闭 P0-01 矩阵，补齐模块之间的实机测试。重点复验搜索→选发行→起播→红心→下载→本地播放，导入→编辑→同步→离线重连，以及隐藏播放→睡眠唤醒（人工手测清单复核）→退出续播。所有未测、差异、兼容进程和人工操作都要可追溯，不能用测试数替代功能覆盖。
- [ ] **Z02 完整版本性能、打包和回退**（Z01）。用最终 arm64 Release 应用按上述分层门禁重跑 P0-04、C04 至 C06 及 D05 的一层必过项。比较原型、最终版和 Electron 三组结果。本地自用构建以本地安装、离线启动、覆盖升级、应用及 XPC ad-hoc 签名、更新检查与失败恢复验收为准；检查依赖声明及更新渠道可行性，验证旧版不会收到不适用的更新包。二层 `env-deferred` 项（120 Hz、物理回环、3×15 分钟 `powermetrics`、8 小时通宵连播、旧版 macOS 14–26 实机、Apple Developer 正式公证）按具备条件时补测。以完整功能启用后的结果作最终判断。

**切换条件。** 无未解决的数据损坏、错播、错误外放、账号串用或正常流程崩溃。未验证和未达标事项逐项说明影响。先保留原版并行试用，再决定是否切换日用数据和系统入口。实际发布、切换更新渠道、改系统权限、新建或轮换签名密钥以及替换日用版均需另行授权。

**回退步骤。** 暂停原生版写入和同步，保存切换后的增量及完整副本。在隔离目录按 D05 恢复并与旧版核对，确认新增编辑、恢复进度、下载状态和同步基线后再切回。未能确认时保留两份数据并报告冲突，不覆盖任一原件。

## 高成本功能的讨论条件

所有条目默认保留。遇到下表情形时，先给出可复现证据、受影响功能、完整保留和替代方案、开发及维护成本、许可与性能影响、推荐方案和回退方法。未经确认不降级、不删减。

| 触发条件 | 优先验证的选项 | 归属 |
|---|---|---|
| 常用自定义脚本依赖 DOM 或完整浏览器 | 先补必要 API，再对少数脚本按需启动隔离 WebKit，并计入能耗。需要 Chromium 常驻时重新评估整体路线 | A07、C06 |
| 平台 SDK 迁移路线选型或上游改版引入强依赖 | 在 A08 完成代表平台 Swift 原生、`JavaScriptCore` 复用纯 JS、按需独立 JS 兼容服务三路线对照实验，经 C06 纳入整组资源评审后再决定其余平台；明确任何兼容进程的退出条件（注意 QRC 非标准 DES） | A08、C06、F01、Z02 |
| 目标系统版本或特定容器编码（如 OGG FLAC）解码失败，或自定义 IR 卷积混响、在线音效无法保留 | 比较系统 API（`AVPlayer`/`AVAssetReader`）、独立解码库及 Accelerate/`vDSP` 分段卷积或自定义 `AUAudioUnit` 的正确性、许可、体积及 CPU | B01、B05、B06、B07 |
| 老版本同步无法恢复部分编辑 | 展示双方数据、兼容协议限制、保留策略和可回退范围 | D05、H02 |
| 账号凭据或心动状态无法直接迁移 | 比较受支持的安全迁移和重新登录，分别验证缓存与队列隔离 | F04、F05 |
| 文件标签写入风险过高 | 逐格式验证原子替换和损坏恢复，说明需要额外依赖的范围 | H01 |
| 桌面歌词或自定义主题无法等价呈现 | 给出原版与原生版实机对照，标出全屏、多屏和主题差异 | G04、G05 |
| 现有自动更新无法适配原生包 | 验证签名、渠道隔离、失败恢复及本地更新方案，不自行新增发布渠道 | Z02 |

## 任务记录模板

每项完成后在任务附近链接对应提交和测试证据。涉及测量时保留原始数据位置，仓库只记录可复核的脱敏结果。

```text
编号与状态
基线与候选提交
变更位置和交付入口
测试命令、样本、设备与实际结果
旧版对照、失败次数和未验证范围
待讨论项、结论及回退方式
```
