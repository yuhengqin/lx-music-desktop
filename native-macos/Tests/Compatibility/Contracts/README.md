# P0-05 跨模块契约

[Swift 类型](../../../Packages/LXDomain/Sources/)只依赖标准库和 Foundation。五组契约均为可跨并发域传递、可比较、可编码的值。[测量规范](benchmark-spec.md)与 [Schema](benchmark-sample.schema.json)由 Electron、原生测试入口和双端对照共用。此目录的验证数据均为合成样本，不写实测结果。

## 旧版边界

旧版数据有两种用途。同步重发、校验与备份需要完整原文，交给 `LegacyJSON`。播放、分页和取址使用从原文提取的业务身份，不能靠这些精简字段重建旧版记录。

```swift
let envelope = try LegacyJSON(inputData)
let release = try ReleaseIdentity(musicInfo: envelope, quality: .k128)
let transported = try JSONEncoder().encode(envelope)
let restored = try JSONDecoder().decode(LegacyJSON.self, from: transported)
let originalData = restored.bytes
```

- 旧端入口接收 UTF-8 JSON 字节。对象的 `value` 为按原顺序排列的成员，数组按位置保留。下标返回 nil 表示键缺省，存在且值为 `.null` 表示显式 null。节点保留数字原文、键名转义、未知字段和嵌套顺序。根节点深度为 0，每进入一个子值加 1。深度 128 合法，129 拒绝。拒绝重复键、非法标量、孤立代理项与非法 UTF-8。根 `bytes` 包括前后空白与末尾换行。
- Swift 的 `Codable` 传输把整个不可变信封封装为 JSON 字符串，解开后重新解析，旧端直接读写 `bytes`。无需紧凑化。保真范围为未修改的原文，编辑后按旧布局重建属于后续同步适配。Node 端先留存 Buffer，验证原始数字可用支持 `context.source` 的 JSON.parse reviver。普通 parse/stringify 会把 `123.0` 改成 `123`。
- `RawID` 在跨模块 JSON 中为 `{"token":"123.0"}`（数字）或 `{"token":"\"123.0\""}`（文本）。用 `RawID(token:)` 接收完整 JSON 标量，用 `RawID(text:)` 接收已解码的普通字符串。整数、带小数或指数的数字、文本分别为 `integer`、`floating`、`text`。数字直接比较原始拼法，文本比较解码后的 UTF-8，不经过 Double。
- [playlistId.ts](../../../../src/common/utils/playlistId.ts) 的 `storedId` 只把安全整数转换为旧 SQLite TEXT 键。禁止从 `"7.0"` 反推类型。浮点原文和大整数可无损传递，并不自动获得旧库写入资格。[legacyListFormat.ts](../../../../src/main/modules/sync/legacyListFormat.ts) 还区分缺省、null、数字 0 时长及歌曲热缓存键序。

## 业务字段

| 契约 | 输入与约束 |
|---|---|
| `TrackIdentity` | [MusicInfo](../../../../src/common/types/music.d.ts) 的 source 和顶层成员 id。在线源 kw、kg、tx、wy、mg 必须有 id。local 以文件路径识别，可另保留原成员 id，无需数字 ID。未知平台只留在信封中 |
| `ReleaseIdentity` | 保留与成员键独立的 meta.songId、albumId、albumName、kg 的 hash、albumAudioId、所选音质哈希、mg 的 copyrightId、tx 的 strMediaMid、meta.id（txSongId）、albumMid，以及 quality、downloadId。完整投影另带 releaseKey，见下文。旧本地记录仅有路径型 songId 或 filePath 时，另一字段仅在投影中补出 |
| `SourceRequest` | 旧 requestKey 对应 requestId，info.type 的音质在 target.quality。scriptVersion 可缺省，scriptId、内容修订 scriptRevision、加载代次 generation、匿名或不含凭据的 accountScope 和 action 参与请求比对。同版本重新加载也更换代次。在线音源仅接受 musicUrl 和 128k、320k、flac、flac24bit。local 还允许 lyric、pic，不带音质。通用曲库另保留 192k、ape、wav |
| `SourceResult` | 回带完整 request，outcome 为互斥的 musicUrl、lyric、pic、failure 或 cancelled。expiresAt 必填，Unix 毫秒整数或 null。旧 preload 未返回有效期时映射到 null，原文仍保留缺省。错误和取消不得附有效期。应用只消费当前活动请求的首个终态，取消按请求隔离，迟到结果丢弃。不同代次、脚本、账号或发行不可复用 |
| `PlaybackIntent` 与 `PlaybackEvent` | intent 包含 attemptId、target、queueVersion、outputDevice 和可选 preloadId。事件回带整个 intent、phase 与单调纳秒数。选曲、取址开始和完成、缓冲、媒体就绪、实际起播分别用 selected、resolving、resolved、buffering、mediaReady、started。暂停、恢复、停止、结束、失败、取消及被取代分别用 paused、resumed、stopped、ended、failed、cancelled、superseded。预载就绪和暂停恢复不重复记起播。仅 failed 必须带 failure.reason 和非空 failure.message，其余阶段省略 failure。旧 playedAt 为墙钟，不能充当单调时钟 |
| `PlaylistPage` | 对应 [Playlist](../../../../src/common/types/playlist.d.ts) 的 listId、revision → version、total → totalCount、offset、rows 和 next → cursor。摘要行保留名字、歌手、时长与发行，坐标按 (order, rowid) 排序。游标的 offset 指向下一行，坐标来自前一行。旧库缺排序或超出 JS 安全整数时可略游标按 offset 读。独立校验必须传当前快照的 totalCount 和前一行坐标。跨单、偏移或坐标不同、offset 不在 1..<totalCount 内均为 invalidCursor，内容版本过期为 staleVersion |
| `PlaybackAnchor` | 按 listId、成员 id、orderRevision 和坐标定位，独立于页版本。按全单查找，排序版本过期为 staleVersion，未找到为 anchorMissing，跨单或移位为 needsRelocation。order 或 rowid 的绝对值超过 9007199254740991 时先返回 needsRelocation，禁止将该坐标传给 JS 或推算删除分界。删除分界仅在排序版本一致且坐标安全时可用 |
| `BenchmarkSample` | 见 [双端规范](benchmark-spec.md)。样本一条只表达一个指标或其失败原因 |

### 发行与音源边界

- 在线成员 id 和 meta.songId 仍要求非空。kw、tx 的空字符串 albumId 投影为 nil，albumName 的空串保持不变。可选 albumAudioId 和 tx 的 meta.id 同样允许空串。原文和完整发行键都保留元数据中的缺省、null 和空串差异。
- 从完整 MusicInfo 构建的 releaseKey 包含 [musicRelease()](../../../../src/renderer/core/music/urlCache.ts) 使用的有序数组 `[id, source, name, singer, interval, meta]`。前五项缺省时按数组语义写 null。仅去掉 meta 直属的 picUrl 和 toggleMusicInfo。保留嵌套字段、未知键、顺序和数字拼法，统一空白与字符串转义。数字比 JS Number 区分更细，不能直接当旧 SQLite 缓存摘要使用。
- JS 按数值升序枚举数组索引属性名，因此 `{"2":"y","1":"x"}` 与 `{"1":"x","2":"y"}` 在旧端生成相同的发行键。Swift 保留原文顺序，会额外区分这两种写法，可能降低缓存命中率，但不会因此错误合并发行。
- 分页摘要可省略 releaseKey。SourceRequest 和 PlaybackIntent 在构造与解码时都校验六项发行键、成员 id、来源和 meta 直属动态字段。本地成员没有 id 时第一项为 null，仍须提供完整键，路径取自 filePath 或路径型 songId。E04 复用缓存或接管预载前须读取完整记录，比较完整 ReleaseIdentity 及请求上下文。
- [toOldMusicInfo](../../../../src/common/utils/tools.ts) 将内部 meta.songId、qualitys、_qualitys 和酷狗 hash 分别映射到 info.musicInfo 下的 songmid、types、_types 和 hash。JSON 示例省略值为 undefined 的属性。SourceRequest.target 来自内部记录和选定音质，扁平 IPC 不含完整发行信息。
- A01 先按 [verifyLyricInfo](../../../../src/main/modules/userApi/renderer/preload.js) 规范化。长度按 UTF-16 单元计。主歌词必须是字符串且最多 51200。tlyric、rlyric 达到 5120 或 lxlyric 达到 8192 时仅将对应字段置 null，非字符串也置 null。例如翻译恰为 5120 时保留主歌词、罗马音和逐字歌词。SourceResult 严格拒绝未经处理的超限字段。
- B03、E01 共同使用 PlaybackFailureReason 的 deviceUnavailable、deviceBindFailed、sourceResolveFailed、decodeFailed、networkFailed、cancelled、unknown。按原因分支，诊断消息须脱敏。底层操作取消导致失败可用 failed 加 cancelled，主动取消整个播放尝试使用独立阶段 cancelled。

音源结构校验覆盖动作、类型、基本 URL 形式和长度。请求分派、超时、取消执行、SSRF 防护和响应体限制由后续宿主与网络层负责。对照 [preload.js](../../../../src/main/modules/userApi/renderer/preload.js)、[requestGuard.js](../../../../src/main/modules/userApi/renderer/requestGuard.js) 和 [rendererEvent.ts](../../../../src/main/modules/userApi/rendererEvent/rendererEvent.ts)，旧取源超时 20 秒，单 HTTP 请求上限 60 秒，响应体上限 5 MiB。契约以 timeout、ssrfBlocked、responseTooLarge、scriptException、invalidResponse 等错误码保留原因，主动取消独立编码。

## 黄金样本与验证

| 文件 | 校验方式 |
|---|---|
| `legacy-music.json` | [b0Track](../../../../tests/library-perf-fixture.cjs) 长文本序号 1、2、3、4、5、11、0，再附序号 1 的另一发行 |
| `legacy-empty-album.json` | 按酷我和 QQ 音乐搜索结果构造，使用 toNewMusicInfo 转成内部记录 |
| `legacy-sync.json` | 合成旧版 ListData，故意混合四种词法身份、转义、空值、缺省及非默认键序。仅测传输，不作落库输入 |
| `legacy-source.json`、`legacy-playback.json` | 旧 IPC 取址请求和响应、PlaybackStart。新结构见 `source-result.json`、`source-error.json`、`playback-event.json`、`playback-failed.json` |
| `legacy-page.json`、`legacy-anchor.json` | 旧 page 与锚点。对应 `playlist-page.json`、`playback-anchor.json` |
| `benchmark-sample.json`、`benchmark-unmeasured.json` | 分别验证成功读数与未测原因。配对和负例校验见 [基准校验入口](benchmark-spec.md#校验入口) |

在仓库根执行 [SwiftPM 测试命令](../../../README.md#构建和测试)，附加 `--filter LXDomainTests` 可只测本模块。旧版样本按字节比较。新结构按 JSON 字段和值比较，并单独检查 Swift 往返相等、Schema 的必填字段、枚举和单位映射。

在仓库根用支持直接导入 TypeScript 的 Node 运行 `node native-macos/Tests/Compatibility/Contracts/validate_source_ipc.mjs`。脚本直接调用旧版转换函数，并按 [runtime-perf.cjs](../../../../tests/runtime-perf.cjs) 的 `Number(info.musicInfo.songmid)` 核对目标。Swift 用例验证字段、往返与失效判定，未运行 IPC 宿主、取消调度或数据库翻页。
