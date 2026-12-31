# A07 逐脚本兼容验收

**11 份 P0-03 固定脚本均已加载重放，22 条记录中 17 条符合预期，1 条有差异，4 条依赖不可用。** 按行计算的固定重放通过率为 17/22（77.27%）。按脚本计算，6/11 份全部符合对应契约，其中包括按预期失败、取消和超时的反例。两种统计都不能用来推算第三方脚本成功率。真实第三方样本为 0，代表性样本总量未知，真实生态覆盖率和通过率均无法计算。

[机器可读矩阵](script-compat-matrix.json) 每行记录脚本、平台、发行、动作、音质、网络场景、预期、实测、状态和证据。`-` 表示该维度不适用或缺少样本。`evidence` 对应 [ScriptCompatMatrixTests.swift](../../../Packages/LXSource/Tests/ScriptCompatMatrixTests.swift) 中的测试函数或文末缺口。除固定脚本外，其余可执行记录都是本任务的合成探针。

| 范围 | 条数 | pass | diff | unavailable | unmeasured |
|---|---:|---:|---:|---:|---:|
| 固定重放 | 22 | 17 | 1 | 4 | 0 |
| 合成探针 | 85 | 80 | 4 | 1 | 0 |
| 未测缺口 | 9 | 0 | 0 | 0 | 9 |
| 合计 | 116 | 97 | 5 | 5 | 9 |

`pass` 表示满足指定契约，包括正确拒绝。`diff` 表示结果或可观察分支存在差异。`unavailable` 表示依赖的能力在默认宿主不可用。`unmeasured` 为未测缺口，不参与通过率。网络直连被阻断符合安全要求，依赖这一能力的脚本仍归入不可用。缺口按待补证事项计数，不代表失败脚本数。Swift 测试逐行核对当前观察值与完整 JSON，已知差异有独立断言。另测同代并发、首次参数非法、关闭提示后重开、初始化成功后同步抛错，均不计入原有 116 行。

## 逐脚本结果

| 脚本或探针 | 条数 | pass | diff | unavailable | unmeasured |
|---|---:|---:|---:|---:|---:|
| valid | 11 | 11 | 0 | 0 | 0 |
| init-error | 1 | 1 | 0 | 0 | 0 |
| timeout | 1 | 1 | 0 | 0 | 0 |
| invalid-url | 1 | 1 | 0 | 0 | 0 |
| invalid-type | 1 | 1 | 0 | 0 | 0 |
| cancel | 2 | 2 | 0 | 0 | 0 |
| probe | 1 | 0 | 1 | 0 | 0 |
| dom | 1 | 0 | 0 | 1 | 0 |
| fetch | 1 | 0 | 0 | 1 | 0 |
| xhr | 1 | 0 | 0 | 1 | 0 |
| websocket | 1 | 0 | 0 | 1 | 0 |
| release | 46 | 46 | 0 | 0 | 0 |
| lyrics | 4 | 4 | 0 | 0 | 0 |
| globals | 2 | 0 | 1 | 1 | 0 |
| shared | 1 | 0 | 1 | 0 | 0 |
| exception | 1 | 1 | 0 | 0 | 0 |
| alert-A | 3 | 3 | 0 | 0 | 0 |
| alert-B | 1 | 1 | 0 | 0 | 0 |
| alert-A2 | 1 | 1 | 0 | 0 | 0 |
| alert-micro | 1 | 1 | 0 | 0 | 0 |
| alert-late | 1 | 0 | 1 | 0 | 0 |
| alert-http | 4 | 4 | 0 | 0 | 0 |
| async | 2 | 2 | 0 | 0 | 0 |
| http | 17 | 16 | 1 | 0 | 0 |
| utils | 1 | 1 | 0 | 0 | 0 |

固定样本采用 [生成器](../../Fixtures/generate_fixtures.mjs) 的头部、包装顺序和换行，从 [场景文件](../../Fixtures/script-scenarios.json) 重建原文。导入时逐份比对 [清单](../../Fixtures/manifest.json) 的脚本 SHA-256，匹配后才启用。除 `init-error` 外，逐一核对五个在线平台和本地源的 `inited` 能力。以 [verify_scripts.mjs](../../Fixtures/verify_scripts.mjs) 为场景基线，运行环境以 [A01](protocol-spec.md) 和 [A03](runtime-env-matrix.md) 的 Electron 契约为参照。这里没有重新运行旧版 GUI。

- `fixedReplay()` 中 `valid` 覆盖五平台取址、本地三动作及未声明的 320k、flac、flac24bit。未知动作在枚举入口拒绝，在线请求图片在域层拒绝。`init-error` 启用失败且不能取源。`invalid-url` 的 file 地址和 `invalid-type` 的对象返回均为 `invalidResponse`。`timeout` 用原始 21000 ms 定时器，实际等待默认 20000 ms 后返回 `timeout`。
- `releases()` 对 kw、kg、tx、wy、mg 分别使用同一曲目 6、albumId A/B、128k、320k、flac、flac24bit，共 40 个不同发行与音质组合。脚本回显平台、专辑、音质和哈希，同时核对 `ReleaseIdentity` 的唯一性。192k、ape、wav 即使写入声明也会被过滤，请求构造拒绝。本地取址严格检查 `type === null`，歌词和封面检查 `type === "music"`。未读实际文件，也未测持久缓存。
- `lyrics` 用 UTF-16 代理对和单码元填充。主歌词 51200 保留，51201 整条拒绝。翻译与罗马音各在 5119 保留、5120 置空，逐字歌词 8191 保留、8192 置空。超限时只清空相应可选字段，不截取前缀。
- `fixedReplay()` 的 `cancel` 等两路跨 `await` 的请求同时挂起，重复取消预载，向两路各投递固定响应和迟到响应，只有播放拿到自己的 URL。`callbacks()` 用同步点让两个独立 VM 交叉等待，直接记录 JS 回调，预载一次 `Cancel request`，播放一次 `play`。这项计数探针使用引擎内部安装入口，固定脚本本身未注入计数函数。
- `alerts()` 验证关闭提醒、过滤回环更新地址、拒绝重复提醒、A→B→A、同标识同版本换原文。新代拒绝消费旧结果。切换、停用、删除时扣住旧动作 HTTP，确认撤销后再送旧回包，旧请求为 `superseded`，管理器只保留当前代提醒或为空。`environment()` 另验动作异步抛错返回 `scriptException`。

## 实际差异与不可用项

1. **存在性分支**。`probe` 取址返回 `w=0&d=0`，符合无浏览器对象的固定验证器。按 Electron 对象表应为 `w=1&d=1`。`globals` 仅取 `typeof` 时，window、document、fetch、XMLHttpRequest、WebSocket 依次均为 undefined。旧版参照为两个 object 和三个 function。两行均标为差异，脚本仍能返回地址。
2. **依赖 DOM 或直连**。`dom` 调用 `document.createElement('a')`，`fetch`、`xhr`、`websocket` 使用对应入口，四份均返回 `scriptException`。另用 `globals` 在脚本内逐个捕获，四次都是 `ReferenceError`，传输层收到零个请求。旧桌面窗口有 DOM，网络访问受 CSP 限制。这里验证的是默认托管 VM 的这些入口，未做系统抓包，也没有为通过测试开放旁路。
3. **模块状态**。`shared` 顶层声明 `let count = 0`，处理器返回递增计数。同代连续取源两次为 1、1，按旧版常驻窗口语义应为 1、2。每个动作独立重放，依赖模块缓存、一次性副作用或登录状态的脚本需逐个复核。
4. **初始化后的更新提醒（`dd215b9b` 已修复 `alert-http`，保留 `alert-late` 架构差异）**。在提醒开关开启时，初始化前、紧随 `inited` 同步发送及同轮 `Promise.resolve().then(...)` 均已通过；`C05-round1`（提交 `dd215b9b`）已将当前代动作回调内发送的 `updateAlert`（`alert-http`）随动作结果回传（并修复 1024 UTF-16 码元截断切开代理对导致 `invalidResponse` 的问题），保留开关、URL 守卫、同代去重及切源/停用/删除后拒绝迟到提醒，宿主机 `LXSourceTests` **124/124** 全通过。仅 `alert-late`（初始化结束无在途动作后 40 ms 定时器触发）因无常驻背景 VM 仍如实保留为架构差异。
5. **只给长度且未声明类型的挂起响应**。`network()` 的 `/oversize` 发送 `Content-Length: 5242881` 和 `Content-Type: application/octet-stream`，不发正文即收到大小错误。合成 `/no-mime` 省略类型且仍不发正文，500 ms 后收到 HTTP 超时，未先收到大小错误。初次使用 60 秒 HTTP 预算时，先触发了 20 秒取源超时。差异限定于本机 `URLProtocol` 替身，不能据此断定真实网络会绕过限额。后续可在独立获准的受控 TCP 环境对照两组响应头和接收时点。

## 请求桥与证据边界

[请求桥](request-bridge.md) 的正向传输用内存连接，保留 `SourceManager`、`SourceActions`、`SourceHostSession`、`SourceHostEngine`、反向 `HTTPBroker` 和实际守卫。固定取消与生命周期测试用可扣住回包的执行器。网络组使用 `ScriptHTTPClient` 校验后注入仅内存的 `URLProtocol`，核对实际进入适配器及协议的路径。未启动 launchd XPC、TCP 服务或真实代理，未访问外网、私人脚本或正式数据目录。

- [17 条路由](../../Fixtures/http-scenarios.json) 均有对应检查。`/source/preload` 和 `/source/play` 使用原文响应并由测试控制放行顺序。其余 15 条走 `network()`。媒体 Range 只合成 4 字节，封面只用 PNG 头前 4 字节，慢传输缩为三块，延时响应给 1 字节，中断按样本偏移报连接错误。检查传输语义，不验音频、图片内容或完整时序。
- `/ssrf` 请求 127.0.0.1，异步错误回调且适配器零调用。301、302 均交还原状态及 Location，未请求跳转目标。403、404、410、500 保留状态。5 MiB 恰好 5242880 字节可读，头部多一字节和无长度的 80 × 65536 加 1 字节均拒绝。`/timeout` 以 100 ms 传输预算验证错误回调。普通请求将 60001 ms 钳制到 60 秒，核对请求和会话两项期限，未等待满 60 秒。网络组外层取源期限注入为 3 秒。
- 普通请求核对 HTTP/HTTPS 代理主机及端口配置和 `X-Sample` 请求头。`/utils` 另验 POST 表单编码，脚本在实际 HTTP 回调内读取 JSON 中的 `abc`，经 buffer、zlib 压缩解压、MD5 得到 `900150983cd24fb0d6963f7d28e17f72`。网络组 URL 后缀是脚本回传的状态与字节数、错误分类或摘要，不访问返回地址。

## 未测缺口与补证条件

<a id="gap-samples"></a>

### gap-samples 真实第三方常用脚本

缺少获准脚本、合法测试曲目与账号范围。同一修订在两端取源可比。

<a id="gap-tls"></a>

### gap-tls 真实外网 TLS

需获准的 HTTPS 测试端点及受控证书场景。验证证书、握手、响应与错误。

<a id="gap-proxy"></a>

### gap-proxy 真实代理隧道

需获准的可审计代理、目标端点与连接日志。核对代理路径和取消时的连接关闭。

<a id="gap-service"></a>

### gap-service 外部服务不可用或旧版亦失败

无对照记录，需同时间窗、同资源与同账号双端复测。独立归因并剔除双端失败样本。此处没有已证实的故障。若同一请求在旧版也失败，保存脱敏状态码和时间窗，归到外部服务清单，排除在兼容通过统计之外。

<a id="gap-dns"></a>

### gap-dns DNS 重绑定与代理端解析

需隔离解析器、端点与代理的地址记录。验证校验目标与最终连接地址一致。实际连接地址没有与校验绑定，字面地址检查不能消除该风险。

<a id="gap-bridge"></a>

### gap-bridge Electron contextBridge 跨世界传输

需隔离 Electron 窗口和同一组受控响应。比对二进制、异常及异步回调顺序。当前只能对照旧版源码与协议，不能由独立 VM 测试推定跨世界复制等价。

<a id="gap-mac14"></a>

### gap-mac14 macOS 14

需 macOS 14 实机运行同套测试与缺符号反例。核对私有符号与初始化事件顺序。

<a id="gap-mac15"></a>

### gap-mac15 macOS 15

需 macOS 15 实机运行同套测试与缺符号反例。核对私有符号与初始化事件顺序。

<a id="gap-store"></a>

### gap-store Mac App Store 2.5.1

[审核指南 2.5.1](https://developer.apple.com/app-store/review/guidelines/#software-requirements) 要求使用公开 API。[脚本宿主](../../../Packages/LXSource/Sources/SourceHostEngine.swift) 通过 `dlsym` 获取下列两个函数。本机 SDK 的 JavaScriptCore 动态库声明导出了这两个符号，公开头文件没有声明。动态解析不改变其公开性。

| 依赖 | 用途 | 缺失时的边界 |
| --- | --- | --- |
| `JSGlobalContextSetUnhandledRejectionCallback` | 托管脚本初始化期间追踪未处理的 Promise 拒绝 | 拒绝初始化并报告 `hostUnavailable`，已有缺符号回归用例。 |
| `JSContextGroupSetExecutionTimeLimit` | 把已退役 VM 的取消监听与微任务限制在 10 ms | 跳过脚本侧取消通知，仍撤销请求和传输，不调用无限时的脚本。 |

当前构建仅供本机技术验证。没有确定发行渠道或取得审核、公证结果。若选 Mac App Store，应先在隔离宿主中用公开接口或独立进程的限时与终止机制替换这两项依赖，复验未处理拒绝、死循环、取消回调和并发请求互不影响。仅包装 `Promise.then` 无法覆盖独立的 `async` 拒绝。其他分发方式仍需在最低系统核对符号可用性、签名与公证。未完成这些验证前保留 `gap-store` 和低版本实机缺口。参见 [A06 生命周期说明](lifecycle-spec.md)。

## 复跑

首次记录的基线为 `84aab50c`，macOS 27.0 arm64、Swift 6.4.4。以下命令在仓库根目录开始执行。脚本和状态文件按测试实例写入独立系统临时目录并清理，使用外部 `--scratch-path` 时也不依赖工作树中存在 `.build`。逐条比对 JSON 快照，另校验 Markdown 统计和缺口锚点。若结果变化，先核实脚本摘要和行为，再审查对应行与统计。

```sh
cd native-macos
export CLANG_MODULE_CACHE_PATH="$PWD/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$PWD/.clang-module-cache"
swift test --filter "LXSourceTests.ScriptCompat" -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security
python3 -m json.tool Tests/Compatibility/UserAPI/script-compat-matrix.json > /dev/null
```

旧版只读对照为 [安全测试](../../../../tests/user-api-security.test.cjs)、[生命周期测试](../../../../tests/user-api-lifecycle.test.cjs) 和 [跨世界并发取消测试](../../../../tests/user-api-cancel.electron.cjs)。本轮未执行这些 Electron 测试。
