# A02 音源隔离服务

`LXMusicNative.app/Contents/XPCServices/LXSourceHost.xpc` 的服务名为
`com.lxmusic.native.validation.source-host`。`Info.plist` 指定应用私有 XPC 服务，
`LXSourceHost.entitlements` 只启用 App Sandbox，不申请网络、用户目录或文件访问扩展。
沙盒仍有系统允许的容器访问能力。JS 在服务内的独立 `JSContext` 中运行，默认加载
[A03 最小运行环境](../Tests/Compatibility/UserAPI/runtime-env-matrix.md) 和 A04 工具接口。
只读全局对象 `lx` 仅暴露 `utils`，其中只有 `crypto`、`buffer` 和 `zlib`，各层对象均已冻结。
脚本不能访问通用原生桥、Node `Buffer`、文件、直连网络、凭据或曲库。
定时器仅接受函数，每个 VM 共用 1024 个名额，
卸载或切换代次时清除。引擎在专用线程运行 RunLoop，串行处理命令、定时器与 JSC 延迟任务。

## 签名和运行边界

工程验证命令默认传入 `CODE_SIGNING_ALLOWED=NO`。此时链接器签名不带 App Sandbox 权限，
必须给 XPC 服务带上指定 entitlements 做 ad-hoc 签名，再签外层应用，才能在本地启用沙盒。
只在项目中配置 `ENABLE_APP_SANDBOX=YES` 不足以启用沙盒。

服务首次处理命令时通过 Security 检查自身签名有效性和布尔型
`com.apple.security.app-sandbox=true`，并核对沙盒策略是否拒绝未授权的 Mach 服务查找。
无法确认时，握手、加载和求值均返回 `.sandboxRequired`。环境变量不能代替检查。
`SandboxCheck.h` 使用 libSystem 导出但 SDK 未公开声明的 `sandbox_check`，仅用于此 macOS
验证目标，跨系统版本和后续分发需复核接口可用性。纯引擎与管道测试不经过此入口。

## 会话约定

- 主程序使用 `LXSource.SourceHostSession.shared`。每条连接先通过 `ping` 握手，核对连接对端的
  PID 和通过 `proc_pidinfo` 读取的启动时间，绑定宿主进程生成的 `instanceId`。后续命令均携带
  `expectedInstanceId`。新连接未经握手或实例不符时，宿主在执行前返回 `.instanceMismatch`。
  客户端遇到实例不符会断开并清理旧连接，下次派发重新握手。
- XPC 方法仅传 `NSData`，内部采用二进制 plist，不回传 JS 异常文本。响应携带实例标识和命令
  对应的 `generation`、`requestId`。代次或请求标识不符时记录诊断并丢弃回包，原截止时间不变。
- `loadScript(generation:scriptId:source:)` 需要递增的 UInt64 代次。输入校验通过后，
  新加载使旧代次失效，即使新脚本执行失败也不会继续使用旧上下文。加载失败后用新代次重试。
  会话仅在截止时间前收到并确认当前加载成功时提交脚本，提交后不再因调用者恢复延迟改判超时。
  `unloadScript(generation:)` 同时清除客户端的重载副本。
- `evaluate(generation:requestId:expressionOrAction:timeout:)` 执行同步 JS，返回
  `LXDomain.LegacyJSON`。不等待 Promise。标识符限 1–256 字节，脚本上限 2 MiB，
  表达式 256 KiB，JSON 结果 1 MiB，均按 UTF-8 计算。限额约束传输内容，不限制 VM 峰值内存。
- 每个代次内 `requestId` 只能使用一次。会话保留所有已接收 ID，含完成、取消、超时和断连的
  请求，重连不会清空记录。宿主也拒绝重复执行。切换代次或卸载后释放记录。
- JS 串行派发。超时为 1–20000 毫秒，默认 20000。入队时确定单调时钟截止时间，包含排队、
  退出确认、重连、重载和 JSON 解析。解析在会话 actor 外完成。取消或超时会丢弃迟到结果，
  已经开始的同步解析可能继续到结束，不会中止后续 JS 请求。
- `cancel(generation:requestId:)` 只撤回目标请求。执行中的用户脚本被取消或超时时，客户端断开连接，
  再次比对原 PID 和启动时间，仅对匹配实例发 SIGKILL。身份已变化时不发送信号。
  发送成功或 ESRCH 后最多轮询一秒确认退出，期间后续请求继续计时。权限错误、查询错误或
  无法确认退出会记录诊断并阻止本会话重连，后续请求返回 `.terminationFailed`。
  服务另有超出 JS 命令时限一秒的进程内看门狗。
- `SourceHostSession.platform` 与用户音源使用不同的连接，可能共享同一宿主进程。`platformSDK` 和
  `platformBridge` 只做内置计算。取消或超时会立即结束调用方的等待，丢弃在途回包后再发下一条，
  不因这两种情况向共享 PID 发信号。同步计算仍可能占用执行线程，宿主崩溃和进程看门狗仍会影响共享连接。
- 超时、取消、连接中断分别返回 `.timeout`、`.cancelled`、`.hostUnavailable`。
  清理成功后，下一条求值在新连接上重载最近成功的脚本。运行中对 JS 全局变量的修改会丢失。
  失败的表达式不会自动重放。旧连接的断连通知与迟到结果被丢弃。

## 验证

从仓库根目录按 [工程构建说明](../README.md) 运行 Swift 包测试并构建 Release arm64。
包测试追加 `-Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXSourceTests`。
测试用系统 swiftc 将同一引擎编译到临时目录，通过管道和真实子进程测试死循环、取消及
强杀恢复。SwiftPM 不嵌入 XPC 服务。

在可使用 launchd 的 macOS 宿主机执行以下命令。自检不启动 AppKit，不初始化用户数据目录。

```sh
native-macos/SourceHost/verify_xpc.sh
```

1. **原始构建产物签名检查**。核对架构、嵌入、服务标识、客户端静态库及主程序与服务的动态依赖，单列原始签名结果。
   对不带权限的原始服务直接运行拒绝测试，再用不带权限的 ad-hoc 副本模拟伪造容器环境变量。
   两者都应拒绝加载和求值。该反例直接走服务命令处理函数，不经过 launchd。
2. **临时 ad-hoc 沙盒重签副本验收**。脚本只在临时目录签名，检查服务权限仅有 App Sandbox，
   再由应用的 `--source-host-check` 入口连接真实服务。主进程创建并读回仅含合成数据的文件。
   服务根据 UUID 构造固定前缀的路径，只读打开必须得到 EPERM 或 EACCES。探针不接收任意路径，
   不返回文件内容，也不暴露给 JS。另行检查 `lx.utils` 的只读边界、JS 禁用全局、异常恢复、代次切换和卸载。
   定时器探针检查 `setTimeout` 拒绝字符串、第 1025 次注册抛出 `RangeError`，
   以及 `clearTimeout` 能释放名额，结束时清除全部探针定时器。
   在音源 HTTP 仍在等待时，通过实际平台会话分别取消一条在途计算、让一条计算超时，
   核对音源能完成、后续平台请求成功，且共享宿主 PID 未变。
   300 ms 死循环超时应在 300 ms 至 3 秒内返回。超时和主动强杀都需确认旧实例消失、
   PID 变化且重载后求值成功。自检总时限 60 秒。

脚本退出码为 0 表示临时副本通过验收，原始产物是否具备沙盒签名以第一段结果为准。
出现 `4099 / lookup with error 159 - Sandbox restriction` 表示当前环境阻止服务查找，
跨进程通信、运行时沙盒和真实 XPC 强杀恢复仍待宿主机验收。

## 客户端与宿主依赖

SwiftPM 的 `LXSource` 客户端仅依赖 `LXDomain` 和 `LXNetwork`。需要引擎的包测试通过
`LXSourceHostRuntime` 引入[引擎](../Packages/LXSource/Host/SourceHostEngine.swift)和 `LXPlatformJS`。
Xcode 的 XPC 目标直接编译同一份引擎及共享协议。`verify_xpc.sh` 用 `ar -t` 和 `nm -u` 核对
`libLXSource.a`、`libLXInterface.a` 不含引擎或平台脚本依赖，再用 `otool -L` 检查主程序
未直接链接 JavaScriptCore，且嵌入的服务确实链接该框架。
