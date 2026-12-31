# 原生测试与性能入口

在仓库根目录执行。脚本使用 Bash、Git 和 Node.js 标准库，沿用 [原生构建环境](../README.md)、[P0-03 样本工具](../Tests/Fixtures/README.md) 和 [P0-05 双端规范](../Tests/Compatibility/Contracts/benchmark-spec.md)。P0-01 调用已有的 Python 3 校验器，P0-05 需要能直接加载 TypeScript 的 Node.js。仅 D02 双端对照需要旧端测试所用的 TypeScript 和能由当前 Node.js 加载的 `better-sqlite3`。

## 测试

```sh
S=native-macos/Scripts
"$S/test.sh" P0-01
"$S/test.sh" P0-02
"$S/test.sh" P0-05
"$S/test.sh" D02
"$S/verify_scripts.sh"
```

| 任务 | 实际执行 |
|---|---|
| P0-01 | 校验功能矩阵和旧版入口 |
| P0-02 | 七个 SwiftPM 模块的 Debug 测试及 arm64 Release 应用构建 |
| P0-03 | 双次生成样本、核对清单、音频与 HTTP 替身 |
| P0-05 | 冻结的 JSONL 自检、旧版 IPC 映射和 LXDomain 测试 |
| P0-06 | 运行 verify_scripts.sh，覆盖控制流、采样器、19 个场景和非法参数 |
| D02 | 构建 arm64 Release，运行[双端曲库对照](../Tests/Compatibility/Library/verify_d02.cjs)，检查两种备份各 500 页、176 次移动及旧端回读 |
| LXDomain | 仅运行 LXDomainTests |

新增任务时在 [test.mjs](test.mjs) 的 `tasks` 中登记配置与参数数组。执行目录固定为 `native-macos/`。命令输出原样保留，每条命令前后另写 JSON 日志，含任务、HEAD、配置、UTC 时间、参数、状态、退出码和失败原因。命令失败即停并传递非零退出码。未知任务或参数错误返回 2。

SwiftPM、Clang 和 Xcode 缓存使用工程已忽略的路径。仅当受限环境禁止嵌套沙盒时，使用 `SWIFTPM_SANDBOX_OPTION=--disable-sandbox "$S/test.sh" P0-02`，P0-05 和 LXDomain 同理。

每条命令单独建立进程组。收到 SIGINT 或 SIGTERM 时终止该组，超出 1.5 秒仍存活则发送 SIGKILL，等待子进程退出并核对组已消失。取消记录为 `cancelled`，分别返回 130、143。每次测试的 TMPDIR 在退出前清理，构建缓存保留。

自检等待受控进程和下级 sleep 就绪后再发信号。依次断言通过 0、故意失败 23、SIGINT 130 和 SIGTERM 143，核对原因、三个 PID、进程组与临时目录。自检整体通过时返回 0。测试日志中的预期失败与取消不会写作应用性能读数。

## C01 宿主机验收与性能归档

在已登录的 macOS 图形会话中，从本工作树构建 Release。关闭同一验证包的其他实例，保持前台可激活。运行时不要切换窗口、启动构建或调整系统负载。以下命令在仓库根目录执行，保留基准归档，退出时清理自检目录。

```sh
(
  set -eu
  unset LX_NATIVE_DATA_DIR
  S=native-macos/Scripts
  C=native-macos/Tests/Compatibility/Contracts
  "$S/test.sh" P0-02
  app="$PWD/native-macos/.derived-data/Build/Products/Release/LXMusicNative.app"
  exe="$app/Contents/MacOS/LXMusicNative"
  lipo -archs "$exe"
  otool -L "$exe"
  plutil -p "$app/Contents/Info.plist"
  work=$(mktemp -d)
  trap 'rmdir "$work/全新 数据" "$work"' EXIT
  LX_NATIVE_DATA_DIR="$work/全新 数据" "$exe" --lifecycle-check
  "$S/verify_scripts.sh"
  out=$(mktemp -d)
  echo "归档目录 $out"
  "$S/bench.sh" emptyStartup --out "$out/emptyStartup"
  "$S/bench.sh" coldLaunch --rounds 20 --out "$out/coldLaunch"
  "$S/bench.sh" firstInstall --rounds 20 --out "$out/firstInstall"
  node "$C/validate_benchmark_jsonl.mjs" "$out"/*/samples.jsonl
)
```

检查主程序仅含 arm64、没有 CFBundleURLTypes。脚本检查主程序的直接链接与导入符号，拒绝直接引入 JavaScriptCore 或 JSContext。C03 已接入原生音频框架，空窗口路径不创建播放链。生命周期和启动探针仍创建空窗口，音源自检仍需单独指定 `--source-host-check`。链接检查与进程快照的覆盖范围有限，无法检测任意动态创建的对象或快照间已退出的短命进程。

`--lifecycle-check` 在原有六条事件之间还检查 `orderOut` 和恢复。可手动用 ⌘W 关窗、⌘0 或 Dock 重开、⌘Q 退出。Instruments 的 os_signpost 子系统为 `com.lxmusic.native.validation`，类别为 `Lifecycle`，事件有 Launch、DataDirectoryReady、ApplicationReady、WindowVisible、WindowWillClose、WindowReopened 和 ApplicationWillTerminate。

### 三项启动场景

- `coldLaunch` 每轮预建隔离配置目录，再拉起全新进程。当前空窗口没有持久配置文件。目标缓存为空，不清理系统缓存。
- `firstInstall` 让全新进程从不存在的数据目录开始，含创建和写入探针。两个场景都使用中文空格路径，测完删除。基准拒绝外部传入的 `LX_NATIVE_DATA_DIR`，避免误用已有配置。
- `emptyStartup` 使用新目录、空库、无音源、无播放。首次可操作后执行 `orderOut`，确认不可见，再等待 6 秒。应用收到采集器完成通知后才退出，超时或取消时回收应用及采样工具各自的进程组。

单独运行 `LX_NATIVE_DATA_DIR="$work/数据" "$exe" --startup-probe --hide-seconds 6` 可观察逐行 JSON。省略隐藏参数时到首次可操作即退出。探针在启动回调返回后，检查事件循环、可见非最小化的键窗口及关闭命令的响应目标。首次可操作和窗口可见分别计时。无图形会话时自检与探针在数据目录检查后以 77 退出。

`bench.sh` 额外设置 `LX_NATIVE_PROBE_CONTROL=1`，以管道发送 sync、可选的 hide 和 finish。在拉起进程前取 Node 单调时钟零点，故 launch 相对时延为 0。Swift 用 DispatchTime 记录入口和可操作等原始纳秒，按十进制字符串传输。用 sync 往返中点估计两端偏移，半程为误差界，清单保留收发时间、偏移和误差。interactive 时延包含进程创建、进入 Swift 前的装载和目录检查，不包含后续握手及进程枚举。

- 首次可操作、等待隐藏采样期间每秒及采样前后，用 `ps` 检查进程组、后代及应用包内进程，含由 launchd 拉起的 XPC。额外辅助进程或主 PID 缺失均判失败。清单只保存归属进程和检查时间。
- `hidden6/footprint` 对应观测点 hidden6、指标 footprint。向 [footprint.mjs](footprint.mjs) 传入采样时的完整清单，执行一次 `/usr/bin/footprint -f bytes -j 文件 -p PID …`。按唯一 PID 加总 proc.footprint 原始字节，不重复累加分类。C06 检查点另存同次采样的 `footprint.bytesByPID`，用来区分主程序与脚本宿主的增长，标准 BenchmarkSample 保持原格式。记录调用起止时间，除以 1048576 可换算为 MiB。
- window 的 cpu、wakeups 取隐藏完成至采样时的计数差。仅有主进程时，CPU 为 getrusage(RUSAGE_SELF) 用户和系统毫秒增量之和除以实际间隔毫秒后乘 100%，单核满载为 100%。唤醒为 TASK_POWER_INFO 的 task_interrupt_wakeups 差值，含探针自身开销。缺少读数仅标记对应项未测。两者均不代表实测能耗。

### 文件与判定

场景 ID 取自 [BenchmarkSample Schema](../Tests/Compatibility/Contracts/benchmark-sample.schema.json)。`--round` 指定起始轮号，`--rounds` 指定轮数，均默认 1。每轮串行，`--out` 接受仓库外的新目录或空目录，省略时自动新建临时归档。输出的 `output=` 指向归档，outputPath 相对于其父目录。

- `samples.jsonl` 每行一个观测点和指标，写出后运行冻结的单端校验器。退出 0 只表示归档通过校验。检查每行 status，只有 ok 计入有效结果。缺构建、图形会话或测量权限时记 unmeasured。启动或核验失败记 failed，返回非零。SIGINT、SIGTERM 记 cancelled，返回 130、143。非成功行仅写原因，不带 value。
- `environment.json` 含 HEAD、工作区状态、系统与工具信息、可执行文件和共享样本清单的 SHA-256、各轮原始标记、进程清单、时间和失败原因。工作区有改动时 HEAD 只标识基底。interactive 汇总请求、有效、失败、取消、未测数，按升序第 ceil(p × n) 个有效值报告 P50、P95 和最大值。少于 20 个有效样本仅供冒烟，补样时从下一轮号开始另存。双端对照仍须按 P0-05 同机交替复测。
- 其余场景保留原有观测点和 unmeasured 原因。主对照保留 hidden150 整组内存及负载、空载各两行能量与时长。双 sleep 进程的采样器冒烟仅在 `verify_scripts.sh` 运行，不计入应用性能。

## C02 原生大列表

`--list-probe` 单独装入列表面板。普通启动装入最小播放器。生命周期自检和启动探针仍走空窗口，均不读取夹具或建立搜索索引。面板可切换四档长文本歌单和两张短歌单，筛选曲名、歌手与专辑。筛掉当前曲目时暂时隐藏选中项，清除筛选后恢复。换单后按成员标识重定位，找不到时清空。

列表探针使用 `sqliteLibraryAdapter`。`bench.sh` 和 C04 的列表场景在被测进程外用 Node.js 内置 `node:sqlite` 执行旧端 [tables.ts](../../src/main/worker/dbService/tables.ts)，将 P0-03 的六张样本单写入 v7 文件。四档样本的原始歌单编号相同，因此按选择器顺序分配 `c02-0` 至 `c02-5`，保留成员编号和发行字段。五万首的标题、歌手和专辑使用与 Electron 相同的长文本。工具需能直接加载 TypeScript，本轮使用 Node.js 26.15.0。

每轮从 `library/c02.db` 创建独占副本，经 D01 校验后由 D02 打开。手动传入原始 JSON 或历史分片时，先导入隔离目录，关库后重新打开。存在数据库但校验失败时直接报错。导入、开库和退出路径均不改写输入。正常退出和采样中断时会关闭连接并清理本轮目录。

首批 100 行，相邻页校验版本和游标，远跳直接读目标页。表格最多缓存两页，滚动补页只重填相应行。首次搜索按当前数据库版本生成曲名、歌手和专辑的精确匹配索引，只为命中的当前页加载发行和坐标。换词复用该索引，数据库版本变更后重新构建。C03 播放器、C05 和 C06 仍用每页 200 行的 `prototypeFixtureAdapter`，两种适配器的结果分开统计。

### 无图形会话的契约自检

在仓库根目录执行。仅生成并校验 23 行合成协议样例，检查错误首尾标识、缺少换词和未测首帧等分支。临时输出在自检退出时删除。

```sh
node native-macos/Scripts/verify_scripts.mjs --list-contracts
```

### 宿主机验收

在已登录的 macOS 图形会话、同一工作树的 Release 构建下执行。以下命令保留样本、探针输出和基准归档。可以复用已有的完整 `LX_FIXTURES_DIR`，基准会核对全部五个歌单文件的 SHA-256。未设置时每次调用基准自动生成一份临时夹具，供各轮共用，退出后清理。生成依赖见 [P0-03](../Tests/Fixtures/README.md)。

```sh
set -eu
unset LX_NATIVE_DATA_DIR
S=native-macos/Scripts
exe="$PWD/native-macos/.derived-data/Build/Products/Release/LXMusicNative.app/Contents/MacOS/LXMusicNative"
out=$(mktemp -d)
echo "归档目录 $out"
export LX_FIXTURES_DIR="$out/fixtures"
node native-macos/Tests/Fixtures/generate_fixtures.mjs --seed 20261226 --full --out "$LX_FIXTURES_DIR"
"$S/verify_scripts.sh"
for scenario in open50k pasteCold search20; do
  LX_NATIVE_DATA_DIR="$out/隔离数据-$scenario" "$exe" --list-probe --scenario "$scenario" \
    --fixtures "$LX_FIXTURES_DIR" --round 1 > "$out/$scenario.json"
  "$S/bench.sh" "$scenario" --rounds 20 --out "$out/$scenario"
done
node native-macos/Tests/Compatibility/Contracts/validate_benchmark_jsonl.mjs "$out"/*/samples.jsonl
```

手动检查时运行 `LX_NATIVE_DATA_DIR="$out/手动检查" "$exe" --list-probe --fixtures "$LX_FIXTURES_DIR"`。省略场景会从空单开始并保留窗口。核对长文本截断、键盘选择、跨页滚动、连续切换歌单和搜索清空后的选中恢复。

### 读数口径

- 每轮启动新进程，沿用管道往返中点校准。应用内用 DispatchTime 单调纳秒计时，原始绝对纳秒保存为十进制字符串。列表仅登记由采集器启动并核对的主进程 PID，不做整组资源测量。
- `open50k` 在空单已装入并提交绘制后切换到尚未打开的五万首。`prepareMs` 为进程外建库耗时，`databaseOpenMs` 为应用隔离复制、校验和开库耗时，直接传 JSON 时包含导入。两者均在切单前单列。`firstRow` 从选择动作开始，包含 `metadataMs` 的歌单版本与排序核验、`queryMs` 的首批查询解码和 AppKit 可见标题检查。计时后还核验首尾 `kw_0` 与 `wy_49999`、排序坐标 `1024` 与 `51200000`、首页 100 行、两页缓存、跨页、深跳、快速切单取消、选择保持和复用。核验失败整轮记 failed。
- `firstFrame` 记录 AppKit 提交绘制后首个有效窗口 CADisplayLink 回调的到达时间。这是显示刷新观测点，不能确认像素实际呈现。窗口不可见或超时无回调则写 unmeasured。`scroll120` 和 `scroll60` 会选择已有的匹配固定刷新率屏幕，按每秒两个视口滚动十秒再原速返回。执行 `Scripts/bench.sh scroll60` 或 `Scripts/bench.sh scroll120`。原始帧间隔、视口高度、最大位移和结束位置在 `rounds[].mark.scroll` 中。与 Electron 共用轨迹校验和逐间隔统计，缺少目标屏幕、窗口不可见或刷新率变化时不出帧数。
- `pasteCold` 聚焦后立即将序号 4567 的标题前缀一次送入搜索框原生编辑器，不访问系统剪贴板。`search20` 聚焦后等 180 毫秒，以 4567 预热，随后逐次输入 4568 至 4587，核对首行后再换词。由 `bench.sh` 启动时按冻结合同使用“曲目 4567”至“曲目 4587”，每次都要有 11 条命中且首行标识正确。保留 P0-03 多平台发行身份。
- `environment.json` 的 rounds[].mark 保留 opening、warmup、searches、首帧、载入耗时、首尾标识、取消及复用计数。firstRow 和 firstFrame 分别汇总请求数、有效数、失败数、取消数、未测数及 P50、P95、最大值，无有效值时分位数为空。`samples.jsonl` 每轮首开两行、冷粘贴一行、预热换词二十行。换词汇总仅包含 warm 的 `firstRow/1` 至 `firstRow/20`，预热单列在清单中。旧请求取消计数独立于整个基准被信号取消的次数。

## C03 最小播放器

在 `native-macos/` 构建 Release 后，运行 `Scripts/package_player.sh` 和 `node Scripts/verify_player.mjs --headless`。真实宿主和分块回环分别使用 `--xpc` 和 `--stream`。构建签名、隔离目录、界面流程、探针 JSON、隐藏驻留和未测边界见[最小播放器验收](../Tests/Integration/minimal-player.md)。
