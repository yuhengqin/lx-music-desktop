# 双端性能测量规范 v1

P0-04 记录 Electron v0.0.13 基线。P0-06 的原生 `bench.sh <场景 ID>` 写同一格式，`test.sh` 校验样本。C04 读整组内存，C05 读功率、能量与代理指标。所有场景均以本次受控复测为准。[实测格式示例](benchmark-sample.json)和[未测示例](benchmark-unmeasured.json)均为合成数据。

## 对照条件

同一台 Mac、同一系统、Release、无调试器。两端按轮串行交替，固定电源、亮度、刷新率、热状态、网络重放、窗口与视口、输出设备、音量、媒体、脚本修订和请求序列。停掉无关基准和构建。仅用隔离配置、合成或获准的媒体。每轮保留环境清单、启动参数、样本版本、预热时长、时钟校准、工具版本、原始时间点、进程清单和失败原因。清单随原始文件放在 `outputPath` 下，避免记录凭据、脚本正文、完整地址或个人曲库。

相同场景使用相同数据快照、输入序列和校验结果。五万首指固定的 50,000 首长文本歌单，换词沿用 [runtime-perf.cjs](../../../../tests/runtime-perf.cjs) 的合成标题。首次打开、已缓存重开、原型只读适配器和正式数据库分组。功能、采样器、设备或可比负载缺失时保留 `unmeasured` 和原因，关闭功能所得读数不能替代目标场景。Electron 现有静音入口及未加载音源窗口的后台长测只能作为单独对照。

## 固定场景

| ID | 负载及观测点 |
|---|---|
| `emptyStartup` | 空库、无音源、未播放，首次可操作后隐藏，额外记录隐藏 6 秒的整组占用 `hidden6` |
| `coldLaunch` | 已有隔离配置、全新进程，启动至主窗口可接受操作，记录实际缓存条件 |
| `firstInstall` | 空数据目录，含首次初始化，单列启动至可操作 |
| `open50k` | 从空收藏单点击尚未打开的五万首歌单，核对首行 ID 和总数，首行就绪与首帧分列 |
| `pasteCold` | 新开搜索框立即粘贴“曲目 4567”，不留预热时间 |
| `search20` | 打开搜索框等 180 ms，输入“曲目 4567”预热，随后依次换成“曲目 4568”至“曲目 4587”，每次等首行正确后再换。预热单列 |
| `localPlayback` | 固定本地合成信号，点击、定位、手动和自然切歌分列，校验输出设备与媒体时钟 |
| `controlledOnline` | 同一受控响应、分段、网络延迟与重定向，冷取址、缓存命中、首源失败分别记录，真实网络另列 |
| `backgroundSource` | 主对照。五万首、未搜索、原歌单隐藏，加载并保持同一音源宿主、同请求负载，持续实际输出音频 |
| `backgroundAfterSearch` | 同上，先做 search20，关搜索框留在原歌单再隐藏 |
| `pausedHidden` | 五万首，播放后暂停，做 search20 并关框，留在原歌单隐藏 150 秒。测暂停能耗时继续保持暂停 |
| `desktopLyrics` | 同一持续播放、歌词时间轴和窗口尺寸，主窗口隐藏，桌面歌词持续可见 |
| `effects` | 固定输入、音量与效果预设，频谱关闭，单效果按预设分别归档 |
| `spectrum` | 同一输入，音效关闭，频谱可见且刷新，记录帧率和 GPU |
| `effectsSpectrum` | 同时使用前两项的处理链与可见频谱 |
| `operationLoop` | 按 search20、切歌、切到收藏再返回、隐藏、恢复的固定顺序循环，持续至少 30 分钟，记录每轮正确性和资源趋势 |
| `scroll120` | 120 Hz、五万首，固定视口从顶部按每秒 2 个视口滚动 10 秒再原速返回，重复同一轨迹，按显示时限计帧 |
| `scroll60` | 60 Hz 重放相同时间与位移轨迹，单独报告 |
| `continuous8h` | 同一播放队列持续实际输出 8 小时，核对起播次数、停播、异常外放、崩溃和资源趋势 |

## 输出协议

每轮写 UTF-8 JSON Lines，一行一个 [BenchmarkSample](../../../Packages/LXDomain/Sources/BenchmarkSample.swift)。逐行使用 [JSON Schema draft-07](benchmark-sample.schema.json) 校验。每层 JSON 对象都禁止额外键和解码后重名的键，字段名和枚举大小写固定。以下字段除显式标注外均必填。

| 字段 | 约定 |
|---|---|
| `schemaVersion`、`scenario` | 整数 1，上表 ID |
| `build`、`commit` | `Electron v0.0.13 Release` 或 `native-macos Release`，实际构建的 7–40 位小写十六进制 Git 哈希。Electron 参照提交为 `262f1c35`，采样补丁单独归档 |
| `round`、`point` | 正整数轮号，配对两端相同。观测点从下方清单选取，重复操作附 `/正整数序号`，同一操作跨指标复用序号 |
| `monotonicNs` | 本轮采集器在拉起进程前取零点，记录相对纳秒整数。Node 用单调时钟先减后转 Number，Swift 用连续时钟差值。跨进程先校准偏移和误差，不能直接相减不同原点或用墙钟代替 |
| `cache`、`audioOutput` | `cold` 无目标缓存、`warm` 已预热、`bypass` 显式绕过。分层命中记入清单。输出分别为 `none` 无播放、`muted` 静音、`device` 实际设备、`loopback` 数字回环 |
| `outputPath` | 本轮原始文件目录的相对路径，两端分开归档 |
| `processGroup`、`processes` | 本轮应用归属组标识及该点的进程对象数组。每项含正整数 `pid` 和非空 `type`。按 PID 去重，同一 PID 不得登记两种角色。Schema 检查整项唯一，Node 另检查 PID 唯一，与 Swift 一致。空载点必须为空数组，其他成功行必须有进程，启动前失败可为空 |
| `status`、`value`、`reason` | `ok` 仅带非负有限数值 `value`。其余只带非空 `reason`，分别为 `failed` 执行或校验失败、`cancelled` 中途取消、`unmeasured` 缺少测量条件。互斥字段必须省略，禁止填 null 或用 0 代替未知 |
| `metric`、`unit` | 下表严格配对，字节和计数为整数。轮号、PID 上限为 2147483647，时间戳和读数上限为 9007199254740991 |

| 指标 | 单位 | 口径 |
|---|---|---|
| `footprint`、`networkBytes` | `bytes` | 整组物理占用、窗口内网络收发字节合计 |
| `latency`、`duration` | `ms` | 动作起点至指定观测点、采样窗口长度 |
| `energy`、`idleEnergy` | `joules` | 同口径负载与无应用空载窗口的原始能量，负载用 window，空载用 idle，分别配同点的 duration |
| `power` | `watts` | 采样窗口平均功率，记录采样域和覆盖范围 |
| `cpu`、`gpu` | `percent` | CPU 以单核为 100%，整组可超过 100%。GPU 为可归属的活动时间占比 |
| `wakeups`、`sourceRequests`、`mediaRequests` | `count` | 窗口内唤醒次数、取址请求数、媒体请求数，重试也计入 |
| `frames`、`missedFrames` | `count` | 目标呈现时限总数及未按时呈现次数 |

## 观测点与配对

基础名固定为下表各项。可追加一次斜杠和不带前导零的 ASCII 正整数，例如 `firstRow/1`。拒绝 `hidden-150`、`click/0`、`click/01` 和多段后缀。旧采集标签须在写出前转换，例如 `hidden-150` 映射为 `hidden150`。

| 用途 | 基础名 |
|---|---|
| 启动与列表 | `launch`、`interactive`、`input`、`firstRow`、`firstFrame` |
| 播放 | `click`、`selected`、`resolving`、`resolved`、`mediaReady`、`started`、`mediaClock`、`digitalLoopback`、`audible` |
| 内存 | `peak`、`steady`、`hidden5`、`hidden6`、`hidden60`、`hidden150`、`reopen` |
| 窗口 | `window`、`idle` |

双端按 `(scenario, round, point, metric)` 配对，每端恰一行，顺序不限。成功对的 cache 和 audioOutput 必须一致。未测也写对应行并给原因，禁止删掉失败行补成成功对。主对照 backgroundSource 的每条 ok 行只接受 device 或 loopback，拒绝 muted 和 none。空载行的 audioOutput 记录配对目标的输出配置，实际采样时应用已退出，无应用音频输出。

每端每个能耗窗口按 `(scenario, round, build, 序号或无后缀)` 关联下列四行，commit、processGroup、outputPath、cache 和 audioOutput 保持一致。两端各自采空载，不能跨轮或跨端借用。空载沿用目标组标签，processes 只描述采样时的应用进程，不填历史 PID。

| point | metric | processes |
|---|---|---|
| window | energy、duration 各一行 | 成功时列全目标进程 |
| idle | idleEnergy、duration 各一行 | 固定为 `[]` |

例如 `window/2` 与 `idle/2` 配对。idle 仅允许表中两种指标。成功能量必须有成功的同点时长，稳定窗口至少 900000 ms，按相同目标时长采集并分别记录实测时长。缺测时仍保留四个位置，按实际情况标记状态。

## 校验入口

在仓库根执行下列命令。脚本仅依赖 Node 标准库，失败时以非零状态退出。

```sh
C=native-macos/Tests/Compatibility/Contracts
node "$C/validate_benchmark_jsonl.mjs" --self-test
node "$C/validate_benchmark_jsonl.mjs" "$C/benchmark-paired-example.jsonl"
node "$C/validate_benchmark_jsonl.mjs" --paired "$C/benchmark-paired-example.jsonl"
```

- 默认模式供 P0-04、P0-06 单端采集使用。内置 v1 格式检查覆盖 UTF-8、JSON 行、封闭字段、必填键、类型、取值范围、枚举、观测点、指标单位及状态互斥。进程按 PID 判重，同 PID 不同 type 也拒绝。Schema 本身的 uniqueItems 只识别完全相同的对象。可另用已有的 draft-07 校验器逐行验证 Schema。
- `--paired` 可接一个合并文件或多个分端文件。先逐行检查，再检查双端键、重复行、窗口关联和时长。每轮 backgroundSource 每端必须有能耗窗口和 hidden150 的 footprint 行，包括未测、失败或取消的记录。同轮同端该场景的所有行须共用 commit、processGroup 和 outputPath。任一场景出现 energy、idleEnergy 或空载 duration 时均检查四行，单独的 window duration 不触发能耗检查。仅验证采集结构与关联，未测行不计入有效样本。
- `--self-test` 使用[一轮合成样例](benchmark-paired-example.jsonl)，并验证带序号乱序配对及负例。单轮通过仅证明协议可用，正式判定还要核对样本量、实际设备输出、进程归属及测量条件。

## 统计与判定

- **时延**。每端每场景每档至少 20 个有效样本，报告 P50、P95、最大值、有效数、失败数、取消数、未测数及分项请求数。按升序取第 `ceil(p × n)` 个值（从 1 开始）。错误目标、内容不符、超时计失败，保留原始记录。失败后补样，不能用失败耗时替代有效值。保留 `launch`、`interactive`、`input`、`firstRow`、`firstFrame`。播放以 `click` 为起点，分别标记 `selected`、`resolving`、`resolved`、`mediaReady`、`started`、`mediaClock`、`digitalLoopback`、`audible`。应用起播事件、媒体时钟前进、数字回环、物理出声分别给证据，未采到物理信号时 `audible` 为未测。
- **内存**。按 [runtime-memory.cjs](../../../../tests/runtime-memory.cjs) 一次调用 macOS `footprint -f bytes -j <文件> -p <pid> …`。逐点枚举主进程、渲染、XPC、音源、专用 GPU、音频及其他辅助进程，列出可归属系统服务与依据。缺 PID 时该点失败。按唯一 PID 汇总 `proc.footprint` 原始字节，展示时除以 1048576 得 MiB。分类 `dirty` 已含 `swapped`，堆、共享页、压缩页、分类均不得再加。报告 `peak`、`steady`、`hidden5`、`hidden60`、`hidden150`、`reopen`，隐藏时间按秒，从隐藏完成起算。保留实际采样时间、间隔和稳定窗口，峰值取窗口最大值，稳定值取同窗口中位数。重开代价单列。
- **功耗**。同一台机器至少交替 3 对，轮换先后顺序。暂停、后台连续播放、前台操作分别做，每次预热后稳定采样至少 15 分钟。每轮同环境无应用空载等长采样，记录两次时长。每分钟增量为 `energy / 负载分钟数 − idleEnergy / 空载分钟数`。只有功率时按时间积分。每对降幅为 `1 − 原生增量 / Electron 增量`，报告配对中位数和最小到最大范围。派生差值允许为负，单列到汇总。基线接近噪声、非正或方向相反时补样或判证据不足。可用 Instruments 与获授权的 powermetrics，缺可靠功率或能量则记未测。CPU、唤醒、网络和 GPU 单列，Energy Impact 不换算成瓦时或续航。
- **滚动**。时限为实际刷新周期，120 Hz、60 Hz 分母分开，错过率为 `missedFrames / frames`。缺帧时钟或无目标帧时未测。120 Hz 目标低于 1%。
- **第一轮**。取 `backgroundSource` 的 `hidden150` 整组内存与稳定增量能耗。内存主判定优先取每轮 `scenario=backgroundSource`、`point=hidden150`（无序号）、`metric=footprint` 的整组字节数；若同轮记录了多个带序号 `hidden150/<n>` 样本，汇总时须对该轮全部有效 `hidden150` 读数取中位数并显式注明，禁止挑选单个有利序号。两端同轮均成功且 Electron 字节数为正时，先算该轮 `1 − native / electron`，再取各轮降幅的中位数，偶数轮取中间两项的算术平均。同时报告最小–最大范围、有效对数和各轮未入选原因。不得先对两端读数分别汇总再求比值。相对目标分别至少 50% 和 30%，核心行为须通过。绝对目标（后台 100 MiB、空库 60 MiB、浏览搜索稳定 150 MiB、暂停 CPU 低于单核 0.5%、冷启动/首开/换词中位数 500/20/25 ms）另列。证据不足或未达相对门槛按计划最多两轮针对性补验，仍有缺口交路线评审。
