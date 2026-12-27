# A01　Electron v0.0.13 自定义音源脚本协议

基线为 `262f1c353ce1953c74d5bd5550178dcfce9cba6c`。适用范围是用户脚本世界、预加载桥、隐藏窗口 IPC 及其渲染端调用方。平台 SDK 的搜索、在线歌词和封面调用另计。原生端配合 [P0-05](../Contracts/README.md) 与 [Source.swift](../../../Packages/LXDomain/Sources/Source.swift) 使用。

**两个兼容性裁决**

- [预加载桥](../../../../src/main/modules/userApi/renderer/preload.js) 的 `verifyLyricInfo` 和 P0-05 一致。`tlyric`、`rlyric` 从 5120 起置 `null`，`lxlyric` **从 8192 起**置 `null`，在 5120 仍保留。任务描述中三者统一按 5120 处理会丢失逐字歌词。
- [计划 A01](../../../../doc/macos-native-rewrite-plan.md) 要求拒绝未知动作、未声明平台和无效音质。旧版过滤声明、按动作注册方法，但对直接传入的 IPC 缺少二次验证。下文分别冻结可用能力、越界投递的实际表现和原生入口要求，避免按反例开放能力。

## 对照入口

在仓库根目录用支持直接加载 `.ts`、`node:module.stripTypeScriptTypes` 和 `Promise.withResolvers` 的 Node 运行。无需安装仓库依赖。

```sh
node native-macos/Tests/Compatibility/UserAPI/verify_user_api_protocol.mjs
```

[校验脚本](verify_user_api_protocol.mjs) 直接导入旧版守卫、事件名和歌曲转换函数，内存编译旧版元数据解析、preload、主进程队列、渲染适配和选择器。用替身接收 IPC、HTTP、代理、界面和计时器。仅记录传给 `executeJavaScript` 的文本，测试处理器由校验脚本注册。没有脚本库、真实文件曲目、外网或 GUI 依赖。每个通过项为一组具名场景，可含多次断言。任一失败以非零退出。Node 可能提示旧仓库未声明模块类型及类型擦除 API 仍为实验性。

[黄金样本](golden-samples.json) 用下列规则展开。所有字符串长度均为 JS `String.length`，即 UTF-16 码元数，字节限制另列。对象按字段和值比对，数组顺序有意义。旧 IPC 在 JSON 中省略 `undefined`，显式 `null` 保留。

| 键 | 读法 |
|---|---|
| `script`、`lx`、`vectors` | 合成原文含 CRLF 和末尾换行，配套公开字段、形参名和工具向量。`script` 只作元数据与原文探针 |
| `ipc`、`mainWindow`、`errors` | 脚本宿主通道、主窗口取源相关通道、旧版错误原文 |
| `init`、`alerts` | `init.input` 为首次发送值，`output` 为成功消息的 `data.sources`。`partial` 的输入输出均只列 `sources`。提醒每行在新窗口依次发送三次，首条见 `output` 或 `error`，其后均拒绝 |
| `requests`、`musicInfo` | 逐行将 `key` 作为 `requestKey`，`info = {type, musicInfo: musicInfo[source]}`。`return` 为处理器返回，`data` 为 IPC 的 `result.data`。`r1` 对应 [P0-05 旧 IPC](../Contracts/legacy-source.json) |
| `outsidePartial` | 用部分声明，直接投递样本的三元组与对应歌曲，处理器返回 `urls.base`。`legacy` 区分缺结果和照返，`reject` 是原生分派前的拒绝分类 |
| `lyrics` | `lengths` 为字段、码元数、结果策略。用 `pair` 重复到偶数长度，奇数时末尾加 `x`，替换 `base` 单个字段。`keep` 原样，`null` 只清该字段，`failed` 整体失败。`normalize` 和 `reject` 分别给输入与输出或错误 |
| `urls`、`alertLengths`、`guard` | 长度行将 `urls.base` 右补 `x`，布尔值表示接受。提醒同测等长的 `x` 日志。`blockedHosts` 只拼成 `http://主机/` 做本地判定。`timeouts` 中 `missing` 省略，`NaN`、`Infinity` 还原为数字，`"500"` 保持字符串 |
| `guard.sizes`、`http` | 大小行依次为阶段、输入、是否成功。分块中的数字表示等长字节块，字符串按 UTF-8。HTTP 行给选项、实际参数、响应原文和解析结果 |

## 世界与加载状态

依据 [main.ts](../../../../src/main/modules/userApi/main.ts)、[user-api.html](../../../../src/main/modules/userApi/renderer/user-api.html)、[管理入口](../../../../src/main/modules/userApi/index.ts)、[存储](../../../../src/main/modules/userApi/utils.ts) 和 [渲染端选择](../../../../src/renderer/core/apiSource.ts)。

1. **未载入 → 选中**。主进程以 `selection` 区分选择，更换时关闭旧窗口，解压后和创建窗口时检查是否仍为当前选择。按 ID 读取原文或 `gz_` 后接 Base64 的 zlib deflate 数据，UTF-8 解码。`scriptRevision` 是原文 SHA-256 十六进制摘要。空 ID 直接调用 `loadApi` 报状态 `api id is null`，找不到 ID 抛 `api not found`。上层 `setApi` 会先过滤列表外 ID。
2. **选中 → 等待初始化**。隐藏窗口以 data URL 载入 HTML，在仍有效的 `ready-to-show` 回调发送 `initEnv`。预加载桥记录代理，暴露 `lx` 和内部 `__lx_init_error_handler__.sendError`，安装受信任的 `error`、`unhandledrejection` 监听，随后交给 `webFrame.executeJavaScript` 执行原文。内部错误入口不属于 `lx`。
3. **等待 → 就绪或失败**。每个预加载实例分别持有初始化和提醒两枚一次性标记。首次 `send('inited', info)` **先占用标记**。成功回送能力后安装请求及取消监听。缺参、声明处理异常均发失败 IPC，仍 resolve 本次 `send`。初始化前首个错误也占用标记，错误文本超过 1024 时截前 1024 再加 `...`。标记已占用后 `onError` 静默返回，重复 `inited` 则 reject `Script is inited`。无需先注册处理器即可初始化，缺处理器时首个请求才失败。
4. **就绪 → 多请求并行 → 各自终结**。切源同步取消在途请求，渲染端用活动标记防止已发回但未消费的旧结果生效。[urlCache.ts](../../../../src/renderer/core/music/urlCache.ts) 另为 `startUrlRequest` 等待初始化设 20000 ms 上限，超时为 `source init failed`，只结束本次等待，迟到初始化仍可用于重试。与发出取源 IPC 后的计时器独立。
5. **切换、删除、关闭 → 失效**。旧初始化等待结束，新选择重建状态与方法表，忽略与当前设置 ID 不符的通知。删除先保存剩余列表，失败保留原选择。成功后停用被删实例。窗口清理认证缓存、存储与缓存，最终销毁。A06 需验证 A→B→A、同版本不同原文、失败重试和迟到结果，不能只比较 ID 或版本。

### A02 / A03 的隔离边界

旧窗口 `show: false`、`contextIsolation: true`、`nodeIntegration: false`、`nodeIntegrationInWorker: false`、`sandbox: false`。禁止新窗口，拒绝该窗口的权限申请，对导航、重定向、附加 webview、阻止卸载、开始媒体播放事件调用 `preventDefault`。HTML 的 CSP 为 `default-src 'none'`。旧窗口设置不替代原生 XPC 沙盒。

| 对象 | Electron 脚本世界 | 裸 JSContext 与验收要求 |
|---|---|---|
| `window`、`document` | 存在，DOM 对象可见，CSP 限制资源加载 | 缺失。单独测试存在性探测与实际 DOM 调用，真实依赖单列 |
| `fetch`、`XMLHttpRequest`、`WebSocket` | 存在，直接网络连接在执行时受 CSP 阻断 | 缺失。禁止补出可绕开请求桥的网络通道 |
| `Buffer`、`require`、`process` 等 Node API | 不作为页面 Node 全局提供。预加载世界有 Node 能力 | 不开放。二进制经 `lx.utils.buffer` 处理 |
| `Promise`、`Uint8Array`、`BigInt`、`globalThis` | 可用 | 计划记录为可用 |
| 定时与清理、`TextEncoder/TextDecoder`、`URL`、`atob/btoa`、`AbortController`、`crypto.getRandomValues` | 浏览器接口 | 按实际依赖逐项探测和补齐，验证回调顺序、异常和卸载清理 |
| `AsyncLocalStorage` / `AsyncContext` | 旧桥在预加载侧用 Node `AsyncLocalStorage`，未向脚本公开 | 计划记录裸环境缺失。A03 需证明跨 `await` 归属、并发隔离和共享脚本状态边界 |

表中运行时存在性依据计划 A 组记录。本校验静态检查窗口配置与 CSP，不据此声称实测浏览器或 JavaScriptCore。A02 对崩溃、失联、重连和卸载分别收束相关请求，脚本不得取得曲库、凭据或直接文件访问能力。

## 脚本表面

| 属性或签名 | 契约 |
|---|---|
| `lx.version`、`lx.env` | 固定字符串 `"2.0.0"`、`"desktop"`。脚本自己的版本单列 |
| `lx.currentScriptInfo` | 仅 `name`、`description`、`version`、`author`、`homepage`、`rawScript`。前五项取自载入元数据，旧记录缺省可能是 `undefined`。`rawScript = userApi.script`，含注释、空白、原始换行，不含注入包装，不传存储压缩串 |
| `lx.EVENT_NAMES` | `{request:"request", inited:"inited", updateAlert:"updateAlert"}`，大小写固定 |
| `lx.on(eventName, handler)` | 仅 `request`。直接覆盖单槽，返回已兑现的 `Promise<void>`。没有监听数组、注销方法或注册时函数类型校验。其他名 reject `The event is not supported: <name>` |
| `lx.send(eventName, data)` | `Promise<void>`。仅 `inited` 和 `updateAlert`。`request` 拒绝为 `Unknown event name: request`，枚举外同 `on` 的不支持错误 |
| `lx.request(url, options, callback)` | 返回无参取消函数。网络回调和错误见下文 |
| `lx.utils` | 仅 `crypto`、`buffer`、`zlib` 三组，详见 A04 表 |

新导入脚本须从块注释开始，解析首个块内形如 ` * @name 值` 的行，值 trim，同名后者覆盖。`name/description/version/author/homepage` 上限分别为 24/36/36/56/1024，超出时截到上限再附 `...`。缺省空串，空名回退为 `user_api_` 加本地日期时间。无匹配头抛 `无效的自定义源文件`。这些处理不改 `rawScript`。

### 初始化声明与动作表

`info = {sources: { [source]: {type: "music", actions: string[], qualitys: string[]} }, openDevTools?: boolean}`。拼写为 `qualitys`。`openDevTools === true` 在过滤前发独立 IPC。`status`、`message` 及源的 `name` 不进入能力输出。`info` 假值发 `Missing required parameter init info`。缺 `sources` 或需要调用 `.includes` 却缺该方法时发运行时错误消息。旧桥未作严格数组检查，字符串也有 `includes`。规范输入用数组。

| source | 允许的 actions，按输出顺序 | 允许的 qualitys，按输出顺序 | `info.type` |
|---|---|---|---|
| `kw`、`kg`、`tx`、`wy`、`mg` | `musicUrl` | `128k`、`320k`、`flac`、`flac24bit` | 请求音质字符串 |
| `local` | `musicUrl`、`lyric`、`pic` | `[]` | 取址 `null`，另两者为 `"music"` |

只遍历上述六源，跳过缺省项和非 `music` 项。`xm` 虽在 `supportActions`，不在 `allSources`。动作、音质分别按宿主列表过滤、去重，空交集仍可保留平台，`local` 空音质表不会读取 `qualitys.includes`。`192k/ape/wav` 等曲库值不进入在线脚本能力。

[useInitUserApi.ts](../../../../src/renderer/core/useApp/useInitUserApi.ts) 将能力映射为 `getMusicUrl(song, quality)`、`getLyric(song)`、`getPic(song)`。[api-source.js](../../../../src/renderer/utils/musicSdk/api-source.js) 对 `/^user_api/` 直接返回对应项，未声明时为 `undefined`，未注册的方法不可调用。`Api is not found` 属于另一条内置 API 分支。[实际调用方](../../../../src/renderer/core/music/utils.ts) 对本地取址缓存使用 `128k`，传给脚本的参数却为 `null`。在线自动选档通常匹配歌曲与声明，高档不足回落 `128k`，显式传入的音质可能直接透传。

**越界反例**。初始化成功后直接送 `userApi_request`，即使平台或音质未声明，处理器也会被调用。合法 URL 会连同传入的 `type` 原样返回。未知动作若处理器正常返回，旧 `switch` 无默认分支，发 `{data:{requestKey},status:true}`，主进程 resolve `undefined`，无可消费的结果。原生入口须在调用脚本前检查当前声明、平台、动作和音质，缺平台或动作按 `unsupportedAction`、音质不支持按 `unsupportedQuality` 分类。未知枚举或非法组合可能已在构造 `SourceRequest` 时被拒绝，不为之伪造有效请求。

## 传输、结果与终态

[通道定义](../../../../src/main/modules/userApi/rendererEvent/name.js) 为 `userApi_` 加键名。[主进程队列](../../../../src/main/modules/userApi/rendererEvent/rendererEvent.ts) 中 `{params}` 是 `mainOn` 的本地包装。预加载发出的载荷统一为 `{data,status,message}`，表中缺项为 `undefined`。

| 通道 | 方向 | 载荷 |
|---|---|---|
| `userApi_initEnv` | 主进程 → 桥 | `{...userApi, script, proxy:{host,port}}`，含脚本标识、修订、提醒开关等宿主字段 |
| `userApi_init` | 桥 → 主进程 | 成功 `{data:{sources},status:true}`，失败 `{data:null,status:false,message}`。主进程合并元数据，通知主窗口 `{status,apiInfo,message?}` |
| `userApi_request` | 主进程 → 桥 | `{requestKey,data:{source,action,info:{type,musicInfo}}}` |
| `userApi_response` | 桥 → 主进程 | 成功 `{status:true,data:{requestKey,result:{source,action,data}}}`，失败 `{status:false,data:{requestKey},message}` |
| `userApi_cancelRequest` | 主进程 → 桥 | 直接传 `requestKey` 字符串 |
| `userApi_openDevTools` | 桥 → 主进程 | 空载荷包装，旧版调试请求，不授予脚本宿主权限 |
| `userApi_showUpdateAlert` | 桥 → 主进程 | `{data:{log,updateUrl?}}` |
| `userApi_getProxy`、`userApi_proxyUpdate` | 桥 → 主进程、主进程 → 桥 | 前者有监听但当前 preload 未主动调用，后者载荷 `{host,port}`，影响后续请求 |

[主窗口通道](../../../../src/main/modules/winMain/rendererEvent/userApi.ts) 以 `winMain_` 为前缀。`request_user_api` 接收上述请求并返回解包的 `result`，`request_user_api_cancel` 只传键。`user_api_status`、`user_api_show_update_alert` 负责通知。管理入口另有 `import_user_api(script)`、`remove_user_api(ids)`、`set_user_api(id)`、`get_user_api_list()`、`get_user_api_status()` 和 `user_api_set_allow_update_alert({id,enable})`。这些均未暴露为脚本事件。

### 真正传给处理器的数据

旧渲染端用 `crypto.randomUUID()` 生成请求键。处理器只收到一个 `{source,action,info}` 对象，桥以初始化上下文为 `this` 调用并 `await` 返回值。脚本看不到 `requestKey`。`info.musicInfo` 为 [toOldMusicInfo](../../../../src/common/utils/tools.ts) 的扁平结果。不要把内部 `meta` 信封或 `SourceRequest` 直接交给脚本。

| 目标字段 | 内部来源或规则 |
|---|---|
| `name`、`singer`、`source`、`interval` | 顶层同名值，保留空串与 `null` |
| `songmid`、`albumName`、`img`、`typeUrl` | `meta.songId` 保持原类型，`meta.albumName`，`meta.picUrl ?? ""`，空对象 |
| 在线 `albumId`、`types`、`_types` | `meta.albumId`、`meta.qualitys` 数组、`meta._qualitys` 字典，保留选定音质哈希等嵌套值 |
| `kg` | `meta.hash`、`meta.albumAudioId` 同名。曲目 hash 与音质 hash 分开 |
| `tx` | `strMediaMid`、`albumMid` 同名，`songId` 来自 `meta.id`，与 `songmid` 不同 |
| `mg` | `copyrightId`、`lrcUrl`、`mrcUrl`、`trcUrl` 同名 |
| `local` | `filePath`、`ext` 取自 meta，`albumId:""`、`types:[]`、`_types:{}`。旧转换不会用路径补缺省 `songmid` |

### 返回、拒绝与规范化

| 动作 | 处理器返回 | 成功的 `result.data` |
|---|---|---|
| `musicUrl` | URL 字符串 | `{type:info.type,url:原字符串}` |
| `pic` | URL 字符串 | 原字符串 |
| `lyric` | 对象，主字段 `lyric` 必须为字符串 | 仅保留以下四个字段，缺省可选值补 `null` |

两类 URL 均要求长度 ≤ 2048，且通过下文的 `validateUserApiUrl`。数字、对象、`null`、超长、非法协议或被拦截地址均返回 `Invalid response URL`。结果保留原字符串，发 HTTP 时才用规范化 `href`。不接受脚本自行返回 `{url,expiresAt}`。

**A01 负责定义、LXSource 在构造 SourceResult 前执行的歌词规范化**

| 字段 | 保留条件 | 其他情形 |
|---|---|---|
| `lyric` | 字符串且长度 ≤ 51200，允许空串 | 整条失败 |
| `tlyric` | 字符串且长度 < 5120 | 此项置 `null` |
| `rlyric` | 字符串且长度 < 5120 | 此项置 `null` |
| `lxlyric` | 字符串且长度 < 8192 | 此项置 `null` |

不能截断可选字段或连带丢弃其余合法字段。非对象、缺主歌词、主歌词类型错误或超长通常为 `failed`。`null` 在 JS 中通过 `typeof` 的对象检查，读取 `.lyric` 触发 `TypeError`，桥转发引擎消息。额外字段丢弃。播放层的本地 `hasTimedLyric` 还要求显示歌词有时间标签和正文，桥层成功不保证可展示。P0-05 严格拒绝传入未规范化的超限字段。

### 请求生命周期和域映射

- 渲染端 `requestSource` 返回 `{cancelHttp,canceleFn:cancelHttp,promise}`，保留旧拼写。未载入即请求时主进程拒绝 `user api is not load`。未注册处理器时桥返回 `Request event is not defined`。处理器抛错或 Promise 拒绝时通常转发 `err.message`，主进程拒绝 `Error(message)`。
- 主进程每个请求键计时 **20000 ms**。超时与显式取消均走 `cancelRequest`，拒绝 `Cancel request`，移除队列和计时器，通知桥。同键重发先取消旧项，应使用唯一键。首个响应清队列和定时器，找不到键时忽略。渲染端主动切源还会以 `requestMsg.cancelRequest` 本地拒绝。
- 桥为每键建立 `AbortController`，将 signal 绑定到处理器异步上下文，结束后移除映射。取消仅中止该上下文中尚未完成的请求，抑制迟到的成功与失败 IPC。已取消上下文再发 HTTP 时，以微任务回调取消错误。取消无需等待脚本主动退出。
- [成功](../Contracts/source-result.json) 和 [失败](../Contracts/source-error.json) 均回带完整请求。`requestKey → requestId`，在线音质进入 `target.quality`，本地无音质。发行来自原内部记录，不能由扁平数据重建。连同 `scriptId`、可选 `scriptVersion`、`scriptRevision`、`generation`、`accountScope` 比较，重载更新代次，只接收仍活动请求的首个终态。旧桥不传有效期，渲染端取到 `undefined`，域结果显式 `expiresAt:null`。
- 原生侧区分主动 `cancelled`、`timeout`、`superseded`、`hostUnavailable`、`network`、`ssrfBlocked`、`responseTooLarge`、`scriptException`、`invalidResponse` 和能力拒绝。保留判定阶段的原因，不能仅靠旧消息倒推，例如超时也会给出取消错误。失败或取消无有效期。域层 URL 结构校验不代替网络守卫。

### 更新提醒

`lx.send('updateAlert', {log,updateUrl?})` 可早于初始化。每实例一次，与初始化标记独立，无按时间恢复的额度。验证前即占用，第二次及以后均 reject `The update alert can only be called once.`。假值或非对象 reject `parameter format error.`，缺失、空串或非字符串日志 reject `log is required.`。日志超过 1024 则截到 1024 再附 `...`。

`isValidUpdateAlertUrl` 要求字符串、长度 ≤ 1024 且通过共用 URL 守卫。桥只检查真值，非法真值删除链接仍发送日志并 resolve，空串等假值可能原样透传。主进程仅在当前 `allowShowUpdateAlert` 开启时附加 `name` 和 `description` 转发。新导入默认开，旧记录缺省补关。主窗口有链接时须用户确认，随后延迟 300 ms 打开，无链接仅显示日志。

## A04　`lx.utils`

下表描述旧预加载侧调用语义。二进制比较字节，不能要求脚本世界存在 Node `Buffer` 原型。除 zlib 返回 Promise 外均同步，底层不接受的模式、编码、长度等抛出异常。

| 方法 | 输入、输出及边界 |
|---|---|
| `crypto.aesEncrypt(buffer, mode, key, iv)` | `createCipheriv(mode,key,iv)`，拼接 `update(buffer)` 和 `final()` 的字节。沿用底层默认填充，旧桥不另列模式白名单 |
| `crypto.rsaEncrypt(buffer, key)` | 左侧补零至 128 字节，再调用 `publicEncrypt({key,padding:constants.RSA_NO_PADDING}, bytes)`。超过 128 字节时分配长度为负，调用前失败。样本只对照调用参数和超长错误，无真实密钥 |
| `crypto.randomBytes(size)` | 返回指定字节数的随机数据，只比对长度 |
| `crypto.md5(str)` | `createHash('md5').update(str).digest('hex')`，字符串按 UTF-8，输出小写十六进制 |
| `buffer.from(...args)` | 透传 `Buffer.from` 的重载，如字符串与编码、字节数组、ArrayBuffer 与偏移、长度 |
| `buffer.bufToString(buf, format)` | `Buffer.from(buf, 'binary').toString(format)`，省略输出编码时默认 UTF-8 |
| `zlib.inflate(buf)` | Promise 兑现解压字节，失败以 `Error(err.message)` 拒绝 |
| `zlib.deflate(data)` | Promise 兑现 zlib 包装的压缩字节，失败同上。校验解压后逐字节相同，不固定压缩器版本产生的字节流 |

A01 固定方法集合、签名及合成输入输出。A04 另测真实跨桥二进制类型、更多模式、错误及非确定输出，不能将参数替身视为端到端加密验证。

## A05　HTTP 请求桥与安全矩阵

入口为 `lx.request(url, options, callback) → () => void`。使用 [requestGuard.js](../../../../src/main/modules/userApi/renderer/requestGuard.js) 和 [needleRequest](../../../../src/common/utils/needleRequest.js)。禁止向脚本提供绕过此入口的网络或代理选择能力。

### 地址检查

1. 非字符串、空串或超过 4096 码元，或 `new URL` 解析失败，报 `Invalid request URL`。只允许 `http:` 和 `https:`，否则报 `Unsupported URL protocol`。取 `hostname` 小写并去全部尾点，发生变化时再用 URL 解析主机，覆盖数字短写、多尾点等形式。返回成功时仍使用首次解析得到的 URL。
2. 以下主机统一报 `Local or reserved address is not allowed`。名称为 `localhost`、以 `.localhost` 或 `.local` 结尾。IPv4 为 `0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.168/16` 和首字节 ≥ 224。判断发生在 URL 数字规范化之后。
3. IPv6 展开压缩段，拒绝 `fc00::/7`、`fe80::/10`、`ff00::/8`。前五个 16 位字为零且第六个为 `0` 或 `ffff` 时，按末 32 位应用同一 IPv4 规则，涵盖 `::`、`::1`、兼容与映射形式。
4. 这是旧版字符串和字面地址规则，未解析 DNS，也未覆盖所有保留网段。合成文档地址 `192.0.2.1` 和 `[2001:db8::1]` 在旧守卫可通过。测试仅本地判定，不能推断地址可连或已具备完整的 DNS 防护。A05 在网络替身之前保留校验，主程序也需校验来自宿主的结果。

### 选项、代理及限额

| 字段 | 旧行为 |
|---|---|
| `options`、`method`、`headers` | 选项可缺省或 `null`，方法缺省为 `"get"`，请求头透传。发往 `check.url.href` |
| `body`、`form`、`formData` | 按 `body \|\| form \|\| formData` 的首个真值选择。无真值 body 且有表单时写 `json:false`，其他情形不设置此项。旧桥未为 `formData` 显式设置 multipart |
| `timeout` | 仅有限正数有效，`min(floor(value),60000)` 毫秒。缺省、非数字、零、负数、NaN、无穷均用 60000。`0 < value < 1` 取整为 0。分别传给 `response_timeout` 和 `read_timeout`，不保证从发起到完成的总墙钟时间 |
| 代理与重定向 | 优先应用启用且有 host 的设置，其次命令行 `proxy-server` 按冒号拆 host、port，否则空。无 host 不设 agent，有 host 按目标协议选择 `httpOverHttp` 或 `httpsOverHttp`。`follow_max:0`，禁自动重定向 |
| 响应体 | **5 MiB = 5242880 字节**，恰好等于可通过。先对 `content-length` 或 `Content-Length` 取 Number，缺失或 NaN 不触发头部拒绝。`data` 分块按 `Buffer.byteLength` 累加，最终再检 `resp.raw.length`。任一超限报 `Response body size exceeded limit` |

### 回调与取消

- 已取消或地址不合法时，不进入传输层，以微任务执行 `callback(error,null,null)`，返回空操作函数。`needleRequest` 初始化同步抛错也转为微任务错误。普通网络错误走相同三参数形状。
- 成功为 `callback(err, {statusCode,statusMessage,headers,bytes,raw,body}, body)`，首参沿用底层无错误值。`raw.toString()` 后尝试 `JSON.parse`，合法 JSON 包括标量和 `null`，语法失败按文本返回。旧桥不额外把非 2xx 变为网络异常。回调抛错走初始化错误入口。
- 每个 HTTP 调用独立设置完成标记，移除 abort 监听，网络回调最多一次。头或分块超限先给错误，再 `destroy(error)`，无 destroy 时 `abort()`，忽略由销毁引发的第二次回调。最终 raw 超限只报错。
- 返回的手动取消函数解绑 signal，中止未终止请求并清除引用，可重复调用。它本身不合成错误回调，依赖底层 abort 回调。宿主按取源键取消则先给 `Cancel request`，再中止网络请求。跨 `await` 两个并发取源必须互不影响。

## 验收范围

A01 对照真实旧版函数与合成样本，静态核对 CSP、窗口设置、本地三种调用点和初始化等待，主进程取源超时用可控计时器触发。P0-05 样本核对成功、失败请求身份及空有效期。没有测量真实网络、代理隧道、Electron 世界间复制、JavaScriptCore、XPC、持久化迁移或物理播放。A07 应先重放固定响应，再以另行获准的代表性脚本核验，不能以当前合成样本替代真实脚本兼容率。
