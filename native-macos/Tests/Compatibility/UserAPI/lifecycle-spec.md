# A06 自定义音源存储与生命周期

[SourceManager](../../../Packages/LXSource/Sources/SourceManager.swift) 使用调用方传入的独立目录。应用内由一个管理器独占该目录和共享的 `SourceHostSession`。没有正式目录默认值，不扫描或修改 Electron 安装目录。下文的迁移只针对调用方放入独立目录的副本。

## 文件和提交

- [SourceStorage](../../../Packages/LXSource/Sources/SourceStorage.swift) 读取 `user_api.json`。顶层保留 [utils.ts](../../../../src/main/modules/userApi/utils.ts) 的有序 `userApis` 数组，另存递增的 `generation`。每项平铺 `id`、`name`、`description`、`version`、`author`、`homepage`、`script`、`encoding`、`scriptRevision`、`origin`、`createdAt`、`enabled` 和 `allowShowUpdateAlert`。新标识使用 `user_api_` 前缀加 UUID。来源为本地路径或导入地址，创建时间为 Unix 毫秒，更新保留 ID、创建时间、启用状态和提醒偏好。
- 新导入要求以块注释开头。按 [A01](protocol-spec.md) 取首次注释内的字段，后值覆盖，去掉首尾空白。名称、描述、版本、作者和主页按 UTF-16 码元分别限 24、36、36、56 和 1024，超长再附 `...`。空名称补本地日期时间。截断落在代理对中间时 Swift 用替换字符表示孤立码元。原文不做换行或 Unicode 规范化。修订为原文 UTF-8 的 SHA-256 小写十六进制，按修订拒绝重复导入。
- 原文和 `gz_` 加标准 Base64 的 zlib deflate 流均可读。旧代码没有显式解压上限。原生限制单项输入 5 MiB，原文和解压结果遵守宿主 2 MiB 限额。使用 `uncompress2` 和上限外一个探测字节，拒绝残缺、校验失败、尾随数据、非规范 Base64 和无效 UTF-8。索引文件和累计解压原文分别限 64 MiB。
- 旧记录缺版本时从原文补全，已有版本时保留原字段。未知来源和时间保持缺省。旧记录缺启用或提醒标记时默认关闭，新导入仅打开提醒。打开时不重写，下一次成功保存统一写原文并标记 `encoding: "plain"`。只有缺少编码字段的旧索引按 `gz_` 前缀探测压缩，因而旧流解压得到的 `gz_value = 1;` 再次保存后仍按原文读取。未知编码拒绝加载。索引损坏、重复 ID、多选或摘要不符会报错，保留原文件供恢复。
- 本地读取通过 `O_NOFOLLOW_ANY` 拒绝路径中任意符号链接，系统固定的 `/var/` 和 `/tmp/` 前缀先映射至 `/private/`。打开后检查普通文件、长度和实际读取字节。数据目录由打开的目录描述符固定，索引不跟随链接。父目录须已存在。
- 使用可信的应用私有目录，新目录以 0700 创建。打开、写入前和替换前，使用同一目录描述符检查属主为 `getuid()`，且 POSIX 模式没有组写或其他用户写位。Darwin 上另用 `acl_get_fd` 和 `acl_get_entry` 检查扩展 ACL。拒绝授予新增文件或子目录、删除、写入属性或扩展属性、更改安全设置或所有者等权限的条目，包含可继承条目。只读和拒绝条目可保留。即使允许条目只授予属主或被其他条目抵消，也保守拒绝。描述符没有 ACL（`ENOENT`）时仅按属主和模式检查，其他读取错误中止操作。检查范围限于目录本身，不审计父目录或既有索引文件的独立 ACL。
- 存储对象持有目录描述符及非阻塞排他 `flock` 直至释放。进程内再按目录设备号、inode 和宿主会话身份登记，拒绝重复注入同一存储对象或跨目录共用同一宿主。重复打开目录报 `directoryInUse`，重复接管宿主报 `hostInUse`。释放管理器后可重新接管，停用脚本不会释放租约。
- 导入、更新、设置、选择和批量移除都先生成完整快照。在同目录独占创建权限 0600 的临时文件，保留打开的描述符和设备号、inode，写入并 `fsync`。用 `fstatat(AT_SYMLINK_NOFOLLOW)` 确认路径仍指向原普通文件，随后 `renameat` 一次替换脚本和索引，成功后发布内存状态。失败时只清理仍属本次写入的临时文件。最后一项移除后写空数组。
- 目录锁协调遵守租约的进程。身份复核与替换是两次系统调用，无法阻止同一用户下不遵守租约的进程在其间改动目录。进程在提交前退出不会替换旧索引，可能留下临时文件。未验证突然断电时目录项的持久性。

## 导入、选择和请求

1. `importScript(.local(...))` 和 `importScript(.online(...))` 仅保存，`update(id:from:)` 替换指定记录。[在线入口](../../../Packages/LXSource/Sources/SourceDownload.swift) 在注入执行器前调用 `ScriptHTTPRequest.validated()`，经过真实 `RequestGuard`。默认与反向 HTTP 共用 `ScriptHTTPClient` 和代理。只接受 HTTP 200，再检查响应头与实际大小。相比旧在线弹窗允许三次跳转，原生按 [A05](request-bridge.md) 禁止自动跳转并拒绝 3xx。下载期限为 60 秒。更新下载期间若发生换代或移除，丢弃迟到下载。
2. `enable(id:)` 选择或重载，`disable()` 停用，启动后显式 `restore()` 才按保存的选择加载。保存成功后才切换。启用标记表示持久化选择，`activeScript`、`activeGeneration` 和 `capabilities` 表示运行就绪。显式选择已有项后初始化失败时保留已保存的选择，清空运行能力并卸载，可修正或重试。替换启用项的提交时机见下文。
3. `remove(ids:)` 返回实际剩余项。移除当前项后清空选择，不隐式执行其他脚本。清理错误通过 `cleanupError` 报告，已提交的删除不会被复活。内置源优先或首个剩余项的回退选择由界面根据返回值决定。移除或更新其他项只失效对应 ID，索引代次递增，当前会话代次不变。
4. 切换、重载、停用、更新或删除当前项时，在同一 actor 回合废止旧能力和初始化等待，发送 `SourceInvalidation`。其 `scriptIDs` 覆盖受影响的旧、新 ID，`selectionChanged` 表示会话换代。会话在加载或卸载时同步撤销先前的 HTTP 授权，卸载也推进代次，挡住尚未抵达的旧加载。旧成功和旧错误均按 `superseded` 处理。
5. [宿主](../../../Packages/LXSource/Sources/SourceHostEngine.swift) 的加载命令可携带五项展示元数据。托管模式只登记原文，初始化探测及每次请求各用独立 VM 重放。这样异步初始化也有单独的 HTTP 归属。脚本看到的 `rawScript` 是完整原文，无注入前缀。原有非托管求值入口不改变。模块变量不跨请求共享，顶层副作用会重放。提醒只采集初始化探测返回时已产生的一条，不打开外部链接或开发工具。
6. [动作适配](../../../Packages/LXSource/Sources/SourceActions.swift) 按 [preload.js](../../../../src/main/modules/userApi/renderer/preload.js) 过滤 `inited`，主程序和重放 VM 均检查能力。按 [toOldMusicInfo](../../../../src/common/utils/tools.ts) 投递扁平字段，消息经 JSON 解析，曲目信息不作为代码求值。五平台只接受已声明的 `musicUrl` 和四档协议音质。本地取址传 `null`，歌词与图片传 `"music"`。URL 限 2048 码元，主进程再过守卫。主歌词至多 51200 码元，翻译和罗马音从 5120 起、逐字歌词从 8192 起单独置空。
7. 对照 [rendererEvent.ts](../../../../src/main/modules/userApi/rendererEvent/rendererEvent.ts) 和 [urlCache.ts](../../../../src/renderer/core/music/urlCache.ts)，初始化等待和正式取源各有 20000 毫秒预算。等待者超时或取消不结束其他调用。初始化探测本身也受宿主期限限制。请求携带唯一 ID、脚本 ID、版本、修订、代次、完整发行、动作和账号范围。返回 `SourceResult`，有效期缺省，显式取消与超时分别返回 `cancelled` 和 `failure(code: .timeout)`。
8. 运行缓存按事件清理三个动作。持久缓存可按脚本 ID、版本、修订、完整 `ReleaseIdentity`、动作和账号范围区分，原文不变可跨启动复用。跨代在途写入始终失效。调用方应在 `consume(_:_:)` 同步闭包内提交缓存或起播决定，它会再次检查当前代次、脚本和成功终态。实际缓存数据库、播放意图及曲目切换裁决由后续模块负责。

## 写入前的校验

- 新导入默认停用。导入及更新未启用项时，先校验格式、大小和重复修订，再经宿主 `checkSyntax` 调用 `JSCheckScriptSyntax`。此时不运行顶层代码，不发起脚本内的 HTTP 请求。初始化和能力检查留到显式启用。
- `update(id:from:)` 在读取本地文件或发起下载前分配单调递增的操作序号，按脚本 ID 记录最新序号。下载返回、开始探测前、校验完成和原子写入前均核对序号与起始索引代次。同一 ID 后发的更新优先，即使它最终失败，较早的请求也不能恢复提交资格。候选还需匹配探测代次。切换、停用和删除会使旧代失效。校验期间的新增导入和提醒偏好从最新快照合并，提交前再次查重。
- 更新已启用项时，候选使用独立的代次、XPC 连接、引擎和 HTTP 授权表，等待 `inited` 并解析能力。校验期间旧会话仍可服务。语法错误、初始化拒绝、候选超时或写盘失败均不替换原文，不发布缓存失效。成功写盘后立即废止旧代结果，交接期间新请求等待。旧代清理结束后开放候选能力，无需第二次初始化探测。

## 共享宿主与取消

- XPC 的 `Application` 服务可让同一客户端的两条连接共用 PID。[连接层](../../../Packages/LXSource/Sources/SourceHostConnection.swift) 核对内核 PID、启动时间和握手结果，按进程身份登记连接。正常候选取消、超时或交接不终止进程。托管加载只登记脚本，初始化和动作均在独立 VM 中执行。
- [会话](../../../Packages/LXSource/Sources/SourceHostSession.swift) 对托管换代同步撤销旧 HTTP 授权，逐个按代次和请求 ID 发出 `cancelIsolated`，并等待在途取消的原有回执。宿主在线程退出、归还名额后才确认。收到所有有效确认后才按代次卸载，避免提前清空退出记录。调用方取消不会打断这段清理。非托管脚本和同步 JS 仍沿用 [A05](request-bridge.md) 的强制终止规则。
- 取消回执身份或结果不符、500 ms 内未确认、卸载失败或卸载超过 500 ms，仍按已核验的进程身份强杀。共享该 PID 的其他连接也会断开，在途请求可能失败。确认退出后，下一次请求重新握手并登记脚本，不自动重放已派发的动作。终止失败时禁止相关会话重连。若要求故障时也绝对隔离，须额外使用独立辅助进程或独立 XPC 服务。

## 异步初始化与分发限制

- 托管 VM 按**宿主首次观测的事件**裁决初始化。若先观测到定时器、`queueMicrotask`、HTTP 回调的未捕获异常或未处理的 Promise 拒绝，初始化失败，后续 `inited` 无法补救。脚本自行处理的拒绝以及就绪后才收到的拒绝通知不会撤销成功。非托管入口保持原行为。
- Promise 抛错时间与 JavaScriptCore 通知宿主的时间可能不同。本机 macOS 27.0 上，`Promise.resolve().then(() => { throw new Error(...) })` 后紧接 `queueMicrotask(() => lx.send('inited', ...))`，实测 `inited` 生效且可以取源。该测试确认拒绝通知未在初始化前生效，没有直接测量通知到达时间。不能据此保证拦截所有在 `inited` 之前抛出的错误。
- 托管模式动态解析 WebKit [`JSContextRefPrivate.h`](https://github.com/WebKit/WebKit/blob/main/Source/JavaScriptCore/API/JSContextRefPrivate.h) 的私有接口 `JSGlobalContextSetUnhandledRejectionCallback`。符号缺失或安装失败时，在运行托管脚本前返回 `hostUnavailable`。根据 [App Store 审核指南 2.5.1](https://developer.apple.com/app-store/review/guidelines/#software-requirements)，应用只能使用公开 API，动态解析私有接口仍有 Mac App Store 拒审风险。macOS 14 和 15 实机均未验证符号可用性、安装结果及同轮回调顺序。

## 已知边界与 A07 必测项

- **网络边界（P1-3）**。A06 延续 [A05](request-bridge.md) 的真实 `RequestGuard` 字面地址校验、禁用自动重定向和 5 MiB 响应限制。域名解析结果与实际连接地址没有绑定，DNS 重绑定和代理端解析仍可能让请求到达受限地址。此风险留待后续共享网络层专项闭环。本轮未改动 `LXNetwork`。
- **延迟提醒（P2-4）**。与旧版常驻窗口存在兼容差异。初始化探测只返回当时已产生的一条 `updateAlert`。探测结束后 VM 退役，定时器或 HTTP 回调稍后发出的提醒可能丢失，动作重放也不转发提醒。A07 必测初始化前、紧随 `inited` 和探测结束后的延迟提醒，覆盖开关、同代去重、切换、停用和删除后拒绝旧代提醒。当前没有跨 VM 的持续事件通道。

## 对照与证据

[LifecycleTests.swift](../../../Packages/LXSource/Tests/LifecycleTests.swift) 使用临时目录、真实会话、引擎和 HTTP 授权代理，以内存传输和可控执行器代替 XPC 和外网。

| 旧版参照 | 原生测试与断言 |
| --- | --- |
| [user-api-storage](../../../../tests/user-api-storage.test.cjs) | `lifecycleMigration`、`lifecycleLocalLimits` 校验 Node 生成的旧流、原文、重开、摘要、损坏流、压缩炸弹和路径限制。`lifecycleAtomicCommit` 在替换前注入 ENOSPC、EACCES，检查旧文件逐字节不变、内存与磁盘快照一致、临时文件清理、逆序重试。 |
| [user-api-removal](../../../../tests/user-api-removal.test.cjs) | `lifecycleCleanup`、`lifecycleRevoke` 和原子提交测试覆盖移除其他项、唯一项、剩余列表、清理报错、旧授权撤销和失败重试。未测试 Vue 弹窗和内置源选择。 |
| [user-api-lifecycle](../../../../tests/user-api-lifecycle.test.cjs) | `lifecycleSwitch` 扣住 A 成功和 B 错误，回 A 后逆序送达，另验已返回未消费结果。`lifecycleRevision` 覆盖同 ID 同版本换原文、三动作失效及重开。`lifecycleWait`、`lifecycleInitRace`、`lifecycleTimeout` 覆盖等待、迟到初始化、并发取消和 400 毫秒注入超时。 |
| [user-api-security](../../../../tests/user-api-security.test.cjs) 和 [A01](protocol-spec.md) | `lifecycleOnline` 覆盖守卫先行、302、响应头与实际 5 MiB 加一、下载超时、损坏内容和换代。`lifecycleProtocol`、`lifecycleActions`、`lifecycleInvalid` 验证声明、一次性事件、五平台、发行区分、本地参数、非法返回与歌词边界。 |

回归测试还覆盖以下场景。

- `lifecycleRejectedUpdate` 分别注入语法错误、初始化拒绝和超时，检查旧文件字节、当前请求和缓存消费，再释放管理器、重开并实际取址。`lifecycleSyntaxOnly` 验证未启用项的边界。`lifecycleCandidateRace`、`lifecycleCandidateMerge` 验证并发换代、提醒设置及新增导入。
- `lifecycleExclusiveDirectory`、`lifecycleExclusiveHost` 验证目录和宿主独占、释放及旧结果拒绝。`lifecycleDirectoryPermissions`、`lifecycleTemporaryIdentity` 验证异常权限、临时文件替换和符号链接。`lifecycleCompressedPrefix` 验证压缩流解压后带同名前缀的原文往返。
- `lifecycleAsyncInitError`、`lifecycleHandledRejection` 验证定时器、微任务、Promise 和 HTTP 异常，以及已捕获拒绝和初始化后异常。
- `lifecycleSharedCandidate` 和 `lifecycleSharedHandoff` 用两条连接、同一模拟 PID 和启动时间验证超时、主动取消、新候选取代、带在途请求交接、丢失回执后的强杀与重连。`lifecycleOnlineOrder` 让早发下载迟于后发候选返回，并核对在途请求、磁盘和失效通知。
- `lifecycleSameTurnRejection`、`lifecycleMissingRejectionCallback` 覆盖同轮微任务和缺失私有符号。`lifecycleDirectoryACL` 在临时目录设置真实 Darwin ACL，检查只读条目和三个写权限检查点。

上一轮在 A06 工作树运行 `swift test`，使用任务指定的本地缓存目录、`--disable-sandbox -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXSourceTests`，105 项通过，其中生命周期测试 25 项。Release arm64 无签名构建通过，主程序未直接链接 JavaScriptCore，嵌入的服务链接该框架。运行 `node native-macos/Tests/Compatibility/UserAPI/verify_user_api_protocol.mjs`，旧版协议对照 208 项通过。另用两个独立进程验证同目录拒绝双开及持锁进程退出后可重开。未直接运行 Electron 四套 CJS 测试，未验证签名 XPC、真实第三方音源、代理隧道、外网或物理播放。

第二轮在 macOS 27.0 arm64 上沿用上述严格并发和警告即错误参数，`LXSourceTests` 111 项通过，其中生命周期测试 31 项。旧版协议对照 208 项通过。Release arm64 无签名构建通过，`otool -L` 确认只有嵌入服务直接链接 JavaScriptCore。共享 PID 故障由测试替身模拟，未运行签名的 launchd XPC 双连接实测。

## 同一加载代次的更新提醒

`inited` 成功后，即使顶层同步抛错，也保留已注册的处理器。初始化前抛错、声明无效或动作本身抛错仍失败。动作 VM 重放初始化时复现该 VM 内的首次发送语义，进入处理器后按托管会话和加载代次裁决。首次调用在参数检查前占用次数，显示开关只控制展示。并发请求和同代 XPC 重连共享次数，换代或启用新脚本后重新计数。反向调用仅传请求归属，主进程验证当前连接、代次及在途请求。已取消的请求不能领取，已领取后取消不退回次数。

运行 `SourceHost/verify_xpc.sh` 检查真实沙盒服务重连前后的 Promise 结果。无动作时的后台定时推送仍受独立 VM 生命周期限制。
