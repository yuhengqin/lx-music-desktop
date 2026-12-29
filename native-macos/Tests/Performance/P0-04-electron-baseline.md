# P0-04 阶段二：Electron v0.0.13 宿主机基线实测汇总

**当前结论**　开盖基线、短时延和 60 Hz 轨迹已有记录。复核仓库外 `P0-04-openlid` 与 `P0-04-openlid-20r` 的 3653 行和 180 行 JSONL，均通过单行格式与语义校验。本机可用屏幕为 60 Hz 与 74.97 Hz，缺 120 Hz 实测。默认设备的[媒体时钟](../Compatibility/Audio/output-quality.md)已经复测，仍缺数字回环、物理输出录音和可用于[净能耗对照](C05-energy-comparison.md)的功率基线。P0-04 保留待验收。

## 首轮合盖测量

首轮在 Apple Silicon 宿主机（Apple M5、16 GiB RAM、macOS 27.0 `arm64`、AC 电源 80%、`AppleClamshellState=Yes` 合盖状态）上，基于隔离克隆的 `262f1c353ce1953c74d5bd5550178dcfce9cba6c`（Electron `43.8.13`）运行 `run_electron_baseline.mjs --scenario all --rounds 1`，共输出 142 行 JSONL，全部通过 `validate_benchmark_jsonl.mjs` 单行格式与语义校验。

原始数据（含各场景日志、`raw.json`、`samples.jsonl`、`latency.json` 与 `environment.json`）留存本地编排目录：

`perf-raw/P0-04/`（另含首轮冒烟目录 `perf-raw/P0-04-smoke/`）

正式数据目录保护核验：运行前后 `~/Library/Application Support/lx-music-desktop` 的 mtime 均为 `1798347829`（`Dec 26 21:03:49 2026`），未发生写入；运行结束后无残留 `lx04` 临时 Electron 进程。

## 一、非特权能耗工具探测

在独占安静窗口直接探测：

```sh
/usr/bin/xcrun xctrace record --template "Power Profiler" --time-limit 3s --all-processes --output <tmp.trace>
```

结果：退出码 `2`，实测报错：

- `The Power Profiler instrument is not supported on macOS. Record on iOS or iPadOS instead.`
- `The Location Energy Model instrument doesn't support profiling All Processes.`

加上 `/usr/bin/powermetrics` 需要管理员权限（`sudo -n true` 不可用），**当前无免提权的 macOS 真实瓦特/焦耳能耗采集途径**。正式 `C05` 能耗对照需 `sudo powermetrics` 授权。

## 二、已取得的有效 Electron 基线数据（单轮实测）

| 场景 / 指标 | Electron v0.0.13 实测 | 进程数 | 原生参考（已完成项） | 说明 |
| --- | --- | ---: | --- | --- |
| `coldLaunch` `interactive` | **`353.31 ms`**（冒烟轮 `356.74 ms`） | 5 | `C01` 20 轮 P50 **`89.22 ms`**（1 进程） | 已初始化隔离配置 |
| `firstInstall` `interactive` | **`347.49 ms`** | 5 | `C01` **`89.58 ms`**（1 进程） | 全新空数据目录 |
| `open50k` `firstRow` | **`14.60 ms`**（`legacy/view`：`21.4 ms`） | 5 | `C02` 20 轮 P50 `254.17 ms` | Electron 走 SQLite；原生 C02 为 14 MiB 全量 JSON 解码原型适配器（内存分页本身约 `0.02 ms`），待 D02 替换后正式对照 |
| `open50k` `firstFrame` | `unmeasured` | 5 | `unmeasured` | 双 rAF 仅为绘制代理，未取得实际呈现时间 |
| `scroll60` | `1201` 帧，`660` 帧超时（`55.0%`） | 5 | `unmeasured` | 宿主机当前刷新率 `60.00 Hz` |
| `scroll120` | `unmeasured` | 5 | `unmeasured` | 宿主机实际刷新率 `60.002 Hz`，不符 120 Hz |
| `legacy/paused` `hidden-5 / 60 / 150` | `319.20 / 283.41 / 253.29 MiB` | 6 | 待 `C03`/`C04` | 完整 6 进程 `footprint`（注：合盖状态下 `hidden=false`，`trims=0`，脚本末尾断言“未完成两轮后台回收”失败） |
| `legacy/playingNoSearch` `hidden-5 / 60 / 150` | `298.41 / 273.12 / 247.56 MiB` | 6 | 待 `C03`/`C04` | 同上 |
| `legacy/playing` `hidden-5 / 60 / 150` | `319.63 / 284.24 / 256.96 MiB` | 6 | 待 `C03`/`C04` | 同上 |

说明：`legacy/paused`、`playingNoSearch`、`playing` 均已采集到 `hidden-150` 原始整组物理内存数据（6 进程合计 `247.56–256.96 MiB`），与历史参考约 `260 MiB` 吻合；但因未完成后台两轮回收断言，脚本退出码为 1，故不作为最终正式配对样本。

## 三、失败与未测场景根因分类

### 1. 硬件合盖无物理音频 IO 周期（`AppleClamshellState=Yes`）

受影响场景：`controlledOnline`、`localPlayback`、`backgroundSource`、`backgroundAfterSearch`、`desktopLyrics`、`effects`、`spectrum`、`effectsSpectrum`、`pausedHidden`、`legacy/handoff`。

- `controlledOnline` 中 `canplay`（`1061.8 ms`）、`playing`（`1062.0 ms`）、`playbackStarted`（`1062.1 ms`）均正常触发，但音频时钟在 8 秒内未前进，最终报 `outcome: timeout, reason: deadline`。
- `localPlayback`、`backgroundSource`、`pausedHidden` 等均超时于 `lx04.audio?.currentTime > 0 && !lx04.audio.paused`。
- `legacy/handoff` 超时于 `currentAudio.currentTime > 0 && currentAudio.currentTime < 5`。
- 与 `B01` 宿主机 `AVPlayer`（`-66681`）和 `AVAudioEngine`（`-10863`）现象完全同源。

### 2. 探针在合盖 / 未激活窗口下的交互局限

- `emptyStartup`：超时于 `electron_extra_probes.cjs:362` `await wait('document.hidden')`（合盖环境下 `win.hide()` 后 `document.hidden` 未变为 `true`）。
- `search20`、`pasteCold`：超时于 `electron_extra_probes.cjs:395` `await wait('window.lx04First')`（`sendInputEvent` 发送 `Meta+F` 未能触发搜索框聚焦）。
- `legacy/paused`、`playingNoSearch`、`playing`：合盖/非前台状态下 `background.hidden=false`，`trims=0`，触发 `AssertionError: 未完成两轮后台回收`。

### 3. 计划中原本待接入或环境不匹配项

- `legacy/unit`：`unmeasured`（Node 单元回归无 Electron 首行或呈现时钟，原始统计见 `legacy.stdout`）。
- `operationLoop`、`continuous8h`：`unmeasured`（分别待 C03/C06 接入 30 分钟循环和 8 小时连续输出）。
- 能耗读数：无可用免提权采集途径（见第一节）。

## 四、解除条件与后续动作

本阶段二已完成所有在当前合盖、无 `sudo` 条件下可采集的 Electron v0.0.13 基线，**`P0-04` 暂不勾选为最终闭环**。待以下外部条件解除后补跑受阻场景及正式多轮对照：

1. **打开 MacBook Air 屏幕盖或接入耳机 / USB 声卡**：补跑 `controlledOnline`、`localPlayback`、`backgroundSource`、`backgroundAfterSearch`、`desktopLyrics`、`effects`、`spectrum`、`effectsSpectrum`、`pausedHidden`、`legacy/handoff` 与 `emptyStartup`。
2. **授权 `sudo powermetrics`**：补齐 Electron 与原生版配对的后台能耗与空载校准读数。
3. **适配未聚焦窗口 `Meta+F` 探针触发**（在补跑 `search20`/`pasteCold` 前单独处理，不改动原版业务代码）。
4. **`scroll120`**：需 120 Hz 显示设备。

## 五、开盖复测实测结果（`2026-12-28`，`perf-raw/P0-04-openlid/`）

开盖（`AppleClamshellState=No`）、接外接显示器（`LG FULL HD`，当前刷新率 `74.97 Hz`）、默认扬声器非静音环境下，基于同一隔离构建 `262f1c35` 跑通 `run_electron_baseline.mjs --out perf-raw/P0-04-openlid`：**退出码 `0`、`3,653` 行 JSONL 全过契约校验、`NO_LEFTOVER`、旧正式数据目录 `mtime` 仍为 `1798419903`（`Dec 27 17:05:03 2026`）未发生写入**。

| 场景 / 指标 | Electron v0.0.13 开盖实测 | 进程数 | 原生参考（已核实） | 变化 / 说明 |
| --- | ---: | ---: | ---: | --- |
| `emptyStartup` `hidden6` | **`189.04 MiB`**（`interactive` `439.16 ms`） | 5 | `17.74 MiB`（1 进程） | `-90.6%`（`≤ 60 MiB`） |
| `coldLaunch` `interactive` | **`428.47 ms`** | 5 | `89.22 ms` | `-79.2%` |
| `firstInstall` `interactive` | **`401.49 ms`** | 5 | `89.58 ms` | `-77.7%` |
| `open50k` `firstRow` | **`23.10 ms`**（SQLite） | 5 | `254.17 ms`（JSON 解码） | 待 D02 SQLite |
| `pasteCold` `firstRow` | **`151.80 ms`** | 5 | `141.38 ms` | `-6.9%` |
| `search20` `firstRow` | **`35.00 ms`**（预热 `38.50 ms`，20 次热词 `32.7–37.8 ms` / P95 `36.50 ms`） | 5 | `6.55 ms`（P95 `9.40 ms`） | `-81.3%` |
| `localPlayback` `selected / mediaReady / started / mediaClock` | `2.10 / 18.90 / 19.00 / 25.00 ms` | — | — | 非静音实测 |
| `backgroundSource` `hidden5 / 60 / 150` | `330.41 / 283.74 /` **`246.84 MiB`** | 7 | `full-900s` `88.30 MiB` / `C04` `109.14 MiB` | `-55.8%` 至 `-64.2%`（CPU `1.877%`、唤醒 `3,845`） |
| `backgroundAfterSearch` `hidden5 / 60 / 150` | `354.88 / 296.34 /` **`266.68 MiB`** | 7 | 待正式配对 | CPU `1.916%`、唤醒 `3,930` |
| `pausedHidden` `hidden5 / 60 / 150` | `326.43 / 264.18 /` **`222.68 MiB`** | 6 | `C05 1×15m` `157.83 MiB` | `-28.1%`（Electron CPU `0.404%` / 唤醒 `810`） |
| `desktopLyrics` `steady` | **`329.10 MiB`** | 7 | 待 `G04` | — |
| `effects` / `spectrum` / `effectsSpectrum` CPU | `6.96%` / `25.49%` / `25.35%` | 6 | `effects-180s` `0.848%`（无频谱） | 唤醒 `1,620 / 2,426 / 2,595` |
| `scroll60` / `scroll120` | `unmeasured` | — | `unmeasured` | 外接显示器刷新率 `74.97 Hz`，与 60/120 Hz 目标不符 |
| `operationLoop` / `continuous8h` / 功率能耗 | `unmeasured` | — | — | 待 `C05` 真实 `powermetrics` 3×15m |

仍缺项：真实 `powermetrics` 瓦特/焦耳能耗与严格 60/120 Hz 显示器滚动基线（其余开盖 Electron 功能、音频与隐藏内存基线已全部采集完成）。

## 六、20 轮开盖短时延基线补测与报告勘误（`2026-12-29`，`perf-raw/P0-04-openlid-20r/`）

- **勘误**：第五节表格此前将 `search20 firstRow`（`38.50 ms`，单次预热）误用为热搜索中位数；`perf-raw/P0-04-openlid/latency.json` 证实 **20 次热搜索（`search20 firstRow/1-20`）实际 P50 为 `35.00 ms`（P95 `36.50 ms`、max `37.80 ms`）**，现已纠正。
- **20 轮补测**：在开盖（`AppleClamshellState=No`）、基于同一隔离构建 `262f1c35`（Electron `43.8.13`）串行运行 4 个短时延场景各 **20/20 轮**（共 `80/80 ok`，0 失败 0 取消、`NO_LEFTOVER`、旧正式数据目录 `mtime` 保持 `1798524833 Dec 28 22:13:53 2026` 未变）：

| 场景 / 指标 | 有效轮次 | Electron 20 轮 P50 / P95 / max | 原生参考 | 对比与说明 |
| --- | ---: | ---: | ---: | --- |
| `coldLaunch` `interactive` | 20/20 | **`665.49`** / `938.55` / `951.46 ms` | `C01` 20 轮 P50 **`89.22 ms`** | `-86.6%`（注：本次测量期间后台存在 `WorkBuddy AI` 等桌面进程，高于首轮单样本 `428.47 ms`） |
| `firstInstall` `interactive` | 20/20 | **`665.19`** / `783.06` / `808.88 ms` | `C01` **`89.58 ms`** | `-86.5%` |
| `open50k` `firstRow` | 20/20 | **`20.60`** / `29.30` / `29.80 ms` | `C02` `254.17 ms` | Electron 走 SQLite；原生 `C02` 为 14 MiB 全量 JSON 解码原型适配器（未达 `≤ 20 ms`），待 `D02` 替换复测 |
| `pasteCold` `firstRow` | 20/20 | **`176.90`** / `252.00` / `294.40 ms` | `C02` 20 轮 P50 **`141.38 ms`** | `-20.1%` |
| `search20` `firstRow/1-20` | 20/20 | **`35.00`** / `36.50` / `37.80 ms` | `C02` 400 次 P50 **`6.55 ms`** | `-81.3%`（预热首词 `38.50 ms` 单列） |

该轮仍缺 `open50k firstFrame`、真实功率和目标刷新率滚动。

### 60 Hz 采集器复核

两端会在已有屏幕中选择目标刷新率，不更改系统设置。内置屏单次 20 秒轨迹，隔离的 v0.0.13 生产包 Electron rAF 记录 1,201 个间隔，其中 705 个严格大于刷新周期。原生窗口 CADisplayLink 记录 1,201 个间隔，其中 6 个严格超时。两端滚动超过 19.5 个视口并返回顶部。Electron 时间戳存在 0.1 ms 量化，16.7 ms 也会落入超时桶。严格超时数不等于实际丢帧数，也不能证明显示性能的相对降幅。本机未接入 120 Hz 屏幕，目标仍待验证。

### C02 分页样本复测

开盖、arm64 Release、每轮新进程。按 Electron 长文本的曲名、歌手和专辑准备只读分页副本，保留 P0-03 多平台身份。三个场景生成同一份清单，准备分别用时 136.99、134.74、159.34 ms，均在启动应用前完成。保留原始 JSON 诊断口径，不用此结果推算正式 SQLite v7 性能。460 行均通过契约校验，失败与取消均为 0。

| 原生观测项 | 有效数 | P50 / P95 / 最大值，毫秒 |
|---|---:|---:|
| 首行就绪 | 20 | 18.84 / 32.14 / 32.62 |
| 首次显示刷新 | 20 | 51.05 / 63.70 / 64.11 |
| 冷粘贴 | 20 | 30.17 / 46.57 / 56.33 |
| 预热后连续换词 | 400 | 13.21 / 14.89 / 29.38 |

### C02 行复用修复后的复测

`30e49b13`，列表基准使用独立 Release 可执行文件，摘要前缀 `c700e0ff`。按相同分页入口串行执行 `Scripts/bench.sh open50k --rounds 20` 和 `Scripts/bench.sh search20 --rounds 20`，归档 `perf-raw/validation-358f41b8/`。440 行全部有效，无失败、取消或未测。每一轮都是新进程。

| 原生观测项 | 有效数 | P50 / P95 / 最大值，毫秒 |
|---|---:|---:|
| 首行就绪 | 20 | 21.20 / 28.32 / 40.46 |
| 首次显示刷新 | 20 | 39.60 / 43.68 / 44.20 |
| 预热后连续换词 | 400 | 6.70 / 8.01 / 22.42 |

本轮首行中位数高于 20 ms 目标 1.20 ms。保留前一轮 18.84 ms，两轮差异不足以将首开波动归因于行复用。热搜索满足 25 ms 目标。冷粘贴仍引用上一轮，未混入本轮比较。
