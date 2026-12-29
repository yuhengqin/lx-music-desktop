# C05 功耗与代理指标对照

**一层必过门禁已通过（暂停驻留 CPU + 等价双端代理指标），二层真实瓦特/焦耳净能耗配对保留 `env-deferred`。** 原生暂停 900.06 秒整组平均占单核 0.00148%。最终构建 `30e49b13` 的 2 对交替等价代理复核中，原生整组 CPU 降 **59.1%–62.1%**、空闲唤醒降 **32.1%–38.7%**、`steady` 内存降 **63.8%–68.2%**。历史两轮 `powermetrics` 均无有效能耗配对。后台真实节能 ≥ 30%（二层）与一层代理/暂停 CPU 门禁分开判定。

[对照方法](../../../doc/macos-native-rewrite-plan.md#性能对照与验收目标) · [P0-05 契约](../Compatibility/Contracts/benchmark-spec.md) · [P0-04 基线](P0-04-electron-baseline.md) · [C03 探针](../Integration/minimal-player.md) · [C04 内存](C04-memory-comparison.md)

单独复测 [C04 后台内存](C04-memory-comparison.md#独立测量后台内存) 可用 `--memory-only`。该模式固定使用有窗口的连续硬件播放，只采隐藏后 5、60 和 150 秒，不计能耗样本。

## 运行条件

在同一台 Mac 的仓库根目录执行。保持普通用户桌面已登录，关闭其他播放器、构建、基准和调试器。固定电源、热状态、屏幕亮度及刷新率、开合盖、网络、输出设备和系统音量。先确认合成信号可安全播放。脚本不改变系统音量。远程终端须能访问相同桌面会话。正式长测须在规划审定后启动。

- 原生端优先读取本工作树、其次主仓的 `native-macos/.derived-data/Build/Products/Release/LXMusic.app`。可用 `--app <路径>` 指定 [C03 已打包应用](../Integration/minimal-player.md)。仅当可执行文件 SHA-256 与 C04 已知构建一致时自动采用 `0e1b90ff`。其他包必须传 `--commit <实际构建哈希>`，采集器的 HEAD 单列为 `collectorCommit`。
- Electron 端默认读取 Git 主仓的 P0-04 生产构建和已安装依赖，可传 `--electron-root <目录>`。要求本地有 `262f1c35` Git 对象、P0-04 同摘要的 `dist/main.js` 和 Electron 43.8.13。脚本不安装依赖、不重新构建。生产文件复制到临时目录后复核 `dist/main.js` 摘要，使用独立 HOME、配置及 seed。依赖目录通过符号链接复用，分片前后和归档前复核入口、Electron 包清单、依赖根路径、顶层目录项及可用的安装锁文件摘要。发现漂移标记 `buildDrift` 并排除 Electron 负载。未逐文件验证依赖内容，测量时请勿更新依赖。生成的临时入口复用 P0-04 隔离与验证逻辑，使用非静音播放和父进程结束标记。原仓源码与测试保持原样。
- 需要 Node、macOS 命令行工具。用系统 Clang 编译临时 rusage 读取器。暂停与前台场景另用 Swift 编译临时控制器，只使用已有的辅助功能授权，只操作本次启动的窗口。权限或交互不可用时记录原因，不申请或改变授权。
- `--out` 指向仓库和用户数据目录之外的新空目录。目录须归当前用户所有，组和其他用户均不可写，路径各级不可含符号链接或 `..`，请使用 `/private/tmp`。每次换目录，省略时自动创建并打印 `output=`。下列命令均从仓库根执行。

## 离线校验与宿主机冒烟

```sh
node --check native-macos/Tests/Performance/run_c05_energy.mjs
node native-macos/Tests/Performance/run_c05_energy.mjs --check
```

`--check` 使用合成 text 功率样本、进程表、网络、Range 和双端数据，覆盖时间切片、空载冲突、进程身份变化、构建来源、目录保护、跨域隔离、负增量、缺域、噪声、失败、取消、短测、`backgroundSource` `hidden150`、对等窗口 soak 的脚本摘要、首行、起播顺序与请求数校验、无头 soak 保留 `reference` 和交替统计，同时检查两文件的行末空白、表情字符及本文相对链接。不启动应用、HTTP 监听或功率工具，不保留合成归档。

```sh
OUT=$(mktemp -d /private/tmp/C05-smoke.XXXXXXXX)
node native-macos/Tests/Performance/run_c05_energy.mjs --quick --out "$OUT"
node native-macos/Tests/Compatibility/Contracts/validate_benchmark_jsonl.mjs --paired "$OUT/samples.jsonl"
```

`--quick` 默认只跑后台一对，预热 2 秒、采样 10 秒，两端各有一次独立空载。短测实际时长留在原始记录，契约中的正式能耗与时长位不填短值。核对原生分片的 `exitVerified`、`serverClosed`、`peers`、`requests`、`proxy` 和 `footprint`，以及 Electron 是否有真实输出或明确的排除原因。检查 `summary.json` 中的 `blocked`、各端状态与有效对数。脚本对真实 `failed` 返回非零退出码；仅当某端明确上报 `unmeasured` 且无失败/阻断时才允许退出码 0，不代表双端成功。

## 正式采集命令

普通用户默认采集代理指标，功率与能量记为 `unmeasured`。可加 `--scenario backgroundSource`、`--scenario pausedHidden` 或 `--scenario operationLoop` 单独复测。

```sh
node native-macos/Tests/Performance/run_c05_energy.mjs --pairs 3 --warmup-sec 30 --duration-sec 900 --out "$(mktemp -d /private/tmp/C05-proxy.XXXXXXXX)"
```

### 外部功率采样

**仅在本人远程终端的 sudo 提示中输入密码，严禁在对话中输入密码。** 所有 Node 入口（包括 `--check`）均须以普通用户运行。脚本拒绝 root，不调用提权工具，也不控制外部采样器。仅由用户直接授权 Apple 系统工具。P0-04 当次实测中，macOS 的 `xctrace Power Profiler` 退出码为 2，`sudo -n true` 不可用。该结果只描述当次环境。

在远程终端 A 执行下面一条命令。普通用户 shell 建立私有目录并打开输出文件，只有系统采样器以管理员身份运行。示例最多采 43,200 次，约 12 小时。原始任务列表含其他应用信息，请预留磁盘空间并仅在本机保管。终端 B 测量结束后可在 A 按 Ctrl-C 停止采样。

```sh
(umask 077 && D=$(mktemp -d /private/tmp/C05-power.XXXXXXXX) && printf 'POWER=%s/samples.txt\n' "$D" && sudo /usr/bin/powermetrics --samplers cpu_power,gpu_power,ane_power,tasks -f text -a 0 -b 1 -i 1000 -n 43200 > "$D/samples.txt")
```

在同机同一普通用户的终端 B，把第一行换成 A 打印的路径。等到至少一个完整样本落盘，先检查首个采样头，确认包含日期时间再开始。若缺少日期时间，无法证明与测量窗口同步，所有窗口将如实记为 `unmeasured`。

正式三场景诊断命令默认跑分片模式（离线 PCM，仅用于诊断）；若要采集 `backgroundSource` 正式连续硬件配对，须显式加 `--scenario backgroundSource --native-soak --output-uid '<当前默认输出设备 UID>'`（此时原生默认有窗口 + 单平台 `kw` `180/120 ms` 延迟脚本 + `OnlineAudioDevicePlayer` 直接消费网络流 + `hidden150` 采样；仅显式加 `--headless-native` 或 `--sdk-route2` 时退回 `reference`，`--effects` 与 `--output-uid` 互斥不可用于硬件正式配对）：

```sh
POWER=/private/tmp/C05-power.XXXXXXXX/samples.txt
grep -m 1 'Sampled system activity' "$POWER"
COMMIT=$(git rev-parse HEAD)
# 正式后台连续对等配对（单场景）：
OUT_BG=$(mktemp -d /private/tmp/C05-bg.XXXXXXXX)
node native-macos/Tests/Performance/run_c05_energy.mjs --commit "$COMMIT" --scenario backgroundSource --native-soak --output-uid '<当前默认输出设备 UID>' --powermetrics-file "$POWER" --pairs 3 --warmup-sec 30 --duration-sec 900 --out "$OUT_BG"
# 三场景诊断命令（默认分片离线 PCM）：
OUT_DIAG=$(mktemp -d /private/tmp/C05-diag.XXXXXXXX)
node native-macos/Tests/Performance/run_c05_energy.mjs --commit "$COMMIT" --powermetrics-file "$POWER" --pairs 3 --warmup-sec 30 --duration-sec 900 --out "$OUT_DIAG"
```

脚本实测前检查首个采样头。单文件接受 `Sampled system activity (Sun Dec 27 12:00:01 2026) (1000.00ms elapsed)` 和年份后带 `+0000` 等偏移的格式。无时区时使用本机当地时间。采样头按区间结束整秒解释，边界有约一秒不确定性。时间戳须单调不减，相邻间隔与 elapsed 相差最多 1050 ms，累计偏差上限取 1000 ms 和累计时长的 0.2% 中的较大值。

脚本对整条时间线逐样本计算 `baseMs = wall - elapsed`，即结束墙钟时间减去累计采样时长。依次求起点区间 `[baseMs, baseMs + 1000)` 的交集，交集变空时从当前样本另起一段，由此划分连续的精确整秒段。每段的交集 `[lower, upper)` 表示该段所有样本共有的起点范围。

对齐窗口时，从时间线起始到窗口末尾，每对相邻段的起点偏移按两段联合包络跨度计算，须满足 `maxUpper - minLower <= 150` ms。若窗口内有多段，所有这些段的联合包络跨度还须满足 `maxUpper - minLower <= min(150, floor(windowMs * 0.0002))` ms，其中 `windowMs` 为窗口墙钟时长。1–2 秒短窗容差为 0 ms，只允许窗内单段。长窗容差大于 0 ms（900 秒窗为 150 ms）时，两项校验都包含窗后紧邻的一个样本（如有），该样本不参与积分。校验失败记为 `unmeasured`。

受**整秒时间戳量化限制**，若亚秒级时钟偏移未使任何样本跨越整秒边界，采样文本头中的整秒时间戳就不会变化，仅凭时间戳无法检出该偏移。

窗口首尾同时记录 `startWallMs`、`endWallMs` 和单调时长。末窗之后留出刷新时间，再按墙钟交集比例裁剪边界样本，按单调时长积分。实时读取时，末块已换行的功率行先查重，再决定是否丢弃尚未写全的末块。时间戳缺失、时间轴断档、墙钟跳变、覆盖不足或功率域缺失均记 `unmeasured` 并保留原因。外部工具须持续覆盖所有窗口。

### 逐窗文件与离线校验

仅有逐窗文件时，可在采集命令中用 `--powermetrics-dir "$DIR"` 替换 `--powermetrics-file "$POWER"`，每个稳定窗口单独同步采样并保存为私有目录下的 `<id>.txt`。采集器在窗前打印 `window=<id> seconds=<秒数>`，例如 `backgroundSource-1-electron-idle-pre.txt` 和 `backgroundSource-1-native-load-1.txt`。**与窗口对齐时要求文件含完整可核验时间戳且覆盖窗口墙钟边界**；缺失时间戳、缺窗口边界或实际覆盖不足一律标为 `unmeasured`，不会仅凭文件名判定同步成功。

也可在采集完成后用以下命令离线核对。省略 `--windows` 只校验整个文件或目录内各个 txt 的样本，不验证对具体窗口的覆盖。传入同次 `summary.json` 则逐一对齐成功窗口，向终端输出功率和能量或缺测原因，缺测返回非零。离线核对不覆盖原归档。

```sh
node native-macos/Tests/Performance/run_c05_energy.mjs --check --powermetrics-file "$POWER" --windows "$OUT/summary.json"
node native-macos/Tests/Performance/run_c05_energy.mjs --check --powermetrics-dir "$DIR" --windows "$OUT/summary.json"
```

上述三场景诊断命令（未传 `--native-soak`）默认跑分片离线 PCM 模式。正式后台连续配对须传 `--scenario backgroundSource --native-soak --output-uid '<当前默认输出设备 UID>'`，核对与 Electron 默认设备一致。设备模式可能已缓冲整曲，若未出现预期 206 或无设备时钟，原样报告失败。系统功率读数无法补足负载差异。

## 场景与采样口径

| 契约场景 | 实际执行与核验 | 入选条件与限制 |
| --- | --- | --- |
| `pausedHidden` | 五万首，播放 20 秒版合成 WAV，确认时钟推进后暂停，预热 4567 并搜索 4568–4587，清除搜索后隐藏。原生通过辅助功能保存暂停标签和播放时间，隐藏期间每秒和退出前复核，读取失败时拒收。Electron 核验暂停与媒体位置。 | 两端换词、歌手与专辑使用相同的长文本规则。暂停前曲目身份和文件元数据仍有差异，标记 `reference`，排除正式配对。独立有效长窗保留 `pausedCpu` 整组原始平均 CPU，空载失败只影响增量。 |
| `backgroundSource` | 两端打开五万首未搜索歌单，保持音源服务，播放后隐藏主窗口并采集 `hidden150`。连续硬件模式使用同一单平台 `kw` 脚本，取址延迟 180 ms，媒体首字节延迟 120 ms。原生通过沙盒 `LXSourceHost.xpc` 取址，使用 `OnlineAudioDevicePlayer` 播放回环服务器的 Range 206 流。 | 默认分片仅用于诊断。正式配对要求真实窗口、同一非静音设备、相同脚本与起播顺序，满足下文的请求数、曲数和时长要求。无头或额外 SDK 负载仅作参考。 |
| `operationLoop` | 两端循环预热搜索和连续换词，逐次核对首行，两端均使用“曲目 4567”至“曲目 4587”。 | 归入 `search20` 参考读数。含切歌、切换收藏与原单、隐藏和恢复的完整循环由 C06 窗口探针覆盖，至少 30 分钟的正式场景仍待实测。 |

每个场景独立执行 `idle-pre → A/B → B/A → A/B → idle-post`，A 为 Electron，B 为原生。按照 P0-05，空载前块为每对先运行的一端分别采一窗，后块为每对后运行的一端分别采一窗。三对共有六个无应用空载窗口和六个负载窗口，各自预热，空载不跨端、跨轮复用。空载和负载启动前检查已有播放器、音源宿主、Electron 可执行文件名及目标路径，发现冲突即记录 `blocked`，跳过后续负载，不向已有实例发送信号。默认每个场景仅窗口时长就需要 180 分钟，另计预热、启动、分片与清理。

默认 C03 的 `--hold-seconds ≤ 160`。后台两端按相同目标时长分片，每片先预热，另留 10 秒收尾余量。默认每端共 8 片，稳定采样 4 × 113 秒加 4 × 112 秒。每片重新建隔离数据、启动与验证，重启间隙不计入。空载按整轮目标时长连续采集。分片合计的功率和增量仅作诊断，不能算成连续 15 分钟，`hidden150` 也不会用较早的点代替。合盖或无物理音频 IO 时，Electron 的 playing、canplay 或静音事件均不足以证明持续输出。未独立录制物理出声。

### 连续硬件对照

- 指定 `--native-soak --output-uid '<当前默认输出设备 UID>'` 后，采集器从冻结样本生成完整的五万首隔离副本，稳定地将 kw 条目前移并统一音质元数据。Electron 整表导入，原生直接读取同一文件。二者须上报相同的文件摘要和 50000 个条目。两端从 `kw_0 → kw_6 → kw_12` 开始，保留曲名、歌手和文本歌曲 ID，均请求 `128k`。
- Electron 的脚本上下文持续存在，原生每次请求会重建上下文。C05 统一按 `songmid` 生成受控媒体地址，避免依赖脚本调用计数。历史 P0-04 基线和无头参考模式沿用原入口。两端校验 `runtime/180.wav` 摘要。原生每曲从字节 0 请求，随设备时钟核对 1,440,000 帧后才自然接管。
- 查看 `summary.json` 的 `jobs[].load.segments[0].report`。两端 `scriptHash` 都必须等于共享脚本的 SHA-256。原生从已起播请求读取实际脚本版本，Electron 从传给导入接口的脚本计算摘要。`trackIDs` 按起播顺序记录，长度必须等于 `completedTracks + 1`。两端共同起播的曲目逐项一致。摘要或序列缺失、重复起播、顺序不同均不能计入有效配对。
- 稳定窗口首尾各读取一次进程内累计计数，单次往返及相对窗口边界的偏移上限均为 500 ms。按差值核算，排除隐藏等待、预热和收尾。只有完整的 900 秒稳定窗口才参与正式判定。为容纳采样落在预载或交接两侧的情况，两端 `sourceRequests`、`mediaRequests` 和 `completedTracks` 各允许相差 1。原生还须核对服务端实际请求数、单平台声明和直接网络输出。`--headless-native` 和 `--sdk-route2` 仅作 `reference`，保留 `observedPower` 与 `referencePercent`。`--effects` 与 `--output-uid` 互斥，仅用于离线诊断。

正式配对同时生成 hidden150 和 steady 的内存降幅、有效对数和范围，缺少空载功率不影响内存。偏离隐藏 150 秒超过 250 ms、曲库或起播顺序不同、窗口内请求数不符时不采纳对应对照。五秒双端硬件短测已核对相同曲库摘要、首曲和两次独立计数应答，仅验证采集链路。

历史记录。2026-12-29 在 macOS 27.0 arm64 上完成双端功能复测。使用同一低电平 180 秒 WAV 并行播放约 185 秒，两端均从 `kw_0` 自然切到 `kw_6`，脚本摘要一致，各有 2 次取址和 2 次媒体请求。原生 `stallCount=0`。本次并行验证未测功耗，不计入正式配对。

### 等价双端代理指标复核（`2026-12-29`，构建 `30e49b13`）

按[分层验收口径](../../../doc/macos-native-rewrite-plan.md#分层验收与长测预检)，在不采集 `powermetrics` 的条件下，使用最终 Release 构建（主程序 SHA-256 前缀 `578ee324`，采集器 `84c3ac87`）与隔离 Electron v0.0.13（`dist/main.js` 前缀 `e7acf584`），在开盖、`BuiltInSpeakerDevice`（音量 `50%` 非静音）执行 1 对 `--quick` 预检与 2 对交替等价复核（`Round 1: Electron -> Native`、`Round 2: Native -> Electron`，每窗空载 60 秒 + 预热 10 秒 + 稳定采样 60 秒）。

- 预检命令：`node native-macos/Tests/Performance/run_c05_energy.mjs --commit 30e49b13 --scenario backgroundSource --native-soak --output-uid BuiltInSpeakerDevice --quick --out /private/tmp/c05-proxy-precheck.hXNAEU8W`（`EXIT=0`、`blocked: None`、`buildDrift: None`、22 行配对契约通过）。
- 复核命令：`node native-macos/Tests/Performance/run_c05_energy.mjs --commit 30e49b13 --scenario backgroundSource --native-soak --output-uid BuiltInSpeakerDevice --pairs 2 --warmup-sec 10 --duration-sec 60 --out /private/tmp/c05-proxy-2pairs.YXIYvDKE`（`EXIT=0`、`blocked: None`、`buildDrift: None`、`validate_benchmark_jsonl.mjs --paired` 44 行校验通过、`pgrep` 零残留）。
- 等价性核验：全部 4 个负载窗与 4 个空载窗均为 `status: "ok"` 且音频设备指纹一致（`247239d5...`、音量 `50`）；两端共用同一 `scriptHash`（`a36bd8b152240cc0`）、`trackIDs: ['kw_0']`、`sourceRequests/mediaRequests/completedTracks = 1/1/0`、`hidden: true`；原生 `declaredSources: ['kw']`、`directNetworkAudio: true`、`window: true`、`defaultOutput: true`、`serverClosed: true`。

| 轮次与顺序 | 指标 | Electron（7 进程） | 原生（2 进程） | 降幅（原生相对 Electron） |
| --- | --- | ---: | ---: | ---: |
| Round 1（E → N） | 整组 CPU（`proc_pid_rusage`） | `2.300%` | `0.872%` | **`-62.1%`** |
| Round 1（E → N） | 空闲唤醒（`ri_pkg_idle_wkups`） | `644` | `437` | **`-32.1%`** |
| Round 1（E → N） | 整组 `steady footprint` | `330.76 MiB` | `105.30 MiB` | **`-68.2%`** |
| Round 2（N → E） | 整组 CPU（`proc_pid_rusage`） | `2.206%` | `0.902%` | **`-59.1%`** |
| Round 2（N → E） | 空闲唤醒（`ri_pkg_idle_wkups`） | `594` | `364` | **`-38.7%`** |
| Round 2（N → E） | 整组 `steady footprint` | `332.87 MiB` | `120.49 MiB` | **`-63.8%`** |

局限与说明：本轮按 60 秒窗采集代理指标（不含 900 秒正式功率窗，也不替代 `C04` 的 `hidden150` 3 对数据）；`nettop` 因缺少唯一累计计数 PID、`systemGpuPercent` 因无法按 PID 归属均如实标为 `unmeasured`（系统级 GPU 平均利用率波动于 `12.0%–27.0%`，受桌面活动影响仅供参考）。两对交替方向一致，结合已验收的暂停 15 分钟 CPU（`0.00148%` < `0.5%`），`C05` 一层必过门禁达标；二层 `3×15` 分钟 `powermetrics` 真实瓦特/焦耳降幅 `≥ 30%` 保留为 `env-deferred`。

## 计算与归档

- 原始功率文件由用户保管，脚本只提取采样头、分节标题和功率行，归档不复制任务列表。按实际 elapsed 加权，`W = mW / 1000`，`J = Σ(W × elapsed_ms / 1000)`。优先完整 SoC 域，其次 Combined，缺 Combined 时须同时具备 CPU、GPU 和 ANE 才求和。`GPU usage` 分节的 GPU 副读数仅用于查重，不能补齐缺失的 GPU 域。各域单列，不重复相加。系统模型估算值不能代表插座功率、进程独占功率或电池续航。
- 每端 `ΔJ/min = 60000 × (负载 J / 负载 ms − 空载 J / 空载 ms)`。保留有符号差值。每对按 `100 × (1 − 原生增量 / Electron 增量)` 求降幅，再取有效对中位数、最小值及最大值。偶数对取中间两项平均。空载或任一端无效、功率域不一致、Electron 增量非正或不高于同对两次空载差、原生增量为负时排除。跨轮按 `reductionPercent.energy.byDomain` 分别统计各域的有效对数、中位数和范围。同一域有效对不足 3 或方向相反时该域记 `unmeasured`，不同域不合并。
- `ps` 按独立组、子进程、临时包路径和握手 PID 枚举，按唯一 PID 汇总。整组 `cpu = 100 × (cpuUserMs + cpuSysMs) / 窗口 ms`，100% 为一核。优先用 `proc_pid_rusage` 累计差，采样器或 PID 计数缺失时 CPU 可降级到 `ps`。创建时间或路径变化时排除 CPU、唤醒和网络差值。空闲唤醒用 `ri_pkg_idle_wkups`。网络仅取 `nettop` 两端点收发计数差，PID 缺失、计数不唯一或回退时未测，无法可靠识别所有连接关闭或重建。首尾快照可能漏掉短命进程和中间连接。GPU 只记录可见的系统利用率快照，无进程归属时契约 GPU 未测。
- [footprint](../../Scripts/footprint.mjs) 单次汇总整组物理字节。暂停长窗从收到隐藏就绪起等 150 秒，单独测 `hidden150`，再预热、测 `steady`，最后开始稳定计量。偏离目标超过 250 ms 时标为未测。短窗和后台分片不补造该点。正式功率窗口内不启动 footprint。
- CPU 毫秒/分钟和唤醒次数/分钟分别计算代理降幅。背景集合仅含本端空载与负载四个边界均可读、创建时间一致的 PID。先求负载窗口的应用组加背景速率，再减同一背景集合的空载速率。各端记录覆盖数。该差值受后台活动影响，不能代表全机计数。代理及 Energy Impact 不换算焦耳或瓦时。
- `samples.jsonl` 按冻结契约写出双端行，自动运行 `--paired`。每端每轮有独立 `outputPath/raw.json`。`summary.json` 中 `order` 为实际调度顺序，`jobs` 保留环境、用时、进程、每片原始读数、`observedPower` 和排除原因，`comparisons` 按场景列每对结果及 `reductionPercent`。Electron 探针明确上报的 `unmeasured` 保留原状态。契约通过只代表结构合格。
- `ditto` 把应用复制到不含 `lx-music-desktop` 的系统临时目录，核验签名、XPC 沙盒权限和夹具。正常返回、可捕获异常、超时及可处理的取消信号进入清理流程，尝试关闭本次 HTTP 服务、回收独立进程组、删除临时数据和副本。对组外的 XPC，仅向已登记 `LX_PLAYER_XPC_PID` 且发信号前 `ps lstart` 和完整可执行路径均匹配的进程发送信号。身份不符则拒绝，清理复核失败停止后续启动。秒级创建时间、核验与发信号之间的竞态、强杀、断电及系统拒绝均可能影响回收，请检查 `blocked` 和残留。外部采样器需用户自行停止。

## 实测记录（阶段性冒烟，正式长测与真实功耗待测）

| 环境与证据 | 记录 |
| --- | --- |
| 日期、Mac、系统、Release 提交及摘要、工具版本 | `2026-12-27` / Apple M5（`arm64`，16 GiB）/ macOS 27.0（`26A428`）/ Release `0e1b90ff`（SHA-256 `288f4d04...0a9df62`）/ Node v26.15.0 |
| 电源、热状态、亮度、刷新率、开合盖、其他负载 | AC 电源（80%）、`AppleClamshellState=Yes`（合盖远程无显示器）、60.002 Hz |
| 输出设备、音量、媒体、缓存、脚本与请求序列 | 内置扬声器（`id=71`，2ch，48 kHz）；原生 `backgroundSource` 走离线 PCM + 沙盒 `LXSourceHost.xpc` + `127.0.0.1` 回环 Range 206（`runtime/180.wav`）；Electron 隔离生产构建 `262f1c35` |
| 归档目录、校验行数、失败、取消、未测原因、清理复核 | `perf-raw/C05/{smoke-fixed-194031,smoke-pausedHidden,smoke-operationLoop}/`；`32` / `22` / `30` 行双端配对 JSONL 校验 0 错误；`NO_LEFTOVER`；修复 `controls` 递归遍历 AX 树栈溢出（`SIGSEGV`）后改为 `CFEqual` 去重 + 深度上限 32 的 BFS；合盖导致 Electron 无音频 IO/搜索失败、原生可见窗口判定失败 |

| 场景 / 轮次 / 顺序 | 端 | 负载 / 空载秒 | 域 / 平均 W | 负载 / 空载 J | ΔJ/min | 整组 CPU % / 用户与系统 ms | 空闲唤醒 / 网络字节 | GPU 归属 / footprint MiB | 状态及原因 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `backgroundSource` / r1 / A→B（`--quick`） | Electron | 0 / 10.05 | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `failed`：分片 1 音频时钟未推进或无音频 IO（合盖） |
| `backgroundSource` / r1 / A→B（`--quick`） | 原生 | 10.05 / 10.05 | `unmeasured` | `unmeasured` | `unmeasured` | `0.2078%` / `11.20` + `9.68 ms`（`proc_pid_rusage`） | `41` / `unmeasured`（`nettop` 缺唯一累计计数） | `unmeasured` / `129.91 MiB`（`136,217,992 B`，`main` + `LXSourceHost.xpc`） | `ok`（仅短窗代理参考；C03 切回 `local_5`，不作正式配对） |
| `pausedHidden` / r1 / A→B（`--quick`） | Electron | 0 / 10 | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `failed`：分片 1 音频时钟未推进或无音频 IO（合盖） |
| `pausedHidden` / r1 / A→B（`--quick`） | 原生 | 0 / 10 | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `failed`：五万首未加载或窗口不可见（合盖；修复前曾遇 AX 树递归 `SIGSEGV`，已改为 BFS） |
| `operationLoop` / r1 / A→B（`--quick`） | Electron | 0 / 10 | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `failed`：分片 1 搜索失败 |
| `operationLoop` / r1 / A→B（`--quick`） | 原生 | 0 / 10 | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `unmeasured` | `failed`：五万首未加载或窗口不可见（合盖） |

| 场景 | 能耗降幅中位数、min..max、有效对 | CPU 降幅与有效对 | 唤醒降幅与有效对 | 目标及结论 |
| --- | --- | --- | --- | --- |
| 暂停驻留 | `unmeasured`（0 对） | `unmeasured`（0 对，前缀差异参考） | `unmeasured`（0 对） | 下方开盖 15 分钟正式窗已实测原生整组 CPU **`0.00148%`**（远低于 `< 0.5%`） |
| 后台连续播放 | `unmeasured`（0 对） | `unmeasured`（0 对） | `unmeasured`（0 对） | 每分钟增量能耗下降 ≥ 30%，待用户重启 `sudo /usr/bin/powermetrics` 后跑 3×15 分钟 |
| 前台操作 | `unmeasured`（0 对） | `unmeasured`（0 对） | `unmeasured`（0 对） | 仅搜索参考，完整循环见 C06 |

### 开盖补测实测记录（`2026-12-28`，`8e3133ed`，`perf-raw/C05/openlid-*`）

环境：Apple M5（16 GiB、macOS 27.0）、`AppleClamshellState=No`（开盖）、默认输出 `MacBook Air扬声器`（`uid:BuiltInSpeakerDevice`，音量 `31%` 非静音）。同时核验用户先前运行的 `sudo /usr/bin/powermetrics` 归档 `/private/tmp/C05-power.UP4hidus/samples.txt`（PID `4857` 已于本地 `17:30:15` 停止，共 `700` 样本 / `699` 完整，修复跨节 `GPU Power` 后 `699/699` 解析成功，`Combined Power` `4.501 W`，因期间有并发构建故不作正式基线）。

| 场景 / 窗口 | Electron v0.0.13 | 原生 macOS（`8e3133ed`） | 原生相对 Electron（参考） | 校验与清理 |
| --- | --- | --- | --- | --- |
| `backgroundSource` `--quick`（10s，`--native-soak --output-uid BuiltInSpeakerDevice`） | `1.964%` / `115` 唤醒 / `332.87 MiB` | **`0.823%`** / **`91`** 唤醒 / **`139.49 MiB`** | CPU `-58.1%` / 唤醒 `-20.9%` / 内存 `-58.1%` | `22` 行 `--paired` 0 错误、`NO_LEFTOVER` |
| `pausedHidden` `--quick`（10s） | `0.684%` / `52` 唤醒 / `324.18 MiB` | **`0.171%`** / **`7`** 唤醒 / **`160.53 MiB`** | CPU `-75.0%` / 唤醒 `-86.5%` / 内存 `-50.5%` | `22` 行 `--paired` 0 错误、`NO_LEFTOVER` |
| `operationLoop` `--quick`（10s） | `41.12%` / `5,874` 唤醒 / `421.91 MiB` | **`31.38%`** / **`104`** 唤醒 / **`190.14 MiB`** | CPU `-23.7%` / 唤醒 `-98.2%` / 内存 `-54.9%` | `30` 行 `--paired` 0 错误、`NO_LEFTOVER` |
| **`pausedHidden` 正式窗 `1×15m`**（`900.06s`，`openlid-paused-1x15m/`） | `0.2266%` / `1,630` 唤醒 / `hidden150` `219.63 MiB` / `steady` `219.77 MiB` | **`0.00148%`**（`3.89 + 9.40 ms`）/ **`175`** 唤醒 / `hidden150` **`157.83 MiB`** / `steady` **`157.83 MiB`** | **CPU `-99.3%`**（**达标 `< 0.5%`**）/ **唤醒 `-89.3%`** / 内存 **`-28.1%`**（搜索前缀不同保留 `reference`） | `22` 行 `--paired` 0 错误、`NO_LEFTOVER` |

> 当前结论：暂停驻留单核 CPU 硬门槛已达标（15 分钟正式窗原生 **`0.00148%` < `0.5%`**）；后台播放代理指标全面大幅下降（235s 与 900s 实测原生 CPU `0.84%–0.86%`、内存 `87.91–98.44 MiB`，降幅 `67.2%–73.3%`）；但**后台播放每分钟增量能耗下降 `≥ 30%` 的 3×15 分钟正式真实瓦特/焦耳配对受活跃桌面背景波动与外部中断阻塞，仍诚实保留 `blocked / unmeasured`**。

### `45ce589e` 修复与两轮正式功率对照记录（`2026-12-28`–`2026-12-29`）

在 `8e3133ed` 基础上，提交 `45ce589e`（主程序 SHA-256 `84dc9eaf404ef5230c1041e6d9b4aaaf8185e93ec75ff903525d916d697b6228`，沙盒 XPC SHA-256 `2abcec2e0af1e027f70078d12595ec280d36b10d94de6666dc09ec9bae797cd1`）修复了三个实测阻塞并通过独立只读 Codex 复审 `PASS`、`verify_xpc.sh`、`swift test`（145/145）、`verify_scripts.mjs`（19/19）及临时副本 4 模式播放探针：

1. `SourceHost/main.swift` 连接接收时调用 `xpc_transaction_begin()` 并在 `invalidationHandler` 内通过 `OSAllocatedUnfairLock` 一次性释放，消除 180 秒单曲静默期间 `LXSourceHost.xpc` 被 `launchd` 提前回收的问题。
2. `run_c05_energy.mjs` 的 `timeline()` 与 `slicePower()` 升级为全时间线精确整秒段连续性校验（含紧邻窗后样本与漂移容差上限），通过全部对抗用例及真实 M5 5/5 个 900 秒空载窗口时间戳对齐。
3. `electronProbe()` 拆分白名单断言标签并覆盖曲终至下一曲起播的过渡态等待（未放宽任何原有断言门槛）。

#### 235 秒硬件切歌与 XPC 保活预检（`perf-raw/C05/verify-handoff-235s/`）

条件：`45ce589e`、`BuiltInSpeakerDevice`（音量 `50%` 非静音）、AC 供电、开盖（`AppleClamshellState=No`）、无功率文件。双端 `idle`、`load` 全部 `ok`，22 行双端配对契约校验 0 错误（因窗口 `< 900s` 且未接功率文件，契约行按规则标 `unmeasured`），`NO_LEFTOVER`。

| 指标（235.05s 实测窗） | Electron v0.0.13 | 原生 macOS（`45ce589e`） | 参考降幅 |
| --- | --- | --- | --- |
| 进程数 / `footprint` | 7 进程 / `328.96 MiB` | 2 进程 / **`87.91 MiB`** | **`-73.3%`** |
| 整组 CPU | `1.971%` | **`0.857%`** | **`-56.5%`** |
| 整组唤醒次数 | `1,612` | **`859`** | **`-46.7%`** |
| 自然切歌与 XPC 稳定性 | `completedTracks=1`、`sourceRequests=2`、`mediaEnd=246.51s` | `completedTracks=1`、`naturalHandoffs=1`、`sourceRequests=2`、`stallCount=0`、`duplicateStarts=0`、单个 XPC PID `45778` 跨 4 检查点未重启 | 通过 |

#### 两轮正式 3×15 分钟尝试（`formal-bg-3x15m/` 与 `formal-bg-3x15m-v2/`）

两轮均接入用户终端实时 `sudo /usr/bin/powermetrics`（首轮 `8e3133ed` 对应 `/private/tmp/C05-power.5EfCXZdz/samples.txt`，次轮 `45ce589e` 对应 `/private/tmp/C05-power.2JfYi6iT/samples.txt`），5/5 个已完成的 900 秒空载窗口全部通过 `alignment: "timestamp"` 对齐：

| 轮次 / 窗口 | 时长（ms） | 状态 | 样本数 | `Combined Power`（W） | 总能量（J） | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 首轮 `backgroundSource-2-native-idle-pre` | `900,058.27` | `ok` | `874` | `1.024` | `922.04` | 离线回放 `slicePower()` 通过（`alignment=timestamp`） |
| 首轮 `backgroundSource-3-electron-idle-pre` | `900,063.84` | `ok` | `876` | `2.775` | `2,497.35` | 离线回放 `slicePower()` 通过（`alignment=timestamp`） |
| 次轮 `backgroundSource-1-electron-idle-pre` | `900,078.24` | `ok` | `881` | `3.181` | `2,863.16` | 实时 `alignment=timestamp` |
| 次轮 `backgroundSource-2-native-idle-pre` | `900,067.48` | `ok` | `882` | `6.699` | `6,029.38` | 实时 `alignment=timestamp` |
| 次轮 `backgroundSource-3-electron-idle-pre` | `900,066.66` | `ok` | `880` | `1.918` | `1,726.75` | 实时 `alignment=timestamp` |

次轮 **`r1 native load`**（`900.07s` 完整真实硬件连续播放，`BuiltInSpeakerDevice` 音量 `50%` 非静音）独立验收 **`status: "ok"`**：`15/15` 检查点、`5` 首完整播放、`5` 次自然无缝接管、单个 XPC PID **`71881`** 全程保活未重启、`stallCount=0`、`duplicateStarts=0`、`exitVerified=true`、`NO_LEFTOVER`；2 进程 `footprint` **`98.44 MiB`**（对比同轮 `r1 electron load` `steady` `300.23 MiB` 降 **`-67.2%`**），整组平均 CPU **`0.844%`**，唤醒 `1,789` 次。

两轮正式尝试的阻塞与中止原因：

1. **首轮（`8e3133ed`，`formal-bg-3x15m/`）**：暴露 XPC 空闲回收（`28367`）、旧版 `slicePower()` 漂移误拒与 Electron `AssertionError` 缺标签（均已在 `45ce589e` 修复）；另 `r1 idle-pre` 遇音量 `31% → 50%` 变化。
2. **次轮（`45ce589e`，`formal-bg-3x15m-v2/`）**：
   - `powermetrics`（PID `48455`）于本地 `22:50:38 PST` 停止（覆盖 49m29s），致使 `r1 native load`（`23:00:52–23:15:52`）功率记为 `powermetrics 时间覆盖不足`。
   - `r1 electron load` 在 `startNs` 后 `659.4s` 触发白名单标签 **`AssertionError hidden`**（窗口隐藏状态变化，非 `kw_0 -> kw_1` 切歌错误）。
   - 外部桌面启动 `/Applications/WorkBuddy AI.app`（主进程名 `Electron`，PID `76509`），触发 `checkIdle` 安全护栏（`空载冲突，停止后续启动，保留已有实例 PID 76509`），其余步骤安全中止且无目标进程残留。
   - **活跃桌面噪声底**：同一轮内 3 个 900 秒空载窗口波动达 **`4.78 W`（`286.8 J/min`）**（首轮两窗差亦达 `1.75 W`）；因尚无有效 Electron 播放增量功率配对，在当前活跃桌面波动下客观无法形成有效信噪比并判定增量能耗降幅。

两轮针对性补证已结束，暂停重试。采集器已支持有窗口的单平台等价负载、180/120 ms 受控延迟、独立 `hidden150` 及实际曲库、脚本、起播队列和请求数核对。无头采集只作参考。后续若重新评审功耗，须有独占安静桌面、持续完整的外部功率采样以及至少三对有效窗口。净能耗结果还须超过噪声并满足降幅要求。

本次复核对两个历史运行各 66 行 JSONL 及暂停驻留 22 行运行了 `--paired` 校验，均符合记录格式。使用本文的 `--check --windows` 对照原始功率文本，首轮空载 1.024 / 2.775 W，次轮 3.181 / 6.699 / 1.918 W，次轮原生负载仍报时间覆盖不足。没有可用的净能耗对。仅测内存的记录也不参与功耗统计。

注：次轮期间正式版数据目录 `~/Library/Application Support/lx-music-desktop` 的 `mtime` 于 `22:13:53` 发生变化（原始功率日志显示外部 `lx-music-desktop` PID `51092` 于 `22:13:46–22:13:53` 活跃；本隔离脚本全程仅使用 `/private/tmp/lx04.*` 与 `LX_NATIVE_DATA_DIR`，未单独取证具体文件写入者）。

音效、频谱以及 A08 路线二（系统 JavaScriptCore 复用 JS）的最终功耗仍待补跑。
