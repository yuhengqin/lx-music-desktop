# B02 受控在线播放

B02 以 P0-03 的 `runtime/20.wav` 验证分块接收、离线 PCM 消费、拖动和恢复。样本为 8 kHz 单声道 PCM16，44 字节首部加 320,000 字节音频，共 160,000 帧。内存替身按 [HTTP 场景](../../Fixtures/http-scenarios.json) 应答，经过真实的请求校验和 URLSession 委托。初轮全量夹具清单比对通过。提供生成文件时，测试另将内存信号与生成文件逐字节比对。

**修复轮次 1 的在线套件共 29 项，28 项通过，1 项跳过。** Swift 6.4.4 严格并发检查和 Release 的 LXAudio 构建通过。未设置 `LX_HTTP_FIXTURE_URL`，修复后的真实 TCP 回环与全量 LXAudioTests 待宿主机复测。修复前宿主机的 58 项均通过，包含 TCP 回环。B01 解码能力另见[本地矩阵](local-format-matrix.md)。

## 传输与状态

- `OnlineStreamPlayer.select` 接收 LXDomain 的 `PlaybackIntent`、主取址请求、可选备用请求、已确认的地址缓存和异步取址函数。调用方提供缓存和授权的备用候选，负责脚本执行的截止时间与取消。播放目标始终取自选曲意图，实际供流来源可从 `source` 查看。每次应答核对原请求，缓存要求完整发行和音质、脚本标识、版本、修订、代次、账号一致。每次发 GET 前复查地址有效期。
- 仅主源取址阶段的超时、网络错误（`SourceErrorCode` 或 `ScriptHTTPError` 的 `timeout`、`network`，含对应包装错误）和 `OnlinePlaybackError.server(500...599)` 可切到不同的显式备用源，最多一次。权限拦截、无效应答、过期、脚本错误和其他未列出的错误均直接终止。解析器直接抛出 `SourceErrorCode.superseded`、返回 `.failure(.superseded)` 或 `.cancelled` 与任务取消同样处理，立即进入 `cancelled`，不记录 `sourceFailed`，不换源、不发媒体 GET。
- `sourceRequests` 按调用脚本取址函数计。脚本内部 HTTP 不重复计入媒体。集成样本使用 `ScriptHTTPClient` 请求 `/source/play`，验证其返回地址的 `?id=play` 进入媒体 GET。脚本客户端只向调用方交付完整响应。媒体使用 `ScriptHTTPRequest.validated()` 调用 `RequestGuard.validateUserApiUrl`，通过独立的 URLSession 委托接收响应头和分块。媒体请求适配入口与在线夹具仅在 `DEBUG` 下编译。Release 直接发送校验后的请求。测试适配器可在校验后将 `source.example.invalid` 和 `media.example.invalid` 改写到指定回环端口。
- 每个 GET 独占临时会话，关闭缓存、凭据存储、Cookie 和自动重定向。代理与请求头按选曲保存快照，续传沿用。Range、If-Range、Accept-Encoding 由播放器设置。仅 200、206 接收正文，使用 `ResponseSizeGuard` 检查声明长度和分块累计大小，同一 WAV 的声明长度和累计拼接范围也限 5 MiB。其他状态只交付响应头并立即取消正文，超限声明不覆盖 HTTP 错误。默认每次 GET 最长 25 秒，按 LXNetwork 规则归一化，上限 60 秒。超时上报 `request(.timeout)`。取消、切歌、拖动使旧代次失效并取消传输和退避。取址、响应头、媒体块、结束和错误在修改状态前核对代次。
- 状态依次经过取址、缓冲、就绪、播放。可在传输未结束时调用 `render(maxFrames:)` 拉取交错小端 PCM16。只消费完整帧，跨包保留半帧，用 B01 的 `PCMStatistics` 逐采样统计。首个非空块触发一次 `started`。默认高水位 4096 帧，消费至 512 帧及以下且仍缺数据时进入 `waiting`，连续空读不重复计数。达到高水位或完整收齐尾块后恢复，`waitingCount` 与 `recoveryCount` 分别累计。数据收齐且消费完才记 `ended`。
- 暂停时停止消费。已发出的媒体 GET 可继续缓冲至完成，缓冲恢复不会解除暂停。在途取址成功可保留地址，暂停期间不启动新取址、备用源或媒体 GET。退避计时可以届满，续传和非取消错误的处理等待 `resume()`，恢复时复查代次和地址有效期。切歌、取消和重新定位会释放旧代次的等待，丢弃旧结果。
- `waitForDownload()` 等待当前代次传输结束或失效。若新 GET 或错误处理因暂停挂起，调用方需先恢复或显式取消播放才能等到本代结束。取消单个等待任务会让它立即返回，其他等待者和下载继续。
- 标准 44 字节首部的 RIFF/WAVE PCM16 是当前受控协议。按字节定位支持从 0 重读或从音频区完整帧边界开始。只接受起点、终点、总长一致的单段 206，响应有强 ETag 或 Last-Modified 时使用 If-Range 并核对。拒绝忽略范围返回的 200、错位或变化的实体标识。只有实际携带 `Range`、已有有效 WAV 格式、偏移大于等于已知长度且 416 的 `Content-Range: bytes */总长` 严格匹配该长度（正整数，最多 5 MiB）时，才上报 `rangeNotSatisfiable(偏移)` 并进入 `seekRejected`，保留地址和格式供再次拖动。其他 416 均以 `invalidRange` 进入 `failed`。
- 提前 EOF 或连接断开时按下一个绝对字节续传，不重新取址。URLSession 在首块交付前报告断连时从 `bytes=0-` 重试，仍要求有效的 206 和一致的实体标识。每次播放加载或定位最多续传两次，退避 50、100 毫秒，耗尽返回 `interrupted`。301、302 上报 `redirect`，403 上报 `forbidden` 交上层决定是否重新取址，404 为 `missing`，410 为 `gone` 并终止，500 为 `server(500)`。这些媒体错误均不自动重试或换源。
- `mediaRequests` 计实际启动的 GET，含错误响应。`rangeRequests` 只计已校验的 206，`resumeRangeRequests` 只计其中断流续传的部分。旧版 P3 将有效非零起点也计为续传，手动拖动时两者口径有别。`bytesReceived` 计接受的媒体字节，含首部。`duplicateBytes` 按同一目标已收区间并集计算，拖回可产生重叠。`select` 返回上一目标的计数，取消时该目标已收字节计入其 `skippedBytes`，新目标重新计数。`firstByteMs` 从首次媒体加载开始至首个非空数据块到达委托，使用单调时钟，不含脚本取址，未收到时为空。

## 事件和计数对照

测试直接读取 [expected-events.json](../../Fixtures/expected-events.json) 并逐项断言。事件按夹具拼写，`ready` 对应领域的媒体就绪。下表取址和媒体两列均为实际断言值。

| 场景 | 有序事件 | 取址 | 媒体 | 最终目标 |
|---|---|---:|---:|---|
| cold | selected → resolved → ready → started → ended | 1 | 1 | kw_6 |
| urlCacheHit | selected → cacheHit → ready → started → paused → resumed | 0 | 1 | kw_6 |
| firstSourceFailed | selected → sourceFailed → resolved → ready → started | 2 | 1 | kw_6，只有备用源供流 |
| expired | selected → resolved → expired → failed | 1 | 1 | kw_6，410 未起播 |
| rapidSwitch | selected:kw_6 → selected:kw_12 → selected:kw_18 → resolved:kw_18 → ready:kw_18 → started:kw_18 | 合计 3，末曲 1 | 合计 1，末曲 1 | kw_18 |

快速切歌的 JSON 只规定顺序。测试按 18、12、6 逆序送达取址结果，额外核对每次的请求数。另测 A 等待中切到 B，检查旧传输已取消，并向分块处理入口重放旧代次数据，B 的计数、事件和 PCM 帧数保持不变。

`5289b3cc` 修复慢流测试在多次 `await` 之间提前收到下一块数据的竞态。原断言后的额外读取曾消费 8,192 字节，计入该块后 320,000 字节 PCM 仍逐字节相同。现在将拉空、等待检查和指定的暂停或切歌操作放在同一次 actor 调用中。内存与 TCP 都分别验证先暂停后恢复、先恢复后暂停，逐项核对完整 PCM、事件顺序、等待和恢复次数。未改播放实现、传输速度或超时。

- 对照 [旧版缓冲恢复测试](../../../../tests/player-buffering-recovery.test.cjs)，覆盖等待合并、原位恢复、暂停、旧回调失效、有界退避和重复字节。慢流按 32,768 字节、40 毫秒间隔发送，主动拉空后等待和恢复各一次。断流在 8192 字节处续传，媒体 GET 两次，重复字节为 0，拼接后 PCM 与原样本完全一致。初轮内存替身的完整流、延迟流首字节单次观测约 1.54、125.50 毫秒。416 后定位到 160044 字节，读出后半段 80,000 帧。100 毫秒超时测试确认底层协议停止且没有挂起请求。
- 对照 [旧版取址测试](../../../../tests/player-music-requests.test.cjs)，覆盖缓存归属与过期、主备请求、目标和供流来源分离、迟到应答及单次起播。未移植旧版界面提示计时、列表自动跳过、缓存持久化、歌词和封面。预载接管与设备绑定留给 B04、B03。
- 内存夹具直接消费 `MediaDownloader.Transfer`，分别验证 `/limit` 的 5 MiB 完整交付、`/oversize` 的超限声明和 `/chunked` 无长度分块累计 5 MiB 加 1 字节时的拒绝行为。另测异常 206 起止位置、总长、ETag 变化、异常 416、截断首部、错误 PCM 格式与帧对齐、RIFF 和数据块长度异常。

## 宿主机复测

从仓库根目录运行。终端一生成样本并启动仅监听本机的服务，保留打印的基址。测试完成后按 Ctrl-C 关闭。

```sh
F="$PWD/native-macos/Tests/Fixtures"
out="$(mktemp -d)"
node "$F/generate_fixtures.mjs" --seed 20261226 --full --out "$out" &&
cmp "$F/manifest.json" "$out/manifest.json" &&
node "$F/http_fixture_server.mjs" "$out"
```

终端二输入终端一打印的完整基址，如 `http://127.0.0.1:实际端口`，末尾不加斜线。要同时复测需样本的 B01 项，将 `LX_AUDIO_FIXTURES_DIR` 设为终端一的 `out` 绝对路径。未设置 `LX_HTTP_FIXTURE_URL` 时仅跳过在线套件的 TCP 项。

```sh
read -r LX_HTTP_FIXTURE_URL
export LX_HTTP_FIXTURE_URL
NATIVE="$PWD/native-macos"
export CLANG_MODULE_CACHE_PATH="$NATIVE/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$NATIVE/.clang-module-cache"
swift test --package-path "$NATIVE" --scratch-path "$NATIVE/.build" \
  --cache-path "$NATIVE/.swiftpm-cache" --config-path "$NATIVE/.swiftpm-config" \
  --security-path "$NATIVE/.swiftpm-security" --disable-sandbox \
  -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXAudioTests
```

只跑在线套件时可将过滤条件改为 `--filter 'LXAudioTests.Online'`。当前 SwiftPM 按测试标识符匹配，中文显示名称 `在线` 不命中。

TCP 测试复用完整 WAV、206/416、延迟、慢流、断流、301/302、403/404/410/500、脚本取址及超时断言。代理仅验证配置快照，未通过真实代理服务器。未验证其他在线容器、超出受控上限的长音轨、macOS 14 或真实脚本宿主联调。**物理出声与 AVPlayer 真机播放待开盖/接耳机复测**。合盖时 B01 曾记录 AVPlayer `-66681` 和设备模式 `-10863`。本页的起播事件、离线 PCM 与媒体时钟均不能证明扬声器出声。
