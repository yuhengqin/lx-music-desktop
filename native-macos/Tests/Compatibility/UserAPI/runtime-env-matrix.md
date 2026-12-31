# A03　脚本环境与异步请求归属

默认使用 `SourceHostEngine()`。仅做分支对照时使用 `SourceHostEngine(policy: .probe)`。策略由宿主在建引擎时选择，未开放脚本开关或新 XPC 指令。两种策略都没有传输层、文件读写或 Node 原生入口。

## 证据与读法

- 裸环境为本机 `JSContext()`。补齐环境通过 [SourceHostEngine.swift](../../../Packages/LXSource/Sources/SourceHostEngine.swift) 加载合成脚本。[RuntimeTests.swift](../../../Packages/LXSource/Tests/RuntimeTests.swift) 与 [RuntimeAsyncTests.swift](../../../Packages/LXSource/Tests/RuntimeAsyncTests.swift) 中的测试名对应下表各行。
- Electron 列沿用 [A01](protocol-spec.md#世界与加载状态) 与 [A 组](../../../../doc/macos-native-rewrite-plan.md) 的对照基线，结合 [窗口配置](../../../../src/main/modules/userApi/main.ts)、[CSP](../../../../src/main/modules/userApi/renderer/user-api.html) 和 [预加载桥](../../../../src/main/modules/userApi/renderer/preload.js) 核对。浏览器 API 列说明能力预期。本次未运行 Electron 或进行逐项浏览器差分。
- 所有地址都是解析或拒绝用的合成输入。宿主只传给引导闭包定时、取消、异常计数、系统随机数和主机字面量转换函数。无 DNS、HTTP、套接字或代理实现。Release 服务的未定义符号检查可见 `inet_pton`、`SecRandomCopyBytes`，未见 `connect`、`socket`、`getaddrinfo`、`URLSession`。该检查与调用失败断言共同说明当前入口的边界，未做系统抓包。

## 存在性、执行和真实 DOM

| 合成样本与需求 | 裸 JSContext | 默认补齐 | 探测模式 | 原版 Electron | 分类与处理 |
|---|---|---|---|---|---|
| `typeof window !== 'undefined'` | false | false | true，指向 globalThis | true | 仅探测。比较分支，不推断支持 Window API |
| `typeof document === 'object'` | false | false | true，属性与反射操作抛 NotSupportedError | true，真实文档 | 仅探测。探测对象不能用于 DOM 操作 |
| `typeof fetch`、`typeof XMLHttpRequest`、`typeof WebSocket` | 均 undefined | 均 undefined | 均 function | 均 function | 仅探测。命中函数分支后继续看是否调用 |
| `fetch('https://example.invalid')` | ReferenceError | ReferenceError | 同步 SecurityError | CSP 禁止连接，Promise 拒绝 | 网络调用，明确阻断 |
| `new XMLHttpRequest()` | ReferenceError | ReferenceError | 同步 SecurityError | 可构造，发请求受 CSP 阻断 | 网络调用，原生更早拒绝 |
| `new WebSocket('wss://example.invalid')` | ReferenceError | ReferenceError | 同步 SecurityError | CSP 禁止连接 | 网络调用，禁止直连 |
| `document.createElement('script')`、`window.document.createElement('a')` | ReferenceError | ReferenceError | NotSupportedError | 可创建元素，资源加载受 CSP 限制 | 需要 DOM/隔离 WebKit 评估样本 |
| `document.querySelector('body')` | ReferenceError | ReferenceError | NotSupportedError | 可查真实节点 | 需要 DOM/隔离 WebKit 评估样本 |
| `Reflect.defineProperty`、`deleteProperty`、描述符、键枚举、原型与可扩展性操作 | 无 document | 无 document | 全部抛 NotSupportedError | 真实对象反射语义 | `runtimeDOMReflection` 覆盖 11 个适用于非可调用对象的陷阱 |
| `new MutationObserver(fn)` | ReferenceError | ReferenceError | ReferenceError | 可观察 DOM | 需要 DOM/隔离 WebKit 评估样本 |
| `typeof WebAssembly`、`WebAssembly.compile` | object，可调用 | undefined，调用抛 TypeError | 同默认策略 | 未实测编译 | 自定义音源无 WebAssembly 需求，已显式禁用以避免绕过看门狗。引导时锁定全局属性，禁止删除、赋值或重定义 |
| `Buffer`、`require`、`process`、`ObjC`、原生文件与网络类 | 缺失 | 缺失 | 缺失 | 页面无 Node 或 ObjC 桥 | 维持隔离，禁止透传预加载世界 |

对应 `runtimePresence`、`runtimeBlockedNetwork`、`runtimeDOM` 和 A02 `isolation`。未捕获的 JS 调用错误只向宿主返回 `scriptException`。探测策略的网络函数在读取地址参数之前就抛错，测试另用带副作用的 `toString` 核对这一点。默认环境没有假文档。后续若有真实 DOM 依赖需单独评估隔离和资源加载策略。

## 标准接口与生命周期

以下两种补齐策略表现相同。裸环境中 `Promise`、`Uint8Array`、`BigInt`、`globalThis` 已存在，沿用引擎实现。

| 合成样本 / 测试 | 裸 JSContext | 补齐后 JSContext | 原版 Electron | 边界与建议 |
|---|---|---|---|---|
| 定时、参数、微任务、清除 `timerOrder` | 无定时器、queueMicrotask | `sync,end,promise,micro,t1,inner,t2,later`，interval 第 3 次自清除，合计 6 次定时回调 | 页面任务与微任务 | 只接受函数，不执行字符串计时器。重复间隔最小 1 ms，不承诺浏览器后台节流 |
| 异常 `timerErrors` | 无相应入口 | 微任务抛错、定时抛错、回调返回的 Promise 拒绝累计 3 次，后续回调成功 | 页面 error / unhandledrejection，旧桥处理初始化错误 | 仅累计次数，不回传异常正文。未模拟全局未处理拒绝事件 |
| 上限 `timerQuota` | 无 | 每 VM 1024 个，第 1025 个抛 RangeError，清除后可再注册 | 浏览器自行调度 | 同一 VM 共用唤醒源，按截止时间、ID 排序，回调逐次执行 |
| 卸载、替换、失败加载 `timerTeardown` | 无 | 活跃数归零，卸载及换代后各观察 120 ms，宿主触发总数不增长 | 随窗口销毁 | 销毁时取消唤醒源、释放回调。已进入的同步 JS 仍受进程级超时约束 |
| `console`、`queueMicrotask` | 有 console，缺队列函数 | console 丢弃参数且不转字符串，微任务用原生 Promise 排队 | 页面控制台与微任务 | 只提供常用日志方法，禁止写系统日志 |
| UTF-8 `runtimeText`、`runtimeDecodeStream` | 缺失 | ASCII、中文、非 BMP、孤立代理、encodeInto、视图偏移、流式 BOM、非法序列与末尾截断通过 | Encoding API，可解码更多字符集 | 仅 UTF-8 及别名。非法字节替换为 U+FFFD，fatal 抛 TypeError，其他编码抛 RangeError |
| 地址 `runtimeURL` | 缺失 | 相对路径、点段、主机大小写、IDNA、数字短写、IPv6、端口，含内嵌 NUL 的 IPv6 和其他非法地址抛 TypeError | WHATWG URL | 主要覆盖 HTTP(S) 解析。未实现完整非特殊协议、所有属性写入和静态方法 |
| 查询 `runtimeQuery` | 缺失 | 保留多值与顺序，区分转义的加号，空格接受 + 和 %20，表单输出 +，与 URL.search 双向更新 | URLSearchParams | 地址解析不代表允许访问。A05 必须在可信侧对原始输入独立执行 requestGuard |
| 属性与缺参 `runtimeURLSetters` | 缺失 | HTTP(S) pathname 的反斜杠转为斜杠，pathname、search、hash 去除 ASCII TAB、LF、CR，查询参数同步更新 | URL 与 Web IDL 参数校验 | append、set 缺值和查询方法缺名称抛 TypeError。显式传入 undefined 作为 append 值会写入字符串 |
| `runtimeBase64` | 缺失 | Latin-1 全部 256 个字节往返，允许 ASCII 空白和可省略的补位，错误补位、非法字母和非 Latin-1 抛 InvalidCharacterError | atob / btoa | 不提供 Buffer 或 Base64URL 扩展 |
| `runtimeAbort` | 缺失 | 首次原因、默认 AbortError、静态 abort、监听顺序与移除、重入、迟到监听、异常隔离 | AbortController / AbortSignal | 只派发一次 abort，不补发历史事件 |
| 关联监听 `runtimeListenerSignal` | 缺失 | `options.signal` 已中止则不注册，之后中止会在派发关联信号的事件前移除目标监听，包括派发中移除和手动移除后重注册 | EventTarget 关联信号 | 仅支持 abort，capture 用于去重和移除，仍按注册顺序执行。未实现捕获优先、冒泡、事件传播控制或通用 dispatchEvent |
| `runtimeRandom` | 缺失 | SecRandomCopyBytes 填充整数视图并返回原对象，尊重偏移。65536 字节成功，超限 QuotaExceededError，浮点和伪造视图 TypeMismatchError | Web Crypto | 仅 getRandomValues。测试检查边界与非全零，不固定随机输出 |

## 跨 await 请求归属

**建议 A05 对可独立初始化的脚本使用每个在途请求一个独立 VM**。当前验证的是引擎内部原语。A02 的同步 `evaluate`、`SourceHostSession` 串行派发、握手和进程恢复契约均保持原状。A05 仍须把异步调度和按键取消接入传输协议，不能用同步求值返回的 Promise 序列化结果代替。

| 路线 | 归属和共享状态 | CPU、内存取舍 | 实测 |
|---|---|---|---|
| 原版预加载桥 | Node AsyncLocalStorage.run 绑定 controller.signal，getStore 在请求调用时读取，同一脚本共享模块变量 | 一个页面，另有 Electron 进程和异步追踪开销 | [旧版取消用例](../../../../tests/user-api-cancel.electron.cjs) 覆盖跨 await 预载与播放，未在本轮重跑 |
| 单 VM 包装 then 和定时器 | 共享变量保留。原生 await 恢复可绕过用户态 then，显式传令牌要求修改调用链，旧处理器没有 requestKey | 一份脚本堆和初始化，显式回调有包装和跟踪开销 | `isolatedTrackingControl` 中共享计数为 2，显式 then 分别读到 A、B，两次原生 await 恢复以及两次定时等待恢复均读到 null |
| 每请求独立 JSContext 和 VM | 每个绑定独占闭包、信号、脚本堆和计时器，无需改写 Promise。完成后销毁，不复用污染过的 VM | 除加载 VM 外最多 8 个请求 VM。每次重放增加解析和初始化成本，堆随并发数增长。每个请求独占线程与 RunLoop，和主 VM 分离，退役线程退出前仍占用名额 | 同一计数样本独立返回 1、1，原 VM 仍为 2。三路交错仅 A 被取消。第 9 个在途请求返回 hostUnavailable |

成本为结构分析，未测量 RSS 或 CPU。裸 JSContext 缺少 AsyncContext 和 AsyncLocalStorage。依赖共享缓存、登录态、一次性初始化或模块计数的脚本需在 A07 单列。重放也会重复顶层逻辑，后续桥须限制重复初始化通知和外部副作用，不能推断与 Electron 共享状态等价。

### 复核入口与终态

1. `startIsolated(_:install:completion:)` 复用命令限额、代次和已用请求键检查。宿主在执行原文前通过 install 捕获 `RequestBinding(generation, requestId, signal)`。测试才注入 record、ready、testSignal。脚本自己的标签只参与断言，不能指定取消目标。JSValue 留在各自的 VM 线程内，序列化后才向引擎提交 HostResult。引擎线程独占在途表，跨线程的累计计数加锁。
2. `isolatedInterleaving` 让 A、B、C 依次经过同步入口、原生 await、两个交错 sleep 与嵌套 Promise、Promise.all、捕获异步异常和等待点。三路都到达后，先尝试错代取消 B，再重复调用 `cancelIsolated(generation:requestId:)` 取消 A。活跃定时器从 3 降至 2。A 仅记录一次 `A:abort:true` 并返回 cancelled，放行后 B、C 各返回自己的标签、计数 1 和 false。各阶段原生归属均与脚本标签一致，最后活跃数为 0。
3. `isolatedFailure` 覆盖未捕获异步异常、取消监听器同步兑现原 Promise、挂起超时。引擎先删除在途归属、标记计时源取消并提交唯一终态，再由请求线程清空定时器、派发 abort。完成回调与监听器的实际到达顺序不作保证。`isolatedGeneration` 和 `isolatedTeardown` 覆盖池满、代次替换、跨代同键、卸载和引擎销毁。替换和卸载返回 superseded，不派发 abort。测试核对 8 条请求线程互不相同，正常完成、换代、卸载及引擎销毁后对应线程均退出。后续传输层需要按绑定释放自身在途资源。
4. `isolatedWebAssemblyDisabled` 在两种策略的主 VM 和请求 VM 验证 WebAssembly 不可访问或恢复。`deferredCallbacks` 以受控微任务和定时器验证安装线程归属、清除、异常计数和兑现。`deferredTeardown` 交错执行 8 代微任务、取消与卸载，检查唯一终态和定时器清零。
5. `isolatedAbortBudget` 覆盖取消与超时通知中的抛错、900 ms 忙循环和 await 后忙循环。B、C 的 50 ms、160 ms 定时器均在 500 ms 截止前返回，另一挂起请求按超时结束。退役 VM 使用 JSC 的 `JSContextGroupSetExecutionTimeLimit`，为通知和微任务设置 10 ms 执行预算。该值不保证墙钟耗时。此符号由本机系统框架导出，公开 SDK 头文件未声明。无法解析时跳过 JS 通知，宿主仍提交终态。跨版本及分发前须复核可用性，宿主资源清理不能依赖 JS 通知。
6. `isolatedShortDeadlines` 分两组验证 A 的取消监听器。第一组排序预填的 120 万个 Float64，第二组等待测试放行。确认监听器已经开始后，各用一个新 VM 发起 C 和 B。等待监听器进入和阻塞放行均设 3 秒上限。A 从取消到终态须小于 45 ms。B、C 的定时器分别为 5、25 ms，从各自发起请求到收到结果须小于 45、65 ms，包含创建 VM 和回调时间。两者返回正确结果时 A 线程仍须在运行，退出后 A 只能收到一次取消终态。

   A03 最初单次实测 A、B、C 分别为 0.022、6.56、26.24 ms，观测到 A 线程退出耗时 64.22 ms。`20852d04` 一度仅测阻塞，B、C 截止改为 200、250 ms。恢复原时限后，宿主机三轮全量测试中，排序组 B 最慢 36.87 ms、C 最慢 39.77 ms，阻塞组 B 最慢 7.36 ms、C 最慢 27.42 ms。宿主按用户操作优先级回传终态，JS 取消通知留在原 VM 线程。
7. `isolatedExceptionRelease` 在 install 抛出异常，确认宿主返回 hostUnavailable，JSContext 弱引用归零且线程退出。引导、安装、求值、观察、序列化和关闭路径均清空 `context.exception`，避免异常值反向持有上下文。
8. 常规同步脚本的死循环无法被同线程信号抢占。脱离命令的定时回调设独立进程看门狗。A05 接入时须保留 A02 的外部绝对截止时间、超时强杀和实例重连，进程重启会影响同宿主其他 VM。

## 验证范围

在仓库根目录运行以下命令，使用合成脚本。A03 首次交付时 50 项通过（A02 22 项、A03 28 项）。`ab93bcb8` 的 `LXSourceTests` 为 132 项通过、0 跳过。`07683d56` 增加平台桥超限测试后，arm64、Swift 6.4.4 两轮严格并发全包测试中该模块均为 133 项通过、0 跳过。

```sh
NATIVE="$PWD/native-macos"
CLANG_MODULE_CACHE_PATH="$NATIVE/.clang-module-cache" \
SWIFTPM_MODULECACHE_OVERRIDE="$NATIVE/.clang-module-cache" \
swift test --package-path "$NATIVE" --scratch-path "$NATIVE/.build" \
  --cache-path "$NATIVE/.swiftpm-cache" --config-path "$NATIVE/.swiftpm-config" \
  --security-path "$NATIVE/.swiftpm-security" \
  -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXSourceTests
```

A03 首次交付时另用独立构建目录 `.build/tsan` 和 `--sanitize=thread` 运行 `LXSourceTests.*(isolated|deferred|timer)`。15 项通过，未报告数据竞争。本次未重跑 TSAN。

Release arm64 主程序未直接链接 JavaScriptCore，嵌入的 XPC 服务链接该框架。缺少沙盒权限时服务自检返回 sandboxRequired。[SourceHostCheck.swift](../../../SourceHost/SourceHostCheck.swift) 的隔离探针验证定时器类型、字符串拒绝、配额与清除复用，同时检查 Node、网络和原生入口仍不可用。`verify_xpc.sh` 对临时 ad-hoc 重签副本验证了真实 XPC 的隔离、反向 HTTP、取消、超时重启和重连。原始产物未携带沙盒权限，按预期拒绝加载与求值。正式签名分发、外部网络和真实用户脚本不在本次复验范围。
