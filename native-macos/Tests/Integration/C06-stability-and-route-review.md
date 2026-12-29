# C06 稳定性与第一、第二阶段技术路线评审

**前两阶段 27/27 一层必过门禁全部通过，C06 路线评审通过，建议进入第三阶段（可并行启动 `D01` 与 `F01`）。** [执行计划](../../../doc/macos-native-rewrite-plan.md)按[分层验收口径](../../../doc/macos-native-rewrite-plan.md#分层验收与长测预检)区分一层必过自动化门禁与二层 `env-deferred` 可选补测。下表是当前核对结果，后面的历史测量保留当时的构建条件。

相关报告：[A07 兼容矩阵](../Compatibility/UserAPI/script-compat-matrix.md) · [A08 平台 SDK 三路线](../Compatibility/PlatformSDK/report.md) · [B07 输出质量](../Compatibility/Audio/output-quality.md) · [C03 最小播放器](minimal-player.md) · [C04 内存对照](../Performance/C04-memory-comparison.md) · [C05 功耗对照](../Performance/C05-energy-comparison.md) · [P0-04 基线](../Performance/P0-04-electron-baseline.md)

## 当前验收

| 分组 | 已验收 | 一层必过证据 | 二层 `env-deferred` 留档（不阻塞进入 D01） |
| --- | --- | --- | --- |
| P0 | 6/6 | P0-04 开盖基线、20 轮短时延与 60 Hz 双端滚动（3,833 行通过复核）。 | 120 Hz 滚动、独占桌面可靠功率基线、数字回环与物理输出录音。 |
| A | 8/8 | A07 的 116 条记录为 97 条符合预期、5 条有差异、5 条依赖不可用、9 条未测（合成探针 80 条符合预期），已覆盖动作中的提醒与同代去重。 | 真实第三方常用脚本样本、macOS 14–26 实机、空闲定时提醒差异与[两项非公开 API 分发风险](../Compatibility/UserAPI/script-compat-matrix.md#gap-store)。 |
| B | 7/7 | B07 最终同设备媒体时钟 P95 原生 100.31 ms 优于 Electron 155.50 ms，离线 PCM 无异常。B06 9 组压缩流通过增量解码与音效试验。 | 数字回环（如 BlackHole 2ch）与物理输出录音（未测时仍禁止宣称物理无缝）；在线音效正式入口仍限 PCM16 WAV。 |
| C | 6/6 | C04 后台内存 3 对降幅中位数 61.92%（达 ≥ 50%），重开 20 次 P95 为 23.62 ms；C05 暂停 15 分钟 CPU 0.00148%（达 < 0.5%），2 对交替等价代理复核原生 CPU 降 59.1%–62.1%、唤醒降 32.1%–38.7%、内存降 63.8%–68.2%；C06 30 分钟带窗口交互（−2.06 MiB/h）+ 7 分钟真机硬件直出均通过。 | 原生后台中位数 102.81 MiB 高于 100 MiB 绝对目标（留待 Z02）；安静独占桌面 3×15 分钟 `powermetrics` 真实能耗配对（≥ 30%）；8 小时硬件连播（可选人工夜间值守）。 |

### 路线决定

依据[第一轮决策](../../../doc/macos-native-rewrite-plan.md#第一轮决策)，前两阶段全部 **27/27** 项任务的一层必过门禁均已通过：
- **资源收益明确**：C04 同负载后台隐藏 150 秒整组内存降幅中位数 **61.92%**（≥ 50%）；C05 后台暂停 CPU **0.00148%**（< 0.5%），且 2 对交替等价硬件播放中原生 CPU 降 **59.1%–62.1%**、空闲唤醒降 **32.1%–38.7%**、`steady` 内存降 **63.8%–68.2%**。
- **核心架构与稳定性成立**：隔离 XPC + JavaScriptCore 宿主（主程序无 JSC 直接链接）、平台 SDK 路线二（JSC 复用纯 JS，待正式迁移中在 F01 落地）、零第三方依赖 OGG/FLAC 解码与 B05 分段卷积混响均已跑通；30 分钟带窗口高频交互（修复观察对象泄漏后斜率 −2.06 MiB/h）与 7 分钟真机硬件直出（`420.12 s`、`2` 次自然接管、零故障零残留）全部通过。
- **决定**：**通过 C06 路线评审，建议进入第三阶段正式迁移（可并行启动 `D01` 与 `F01`）。** 上表所列全部二层 `env-deferred` 项均已诚实留档，在缺少真实功率读数前不宣称已节能 30%，在缺少数字回环前不宣称物理无缝。

### 原始数据复核

本次在仓库外找到了历史 `perf-raw/` 和两份原始功率文本。重跑 P0-05 校验时，开盖基线 3,653 行、20 轮补测 180 行、C04 旧记录 24 行均符合单行契约，两份 C05 失败归档各 66 行、暂停驻留归档 22 行均符合配对结构。失败行仍按失败计。用 C05 的 `--check --windows` 重放两轮功率文件，复现 5 个空载窗口及第二轮原生负载的“时间覆盖不足”。从 C06 的 30 和 96 个旧检查点分别重算出 +24.67 和 −0.07 MiB/h。旧 B07 的 `compare.json` 中只有静默采集等早期结果，不能从这些文件复算后来报告的默认设备 P95。

### 本轮构建与验证范围

macOS 27.0 arm64，硬件短测及双端后台内存使用 `358f41b8`，打包主程序 SHA-256 前缀 `d1d9c1b3`。窗口交互最终复测使用 `30e49b13`，主程序 `578ee324`。两者的 XPC 均为 `d1db1719`。新测原始记录在 `perf-raw/validation-358f41b8/`，首次 30 分钟运行保留修复前构建。最终严格并发测试将警告视为错误，使用完整夹具与本机 TCP 服务，400 项直接通过。按需启用的真机曲尾测试已单独用 AVPlayer 和分块 PCM 跑通，合计覆盖 401 项。带窗口的 XPC 网络播放器通过指定设备和离线测试，`verify_scripts.mjs` 的 19 个场景通过。[分页首开复测](../Performance/P0-04-electron-baseline.md#c02-行复用修复后的复测)中位数 21.20 ms，超过 20 ms 建议目标。Release 深度验签通过，主程序没有直接链接 JavaScriptCore，XPC 只带应用沙盒权限。部署下限 14.0，旧系统起播异常桥在本机强制走旧路径验证，尚缺 macOS 14–26 实机结果。

### 带窗口交互的内存定位

使用 `--mode interact --effects --sdk-route2` 和独立副本。原型通过真实的沙盒 XPC 运行脚本和路线二，受控流由本机 HTTP 服务提供。每分钟一次整组 `footprint`，`85f51aa1` 起保留同次读数中的每个 PID 字节数。斜率按检查点单调时间做线性回归，分段分别从第 10 和第 15 个点算到末点。

修复前运行 `cf741686` 对应的应用，主程序摘要前缀 `13d55c2e`。30 个点均有效，主进程 +33.78 MiB/h，XPC +0.83 MiB/h。第 16 和 26 分钟分别用 `heap --noContent --forkCorpse -s -q` 计数。主进程的 `NSKeyValueDependencyContext` 从 105971 增到 168796。它与 `NSKeyValueDependency`、`__NSMallocBlock__`、`__NSExactBlockVariable__` 合计增加 9.60 MiB。两次均有 12 个行视图。堆对象字节数与物理内存的统计范围不同。

独立窗口移除播放和网络后，160 次全表重载仍新增 5122 个观察上下文。分别做 160 次结果切换和换词，各新增 5120 个。单独变更搜索框、状态、提示、辅助标签或隐藏窗口未见同样增长。`a6ee8e31` 改为行数变化时通知表格，再原地刷新已有单元格。重跑切换和换词后，观察上下文始终为 546，创建的单元格始终为 64。该定位仅覆盖真实窗口路径。旧无窗口记录没有分进程和堆快照，不能将其 +18.73 至 +24.67 MiB/h 归因于表格。

### 真实窗口 30 分钟复测

| 项目 | `interact-30m` 修复前 | `interact-recheck` 修复后 |
| --- | ---: | ---: |
| 时长 / 有效检查点 | 1800.29 秒 / 30 | 1800.51 秒 / 30 |
| 完成轮数 / 搜索 / 起播 / 预载接管 | 386 / 8106 / 772 / 382 | 372 / 7812 / 744 / 368 |
| 整组首点 / 第 15 点 / 第 30 点，MiB | 111.66 / 84.03 / 109.24 | 103.92 / 93.25 / 84.64 |
| 整组中位数 / 峰值，MiB | 89.59 / 111.66 | 89.24 / 127.85 |
| 整组全段 / 后 21 点 / 后 16 点斜率，MiB/h | +34.61 / +63.21 / +53.59 | −2.06 / −84.89 / −28.94 |
| 主进程 / XPC 全段斜率，MiB/h | +33.78 / +0.83 | −2.84 / +0.79 |
| 第 16 / 26 分钟观察上下文数量 | 105971 / 168796 | 901 / 1022 |
| 同期四类对象合计增量 | 9.60 MiB | 0.026 MiB |

两次完整运行均为 `operationLoop`，每轮访问空收藏单、返回、隐藏恢复并切换音源。检查点按 PID 复算均与整组读数相符。两次均无重复起播、停滞、欠载、异常、失败事件、音效或路线二失败，终态无存活任务、媒体、连接或进程。修复后完成 1112 次 HTTP 206，整组前后各 10 点的中位数由 85.48 变为 83.47 MiB。检查点结束后另取的清理终态为 118.05 MiB，未混入在播趋势。此次未复现持续增长，峰值仍有波动，不能据此认定长期内存恒定。

保留中途失败的 `interact-final`。该轮在第 6 分钟累计 8 个超过 250 ms 的迟到节拍，欠载为 0，已退出且无残留，未拼接进完整运行。旧记录无法确认触发迟到的原因。`30e49b13` 让交互定时器与连播统一使用 2 ms 唤醒容差，单列显示与隐藏时的最大延迟。仍按每次迟到超过 250 ms 记一次停滞并拒绝该轮。完整复测中两项最大值分别为 6.47 和 7.64 ms。

## 当前复验入口

原 8 小时连播采用离线 PCM，30 分钟交互没有窗口。两者均不满足 [冻结测量规范](../Compatibility/Contracts/benchmark-spec.md) 的正式场景。当前采集器的短测、无设备连播和无窗口交互均输出 `scenario: diagnostic`，退出码 0 只说明对应模式的核验通过。

- 在原生目录执行 `node Tests/Integration/run_c06_stability.mjs --mode soak --output-uid '<指定的设备 UID>' --sdk-route2`。会向指定设备输出 8 小时合成信号。检查每个检查点的设备选择、直接网络流、时钟和交接帧数。末段按真实设备时钟和最多三块预读分别核实。硬件与离线音效互斥。
- 执行 `node Tests/Integration/run_c06_stability.mjs --mode interact --effects --sdk-route2`，在空闲桌面运行 30 分钟。使用实际 AppKit 窗口，预热“曲目 4567”后核对 20 次换词，随后切歌，进入隔离的空收藏单再返回，隐藏与恢复窗口，切换音源。恢复原单时保留搜索索引。计划超过 5 秒时首轮必须完成预载接管，首次搜索耗时不能改变该覆盖条件。该路径仍以离线 PCM 验证音效。加 `--headless` 仅作无窗口诊断。
- 两个入口均支持 `--quick`。早期硬件短测为 30.08 秒、6 个检查点，内置扬声器直接消费网络流 249856 帧，含末段预读。起播 1 次，路线二 2 次均成功，停滞、欠载和残留进程均为 0。此项记录为 `diagnostic`。
- **7 分钟真机硬件直出（`2026-12-29`，构建 `30e49b13` / 采集器 `ac0ec28e`，主程序 SHA-256 前缀 `578ee324`，XPC `d1db1719`）**：
  - 预检：`node native-macos/Tests/Integration/run_c06_stability.mjs --mode soak --quick --output-uid BuiltInSpeakerDevice --sdk-route2 --out /private/tmp/c06-hw-precheck.LWr7GoSY`（首次运行遇瞬时 `inspect ETIMEDOUT`，确认无残留后重跑通过：`EXIT=0`、`status: "ok"`、6 个检查点、`249,856` 帧直连网络流、路线二 `2/0`、`zeroResidual: true`）。
  - 正式 7 分钟：`node native-macos/Tests/Integration/run_c06_stability.mjs --mode soak --duration-seconds 420 --checkpoint-seconds 60 --output-uid BuiltInSpeakerDevice --sdk-route2 --out /private/tmp/c06-hw-soak-7m.DBGGULRo`（`AppleClamshellState=No`，系统音量 `50%` 非静音，`EXIT=0`、`status: "ok"`、`7/7` 检查点、`monotonicSec=420.12 s`、`deviceSeconds=419.69 s`）。
  - 核心指标：完成 `2` 首 180 秒曲目（`trackIndex=2`）、`2` 次自然接管、`3` 次起播（`0` 次重复起播）、`3,367,424` 帧直连网络流（`directNetworkAudio: true`、`OnlineStreamPlayer`）、HTTP 206 `3/3`（`8,640,132` 字节、`peakConnections=1`、`remainingConnections=0`）、路线二 `15/0`、单个沙盒 XPC PID `5320` 全程保活未重启、`stallCount=0`、`underrunCount=0`、`failedEvents=0`、`activeTasks=0`、`zeroResidual=true`（`pgrep` 零残留）。
  - 整组 `footprint`（7 个 60 秒检查点）：首 `77.38 MiB`（主 `71.81` + XPC `5.56`）、中 `80.02 MiB`、末 `76.99 MiB`（主 `71.13` + XPC `5.86`）、峰值 `85.56 MiB`（`t=360s`），线性拟合斜率 `+23.25 MiB/h`（主进程首末 `71.81 → 71.13 MiB`，主要由 `t=360s` 单点瞬时峰值拉高，末点已回落至首点以下）。
  - 结论：按[分层验收口径](../../../doc/macos-native-rewrite-plan.md#分层验收与长测预检)，C06 自身的一层稳定性门禁（30 分钟带窗口高频交互 + 7 分钟真机硬件直出）均已通过；8 小时硬件连播保留为二层可选人工夜间补测。结合 `C05` 2 对交替等价代理复核通过（见 [C05 功耗对照](../Performance/C05-energy-comparison.md#等价双端代理指标复核2026-12-29构建-30e49b13)），前两阶段 `27/27` 一层必过门禁全部达标，路线评审通过，可进入第三阶段（`D01` 与 `F01` 可并行启动）。

## 历史测量与修正记录

以下记录按构建保留。原有任务完成数、旧的跨口径时延排名与迁移建议已撤销。

### 首轮候选身份与核验条件

| 核验项 | 结果与原始证据 |
| --- | --- |
| 机器、系统、架构、电源、开合盖及并行负载 | Apple M5（`arm64`，16 GiB）、macOS 27.0（`26A428`）、Xcode 27.3（`27C47`）、Swift 6.4.4、Node v26.15.0；AC 电源；长测期间安静串行无构建并发；现场命令核查起止 `AppleClamshellState=Yes`（第 4 小时期间曾短时开盖 `No`，结束后再次合盖）；旧 Electron 正式数据目录 `mtime` 现场复核为 `1798419903 Dec 27 17:05:03 2026`（与交互前一致） |
| 候选基线提交、主程序与 XPC SHA-256 | 工作树 `task/C06`（基于 `b6139047`）；正式候选 Release 副本主程序 `LXMusicNative` SHA-256：`cf50e9ae72c0ffe280edd13cd152db17b748103b20c6aebe8eb52164f718e780`；沙盒 `LXSourceHost.xpc/Contents/MacOS/LXSourceHost` SHA-256：`97fb3becf6bf0b07c2a6595c0e7698b5cddfd8964ac0e18d1909a9aeb4612e72`（早期 `smoke-r1-*` 为补修前构建 `f52e134c503b...`，`candidate-recheck` / `interact-30m` / `soak-8h` 均使用同一最终构建 `cf50e9ae...`） |
| 严格并发单测（`-warnings-as-errors -strict-concurrency=complete`） | 宿主机现场全绿 0 警告：`LXAudioTests` **145/145**（13 suites，13.984s）、`LXSourceTests` **122/122**（21.540s）、`LXPlaybackTests` **41/41**、`LXInterfaceTests` **23/23**（6.925s） |
| `JavaScriptCore` 链接硬门禁 | `otool -L` 核验 Release 主程序 `LXMusicNative` **无 `JavaScriptCore` 直接链接**（`MAIN_NO_JSC=OK`）；`LXSourceHost.xpc` 独立链接 `JavaScriptCore`（`HOST_HAS_JSC=OK`） |
| 深度严格验签与权限 | `codesign --verify --deep --strict "$app"` 与 `codesign --verify --strict "$host"` 通过；`LXSourceHost.xpc` entitlements 仅含 `<key>com.apple.security.app-sandbox</key><true/>`；无全局 `NSAllowsArbitraryLoads` |
| C03 既有回归与脚本校验 | `verify_player.mjs` 全部 4 种组合（`--headless`、`--headless --xpc`、`--headless --stream`、`--headless --xpc --stream`）通过；`verify_scripts.sh` **19/19** 场景通过；`run_c06_stability.mjs --check` 通过 |
| 独立代码审查闭环 | 两轮只读 Codex 审查（首轮 `CHANGES_REQUIRED`：0 P0 / 3 P1 / 6 P2 / 2 P3；修复轮次 1 后复审 7/11 关闭，并补齐余下 3 项代码微瑕：`SourceHostSession` 异常路径上报新 PID、禁止 `checkpoint > duration` 且未核验宿主错误置 `zeroResidual=false`、`playTicks` 单调时钟迟到计 `stallCount`）；保留 `P2-4` 说明：Node 标准库无原生 `openat`，已持有目录 fd 并前后复核 `dev+ino` |
| 异常退出与零残留回收 | 全部 5 组正式测试（`candidate-recheck`、`interact-30m`、`soak-8h`）均 `zeroResidual=true`、`remainingConnections=0`、`NO_LEFTOVER`；`interact-30m` 首轮因服务重启于第 16 分钟中断（无 `summary.json`，当时进程表核查无存活进程，但事后审计发现临时目录 `/private/tmp/lx-c06-i97j6s` 残留，现已人工清理）；`soak-8h` 首次启动现场遇瞬时 `spawnSync inspect ETIMEDOUT` 后复核 `NO_LEFTOVER` 并重启成功 |

### 首轮诊断实测结果（同一 Release 构建 `cf50e9ae...`）

连续播放窗口（`base-180s`、`effects-180s`、`full-900s`、`soak-8h`）均运行于未搜索 50k 歌单（`prototypeFixtureAdapter`）；`interact-30m` 在 50k 与短歌单二之间每轮切换、共执行 `1,744` 次搜索及 `436` 次卸载后重选同一音源。所有测试均使用真实沙盒 `LXSourceHost.xpc`、`127.0.0.1` 受控 Range 206 流（`runtime/180.wav`，无外网、无切回 `local_5`）、`ditto` 私有 `/tmp` 副本与独立数据目录。归档根路径：`$ORCH/perf-raw/C06/`。

| 窗口 | 配置 | 时长 / 检查点 | 整组 `footprint` 首 / 中 / 末（MiB） | 峰值 / 斜率（MiB/h） | 稳态差值 CPU（单核）/ 唤醒 | 核心计数与故障 |
| --- | --- | --- | --- | --- | --- | --- |
| `candidate-recheck/base-180s` | 无音效、无路线二 | 180.06s / 6 | `133.14 / 75.72 / 87.08` | `133.14` / `-788.57` | `0.352%` / `3.17/s`（30.0s→180.1s） | 曲目 `1`、自然接管 `1`、起播 `2`、HTTP 206 `2/2`（5.76 MB）、`stall=0`、`underrun=0`、`dup=0`、`active=0`、`NO_LEFTOVER` |
| `candidate-recheck/effects-180s` | `--effects` | 180.06s / 6 | `109.49 / 109.53 / 119.06` | `119.06` / `+164.57` | `0.848%` / `3.69/s`（30.0s→180.1s） | 曲目 `1`、自然接管 `1`、起播 `2`、音效帧 `1,440,001`（RMS `0.001726`）、HTTP 206 `2/2`、`stall=0`、`underrun=0`、`dup=0`、`active=0`、`NO_LEFTOVER` |
| `candidate-recheck/full-900s` | `--effects --sdk-route2` | 900.08s / 15 | `105.85 / 87.89 / 88.30` | `105.85` / **`-3.60`** | **`0.877%`** / **`3.39/s`**（60.0s→900.1s） | 曲目 `5`、自然接管 `5`、起播 `6`、路线二 `31/0`、音效帧 `7,200,001`（RMS `0.001726`）、HTTP 206 `6/6`（17.28 MB）、`stall=0`、`underrun=0`、`dup=0`、`active=0`、`NO_LEFTOVER` |
| `interact-30m` | `--effects --sdk-route2` | 1,800.29s / 30 | `84.36 / 95.55 / 95.08` | `101.83` / `+24.67` | `5.114%` / `5.69/s`（60.1s→1800.3s） | `436` 轮 / `6,535` 操作 / `1,744` 搜索 / `436` 切歌单、切源、隐藏恢复 / `872` 起播 / `436/0` 路线二 / `13,791,272` 音效帧（RMS `0.001727`）/ HTTP 206 `1,302/1,302`（2.55 GB、`peakConnections=1`、`remainingConnections=0`）/ `stall=0`、`underrun=0`、`dup=0`、`active=0`、`NO_LEFTOVER` |
| **`soak-8h`** | `--effects --sdk-route2` | **28,800.07s / 96** | **`76.31 / 82.89 / 88.55`** | **`94.13` / `-0.07`** | **`1.033%` / `3.02/s`**（300.0s→28800.1s） | 曲目 **`160`**、自然接管 **`160`**、起播 **`161`**、`230,400,001` 帧、路线二 **`961/0`**、音效 RMS `0.001726`、HTTP 206 `161/161`（463.69 MB、`peakConnections=1`、`remainingConnections=0`）、`stall=0`、`underrun=0`、`dup=0`、`failEv=0`、`active=0`、`NO_LEFTOVER` |

### 关键趋势与异常说明

1. **`soak-8h` 稳定性与内存**：8 小时（`2026-12-28T06:09:40Z`–`14:09:42Z`）`96/96` 检查点零中断、零崩溃、零重复起播、零停滞、零欠载、零路线二/音效失败、零未释放任务。整组 `footprint` 全程处于 `76.31–94.13 MiB` 区间，96 点均值 `84.42 MiB`、末检查点 `88.55 MiB`，线性最小二乘斜率 **`-0.07 MiB/h`**（本轮未观察到持续增长）。与 `P0-04` Electron 6 进程参考值（`247.55–256.96 MiB`，`hidden=false`）相比，末检查点 `88.55 MiB` 低约 `64.2%–65.5%`（仍仅作参考，正式配对需待等价负载与开盖基线）。
2. **`interact-30m` 内存斜率（需关注）**：高频切源/搜索/切换歌单循环下，`footprint` 由 `84.36 MiB`（cp1）升至 `95.55 MiB`（cp15）、`95.08 MiB`（cp30），峰值 `101.83 MiB`；分段斜率分别为 `0–30m: +24.67 MiB/h`、`10–30m: +21.68 MiB/h`、`15–30m: +18.73 MiB/h`（缓慢趋缓但尚未完全转平）。在 `soak-8h`（单代次不频繁卸载/重选源与重复搜索）中未复现增长，提示增量可能来自高频 `sourceSwitches`（JSC 上下文/线程回收缓存）、`searches` 或 `URLSession` 连接复用缓存，建议在下一轮局部复验中专项定位。
3. **运行期中断记录（诚实留存）**：
   - `interact-30m` 首轮因宿主机服务重启在第 16 分钟中断，未生成 `summary.json` 或终态记录（已有检查点保留于 `perf-raw/C06/interact-30m-partial-restart-*/`：`229` 轮、`459` 起播、`230/0` 路线二、`131.86 → 106.13 → 90.33 MiB`）；当时进程表核查无存活进程，事后审计发现 `/private/tmp/lx-c06-i97j6s` 目录残留并已清理。随后重新跑满完整 30 分钟。
   - `soak-8h` 首次启动现场遇瞬时 `spawnSync inspect ETIMEDOUT`（`NO_LEFTOVER`），第二次启动完整跑满 `28,800.07s`。
4. **负载口径与限制**：
   - 稳态差值 CPU 由首检查点至终态 `proc_pid_rusage` 累计差计算；进程 CPU/唤醒不能换算为瓦特或焦耳，**真实功耗降幅（≥ 30%）仍为 `unmeasured`**。
   - 音效路径当前为离线 PCM16 WAV（8 kHz→64 kHz 8× 插值十段 pop EQ + B05 压缩器，未接混响与硬件输出）；`A08` 路线二当前覆盖 `tx` 非空搜索向量（16 KiB 限额，独立 `JSContext` 隔离于用户脚本 `generation`）；默认无头运行，不涵盖真实 AppKit 窗口显示/隐藏重绘与物理出声。

### 当时的开盖补测（`2026-12-28`，`8e3133ed`）

本轮开盖（`AppleClamshellState=No`，接 `LG FULL HD` `74.97 Hz`，音量 `31%` 非静音）已集中闭环以下补证与缺陷修复，**仍严格止步于 `C06`，不进入 `D01`**：

1. **`A07` `alert-http` 真缺陷已修复并验绿**（提交 `dd215b9b`）：动作回调内 `updateAlert` 随结果回传、UTF-16 代理对安全截断，保留开关/URL 守卫/同代去重/换代拒绝；`LXSourceTests` **124/124**（0 警告），仅 `alert-late` 无在途动作定时器保留为架构差异。
2. **`B03` / `C03` 真实双硬件输出设备切换实机通过**（`perf-raw/B03-openlid/`）：`MacBook Air扬声器`（`uid:BuiltInSpeakerDevice`）→ `LG FULL HD`（`uid:1E6D555B-0000-0000-011A-010380301B78`），`12s`、`EXIT=0`、`outputGeneration=1`、`hostFault=killed`、`sourceRequests=2`、`driverStarts=4`、每首恰好起播 1 次、`NO_LEFTOVER`。
3. **`P0-04` 开盖 Electron 基线采集**（`perf-raw/P0-04-openlid/`，`3,653` 行 JSONL 校验 0 错误、`NO_LEFTOVER`、正式数据目录 `mtime` 未变）：`emptyStartup` `189.04 MiB`（原生 `17.74 MiB`，`-90.6%`）、`coldLaunch` `428.47 ms`（原生 `89.22 ms`，`-79.2%`）、`search20` `38.50 ms`（旧搜索统计已勘误，原生 `6.55 ms`，`-83.0%`；注：已于下文勘误为热搜索 P50 `35.00 ms` / `-81.3%`，`38.50 ms` 为预热首词）、`backgroundSource hidden150` **`246.84 MiB`**（7 进程，对照原生 `full-900s` `88.30 MiB` 为 **`-64.2%`**、`C04` `109.14 MiB` 为 **`-55.8%`**）、`pausedHidden hidden150` `222.68 MiB`（CPU `0.404%`）。
4. **`C05` 开盖三场景冒烟与 `pausedHidden 1×15m` 正式窗口通过**（`perf-raw/C05/openlid-*`，全过 `--paired` 0 错误、`NO_LEFTOVER`）：
   - 原生 `pausedHidden` 正式 **900.06 秒**整组平均 CPU **`0.00148%`**（`3.89 + 9.40 ms`，较 Electron `0.2266%` 低 **`99.3%`**，远优于 `< 0.5%` 目标）、唤醒 `175`（vs `1,630`，`-89.3%`）、`footprint` `157.83 MiB`（vs `219.63 MiB`，`-28.1%`，0 字节增长）。
   - 3 场景 `10s` 短窗：`backgroundSource`（真实扬声器 + `--native-soak`）原生 CPU `0.823%` / `139.49 MiB` vs Electron `1.964%` / `332.87 MiB`；`operationLoop` 原生唤醒 `104` vs Electron `5,874`（`-98.2%`）。
5. **M5 真实 `powermetrics` 解析修复完毕**：已实测通过 `699/699` 真实样本（`Processor usage` 权威读数，忽略 `GPU usage` 异步副读数）。
6. **该构建当时的限制，后续已补静默采集和 60 Hz**：`B07` Electron 仍报 `无可用的静默 Web Audio 输出`（后续修复安全上下文与音频线程采集）；`scroll60`/`scroll120` 因外接显示器刷新率 `74.97 Hz` 未测；旧无窗口交互的内存增量无分进程证据可供追溯。新窗口测量单列于上文。

### 第二轮功率测量（`2026-12-29`，`45ce589e`）

提交 `45ce589e`（主程序 SHA-256 `84dc9eaf404ef5230c1041e6d9b4aaaf8185e93ec75ff903525d916d697b6228`，沙盒 XPC SHA-256 `2abcec2e0af1e027f70078d12595ec280d36b10d94de6666dc09ec9bae797cd1`）完成 `SourceHost` XPC 事务保活、`slicePower()` 全时间线精确整秒段连续性校验与 `electronProbe()` 白名单断言标签修复，通过独立只读 Codex 复审 **`PASS`** 及本地门禁（`verify_xpc.sh`、`swift test` 145/145、`verify_scripts.mjs` 19/19、临时副本 4 模式播放探针）。

本轮记录（详见 [C05 功耗对照](../Performance/C05-energy-comparison.md)）：
- **`verify-handoff-235s`**（235.05s 真实扬声器预检，双端全 `ok`，`NO_LEFTOVER`）：Electron vs 原生 `footprint` `328.96` vs **`87.91 MiB`**（`-73.3%`）、CPU `1.971%` vs **`0.857%`**（`-56.5%`）、唤醒 `1,612` vs **`859`**（`-46.7%`），原生 XPC PID `45778` 跨 4 检查点稳定保活。
- **`formal-bg-3x15m-v2` 原生 `r1 native load`（900.07s 完整硬件长测）`status: "ok"`**：`15/15` 检查点、`5` 首完整播放、`5` 次自然接管、单个 XPC PID `71881` 全程未重启、`stallCount=0`、`duplicateStarts=0`、`footprint` **`98.44 MiB`**（较同轮 Electron `steady` `300.23 MiB` 降 **`-67.2%`**）、CPU **`0.844%`**、唤醒 `1,789`、`exitVerified=true`、`NO_LEFTOVER`。
- **真实 900s M5 `powermetrics` 噪声底验证**：两轮共 5/5 个 900s 空载窗口通过 `alignment: "timestamp"` 对齐，读数分别为首轮 `1.024 W` / `2.775 W`、次轮 `3.181 W` / `6.699 W` / `1.918 W`（单轮波动高达 `4.78 W` / `286.8 J/min`），加上次轮 `powermetrics`（PID `48455`）于 `22:50:38 PST` 停止、Electron `r1 load` 在 `659.4s` 触发 `AssertionError hidden`、以及外部启动 `/Applications/WorkBuddy AI.app`（PID `76509`）触发空载冲突护栏，**`C05` 真实瓦特/焦耳增量降幅 `≥ 30%` 仍诚实保留 `blocked / unmeasured`**。

### 早期验收修复（`2026-12-29`）

针对外部独立验收报告指出的全部 11 项问题逐一核实代码与宿主机复现后，确认 10 项为真实缺陷或报告/采集缺口（`C02` 五万首首开 `254.17 ms` 系既定 Phase 2 原型 JSON 解码适配器边界，留待 `D02` SQLite 替换），已在当前分支完成修复与验证（仍严格止步于 `C06`，未启动 `D01`）：

- **C03 仓库路径启动拒绝（P1）**：`PlayerFiles.swift` 改为精确拦截 `URL.applicationSupportDirectory/lx-music-desktop` 及任意 `library/application support/lx-music-desktop` 序列，保留 `O_NOFOLLOW_ANY`、`..`、NUL、`fstat` 安全校验。
- **C03 带窗口探针退出死锁（P1）**：`AppDelegate.swift` 将 4 处同步 `NSApp.terminate(nil)` 改为先执行幂等 `shutdownSession()` 预清理、再通过 `CFRunLoopPerformBlock` 在主 RunLoop 发起终止（避免占住串行 `DispatchQueue.main` 导致 `_shouldTerminate` 嵌套事件循环死锁）。直接在仓库目录运行 `verify_player.mjs` **全部 5 种模式**（4 种带窗口 + 无头 `--xpc --stream --headless`）均通过且数秒内正常退出。
- **B01 OGG/OGA 定位与多秒 OGG FLAC 提前 EOF（P1）**：实测确认苹果原生 `AVPlayer` 对 14/14 OGG/OGA 中点定位失败，且原生 `AVAudioFile` 对 10 秒 OGG FLAC 在约 `48,128` 帧（1.003s）处提前返回 `eofErr (-39)`、Seek 后仅吐出 `640` 帧。已零第三方依赖修复：`OggStream`（有界 3×4096 帧流式 `AVAudioEngine`）+ `OggFLACDecoder`（零拷贝 `pread` 虚拟原生 `fLaC` + `STREAMINFO` `total_samples` 修补 + `AudioFileOpenWithCallbacks`/`ExtAudioFileWrapAudioFileID`）；该构建曾仅在 macOS 27 启用 `OggStream`，后续已接入 [Objective-C 异常保护](../Compatibility/Audio/output-devices.md)。开盖矩阵 **25/25 全部通过**，10 秒双音调 OGG FLAC 顺序解码精确 `480,000` 帧、中点定位至 `5.0s` 首批送入节点缓冲主频 `880 Hz`。
- **B03 指定设备断开恢复（P1）**：`PlayerAudio.swift` / `PlayerSession.swift` 区分可恢复设备中断（`.disconnected`/`.routeChanged`/`.sleeping`/`.requiresReselection`/`.notReady`），断开后进入 `.paused` 并保留 `PlayerMedia`、游标与进度，绝不静默回退默认扬声器，重连后不自动起播、手动 `setPaused(false)` 可从原进度继续（`deviceDisconnectAndReconnectResumesProgress` 回归通过）。
- **B04 起播前异步窗口风险（潜在）**：`AudioDeviceManager.start(generation:beforePlay:play:)` 与 `LocalPlayer.play(beforeStart:)` 将业务校验同步紧贴实际起播之前（零 `await` 间隔），业务错误原样抛出（`deviceManagerSyncBeforePlay` 回归通过）。
- **A05 HTTP 错误分类（P1）**：`SourceHostEngine.swift` 以不可伪造闭包 `WeakMap` 标记 `lx.request` 产生的四类错误（`ssrfBlocked`/`responseTooLarge`/`timeout`/`network`），`SourceActions.swift` 完整映射回 `SourceErrorCode`（反伪造测试通过）。
- **A07 动作抛错丢失 `updateAlert`（P2）**：`userAPI.dispatch` 捕获异常时保留动作内新产生的 `alert` 随受控错误信封回传，`SourceManager` 仍按开关/URL 守卫/同代去重规则保存（`alertPreservedOnActionError` 通过）。
- **B07 Electron 静默采集**：`b07_electron.cjs` 改为本地 `127.0.0.1` HTTP 安全上下文页 + 音频渲染线程 `AudioWorkletNode`（含 `Number.isFinite` 检测）；重跑 `b07_compare.mjs --electron`（`perf-raw/B07-fixed-final2/`，最终 Release `9564fe9a...`）退出码 **`0`**、`errors: []`、`discontinuities: 0`、`nonFiniteSamples: 0`、原生事件 `0.018 / 0.041 / 0.051 ms` vs 真实 Electron 43.8.13 事件 `p50/p95/max = 0.600 / 1.100 / 1.200 ms`（当时跨口径比较的结论已撤销）、Electron 内部 PCM `p95 = 14.5625 ms`、`overlappingFrames = 8952`；`outputGapP95` / 数字回环 / 物理输出仍诚实保留 `unmeasured`。
- **C05 采集器缺口修复**：`run_c05_energy.mjs` 为 `backgroundSource` 开启 `hidden150` 独立采样，并默认以等价窗口 + 单平台 `kw` `180 ms` 音源脚本 + `120 ms` 媒体首字节延迟 + `OnlineAudioDevicePlayer` 直连网络流启动原生 soak（仅 `--headless-native` 或 `--sdk-route2` 退回 `reference`；`--effects` 与 `--output-uid` 互斥）；正式连续对照的两端共用按歌曲 ID 取址的脚本，按五万首样本中的 `kw` 顺序起播。配对时逐项核对两端 `scriptHash` 与已起播的 `trackIDs`，另校验 `declaredSources == ['kw']`、`directNetworkAudio == true` 与两端 `sourceRequests`/`mediaRequests`/`completedTracks` 差值 `<= 1`；`--check`（含模拟单调时钟调用真实 `measure()` 及不等价反例）与 5s 有窗口 `BuiltInSpeakerDevice` 冒烟均通过。后续双端约 185 秒的低电平功能复测确认了第一次自然切歌时的脚本、曲目和请求数一致，未计入正式功耗配对。
- **P0-04 20 轮基线与 `search20` 勘误**：纠正 `search20` 热搜索 P50 为 **`35.00 ms`**（预热 `38.50 ms` 单列，原生 `6.55 ms` 降幅 `-81.3%`）；补齐 `coldLaunch`（P50 `665.49 ms`）、`firstInstall`（`665.19 ms`）、`open50k`（`20.60 ms`）、`pasteCold`（`176.90 ms`）各 **20/20** 轮开盖样本。
