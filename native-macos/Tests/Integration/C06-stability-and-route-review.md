# C06 稳定性与第一、第二阶段技术路线评审

**评审结论：先补证据或局部修正（暂不进入 D01）。** 原生 macOS 路线在独立启动、内存占用、核心播放/接管、沙盒隔离、音效 DSP 及 8 小时离线连续播放稳定性上均已取得扎实正证据。首轮合盖阶段缺少开盖音频基线、`pausedHidden` CPU 与真实瓦特/焦耳配对数据；后续开盖补证（见第 5–7 节）已补齐 `P0-04` 20 轮基线、`pausedHidden` CPU（`0.00148%` `< 0.5%`）、`A05`/`A07` 与 `B01`/`B03`/`B04`/`B07`/`C03` 缺陷修复，当前主要待闭环项为独占安静桌面下的 `C05` 3×15m 真实 `sudo /usr/bin/powermetrics` 能耗配对（≥ 30%）及正式等价负载 `hidden150` 内存判定。**本阶段严格止步于 `C06`，不启动 `D01`。**

相关报告：[A07 兼容矩阵](../Compatibility/UserAPI/script-compat-matrix.md) · [A08 平台 SDK 三路线](../Compatibility/PlatformSDK/report.md) · [B07 输出质量](../Compatibility/Audio/output-quality.md) · [C03 最小播放器](minimal-player.md) · [C04 内存对照](../Performance/C04-memory-comparison.md) · [C05 功耗对照](../Performance/C05-energy-comparison.md) · [P0-04 基线](../Performance/P0-04-electron-baseline.md)

## 当前复验入口

以下第 1 至 7 节是早期构建记录。原 8 小时连播采用离线 PCM，30 分钟交互没有窗口。两者均不满足 [冻结测量规范](../Compatibility/Contracts/benchmark-spec.md) 的正式场景。所有短测、无设备连播和无窗口交互均输出 `scenario: diagnostic`，退出码 0 只说明对应模式的核验通过。

- 在原生目录执行 `node Tests/Integration/run_c06_stability.mjs --mode soak --output-uid '<指定的设备 UID>' --sdk-route2`。会向指定设备输出 8 小时合成信号。检查每个检查点的设备选择、直接网络流、时钟和交接帧数。末段按真实设备时钟和最多三块预读分别核实。硬件与离线音效互斥。
- 执行 `node Tests/Integration/run_c06_stability.mjs --mode interact --effects --sdk-route2`，在空闲桌面运行 30 分钟。使用实际 AppKit 窗口，预热“曲目 4567”后核对 20 次换词，随后切歌，进入隔离的空收藏单再返回，隐藏与恢复窗口，切换音源。恢复原单时保留搜索索引。该路径仍以离线 PCM 验证音效。加 `--headless` 仅作无窗口诊断。
- 两个入口均支持 `--quick`。本次短测验证了指定硬件直接输出，以及带窗口的 5 轮、105 次搜索、10 次起播。未据此重新判定长时内存斜率或 8 小时稳定性。

## 1. 候选身份与硬门禁核验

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

## 2. 候选实测结果（同一 Release 构建 `cf50e9ae...`）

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

## 3. 阶段一/二全部 27 项任务证据总览

| 分组 | 完成情况 | 关键已核实证据 |
| --- | --- | --- |
| `P0` 基线与契约 | `5/6 verified`（`P0-04 blocked`） | `P0-01` 452 行矩阵 0 未分配；`P0-02` 原生工程与生命周期；`P0-03` 64/64 SHA-256 共享样本；`P0-05` `BenchmarkSample` 契约与校验；`P0-06` 19/19 性能脚本；`P0-04` 部分基线已采（冷启动 `353.31 ms`、`open50k` `14.60 ms`、`scroll60` `660/1201` 帧超时、`hidden-150` 6 进程参考 `247.55–256.96 MiB`），音频与能耗受合盖/无 `sudo powermetrics` 阻塞 |
| `A` 自定义音源与平台 SDK | `8/8 verified` | `A01` 208/208 协议；`A02–A06` 隔离沙盒 XPC（`app-sandbox=true`、禁用 `WebAssembly`、156 加密向量 + zlib 炸弹拒绝、反向 HTTP 与取消隔离）；`A07` 116 条兼容矩阵（22 回放 `17 pass / 1 diff / 4 unavail`，85 合成 `79 pass / 5 diff / 1 unavail`，9 生态缺口 `unmeasured`，**查明真缺陷：post-`inited` 异步 `updateAlert` 丢失**）；`A08` 三路线对照（推荐路线二：系统 JSC 复用 JS，`11.24 MiB`，已验证可运行于沙盒 XPC 内） |
| `B` 原生音频与音效 | `7/7 verified` | `B01` 25/25 `AVAudioFile`（含 6/6 `length==0` OGG/OGA FLAC）；`B02` 31/31 在线流（PCM16 WAV / 5 MiB）；`B03` 25/25 设备管理（`id=71` 枚举，物理双设备待测）；`B04` 30/30（92 用例）预载交接；`B05` 120/120 音效（9/9 EQ 误差 `3.57e-7 dB`、13/13 WAV IR）；`B06` 138/138 在线组合音效（`cpuRTF=0.062`）；`B07` 6/6（8 用例）四层分离（`+7st` 原生频偏 `+0.00003 Hz` vs 旧版 `+3.401 Hz`，交接事件 P95 比 Node 代理高 `0.016376 ms` 未达“不劣于”目标，电子回环/物理输出 `unmeasured`） |
| `C` 集成与资源测量 | `4/6 verified`（`C05 blocked`，`C06` 待合入核验后更新为 `5/6`） | `C01` 空窗 `17.52 MiB`、冷启动 P50 `89.22 ms`；`C02` `search20` P50 `6.55 ms` / P95 `9.40 ms`（`open50k` 含 14 MiB JSON 解码 `254.17 ms`）；`C03` 集成最小播放器（4 模式全通）；`C04` `emptyStartup` `17.74 MiB`、`search20` 稳态 `143.99 MiB` / 峰值 `146.66 MiB`、XPC 仅 `4.53–4.64 MiB`、`hidden150` 参考降幅 `55.9%–69.5%`；`C05` 功耗脚本审查闭环与三场景短窗冒烟完成（真实瓦特/焦耳与开盖配对待测）；`C06` 本报告 |

## 4. 对照《第一轮决策》与门槛判定

| 验收门槛 | 实测状态 | 判定 |
| --- | --- | --- |
| 整组内存下降 ≥ 50%（主对照：50k 未搜索后台播放 `hidden150`） | 原生 `C06` 全候选 `full-900s` 稳态 `88.30 MiB`、`soak-8h` 末检查点 `88.55 MiB`（96 点均值 `84.42 MiB`；`C04` 150s `stream` `109.14 MiB`）；对比 `P0-04` 6 进程参考 `247.55–256.96 MiB` 低约 `64.2%–65.6%`（`C04` 参考 `55.9%–57.5%`） | **参考降幅超过门槛，正式判定未测** |
| 后台播放每分钟增量能耗下降 ≥ 30% | 缺 `sudo /usr/bin/powermetrics` 真实瓦特/焦耳采样与开盖 Electron 音频 IO 基线 | **`unmeasured`（未达标前提条件未满足）** |
| 后台暂停整组平均 CPU < 单核 0.5% | 合盖下原生窗口不可见，`pausedHidden` 未拿到正式读数（参考：`backgroundSource` 无音效 `base-180s` 稳态仅 `0.352%`） | **`unmeasured`（待开盖复测）** |
| 8 小时连续播放无崩溃、异常停播或错误外放 | `soak-8h` `28,800.07s`、`96/96` 检查点、`160` 首、`0` 异常、`NO_LEFTOVER`（无物理出声录制） | **核心达标（离线流与控制层）** |
| 核心自定义音源与平台 SDK 可行性 | 隔离沙盒 XPC 运行稳定、主程序零 `JavaScriptCore`、`A08` 路线二实测通过；`A07` 存在 post-`inited` 异步 `updateAlert` 丢失缺陷 | **基本可行，1 项真缺陷待修** |

### 最终路线建议：**先补证据或局部修正（暂不启动 D01）**

按照 [重构计划](../../../doc/macos-native-rewrite-plan.md#第一轮决策) 第 2 条，**在“能耗降幅 ≥ 30%”尚无真实功率读数、且 `P0-04` 音频基线与 `pausedHidden` 待开盖补齐之前，不得直接宣称全部达标或提前进入 `D01`**；同时鉴于原生原型在内存（稳态 `76–95 MiB`）、延迟（冷启动 `89 ms`、`search20` `6.55 ms`）、架构隔离（主程序零 `JavaScriptCore`、XPC 仅 `4.5 MiB`）与 8 小时稳定性（`-0.07 MiB/h`）上的突出表现，**也不建议暂停或放弃原生路线**。

进入 `D01` 决策前按计划上限（最多两轮针对性优化与补证）需完成以下补证与修正：
1. **开盖 + 用户远程终端 `sudo /usr/bin/powermetrics` + 等价负载对齐**：补齐 `C05` 双端连续 15 分钟等价负载（消除 `C03` 160 秒分片、脚本/请求序列及输出条件差异），再完成 `P0-04` 可见窗口/音频基线、`C02` 首帧与 60 Hz 滚动、`B07` Electron 音频输出对照，以及 `C05` 正式 3×15 分钟双端配对能耗与 `pausedHidden` 暂停 CPU 测定（安全单行命令见 [C05 报告](../Performance/C05-energy-comparison.md#外部功率采样)，严禁使用 `sudo node` 或在对话中输入密码）。
2. **定位 `interact-30m` 高频循环内存缓慢爬升**（`+18.73–24.67 MiB/h`）：拆分 `sourceSwitches`、`searches` 与 `URLSession` 复用对内存的影响，确认是固定上限缓存还是可回收泄漏。
3. **修复 `A07` 真缺陷**：补修 `inited` 之后延迟异步触发 `updateAlert` 在 `SourceManager` 丢失的问题并补充回归测试。
4. **登记并在后续阶段（如获准进入）验收的长期未测边界**：数字音频回环与物理出声录制、120 Hz ProMotion 滚动、真实外网第三方自定义音源脚本、MP3/FLAC/M4A/OGG/OGA 在线流式音效增量解码、以及 `prototypeFixtureAdapter` 替换为主库 SQLite 后的 `open50k` 时延与内存压测。

## 5. 开盖补证与局部修正更新（`2026-12-28`，`8e3133ed`）

本轮开盖（`AppleClamshellState=No`，接 `LG FULL HD` `74.97 Hz`，音量 `31%` 非静音）已集中闭环以下补证与缺陷修复，**仍严格止步于 `C06`，不进入 `D01`**：

1. **`A07` `alert-http` 真缺陷已修复并验绿**（提交 `dd215b9b`）：动作回调内 `updateAlert` 随结果回传、UTF-16 代理对安全截断，保留开关/URL 守卫/同代去重/换代拒绝；`LXSourceTests` **124/124**（0 警告），仅 `alert-late` 无在途动作定时器保留为架构差异。
2. **`B03` / `C03` 真实双硬件输出设备切换实机通过**（`perf-raw/B03-openlid/`）：`MacBook Air扬声器`（`uid:BuiltInSpeakerDevice`）→ `LG FULL HD`（`uid:1E6D555B-0000-0000-011A-010380301B78`），`12s`、`EXIT=0`、`outputGeneration=1`、`hostFault=killed`、`sourceRequests=2`、`driverStarts=4`、每首恰好起播 1 次、`NO_LEFTOVER`。
3. **`P0-04` 完整开盖 Electron 基线已采齐**（`perf-raw/P0-04-openlid/`，`3,653` 行 JSONL 校验 0 错误、`NO_LEFTOVER`、正式数据目录 `mtime` 未变）：`emptyStartup` `189.04 MiB`（原生 `17.74 MiB`，`-90.6%`）、`coldLaunch` `428.47 ms`（原生 `89.22 ms`，`-79.2%`）、`search20` `38.50 ms`（原生 `6.55 ms`，`-83.0%`；注：已于第七节勘误为热搜索 P50 `35.00 ms` / `-81.3%`，`38.50 ms` 为预热首词）、`backgroundSource hidden150` **`246.84 MiB`**（7 进程，对照原生 `full-900s` `88.30 MiB` 为 **`-64.2%`**、`C04` `109.14 MiB` 为 **`-55.8%`**）、`pausedHidden hidden150` `222.68 MiB`（CPU `0.404%`）。
4. **`C05` 开盖三场景冒烟与 `pausedHidden 1×15m` 正式窗口通过**（`perf-raw/C05/openlid-*`，全过 `--paired` 0 错误、`NO_LEFTOVER`）：
   - 原生 `pausedHidden` 正式 **900.06 秒**整组平均 CPU **`0.00148%`**（`3.89 + 9.40 ms`，较 Electron `0.2266%` 低 **`99.3%`**，远优于 `< 0.5%` 目标）、唤醒 `175`（vs `1,630`，`-89.3%`）、`footprint` `157.83 MiB`（vs `219.63 MiB`，`-28.1%`，0 字节增长）。
   - 3 场景 `10s` 短窗：`backgroundSource`（真实扬声器 + `--native-soak`）原生 CPU `0.823%` / `139.49 MiB` vs Electron `1.964%` / `332.87 MiB`；`operationLoop` 原生唤醒 `104` vs Electron `5,874`（`-98.2%`）。
5. **M5 真实 `powermetrics` 解析修复完毕**：已实测通过 `699/699` 真实样本（`Processor usage` 权威读数，忽略 `GPU usage` 异步副读数）。
6. **其余未解除项**：`B07` Electron 仍报 `无可用的静默 Web Audio 输出`（需虚拟静音设备）；`scroll60`/`scroll120` 因外接显示器刷新率 `74.97 Hz` 未测；`interact-30m` 高频切源/搜索 `+18.73–24.67 MiB/h` 增量待专项定位。

## 6. `C05-round2` 收口与最终技术路线评审建议（`2026-12-29`，`45ce589e`）

提交 `45ce589e`（主程序 SHA-256 `84dc9eaf404ef5230c1041e6d9b4aaaf8185e93ec75ff903525d916d697b6228`，沙盒 XPC SHA-256 `2abcec2e0af1e027f70078d12595ec280d36b10d94de6666dc09ec9bae797cd1`）完成 `SourceHost` XPC 事务保活、`slicePower()` 全时间线精确整秒段连续性校验与 `electronProbe()` 白名单断言标签修复，通过独立只读 Codex 复审 **`PASS`** 及本地门禁（`verify_xpc.sh`、`swift test` 145/145、`verify_scripts.mjs` 19/19、临时副本 4 模式播放探针）。

最新实证（详见 [C05 功耗对照](../Performance/C05-energy-comparison.md)）：
- **`verify-handoff-235s`**（235.05s 真实扬声器预检，双端全 `ok`，`NO_LEFTOVER`）：Electron vs 原生 `footprint` `328.96` vs **`87.91 MiB`**（`-73.3%`）、CPU `1.971%` vs **`0.857%`**（`-56.5%`）、唤醒 `1,612` vs **`859`**（`-46.7%`），原生 XPC PID `45778` 跨 4 检查点稳定保活。
- **`formal-bg-3x15m-v2` 原生 `r1 native load`（900.07s 完整硬件长测）`status: "ok"`**：`15/15` 检查点、`5` 首完整播放、`5` 次自然无缝接管、单个 XPC PID `71881` 全程未重启、`stallCount=0`、`duplicateStarts=0`、`footprint` **`98.44 MiB`**（较同轮 Electron `steady` `300.23 MiB` 降 **`-67.2%`**）、CPU **`0.844%`**、唤醒 `1,789`、`exitVerified=true`、`NO_LEFTOVER`。
- **真实 900s M5 `powermetrics` 噪声底验证**：两轮共 5/5 个 900s 空载窗口通过 `alignment: "timestamp"` 对齐，读数分别为首轮 `1.024 W` / `2.775 W`、次轮 `3.181 W` / `6.699 W` / `1.918 W`（单轮波动高达 `4.78 W` / `286.8 J/min`），加上次轮 `powermetrics`（PID `48455`）于 `22:50:38 PST` 停止、Electron `r1 load` 在 `659.4s` 触发 `AssertionError hidden`、以及外部启动 `/Applications/WorkBuddy AI.app`（PID `76509`）触发空载冲突护栏，**`C05` 真实瓦特/焦耳增量降幅 `≥ 30%` 仍诚实保留 `blocked / unmeasured`**。

### 更新后最终技术路线评审建议（严禁未经授权启动 `D01`）

**27 项授权任务已完成 `25/27 verified`**（仅 `P0-04` 与 `C05` 因上述外部环境与显示器刷新率保留 `blocked`）。对照阶段一/二全部实证结果：

- **内存与启动**：空窗 `17.74` vs `189.04 MiB`（`-90.6%`）；冷启动 `89.22` vs `428.47 ms`（单样本；20 轮补测见第七节与 P0-04 报告）；`search20` `6.55` vs `35.00 ms`（`-81.3%`，原 `38.50 ms` / `-83.0%` 已勘误为预热首词）；后台播放参考降幅为 **`-64.2%` 至 `-67.2%`**（`88.30–98.44` vs `246.84–300.23 MiB`，**参考降幅超过 `≥ 50%` 门槛，但因采样时点不同且次轮 Electron 负载失败，正式等价负载 `hidden150` 判定仍为未测**）。
- **暂停与后台 CPU**：`pausedHidden` 15 分钟正式窗原生整组平均 CPU **`0.00148%`**（较 Electron `0.2266%` 降 **`-99.3%`**，远优于 `< 0.5%`）；900s 后台硬件播放原生 **`0.844%`**。
- **稳定性与架构隔离**：8 小时连播 `160` 首零异常（`-0.07 MiB/h`）；900s 硬件连播 XPC 单 PID 零重启；主程序零 `JavaScriptCore`、`LXSourceHost.xpc` 严格 App Sandbox、`A08` 路线二实测通过、`A07` `alert-http` 真缺陷已修复。
- **未闭环硬门槛**：正式等价负载 `hidden150` 整组内存判定（当前参考降幅已超 `50%`）、非独占桌面噪声下的 **`C05` 3×15m 真实瓦特/焦耳 `≥ 30%`**，以及 `P0-04` 的 60/120 Hz 固定刷新率滚动。

**建议**：原生 macOS 技术路线工程可行性已得到充分验证，**建议在用户明确确认后进入第三阶段（`D01` 起正式迁移）**；若要求在进入 `D01` 前正式闭环 `≥ 50%` 等价负载内存与 `≥ 30%` 真实瓦特/焦耳硬门槛，采集器双端窗口/脚本延迟对齐及 `B07` Electron 静默输出采集已完成修复（见第 7 节），只需在独占静置桌面补跑 1 次完整 3.5 小时 `formal-bg-3x15m` 复验后再启动 `D01`。阶段三需持续跟踪四项已知事项：`interact-30m` 高频切源/搜索 `+18.73–24.67 MiB/h` 内存斜率归因、`alert-late` 40 ms 无在途动作异步提示、`B07` 虚拟/物理数字回环输出间隙、`P0-04` 60/120 Hz 固定刷新率滚动对照。

## 7. Claude 验收复核与缺陷修复闭环（`2026-12-29`）

针对外部独立验收报告指出的全部 11 项问题逐一核实代码与宿主机复现后，确认 10 项为真实缺陷或报告/采集缺口（`C02` 五万首首开 `254.17 ms` 系既定 Phase 2 原型 JSON 解码适配器边界，留待 `D02` SQLite 替换），已在当前分支完成修复与验证（仍严格止步于 `C06`，未启动 `D01`）：

- **C03 仓库路径启动拒绝（P1）**：`PlayerFiles.swift` 改为精确拦截 `URL.applicationSupportDirectory/lx-music-desktop` 及任意 `library/application support/lx-music-desktop` 序列，保留 `O_NOFOLLOW_ANY`、`..`、NUL、`fstat` 安全校验。
- **C03 带窗口探针退出死锁（P1）**：`AppDelegate.swift` 将 4 处同步 `NSApp.terminate(nil)` 改为先执行幂等 `shutdownSession()` 预清理、再通过 `CFRunLoopPerformBlock` 在主 RunLoop 发起终止（避免占住串行 `DispatchQueue.main` 导致 `_shouldTerminate` 嵌套事件循环死锁）。直接在仓库目录运行 `verify_player.mjs` **全部 5 种模式**（4 种带窗口 + 无头 `--xpc --stream --headless`）均通过且数秒内正常退出。
- **B01 OGG/OGA 定位与多秒 OGG FLAC 提前 EOF（P1）**：实测确认苹果原生 `AVPlayer` 对 14/14 OGG/OGA 中点定位失败，且原生 `AVAudioFile` 对 10 秒 OGG FLAC 在约 `48,128` 帧（1.003s）处提前返回 `eofErr (-39)`、Seek 后仅吐出 `640` 帧。已零第三方依赖修复：`OggStream`（有界 3×4096 帧流式 `AVAudioEngine`）+ `OggFLACDecoder`（零拷贝 `pread` 虚拟原生 `fLaC` + `STREAMINFO` `total_samples` 修补 + `AudioFileOpenWithCallbacks`/`ExtAudioFileWrapAudioFileID`）；因 macOS 14–26 尚缺 ObjC `@try/@catch` 桥接，`OggStream` 路由现限定于 `macOS 27.0+`（旧系统沿用 `AVPlayer` 待阶段三接入）。开盖矩阵 **25/25 全部通过**，10 秒双音调 OGG FLAC 顺序解码精确 `480,000` 帧、中点定位至 `5.0s` 首批送入节点缓冲主频 `880 Hz`。
- **B03 指定设备断开恢复（P1）**：`PlayerAudio.swift` / `PlayerSession.swift` 区分可恢复设备中断（`.disconnected`/`.routeChanged`/`.sleeping`/`.requiresReselection`/`.notReady`），断开后进入 `.paused` 并保留 `PlayerMedia`、游标与进度，绝不静默回退默认扬声器，重连后不自动起播、手动 `setPaused(false)` 可从原进度继续（`deviceDisconnectAndReconnectResumesProgress` 回归通过）。
- **B04 起播前异步窗口风险（潜在）**：`AudioDeviceManager.start(generation:beforePlay:play:)` 与 `LocalPlayer.play(beforeStart:)` 将业务校验同步紧贴实际起播之前（零 `await` 间隔），业务错误原样抛出（`deviceManagerSyncBeforePlay` 回归通过）。
- **A05 HTTP 错误分类（P1）**：`SourceHostEngine.swift` 以不可伪造闭包 `WeakMap` 标记 `lx.request` 产生的四类错误（`ssrfBlocked`/`responseTooLarge`/`timeout`/`network`），`SourceActions.swift` 完整映射回 `SourceErrorCode`（反伪造测试通过）。
- **A07 动作抛错丢失 `updateAlert`（P2）**：`userAPI.dispatch` 捕获异常时保留动作内新产生的 `alert` 随受控错误信封回传，`SourceManager` 仍按开关/URL 守卫/同代去重规则保存（`alertPreservedOnActionError` 通过）。
- **B07 Electron 静默采集**：`b07_electron.cjs` 改为本地 `127.0.0.1` HTTP 安全上下文页 + 音频渲染线程 `AudioWorkletNode`（含 `Number.isFinite` 检测）；重跑 `b07_compare.mjs --electron`（`perf-raw/B07-fixed-final2/`，最终 Release `9564fe9a...`）退出码 **`0`**、`errors: []`、`discontinuities: 0`、`nonFiniteSamples: 0`、原生事件 `0.018 / 0.041 / 0.051 ms` vs 真实 Electron 43.8.13 事件 `p50/p95/max = 0.600 / 1.100 / 1.200 ms`（`vsElectronEventP95 = -1.059 ms`, `noWorse: true`）、Electron 内部 PCM `p95 = 14.5625 ms`、`overlappingFrames = 8952`；`outputGapP95` / 数字回环 / 物理输出仍诚实保留 `unmeasured`。
- **C05 采集器缺口修复**：`run_c05_energy.mjs` 为 `backgroundSource` 开启 `hidden150` 独立采样，并默认以等价窗口 + 单平台 `kw` `180 ms` 音源脚本 + `120 ms` 媒体首字节延迟 + `OnlineAudioDevicePlayer` 直连网络流启动原生 soak（仅 `--headless-native` 或 `--sdk-route2` 退回 `reference`；`--effects` 与 `--output-uid` 互斥）；正式连续对照的两端共用按歌曲 ID 取址的脚本，按五万首样本中的 `kw` 顺序起播。配对时逐项核对两端 `scriptHash` 与已起播的 `trackIDs`，另校验 `declaredSources == ['kw']`、`directNetworkAudio == true` 与两端 `sourceRequests`/`mediaRequests`/`completedTracks` 差值 `<= 1`；`--check`（含模拟单调时钟调用真实 `measure()` 及不等价反例）与 5s 有窗口 `BuiltInSpeakerDevice` 冒烟均通过。后续双端约 185 秒的低电平功能复测确认了第一次自然切歌时的脚本、曲目和请求数一致，未计入正式功耗配对。
- **P0-04 20 轮基线与 `search20` 勘误**：纠正 `search20` 热搜索 P50 为 **`35.00 ms`**（预热 `38.50 ms` 单列，原生 `6.55 ms` 降幅 `-81.3%`）；补齐 `coldLaunch`（P50 `665.49 ms`）、`firstInstall`（`665.19 ms`）、`open50k`（`20.60 ms`）、`pasteCold`（`176.90 ms`）各 **20/20** 轮开盖样本。

**仍保留的外部/Phase 3 事项**：`C05` 独占安静桌面 `sudo /usr/bin/powermetrics` 3×15m 正式能耗配对、`P0-04` 60/120 Hz 固定刷新率滚动、`B07` 虚拟/物理数字回环输出间隙、`C02` `254.17 ms` JSON 原型待 `D02` SQLite 替换、以及 `interact-30m` `+18.73–24.67 MiB/h` 归因与 `alert-late`。
