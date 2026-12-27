# P0-06 原生测试与性能入口

在仓库根目录执行。脚本使用 Bash、Git 和 Node.js 标准库，沿用 [原生构建环境](../README.md)、[P0-03 样本工具](../Tests/Fixtures/README.md) 和 [P0-05 双端规范](../Tests/Compatibility/Contracts/benchmark-spec.md)。P0-01 调用已有的 Python 3 校验器，P0-05 需要能直接加载 TypeScript 的 Node.js。无需安装 npm 包。

## 测试

```sh
S=native-macos/Scripts
"$S/test.sh" P0-01
"$S/test.sh" P0-02
"$S/test.sh" P0-05
"$S/verify_scripts.sh"
```

| 任务 | 实际执行 |
|---|---|
| P0-01 | 校验功能矩阵和旧版入口 |
| P0-02 | 七个 SwiftPM 模块的 Debug 测试及 arm64 Release 应用构建 |
| P0-03 | 双次生成样本、核对清单、音频与 HTTP 替身 |
| P0-05 | 冻结的 JSONL 自检、旧版 IPC 映射和 LXDomain 测试 |
| P0-06 | 运行 verify_scripts.sh，覆盖控制流、采样器、19 个场景和非法参数 |
| LXDomain | 仅运行 LXDomainTests |

新增任务时在 [test.mjs](test.mjs) 的 `tasks` 中登记配置与参数数组。执行目录固定为 `native-macos/`。命令输出原样保留，每条命令前后另写 JSON 日志，含任务、HEAD、配置、UTC 时间、参数、状态、退出码和失败原因。命令失败即停并传递非零退出码。未知任务或参数错误返回 2。

SwiftPM、Clang 和 Xcode 缓存使用工程已忽略的路径。仅当受限环境禁止嵌套沙盒时，使用 `SWIFTPM_SANDBOX_OPTION=--disable-sandbox "$S/test.sh" P0-02`，P0-05 和 LXDomain 同理。

每条命令单独建立进程组。收到 SIGINT 或 SIGTERM 时终止该组，超出 1.5 秒仍存活则发送 SIGKILL，等待子进程退出并核对组已消失。取消记录为 `cancelled`，分别返回 130、143。每次测试的 TMPDIR 在退出前清理，构建缓存保留。

自检等待受控进程和下级 sleep 就绪后再发信号。依次断言通过 0、故意失败 23、SIGINT 130 和 SIGTERM 143，核对原因、三个 PID、进程组与临时目录。自检整体通过时返回 0。测试日志中的预期失败与取消不会写作应用性能读数。

## 性能归档

```sh
S=native-macos/Scripts
out=$(mktemp -d)
"$S/bench.sh" emptyStartup --out "$out"
node native-macos/Tests/Compatibility/Contracts/validate_benchmark_jsonl.mjs "$out/samples.jsonl"
"$S/bench.sh" backgroundSource --round 2
```

场景 ID 直接取自 [BenchmarkSample Schema](../Tests/Compatibility/Contracts/benchmark-sample.schema.json)。无参数时列出全部 ID。每次调用记录一轮，默认轮号 1。默认新建临时归档，`--out` 接受仓库外的新目录或空目录。输出的 `output=` 指向保留的归档，`outputPath` 相对于归档的父目录。测试和采样的中间文件另行清理。

- `samples.jsonl` 为 UTF-8，每行一个观测点和指标。写出后自动执行冻结的单端校验器。单调时间以本轮拉起受控进程前为原点，缺测行记录判定时间。主对照保留 hidden150 整组内存及负载、空载各两行能量与时长。
- `environment.json` 记录 HEAD、原生目录是否有改动、系统与工具信息、共享清单摘要、时间、条件和启动参数。先在当前工作树构建 Release，已有可执行文件在启动检查时另记 SHA-256。工作区有改动时，HEAD 只标识基底。清单不转储环境变量、脚本内容或个人数据。
- 退出 0 表示归档通过校验。查看每行的 `status` 区分有效读数与缺测。执行或校验失败返回非零，取消沿用 130、143。失败、取消与缺测行只写原因，省略 `value`。当前场景均待业务或观测条件接入，`cold` 和 `none` 对应未加载目标缓存、无音频输出。不得将这些行计为有效样本。

### 空库与内存

`emptyStartup` 检查本工作树的 Release 产物和 CoreGraphics 会话。具备条件时以临时中文空格路径设置 `LX_NATIVE_DATA_DIR`，运行 `--lifecycle-check` 并核对六条事件。缺少条件时在清单和样本中说明。P0-02 只短暂关窗，首次可操作和隐藏 6 秒的正式读数留给 C01。

在图形会话中可用 Instruments 的 os_signpost 查看子系统 `com.lxmusic.native.validation`、类别 `Lifecycle` 的 Launch、DataDirectoryReady、ApplicationReady、WindowVisible、WindowWillClose、WindowReopened 和 ApplicationWillTerminate。窗口可见时刻不能直接当作首次可操作时刻。

空库检查后使用两个受控 sleep 进程探测采样权限，清单中的 `footprintProbe` 只记录探测状态与进程。探测结束后回收进程，探测字节数不进入应用样本。后续场景在真实观测点向 [footprint.mjs](footprint.mjs) 的 `footprint(targets, work)` 传入当时全部归属进程的 `{pid, type}` 清单及独占临时目录。一次执行 `/usr/bin/footprint -f bytes -j 文件 -p PID …`，按唯一 PID 只加总 `proc.footprint`。角色冲突、缺 PID 或读数无效会报错，工具不可用或权限不足标为未测。自检中的合成报告仅用于验证去重、拒绝缺失进程和避免重复累加分类。

列表与滚动等待 C02，播放和后台负载等待 C03，音效与频谱等待 B05，桌面歌词等待 G04。能耗、实际出声和跨端统计仍需按共享规范在相同条件下复测。
