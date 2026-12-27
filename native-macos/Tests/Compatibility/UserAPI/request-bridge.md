# A05 请求桥与安全边界

对照 [A01 脚本协议](protocol-spec.md)、[旧版地址守卫](../../../../src/main/modules/userApi/renderer/requestGuard.js) 和 [旧版请求入口](../../../../src/main/modules/userApi/renderer/preload.js)。本阶段提供 HTTP 与异步求值入口。脚本导入、声明过滤、动作结果转换与缓存由后续生命周期任务处理。

## 两端分工

- 默认引擎和存在性探针保留 A04 的只读 `lx.utils`。显式注入执行器的引擎使用最小全局策略，只增加 `lx.request`。服务将两者放在同一个冻结的 `lx` 上。没有 `require`、`process`、`Buffer`、`utility`、`FileManager`、`ObjC`、`WebAssembly`、`fetch`、`XMLHttpRequest` 或 `WebSocket`。
- `LXSourceHost.xpc` 仍仅启用 App Sandbox。进程先检查签名和沙盒策略，再按连接完成 PID、启动时间、`instanceId` 握手。服务不创建网络会话。它通过同一连接的反向 `SourceHTTPProtocol` 发送二进制 plist，脚本拿不到 XPC、原生句柄、代理设置或请求身份。
- 主程序的 `HTTPBroker` 依据正向派发授权，核对实例、代次、请求键和传输 UUID。只有加载命令执行期间允许空请求键，加载成功或失败即撤销加载授权和未完成的加载传输。共享 VM 在加载后不再发起 HTTP。收到加载传输的撤销回包时，所属线程只删除对应的 JS 回调登记，保留的取消函数随后调用也无效。异步求值使用 `evaluateIsolated`，从重放脚本到 Promise 结算均使用该请求自己的键。撤销 A 后不能改用加载归属。若同一 XPC 进程已失陷，标识符本身不提供进程级强隔离，失陷代码仍可能冒用其他正在授权的键。
- 反向调用分开发送身份和请求正文。主程序先解码最多 2048 字节的身份信封，在短锁内独立核对额度。等待和在途合计每归属最多 16 个（加载归属同样计数），每连接最多 64 个，身份和正文合计最多 32 MiB。超限立即返回 `overloaded`，不会排队或解码正文。预算从 XPC 交付参数时开始，无法限制系统传输缓冲或整个进程的峰值内存。
- 正文解码、原始 URL、请求头、方法和请求体复核以及执行器调用均在锁外完成。撤销直接移除等待正文及在途登记，执行器尚未返回的取消句柄在返回时立即调用。内部单调令牌与传输身份共同裁决终态，复用 UUID 不会接收上次登记的结果。默认执行器 `ScriptHTTPClient` 每次使用独立临时会话，关闭共享缓存、凭据存储和 Cookie 存储。
- `SourceHostSession.updateProxy(_:)` 接受应用提供的 `ScriptHTTPProxy(host:port:)`，传 `nil` 清除显式代理。仅影响后续请求。HTTP、HTTPS 各用相应的系统代理配置，未指定时沿用系统网络配置。旧版选用 Needle 的 HTTP 代理隧道，URLSession 具体建连方式由系统决定。

## 脚本接口

`lx.request(url, options, callback)` 返回无参取消函数。地址限 4096 个 UTF-16 码元，更新链接限 1024 个。只允许 HTTP(S)。主机检查覆盖全部尾点、IDNA、百分号编码、十进制短写、八进制、十六进制、IPv6 及其内嵌 IPv4。按旧版列表阻止本机名称、私网和指定保留段，允许文档示例地址及 `.invalid` 域名。

| 字段 | 处理 |
| --- | --- |
| `method`、`headers` | 缺省 GET，方法限 32 字节。头部最多 128 项，键值总长限 64 KiB。拒绝非法控制字符、重复名称、CONNECT、覆盖目标主机、代理或报文分帧的头部。 |
| `body`、`form`、`formData` | 按首个真值选取。字符串及 Uint8Array 快照保留原数据。按 Needle 的规则，明确声明 `Content-Type: application/json` 时对象请求体编码为 JSON，否则对象使用表单编码。两个表单选项都强制按非 JSON 编码，不自动生成 multipart。非 JSON GET 将数据放入查询串。 |
| 选项限额 | 仅读取自身数据属性，拒绝访问器。启动前保存内建函数，绕开原型污染与自定义 toJSON。递归深度限 32，节点限 8192，编码后请求体限 5 MiB，由原生侧复核。任意 Proxy 反射陷阱仍属于脚本执行，受宿主看门狗约束。 |
| `timeout` | 有限正数向零截断并钳制到 60000 毫秒，其他值取 60000。小于 1 的正数规范化为 0，传输最短 1 毫秒，避免系统将 0 解释为默认超时。旧版分别计首响应和读取超时，原生另设单次传输总截止时间。独立求值的 20000 毫秒上限仍独立生效。 |
| 回调 | 成功为 `callback(null, resp, body)`。响应含 `statusCode`、`statusMessage`、小写键 `headers`、`bytes`、`raw` 和 `body`。常见状态使用标准短语，其他状态使用系统描述，URLSession 不保留自定义原因短语。`raw` 为 Uint8Array，UTF-8 解码后用保存的 JSON.parse 解析，语法错误回退文本。保留 JSON 标量、null 及两个位置的对象同一性。失败为 `callback(error, null, null)`。 |

### 防护和取消

1. URLSession 对所有重定向都传 `nil`，直接交付 301、302 等原始状态。允许自动跟随会使已验证的公网地址在跳转时被换成回环或内网地址。地址检查与实际连接存在检查和使用时差（TOCTOU）。与旧版相同，未固定 DNS 解析结果，域名重绑定、解析到内网或代理端另行解析仍有风险。
2. 先检查大小写无关的 Content-Length，再逐块检查实际字节，入桥前还复核原始数据。恰好 5242880 字节通过，多一字节立即锁定 `Response body size exceeded limit` 并取消任务。网络完成、超时和取消竞争同一个终态。Range、非 2xx 和重定向状态均可交给脚本。
3. `evaluate` 保留同步共享 VM 语义。取源异步调用使用 `SourceHostSession.evaluateIsolated`，每个请求重放原文并等待 Promise，沿用 A03 的 8 个独立线程和 VM 上限。顶层副作用会随重放再次发生，模块状态不跨请求共享。每个 HTTP 的回调只回到所属 VM，跨 await 无需脚本传键。
4. 地址被拒绝或上下文已中止时以微任务返回错误，取消函数为空操作。脚本手动取消只结算该子请求一次，回调收到 `Error('Cancel request')`。若主程序撤销传输的回包先到，独立 VM 停止传输并保留待通知的回调，不在普通 HTTP 回包中执行取消脚本。取消、定时器和求值结果在同一把锁内裁决终态。即使定时器尚未派发，过期结果也按超时处理。退役时依据该终态由 `notifyAbort()` 统一通知，每个子请求最多一次。回调、监听器和微任务共用 10 ms JSC 预算，耗尽后剩余通知可能无法执行。
5. XPC 串行入口完成握手校验和请求登记后即返回，初始求值和重放由各自的 VM 线程执行。取消无需等待其他请求的同步脚本。初始阶段的看门狗覆盖重放与求值，直到该阶段实际结束。独立求值取消或超时后，客户端立即结束该请求并异步等待清理。宿主在线程退出并归还名额后才回复取消命令。正常清理不阻塞其他 VM。回执实例、代次、请求键或结果不符，或 500 ms 内未确认，客户端失效连接，按 PID 和启动时间核验后终止进程。此时其他在途求值也会失败，已派发的同步命令不会重放。
6. 卸载和换代在会话清空前同步撤销旧代 HTTP 授权。调用任务已取消或仍有命令、独立 VM、取消确认未结束时直接失效旧连接并走进程清理。空闲宿主最多等待 500 ms 确认卸载，失败或超时同样终止。显式卸载遇到正在终止的旧宿主时等待清理结果，终止失败返回 `terminationFailed` 并禁止重连。

## 验证边界与宿主机复测

包测试覆盖真实守卫、URLProtocol 内存响应与取消、代理配置快照、JSContext 回调、独立请求、反向信封和会话派发。受控执行器覆盖积压、撤权及 UUID 复用，管道辅助进程串行接收命令，按调用标识匹配乱序回包。它检查 B 同步计算 800 ms 期间取消挂起的 A，A 在 500 ms 内退役、B 和 C 正常完成且宿主身份不变，也覆盖独立 VM 的定时回调死循环和超时后的进程回收。测试替换目标的适配器仅在校验原始请求后执行。生产路径不读取夹具环境变量。未在 Codex 沙盒内运行真实 TCP、launchd XPC、外网或代理隧道。未测 TLS、DNS 重绑定与真实第三方脚本。

在仓库根目录用两个终端执行。第一终端沿用 [P0-03 夹具](../../Fixtures/README.md)，只生成最小库档，记下服务打印的完整基址。

```sh
F=native-macos/Tests/Fixtures
out=$(mktemp -d)
node "$F/generate_fixtures.mjs" --seed 20261226 --size 0 --out "$out"
node "$F/http_fixture_server.mjs" "$out"
```

第二终端将基址粘贴给 read，格式为 `http://127.0.0.1:端口`，无尾斜线。TCP 测试覆盖状态码、Range、重定向、延迟、中断、超时和大小边界。自检使用 Release arm64 产物，保留签名反例和系统拒读探针，并通过主程序内存应答检查双向 XPC、B 同步计算 800 ms 期间取消 A，以及 B 和 C 在原宿主完成。测试结束后在第一终端按 Ctrl-C。

```sh
read -r LX_HTTP_FIXTURE_URL
LX_HTTP_FIXTURE_URL="$LX_HTTP_FIXTURE_URL" swift test --package-path native-macos --filter tcpFixture
native-macos/SourceHost/verify_xpc.sh
```
