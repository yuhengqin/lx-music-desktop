# P0-04 阶段二：Electron v0.0.13 宿主机基线实测汇总

本次在 Apple Silicon 宿主机（Apple M5、16 GiB RAM、macOS 27.0 `arm64`、AC 电源 80%、`AppleClamshellState=Yes` 合盖状态）上，基于隔离克隆的 `262f1c353ce1953c74d5bd5550178dcfce9cba6c`（Electron `43.8.13`）运行 `run_electron_baseline.mjs --scenario all --rounds 1`，共输出 142 行 JSONL，全部通过 `validate_benchmark_jsonl.mjs` 单行格式与语义校验。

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
