# P0-04 Electron v0.0.13 隔离基线

从仓库根目录运行。采集固定使用 `262f1c353ce1953c74d5bd5550178dcfce9cba6c`、原版生产构建和 [P0-05 规范](../Compatibility/Contracts/benchmark-spec.md)。编排、自检和转换只依赖 Node 标准库及系统命令。实际构建另需原版锁定的依赖、Git、npm 和 macOS 图形会话。不要直接启动探针。

## 离线验收

```sh
P=native-macos/Tests/Performance
node "$P/verify_collectors.mjs"
node "$P/run_electron_baseline.mjs" --self-test
for f in "$P"/*.mjs "$P"/*.cjs; do node --check "$f" || exit 1; done
preview=$(mktemp -d)
node "$P/run_electron_baseline.mjs" --dry-run --scenario all --out "$preview"
rmdir "$preview"
```

两个自检入口等效。`electron_to_jsonl.mjs --self-test` 也执行同一套合成测试。dry-run 只读检查路径与提交，打印 JSON 计划。XXXXXXXX 代表运行时随机目录，{n} 从 1 到 `--rounds`。自检的配对另一端是临时合成行，仅验证结构，绝不能用于比较。

## 宿主机独占窗口

1. 在同一台 Mac 上固定电源、合盖状态、亮度、刷新率、热状态、输出设备及音量。关闭其他基准、构建和调试器，保留登录桌面，运行时不要操作窗口。实际播放用低幅合成 WAV，应用音量为 50%，工具不修改系统音量。新探针会显示窗口并发出声音。
2. 使用普通用户。自动创建临时 Git 克隆，校验脱离分支的 HEAD，执行 `npm ci`、确保 Electron 二进制就绪，再运行 `npm run build`。安装依赖可能需要网络。构建与采样串行，只有临时克隆内的构建会清理 dist 和 build。固定提交包含旧测试读取的 Git 元数据，不能用无 Git 信息的目录替代。
3. 指定仓库外全新或空的 `--out`。省略时打印自动创建的归档路径。每个命令独立构建一次，所有轮次共用此构建。先看单轮失败原因和环境，再决定哪些时延需要补足 20 个有效样本。不要并发运行以下命令。

```sh
P=native-macos/Tests/Performance
run="$P/run_electron_baseline.mjs"
node "$run" --probe-power
out=$(mktemp -d)
node "$run" --scenario all --out "$out"
node native-macos/Tests/Compatibility/Contracts/validate_benchmark_jsonl.mjs "$out/samples.jsonl"

# 单独复测示例，每条使用独立归档
node "$run" --scenario legacy --out "$(mktemp -d)"
node "$run" --scenario coldLaunch --rounds 20 --out "$(mktemp -d)"
node "$run" --scenario firstInstall --rounds 20 --out "$(mktemp -d)"
node "$run" --scenario backgroundSource --out "$(mktemp -d)"
```

可选的 `--copy` 和 `--repo-copy` 指向已有的独立 Git 副本，两者选一。只读取指定提交，不采用脏文件、本地 node_modules 或旧产物。示例中的 src 用完由创建者保管。主仓库、当前工作树和旧版用户数据目录及其子路径均不能指定为副本或输出，检查解析后的路径以阻止符号链接绕过。

```sh
src=$(mktemp -d)
git clone --local --no-hardlinks --no-checkout . "$src"
git -C "$src" checkout --detach 262f1c35
node "$run" --copy "$src" --scenario open50k --rounds 20 --out "$(mktemp -d)"
```

编排器在 `/private/tmp` 下用 mktemp -d 建独占目录，各轮 HOME、TMPDIR、应用数据、会话、下载和日志均在其中。预置数据和测量分进程，同轮共用隔离数据。只复制探针到临时克隆根，原版源码和测试文件不改动。阻断协议注册、全局快捷键和非夹具网络请求。普通失败、超时、SIGINT、SIGTERM 清理受控进程组和临时目录，保留结果。退出码 130、143 表示取消。强制杀死编排器或断电无法保证清理。不要在已被中断的归档中续写。

## 场景

单项命令为 `node "$run" --scenario <ID> --rounds 1 --out "$(mktemp -d)"`，将 ID 替换为下表任一项。`all` 含旧回归和全部 19 个路由，P1 只运行一次。未测行无 value，必须检查 status 和 reason。

| ID | 操作及判定 |
| --- | --- |
| emptyStartup | 空库可操作后隐藏，采 hidden6。 |
| coldLaunch | 先初始化并检查隔离配置，再启动全新进程，保留本轮缓存。 |
| firstInstall | 从空 HOME 开始，包含初始化。与 coldLaunch 一样，用主窗口初始化事件、可见工具栏、歌单入口和无阻挡弹窗判断可操作。 |
| open50k | 从空收藏点击试听列表，核对首行 ID、长标题和总数。双 rAF 时间留在 raw.json，实际 firstFrame 未测。 |
| pasteCold | 聚焦时立即模拟粘贴“曲目 4567”，不读写系统剪贴板。 |
| search20 | 聚焦后等 180 ms，4567 预热单列，4568 至 4587 逐次核对首行。 |
| localPlayback | 本地合成 WAV 首曲点击、生产播放事件、媒体时钟。未覆盖定位及自然切歌的独立物理输出。 |
| controlledOnline | 复用静音 P1 的受控响应、缓存、失败换源等分组。按 opId 保留阶段和取址、媒体请求数。 |
| backgroundSource | 五万首长文本，未搜索，在原歌单隐藏 150 秒，音源与设备证据见下。 |
| backgroundAfterSearch | 同音源，先完成 search20 并关框。 |
| pausedHidden | 本地起播后暂停，执行 search20，关闭搜索框，在原歌单隐藏 150 秒。 |
| desktopLyrics | 本地起播后打开桌面歌词，主窗口隐藏，检查歌词窗口可见并采整组占用。 |
| effects | 固定 1 kHz +4 dB 单段 EQ，验证运行中的滤波器，关闭频谱。 |
| spectrum | 关闭 EQ，打开播放详情，检查可见画布和分析器刷新。 |
| effectsSpectrum | 同时验证 EQ 和频谱。三种负载均在播放预热后采样 10 秒。 |
| scroll120、scroll60 | 分别在目标刷新率下执行。固定窗口视口，每秒 2 个视口，向下 10 秒再返回 10 秒。用 --rounds 重复。未匹配的刷新率记未测，需手动固定对应显示模式后分开跑。 |
| operationLoop、continuous8h | 仅输出未测及原因。尚无 30 分钟逐轮正确性或 8 小时异常外放监测，不启动缩短版。 |

### 主对照与测量口径

- 直接调用原版 runtime-perf.cjs 的 seed，传入 --long、--playing，生成 50,000 首长标题和 180 秒 WAV。音源组仅把首曲的本地身份替换为 kw_0，保留标题、顺序、总数。通过正式导入 IPC 加载原版 handoff 脚本，取址延迟 180 ms，测试会话在 120 ms 后返回同一 WAV。脚本 SHA-256 固定为 `c7b93c0259abc0eeb1df3f5f175d39f70af19892bd175db1a55b2aeeeeb0720f`。原生端应对齐此负载。
- 检查系统默认设备和静音状态、媒体元素、应用可听状态、媒体时钟、暂停和中断事件。每 5 秒检查音源窗口及同一 PID。未加载、静音、无媒体请求或中断的样本不能成为主对照成功行。device 表示应用向设备输出，未接数字回环或麦克风，audible 仍未测。
- 隐藏后 5、60、150 秒各调用一次 `footprint -f bytes -j 文件 -p PID …`，以 app.getAppMetrics 枚举全部进程，按 PID 汇总 proc.footprint。旧明细仅有 total 时，按外层 PID 和同序类型核对，合计 MiB 后转整数 bytes，存在原版三位小数舍入误差。分类、dirty、swapped、堆、RSS 不相加。共享服务未能独占归属时不计。没有连续峰值、重开或稳定中位数的场景不能用单点替代。
- CPU 以累计 CPU 秒差除以实际秒数乘 100。wakeups 是分段 idleWakeupsPerSecond 积分取整的代理，PID 变化或无有效计数器时相应项未测。频谱刷新次数和窗口时长保存在原始输出。滚动用 rAF 间隔数作 frames，严格大于实际刷新周期的间隔计一次 missedFrames，比例在 frameStats。rAF 只反映应用帧调度，无法证明显示硬件逐帧呈现。
- `--probe-power` 仅尝试普通用户的 powermetrics 短探测和 xctrace 模板枚举，不用 sudo，不录制 Instruments。可列出 Power Profiler 不能证明有录制权限。未采可靠功率或配对空载，energy、idleEnergy、power 及两段能耗 duration 均未测。没有可归属 GPU 活动时同样未测。150 秒内存窗口不能替代 C05 要求的至少三对、每段至少 15 分钟稳定测量。

### 旧回归和输出

`legacy` 在同一临时构建下按以下顺序执行。Node 预加载器仅给原测试启动的 Electron 添加记录入口，保留其 --mute-audio、离线夹具和原参数。

```sh
npm run test:perf -- --full
node tests/library-view.electron.cjs --full
npm run test:perf:runtime -- --p1-stages --full
npm run test:perf:runtime -- --handoff --full
npm run test:perf:runtime -- --memory --full --long --stay
npm run test:perf:runtime -- --memory --full --long --stay --playing --no-search
npm run test:perf:runtime -- --memory --full --long --stay --playing
```

- plan.json 记录命令、数据与归档路径。environment.json 包含环境、工具版本、构建摘要、各轮状态计数和列表查询数。每轮目录保留环境、阶段 stdout 和 stderr、raw.json 及已校验 samples.jsonl。原始日志中的外部地址被省略。列表 IPC 次数在 raw.json 的 requests 中，契约没有同义指标，不填成取址或媒体请求。
- 根 samples.jsonl 汇总 electron/ 下的场景。P1 只作为 muted 的 controlledOnline，不能推断出声。其余旧入口在 legacy/ 下逐项保存，不并入主对照。Node 单元统计、旧版私有内存及仅有分位数的汇总保留在日志，不能还原逐次读数。旧播放内存按 localPlayback 单列，静音无音源的长测不会标为 backgroundSource。
- monotonicNs 由父进程在启动前取零点，收到标记时记录，包含消息送达开销。动作延迟只使用同一渲染时钟的差值。P1 批量输出的时间戳表示收到报告的时刻，事件原始时间保留在 raw.json。latency.json 使用最近秩 P50、P95 和最大值，失败、取消、未测单列。先检查有效数，单轮不能用于判定收益。
- 可从归档重新转换。裸旧日志缺少可信进程、时钟和轮次时不能补造。输出文件须不存在。

```sh
node "$P/electron_to_jsonl.mjs" "$out/electron/backgroundSource/round-1/raw.json" "$out/recheck.jsonl"
cmp "$out/recheck.jsonl" "$out/electron/backgroundSource/round-1/samples.jsonl"
```
