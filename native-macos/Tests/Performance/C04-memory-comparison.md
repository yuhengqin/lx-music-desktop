# C04 整组物理内存对照

当前 `open50k` 与 `search20` 使用 [C02 分页样本](../../Scripts/README.md#c02-原生大列表)，记录分页清单摘要，统一使用“曲目”搜索词。本次带窗口短测七个场景均正常退出，首开报告后 3 个驻留点的中位数为 79.50 MiB，换词窗口 6 个有效点的中位数为 82.96 MiB。短测不用于后台正式配对。下列历史值来自整表 JSON 适配器。主场景按相同整表快照、脚本、媒体和窗口进行的配对统计见 [C05](C05-energy-comparison.md)。

**宿主机安静窗口串行实测已完成**（归档 `perf-raw/C04/`，`24` 行 JSONL 通过 `validate_benchmark_jsonl.mjs` 契约校验，0 错误，无残留进程）。因 `P0-04` Electron 合盖时 `hidden=false, trims=0` 且 `C03` 探针先搜 `Track` 再切至本地 `local_5` 后隐藏，当前用于正式配对判定的样本数仍为 `0`；以下为同口径参考对照。

[计划与验收目标](../../../doc/macos-native-rewrite-plan.md#性能对照与验收目标) · [P0-05 测量规范](../Compatibility/Contracts/benchmark-spec.md) · [P0-04 Electron 基线](P0-04-electron-baseline.md) · [C03 播放器](../Integration/minimal-player.md)

## 独立测量后台内存

在仓库根执行以下命令，传入已打包的 Release 对应的提交号。例子使用当前 HEAD 和内置扬声器，须核对它是当前非静音默认设备。会向设备输出合成信号。

```sh
node native-macos/Tests/Performance/run_c05_energy.mjs --memory-only \
  --output-uid BuiltInSpeakerDevice --pairs 3 --commit "$(git rev-parse HEAD)"
```

复用 C05 的隔离生产构建、同一份五万首快照、单平台脚本、受控延迟与 180 秒媒体。两端按轮轮换先后顺序。以实际窗口隐藏就绪为起点，独立取第 5、60、150 秒的整组占用。每个时间点都核对进程身份，超出 250 ms 的点不参与统计。每端应只起播一次 `kw_0`，取址和媒体请求各一次。双端按轮计算降幅，再取中位数。缺少窗口、设备、同一脚本或相同负载时排除该对。原始记录含各 PID 的字节数，标准 JSONL 只报整组值。此入口不采功率，保留四个 `unmeasured` 能耗窗口位置。C05 短测仍只作诊断。

## 宿主机复测

在仓库根目录使用同一台 Mac、已登录桌面、无调试器的 arm64 Release 包。停止其他基准与构建，固定电源、温度、屏幕及输出设备条件，不操作窗口。各次运行使用仓库外不同的空目录。

```sh
P=native-macos/Tests/Performance/run_c04_memory.mjs
A=native-macos/.derived-data/Build/Products/Release/LXMusic.app
C=native-macos/Tests/Compatibility/Contracts/validate_benchmark_jsonl.mjs
node --check "$P"
node "$P" --check --app "$A" --electron-raw "$ORCH/perf-raw/P0-04"
node "$P" --quick --app "$A" --out "$ORCH/perf-raw/C04-smoke"
node "$P" --app "$A" --out "$ORCH/perf-raw/C04"
node "$C" "$ORCH/perf-raw/C04/samples.jsonl"
```

- `--check` 使用合成进程表、Range 响应体与合成样本自检，传入 `--app` 时也验证副本、签名、XPC 权限和随包样本。它不启动播放器，不保留合成归档。
- 正式运行默认读取 P0-04 表格。可追加 `--electron-raw "$ORCH/perf-raw/P0-04"`，按 `legacy/<场景>/round-1/raw.json` 中 6 个 PID 的原始字节重算。与表格两位小数间可能有舍入差异。
- 默认将当前 Git HEAD 记为构建提交。复用其他提交构建的包时须传 `--commit <构建哈希>`，同时核对 `summary.json` 中的主程序 SHA-256。省略 `--out` 时打印单独创建的结果目录。
- 默认三个播放器进程依次各驻留 155 秒。可追加 `--with-window` 再运行一次带窗口的流模式。冒烟各驻留 8 秒，只采隐藏 5 秒，60、150 秒标为未测。所有模式均不修改系统音量。
- `ditto` 把应用复制到 `os.tmpdir()` 的独占目录，避开路径分量 `lx-music-desktop`。每个探针使用不同的 `LX_NATIVE_DATA_DIR`。退出、超时、SIGINT 或 SIGTERM 时关闭回环服务、回收进程组，复核登记的 XPC 和辅助进程，最后删除临时包及数据。核对每个已启动进程的 `exitVerified`。清理失败停止后续启动，强杀采集器或断电需人工复核。

| 本轮条件 | 实测记录 |
| --- | --- |
| 日期、Mac 型号、内存、系统、构建提交、包摘要 | `2026-12-28T03:04:57Z`，Apple M5、16 GiB、macOS 27.0（arm64），HEAD `0e1b90ff`，主程序 SHA-256 `288f4d04…0a9df62`，样本清单 `b743d945…ec24` |
| 电源、热状态、开合盖、亮度、刷新率、窗口可见性 | 环境背景：AC 电源、`AppleClamshellState=Yes`（合盖）、`60.002 Hz`、无头探针模式（本轮归档未单独保存环境探测快照） |
| 输出设备、音量、媒体及脚本版本、请求顺序 | 离线 PCM（`180.wav` 驻留、`20.wav` 随包校验 + `scripts/valid.js`），受控回环 `127.0.0.1` Range 206 |
| 原始目录、有效数、失败数、取消数、未测数及原因 | `perf-raw/C04/`，**6/6 场景 ok**，`24` 行 JSONL 全校验通过（16 `ok` / 8 `unmeasured`），55 份 `footprint` 原始转储，0 残留进程 |

## 整组结果

单位为 MiB。按 5、60、150 秒顺序填写，另列实际时点、进程数和异常。原生前台 `foreground50k` 在 JSONL 中使用冻结场景 `open50k` 与 `search20`。

| 负载与观测点 | Electron v0.0.13 `262f1c35` | 原生 Release | 目标及判定 |
| --- | --- | --- | --- |
| 空库 `emptyStartup/hidden6` | 未测（等待隐藏超时） | **`17.74 MiB`**（1 进程，0 XPC/音频） | `≤ 60` **通过**（留白 42.26 MiB） |
| 仅打开五万首 `open50k` 稳定 / 峰值 | 无同口径数据 | 窗口内 **`143.94`** / **`143.94 MiB`**（`prototypeFixtureAdapter`；末次退出点 `0.72` 已排除） | 单列 JSON 原型装载成本 |
| 浏览及换词 `search20` 稳定 / 峰值 | 无同口径数据 | 窗口内 **`143.99`** / **`146.66 MiB`**（窗口外收尾点 `148.02`） | 稳定 `≤ 150` **通过**（预期 D02 SQLite 分页可继续降低） |
| `legacy/paused` 对 `pausedHidden` | 319.20 / 283.41 / 253.29 | 未测 | 缺少暂停驻留探针 |
| `legacy/playingNoSearch` 对 C03 流模式隐藏点（2 进程） | 298.41 / 273.12 / 247.55 | `130.11 / 109.16 / `**`109.14 MiB`**（`main 104.61 + XPC 4.53`） | 参考降幅 **`56.4% / 60.0% / 55.9%`**（**参考降幅超过 50%，正式判定未测**；`109.14` 较 `100 MiB` 绝对值高 `9.14 MiB`） |
| `legacy/playing` 对同一组 C03 隐藏点（2 进程） | 319.63 / 284.24 / 256.96 | `130.11 / 109.16 / `**`109.14 MiB`**（`main 104.61 + XPC 4.53`） | 参考降幅 **`59.3% / 61.6% / 57.5%`**（**参考降幅超过 50%，正式判定未测**） |
| 对照：XPC + 内存 WAV（2 进程 `hidden5/60/150`） | 同上参考 | `128.66 / 128.55 / `**`78.36 MiB`**（`main 73.83 + XPC 4.53`） | 参考降幅 **`68.3%–69.5%`**（`hidden150 ≤ 100 MiB`） |
| 对照：内存替身 + 内存 WAV（1 进程 `hidden5/60/150`） | — | `123.24 / 123.22 / 102.30 MiB` | 单进程基线 |
| 正式 `backgroundSource/hidden150` | 未测 | 未测 | `≤ 100`，配对降幅 `≥ 50%`（待 C03/C06 补纯后台在线负载） |
| 窗口释放后 `reopen` 内存 / 延迟 | 无等价数据 | 未测 | 等待真实释放、重开和可见回调 |

P0-04 的三组 legacy 进程在合盖环境下均为 `hidden=false`、`trims=0`，末尾回收断言失败。旧入口静音且未加载同一音源窗口。两行播放参考共用一次原生测量，不能算两对样本。`comparisons` 按各点计算 `100 × (1 − 原生整组字节 / Electron 整组字节)`，保留负值。正式复测须同轮双端同条件成功，按轮求降幅再列中位数、范围、有效对数和排除原因。

## 采样和增量归因

`samples.jsonl` 只写 BenchmarkSample v1。`summary.json` 保存参数、探针报告、时钟、观测窗口、RSS、门槛、参考降幅及有符号差值。`footprints/*.txt` 保存各成功点的原始工具 JSON 和归属明细。单端校验通过只说明契约成立，不能代替双端配对或性能验收。

每点按主进程组、临时包路径、`LX_PLAYER_XPC_PID` 和父子关系递归枚举，含专用 GPU、音频与其他辅助进程。仅凭系统服务名无法归属的进程不计入。采样器和 HTTP 服务在应用组之外。按唯一 PID 一次调用 [footprint.mjs](../../Scripts/footprint.mjs)，只加 `proc.footprint` 后除以 1048576（注：全部 7 个双进程点中，唯一 PID 求和均比 `footprint` 工具报告的去重 `total footprint` 高 `49,152 B / 0.047 MiB` 共享 dirty 页，例如 `stream hidden150` 为 `109.14` vs `109.10 MiB`、`xpc hidden150` 为 `78.36` vs `78.31 MiB`；此处按 P0-05 冻结口径与 Electron 保持一致）。缺 PID 时该点失败。共享页、压缩页、堆及分类不再累加。RSS 为枚举时的旁证，可能重复计算共享页。

- 启动探针在可交互和确认隐藏 6 秒后分别采样。列表探针用管道往返中点校准，复用 `listReadings` 验证五万首、跨页浏览、预热 4567 及 4568 至 4587 的 20 次换词。操作期间每次采样后间隔 25 ms 取下一点。`open50k` 通过 `sync-memory` 握手在时延报告后继续保留窗口，按 200 ms 间隔取三次驻留值再发出 `finish`，避免首开加速后只取到一个完整点。峰值覆盖首行就绪至最后一次完整采样，稳定值取报告后驻留样本的中位数。`search20` 仍以首行至收到报告为窗口。完整点少于两个时稳定值未测。缺显示回调时保留 `frameReason`，不能据此确认画面呈现。D02 正式 SQLite 需另测。
- 播放器收到 stderr 的完整 `hidden` 标记后，按采集器单调时钟独立定时，提前约 50 ms 枚举进程。保存标记原值、接收时间、实际调用时间、偏差与结束时间。单向管道传递延迟未知，偏离接收端目标 250 ms 及以上记失败。避免跨时钟原点相减。
- 受控服务仅监听 `127.0.0.1` 随机端口，只响应固定域名的 `/media.wav`，使用随包 `runtime/180.wav`。每首先 200，再从字节 2800044 定位至最后 5 秒并返回 206。传输中另采整组，采样跨出 Range 窗口时该项未测。

| 对照差值，前项减后项 | 整组 / RSS 增量 | 解释限制 |
| --- | --- | --- |
| 可交互空窗 − 隐藏 6 秒 | `+0.03 MiB` / `-0.13 MiB` | 含窗口及图形缓冲变化 |
| 仅打开五万首 − 空窗，搜索预热前另列 | **`+126.17 MiB`** / `+139.39 MiB`（预热前 `+126.22 MiB`） | 主要为 14 MiB JSON 解码、`prototypeFixtureAdapter` 对象数组与 UTF-8 索引（预期 D02 SQLite 分页可继续降低） |
| 浏览搜索全窗口中位数 − 预热前中位数 | `0.00 MiB` / `0.00 MiB` | 全窗口 19 点中 16 点位于预热前，不能据此断定搜索无额外内存成本（窗口内峰值 `146.66 MiB`） |
| XPC 加内存 WAV 隐藏 − 仅打开五万首（5/60/150s） | `-15.28 / -15.39 / -65.58 MiB` | 跨场景总差，含进程生命周期回收 |
| XPC + 内存 WAV − 内存音源替身 + 内存 WAV（5/60/150s） | `+5.42 / +5.33 / -23.94 MiB` | `LXSourceHost.xpc` 本身占 `4.53–4.64 MiB`（150s 负差值为本轮主进程观测波动） |
| XPC + 受控流 − XPC + 内存 WAV（5/60/150s） | `+1.45 / -19.39 / +30.78 MiB` | 在线路径与主进程页面回收时点差异 |
| Range 传输中 − 同进程隐藏 5 秒 | `-3.33 MiB` / `-3.45 MiB`（`126.78` vs `130.11 MiB`） | 含曲目切换及缓冲波动 |
| 流模式隐藏 60、150 秒分别减 5 秒 | **`-20.95 MiB`** / **`-20.97 MiB`** | 本轮 60s–150s 观测平稳（`109.16 → 109.14 MiB`），长期趋势留待 `C06` 8 小时验证 |
| 带窗口隐藏 − 无头隐藏 | 未测 | 未传 `--with-window`（合盖环境） |

[PlayerProbe.swift](../../Packages/LXInterface/Sources/PlayerProbe.swift) 固定先搜 `Track`，在线曲目交接至本地 `local_5` 后才隐藏。无头仅切换会话状态，默认消费离线 PCM，未验证设备输出或数字回环。JSONL 将这些隐藏读数归入 `localPlayback`，无后缀为 XPC 加受控流，`/1` 为内存替身，`/2` 为 XPC 加内存 WAV，`/4` 为可选窗口组。实际传输点单列 `controlledOnline`。正式 `backgroundSource` 缺少未搜索和持续实际输出证据。探针暂停后立即恢复，`resumedNs` 仅指恢复播放，未提供窗口重开回调。上述正式缺口记 `unmeasured`，不填零。音效、频谱和 A08 路线二辅助进程留待 C06 接入后复测。
