# F01 五平台服务

F01 按 A08 路线二实现。五个平台的固定响应、旧版纯函数和 Swift 宿主已在本地对照。Release arm64 的链接边界已核对，外网可用性待联调。

## 宿主与链接边界

- `PlatformService` 负责业务分派。适配器在 Swift 中构造请求、检查状态和必填字段，并从原始 `LegacyJSON` 保留歌曲标识和发行字段。`PlatformJSBridge.invoke` 只传递 `PlatformBridgeInvocation` 的平台、操作名、UTF-8 JSON 字节和返回的 `Data`。输入只作为数据传入，不能提交脚本。
- `PlatformJS/` 内嵌五个平台的纯 JS。`PlatformJSEngine` 在独占串行队列上为每次调用创建独立的 `JSContext`，结束时清空异常。排队任务与取消回调通过锁竞争一次性执行权。排队取消立即恢复调用方，跳过上下文创建。已执行的同步计算结束后再检查取消。
- 摘要、AES、RSA、随机字节、编码和 zlib 仅通过局部闭包提供。平台上下文与用户脚本完全分离，不提供网络、文件、账号凭据或 `lx`。`WebAssembly` 固定为不可写、不可配置的 `undefined`。桥接输入和输出默认各限 1 MiB，单次解压按块检查 4 MiB 上限。
- 每个 HTTP 请求独占临时 `URLSession`，关闭缓存、凭据存储、Cookie 存储和自动设置 Cookie，不跟随重定向。每次请求采用独立的代理配置与请求头。正文上限 5 MiB，声明长度和实际接收量均校验。429 和带 `Retry-After` 的 503 在响应头到达时立即终止传输，优先于正文超限和超时。等待时间支持非负整数秒和 HTTP 日期。
- 整合阶段已将 `PlatformJS/` 从 `LXNetwork/Sources/` 移至 `Packages/LXNetwork/PlatformJS/`，在 `Package.swift` 中拆为独立静态库 `LXPlatformJS`（依赖 `LXDomain`、`LXNetwork`），并接入 `LXSourceHost.xpc`（`HostCommand.platformBridge` + `SourceHostSession: PlatformJSBridge`）。`LXNetwork` 编译期不再依赖或链接 `JavaScriptCore`。主程序 `otool -L` 和 `nm -u` 无 `JavaScriptCore` 或 `JSContext` 命中，嵌入的 XPC 链接 `JavaScriptCore`。
- `815e1866` 将 [SourceHostEngine](../../../Packages/LXSource/Host/SourceHostEngine.swift) 移入宿主目录。SwiftPM 测试经 `LXSourceHostRuntime` 使用同一实现，客户端 `LXSource` 只依赖 `LXDomain`、`LXNetwork`。[verify_xpc.sh](../../../SourceHost/verify_xpc.sh) 在检查可执行文件前，先用 `ar -t`、`nm -u` 检查 `LXSource`、`LXInterface` 两份静态库。
- `2858ab32`、`f62824a7` 区分内置平台计算与用户脚本。平台计算取消或超时时立即通知调用方，迟到回包仅用于释放串行队列。已经丢弃的错号回包按原截止时间结算，不能再等待第二个回包。真实 XPC 自检在音源 HTTP 请求未完成时取消平台计算、触发超时、再次查询，核对同一 PID 和音源结果。用户脚本死循环仍会强制结束宿主。共享进程异常退出和看门狗触发仍会影响连接。
- `07683d56` 统一平台桥输入、输出超限的 `PlatformError.responseTooLarge`。`f01PlatformBridgeOversizedInput` 通过 `PlatformService` 向直连引擎及宿主会话测试连接提交同一份酷我响应。响应 1,048,705 字节，在 HTTP 上限内，提取的曲目数组超过桥接上限。两条路径均拒绝，后续正常搜索成功。`f01PlatformBridgeMissingField` 继续核对 `N_MINFO` 缺失。

## 能力矩阵

| 平台 | 歌曲搜索 | 输入建议 | 歌词 | 封面 | 歌曲信息 | 专辑信息 | 来源详情和歌曲原页 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 酷我 `kw` | 支持 | 支持 | 逐字、普通、翻译 | 图片服务 | 支持 | 专辑接口 | 支持 |
| 酷狗 `kg` | 支持 | 不支持 | KRC、LRC、翻译、罗马音 | 图片服务 | 支持 | 专辑接口 | 支持 |
| QQ 音乐 `tx` | 支持 | 不支持 | QRC、翻译、罗马音 | 按专辑或歌手标识生成 | 支持 | 歌曲详情的 `album` | 支持 |
| 网易云 `wy` | 支持 | 不支持 | LRC、YRC、翻译、罗马音 | 歌曲详情的 `al.picUrl` | 支持 | 歌曲详情的 `al` | 支持 |
| 咪咕 `mg` | 支持 | 不支持 | MRC、LRC、TRC | 歌曲详情 | 支持 | 专辑接口 | 支持 |

`tipSearch` 仅向酷我发请求，其他现役平台返回 `unsupportedAction`。`xm`、`bd` 只作为历史标识识别，所有业务动作均返回 `unsupportedLegacyPlatform`。来源详情包含原曲目和平台页面 URL。QQ 音乐与网易云的专辑信息限于歌曲详情提供的字段，不含完整曲目列表。

- 单曲详情先核对请求平台和歌曲标识，再交给歌词、封面、专辑或评论使用。酷我要求有效的 `rid`。酷狗按哈希比对（忽略大小写），已知音频编号也要一致，允许只有哈希或用同一 32 位哈希作旧歌曲编号。QQ 核对 `mid` 和已知的 `id`、`file.media_mid`。网易核对 `id` 和显式的内嵌 `privilege.id`。咪咕核对歌曲编号与已知版权编号，旧记录以版权编号作 `songmid` 时允许按同一版权编号补全真实歌曲编号。
- 网易搜索采用 `eapi`。主查原始空页或业务码 400 且 `message` 含“搜索结果空”时，以相同偏移和页大小执行一次 `cloudsearch`。HTTP 400 只在上述明确的 400 业务条件下允许补查。正文码 405、429 或频繁提示优先判作限流。取消、过滤后为空与补查本身均不触发额外请求。单条 `ar` 非数组时歌手为空，其余歌曲照常返回。
- 网易歌词向 `https://interface3.music.163.com/eapi/song/lyric/v1` 提交单个 `params`，签名路径为 `/api/song/lyric/v1`。歌曲详情仍用 `weapi`。固定 16 字节测试密钥生成的 128 字节 RSA 结果与 Node 的 `RSA_NO_PADDING` 逐字节一致。
- 咪咕缺少 `mrcUrl` 时即使已有 `lrcUrl` 也先查详情。短于 32 字符的 MRC 以明文解析。详情不可用时可使用已知普通歌词，取消与限流直接传播。
- `PlatformFindMusic.Query` 的 `source` 为空时搜索五个平台，在线曲目排除原平台，`targetSource` 优先。每个平台取首轮匹配的一首，按 5 秒容差、91 个版本词、三轮筛选和九级优先级选择，同级保留平台顺序。单平台失败不影响其他结果，取消停止本次匹配。

## QRC 字节校验

[旧版样本](golden-fixtures.json)与 [F01 夹具](f01-golden-fixtures.json)使用同一段合成 QRC 密文。`decodeQrc` 的 `includeBytes` 选项可返回解压前的 `packed` 十六进制和原始 `xml`。Swift/JSC 与旧 JS 逐字节匹配 248 字节解密块（242 字节 zlib 流和 6 字节补零）及 289 字节 UTF-8 XML，普通歌词、逐字时间、偏移、译文与罗马音也有对照。

沿用 `tx/qrcDecode.js` 的非标准 DES S 盒 `S2[23]=15`、`S4[53]=10`。单独换回标准值 14 或 1 均导致解密块不符。仅解密完整的 8 字节分组，余下原字节保留。240 和 241 字节截断样本均经 `Z_SYNC_FLUSH` 还原完整 XML。损坏的主词报错，单份译文或罗马音解码失败只将该份置空。

## ATS 风险与未测范围

**F01 平台适配器保留的 10 个明文 HTTP 请求域名可能受默认 macOS App Transport Security（ATS）限制。** F03 的榜单、歌单和评论另有 [14 个不同域名](F03-online-content-and-comments.md#明文-http-请求范围)。 本次没有将地址改成未经实测的 HTTPS，也未修改 ATS 配置。

| 平台 | 仍使用 `http://` 的接口域名 |
| --- | --- |
| `kw` | `search.kuwo.cn`、`mlyric.kuwo.cn`、`artistpicserver.kuwo.cn`、`www.kuwo.cn` |
| `kg` | `songsearch.kugou.com`、`lyrics.kugou.com`、`media.store.kugou.com`、`gateway.kugou.com`、`kmrserviceretry.kugou.com` |
| `wy` | `interface.music.163.com` |

真实外网联调前应逐域验证 HTTPS、证书、路径、签名和返回体。只有无法使用 HTTPS 的必要域名才评估最小范围的 ATS 例外，严禁全局放宽 ATS。平台返回的动态图片和歌词地址也需要核实协议。

本次未连接外网，未验证真实 TLS、接口可用性、代理隧道、在线限流或运营商差异。已用固定响应和真实 XPC 复验五平台搜索。未测 macOS 14/15 实机、正式签名分发、端到端播放换源和长时负载。搜索文本覆盖常用 HTML 标签及命名和数字实体，Node 以固定文本替身模拟 `DOMParser`，未覆盖浏览器完整 HTML 解析规则。酷狗 `infSign` 覆盖旧版使用的 H5 签名分支。

## 本地复验

从仓库根目录运行以下命令。五平台数据来自内存替身、拦截 `URLSession` 的 `URLProtocol` 和本目录固定夹具。

```sh
node native-macos/Tests/Compatibility/PlatformSDK/verify_f01_fixtures.mjs
grep -rn "import JavaScriptCore" native-macos/Packages/LXNetwork/Sources/ native-macos/Packages/LXNetwork/PlatformJS/
cd native-macos
swift test --scratch-path .build --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter 'LXNetworkTests|f01PlatformBridge'
```

`c99ae3fc` 的两轮全包测试均保留 SwiftPM 沙盒。每轮 `LXSource` 133 项通过，`LXNetwork` 110 项通过，1 项真实 TCP 回环因缺少本地夹具跳过。`verify_xpc.sh` 的临时重签副本验证真实 XPC 隔离与重连，以上超限反例使用会话测试连接。

### 单曲身份与真实 XPC 复验

`44a2e28a` 的 `mismatchedTrackDetail` 拒收五平台共 11 组标识冲突。`missingDetailIdentifier` 拒收缺少 `rid` 和布尔值 `rid`。`legacyDetailIdentifiers` 验证旧酷狗哈希和咪咕版权编号仍能补出真实歌曲编号。QQ 的热评和最新、咪咕的最新页在补查冲突后均不发评论请求，重试使用正确编号。

同版 Release 的临时探针链接生产静态库，使用 `SourceHostSession`、临时沙盒重签的 `LXSourceHost.xpc` 和固定 HTTP 响应。五平台搜索按 kw、kg、tx、wy、mg 次序返回 1、1、3、1、1 首。酷我缺字段和桥接输入超限后均能再次搜索。网易请求 `104` 收到 `999`、QQ 请求 `S02` 收到 `S01` 时均报告 `invalidResponse`。QQ 正常对照只用 `71002` 加载评论。五个平台分别区分 429、空响应和字段缺失，探针前后的宿主 PID 相同。另用 `URLProtocol` 拦截五次请求，核对每次代理配置及取消回调，未穿过真实代理隧道。

### 专辑及音轨身份复验

`0c603512`、`13a4752a` 在 [PlatformAdapterTests](../../../Packages/LXNetwork/Tests/PlatformAdapterTests.swift) 增加发行回归。酷我、酷狗和咪咕查询专辑 `42` 时，真实 XPC 与固定响应对照均接受 `42`、拒绝 `99`。酷我保留单引号响应，展示字段单独解码，编号与曲目直接读 JSON 原文。`9007199254740992` 和 `9007199254740993` 不再因 JS 舍入而误配。

五平台的单曲详情均核对已知发行。QQ 优先使用有效 `albumMid`，缺少时回到 `albumId`，不与数值型 `album.id` 混用。酷狗除歌曲编号和哈希外，还核对已知专辑及音轨编号。旧响应省略音轨时保留已知值，明确返回不同值时拒收。酷狗的 `error_code`、`errcode`、`err_code` 及咪咕的 `code`、`returnCode` 并存时须一致成功。实际 XPC 回放了酷狗三个别名或音轨冲突和两平台各一个状态冲突，五组均拒收，一致对照保留专辑 `42`、音轨 `202`。

### 空字段和缺省值

`686be592` 的 [适配器回归](../../../Packages/LXNetwork/Tests/PlatformAdapterTests.swift) 使用固定响应。QQ 封面和详情共用专辑标识选择，`albumMid` 缺省、为空串或为“空”时回退到旧字段 `albumId`。无可用专辑时封面才尝试歌手编号。歌词遇到缺省或空的 `songId` 时先按 `songmid` 补查，样本由 `S01` 得到 `71001`。

网易歌曲权限缺省或显式为 null 时，只使用 `privileges` 内同编号条目构造音质信息。内联权限优先，保留返回的歌曲原文。五个平台的矩阵均为部分通过，真实 XPC 只重放已列出的固定响应，未覆盖所有动作或线上服务。

在 `18a98c25` 临时重签的 Release 副本上，通过实际平台会话与固定传输复核。QQ 空专辑 mid 使用旧字段生成封面 URL，未发 HTTP 请求。空歌曲编号补查与歌词合计两次请求。网易返回的权限数组先放另一首歌曲，当前歌曲仍得到对应的两档音质，原始 `privilege` 仍为 null。

### 首次交付时的环境记录

当时在 macOS 27.0 arm64、Swift 6.4.4、Node.js 26.15.0 上验证。原命令受全局模块缓存写入权限与 SwiftPM 嵌套沙盒限制。按 [工程说明](../../../README.md) 将 `CLANG_MODULE_CACHE_PATH` 和 `SWIFTPM_MODULECACHE_OVERRIDE` 指向工程 `.build/clang-module-cache`，当时给 `swift test` 增加 `--disable-sandbox` 后，严格编译零警告，35 项 F01 测试全过。LXNetwork 共登记 42 项，既有真实 TCP 回环测试因未设置 `LX_HTTP_FIXTURE_URL` 跳过。Node 核验通过，旧版 `stripTypeScriptTypes` 发出实验性 API 提示。生产源码的 JavaScriptCore 导入仅出现在 `PlatformJS/PlatformJSEngine.swift`。
