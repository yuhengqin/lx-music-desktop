# E01 播放状态机

[PlaybackStateMachine](../../../Packages/LXPlayback/Sources/PlaybackStateMachine.swift) 在主执行域维护一个当前播放意图。E01 新增独立入口，保留 `PlayerSession` 和 `PreloadHandoffCoordinator` 的既有行为。对照旧版 [选曲与播放](../../../../src/renderer/core/player/action.ts)、[列表请求](../../../../src/renderer/core/player/listPlayback.ts) 和[播放队列约定](../../../../doc/play-queue.md)。

## 状态与事件

初始快照为 `stopped`，没有意图和事件。每次点播先用冻结的 `PlaybackIntent` 校验完整发行键、设备和队列版本。校验失败会抛错，保留原播放。即使重复选择相同发行，成功点播也会生成新的 `attemptId`。

| 场景 | 事件顺序或结果 |
| --- | --- |
| 在线点播 | `selected -> resolving -> resolved -> buffering -> mediaReady -> started` |
| 本地点播 | `selected -> buffering -> mediaReady -> started` |
| 首次准备时暂停 | 立即发出 `paused`。允许记录后续准备事件，快照保持 `paused`。显式恢复后，首次实际起播记 `started` |
| 已起播后暂停与继续 | `paused -> resumed`，驱动确认成功才记录恢复 |
| 原连接恢复 | `buffering -> resumed`，无需重新取址或定位 |
| 已起播后刷新 | `buffering -> resolving -> resolved -> buffering -> mediaReady -> resumed`，重新起播前恢复进度 |
| 用户停止、自然曲尾 | 分别为 `stopped`、`ended`。停止同时清除元数据、歌词和进度 |
| 取消、被新点播取代、最终失败 | 分别为 `cancelled`、`superseded`、`failed`，每个意图只结束一次 |

所有事件均通过 [LXDomain.PlaybackEvent](../../../Packages/LXDomain/Sources/Playback.swift) 构造，只有 `failed` 附带原因和非空说明。单调纳秒值取本次时钟读数与上次事件时间的较大值。`onEvent` 按登记顺序同步通知，`snapshot` 始终表示最新状态。回调重入切歌时，应按事件携带的意图区分旧曲和新曲。用 `events` 查看历史，长会话可定期调用 `drainEvents()` 释放已消费的记录。消费历史不会重置时间基准。

## 竞态与媒体控制

- 切换 A 到 B 时，先将 B 登记为当前意图，将 A 的 `superseded` 和 B 的 `selected` 按序写入历史，再通知上层。在 A 的终态回调内暂停可阻止 B 抢播。停止或改播 C 时，B 也会收到对应的终态事件。
- 每个意图独占自己的任务句柄。取消前先摘下旧句柄、变更状态并推进任务代次。取消处理器、驱动或事件监听器都可能同步重入，返回后只有仍属当前意图和代次的操作才能继续提交，旧任务的清理不会移除新任务。
- 首次准备时暂停允许继续加载。暂停期间收到取消或替换，分别进入 `cancelled` 或 `superseded`。设备、本地文件等永久错误进入 `failed` 并保留原因，以上情况都不建议跳歌。只有可重试的瞬时故障才保留待重新加载的意图。暂停会立即撤销退避、在途刷新及起播许可。
- 驱动在起播和每次定位时收到新的 [PlaybackCursor](../../../Packages/LXPlayback/Sources/PlaybackHandoff.swift)。进度、曲尾、断流、恢复和播放错误通知必须传回注册时捕获的游标。状态机同时比对 `attemptId` 和游标版本，即使同曲回拖，定位前排队的曲尾通知也不能结束当前播放。
- 实际起播至驱动返回之间，进度、缓冲、恢复、曲尾和故障先按游标登记，在 `started` 或 `resumed` 后按到达顺序处理。定位时分别记录原游标和候选游标的通知，失败及提交前取消只认原游标，成功及提交后取消只认新游标。连续进度合并，曲尾与故障中先到的终态生效一次。
- 回放通知时，每次都复核当前意图。监听器同步转发的媒体通知排到既有通知之后。暂停、停止和切歌优先。同一游标在定位期间先恢复、再断流时，旧计时器只属于上一次缓冲。定位已提交且仍在缓冲，则从新位置重新等待有效进度。
- 定位要求媒体已就绪或已起播、时长已知，目标必须为 `[0, durationSeconds)` 内的有限值。零时长表示尚无可用时长。暂停定位期间调用 `resume()` 仅登记恢复请求。定位结束时复核当前意图和暂停状态。成功后从驱动确认的新位置起播，失败或提交前取消时从原位置起播，定位错误仍向调用方抛出。若驱动已经提交后才收到取消，先同步新位置。再次暂停、停止或切歌会撤销待执行的恢复。
- `expiresAt` 使用 Unix 毫秒，`nil` 表示未声明。缓冲、设备绑定和起播确认均校验墙钟与取址后的单调耗时。任一达到有效期就拒绝起播，墙钟回拨不会延长有效期。已经起播的连接可继续播放。

## 断流、重试与跳歌

[PlaybackRetryPolicy](../../../Packages/LXPlayback/Sources/PlaybackRetryPolicy.swift) 默认每轮连续故障最多刷新两次，退避时间为 `baseDelay` 的一倍、两倍，即 250、500 毫秒。测试可注入 `sleep` 控制等待。首次取址与准备的超时由对应实现抛出。

- 断流时记录独立的位置基准，重复等待通知不延后 10 秒期限。进度从 60 秒回落到 40 秒再走到 50 秒仍算等待。超过 60 秒或收到当前游标的可信恢复通知才撤销计时。
- `retryCount` 统计连续故障的自动刷新次数，每次发起刷新时递增。刷新、起播或收到恢复通知都不重置预算，只有实际播放进度超过恢复位置才归零。此后独立故障重新获得两次机会，与[旧版断流回归](../../../../tests/player-buffering-recovery.test.cjs#L415-L431)一致。
- 显式定位成功时，用驱动确认的实际位置更新仍在使用的断流和重试基准。定位本身不算播放推进。

| 输入 | 处理 |
| --- | --- |
| 在线断流、网络超时、瞬时连接错误、服务端 500 或 502 至 504、明确过期 | 在剩余预算内重新取址。适配器也可用 `PlaybackEngineError` 标记瞬时的 `networkFailed` 或 `sourceResolveFailed` |
| 设备不可用、绑定失败、本地文件缺失或损坏、解码错误、永久错误、未知错误 | 零重试，直接失败 |
| 取消、被替换、用户停止 | 立即结束，不推荐跳歌 |

刷新前撤销旧媒体，保留最近确认的位置。新时长更短时，恢复位置限制在曲尾之前。定位成功且任务归属仍有效后，才一起提交新时长与恢复位置。等待中或定位失败时仍保留原来的时长和位置。每次点播只记一次 `started`，避免把断流恢复计入新的播放记录。

进入 `failed` 时，`lastFailure` 保存本次失败。只有用户未暂停时，`isAutoSkipRecommended` 才按 `policy.autoSkipOnError` 给出建议，对应旧版 `player.autoSkipOnError`，默认开启。暂停、停止或重新点播撤销尚未消费的建议。状态机不读写队列，不选择下一首。

## 本地文件与后续接入

- [DefaultLocalTrackLoader](../../../Packages/LXPlayback/Sources/LocalTrackLoader.swift) 校验路径及可读性，直接调用 `LocalAudio(url).metadata()`。缺失或不可读映射到 `sourceResolveFailed`，空文件、截断、容器或编解码错误映射到 `decodeFailed`。本地目标不经过在线取址。标题、歌手、专辑、时长、`interval`、封面及歌词在确认意图后一起挂载，`currentLyrics` 直接取自当前元数据。
- 沿用 LXAudio 的同名 JPG、PNG 和内嵌封面优先级，保留 LRC 编码检测、KRC、内嵌歌词和 `[awlrc:...]` 的原文、翻译、罗马音与逐字轨道。FLAC 与 Ogg FLAC 时长直接取自 LXAudio。
- 读取同名 LRC 或 KRC 报文件错误时，先重新确认音频本体可读并核对错误路径。如果只有歌词附件读取失败，按 Ogg FLAC 时序或 `AVAudioFile` 重新确认时长，使用文件名作为标题继续播放。此降级路径不提供歌手、专辑、封面或歌词，不因附件失败建议跳歌。
- **E02** 将完整发行、输出设备和队列版本传给 `play(target:outputDevice:queueVersion:)`。从 `ended` 或 `failed` 事件取得原意图，实际推进前复核选择、队列版本和跳歌建议。队列顺序及是否允许切歌由 E02 决定。
- **E04** 实现 [PlaybackURLResolving](../../../Packages/LXPlayback/Sources/PlaybackEngineDriver.swift)，按完整发行、脚本代次和账号隔离地址。`refresh: true` 要求绕过旧地址。响应取消并返回 HTTP(S) 地址和可空有效期，缓存、音质降档和换源由 E04 处理。
- **媒体驱动** 在 `prepare` 中只准备资源，可返回时长。仅 `start(intent:cursor:validateBeforeStart:)` 允许出声。驱动完成异步绑定并复核媒体及实际路由后，紧贴出声操作同步调用 `validateBeforeStart()`，中间不能再挂起。校验失败须原样抛错并禁止起播。`seek(intent:to:cursor:)` 更新后续通知的游标，`stop` 同步撤销旧实例的通知。异步操作通过对应调用返回错误，播放中错误通过 `handleFailure` 上报。

## 复验

在 `native-macos` 目录执行以下命令。

```sh
swift test --scratch-path .build --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXPlaybackTests
```

| 测试 | 覆盖内容 |
| --- | --- |
| `PlaybackStateMachineTests` | 13 阶段及编解码、定位游标与在途曲尾、暂停定位成功、失败或取消后的恢复，重复暂停、停止和切歌撤销恢复、连切、同步取消与终态重入、停止后原始起播错误迟到 |
| `PlaybackRecoveryTests` | 断流基准、连续故障预算、恢复位置与时长、退避取消、绑定期间到期与回拨、暂停错误分类、跳歌开关 |
| `LocalTrackLoaderTests` | 临时目录中的静音 WAV、FLAC、Ogg FLAC，同名封面路径、LRC、复合歌词、KRC、不可读的歌词附件、音频缺失与损坏、迟到元数据 |

在线取址和媒体控制使用可控替身。本地测试调用真实元数据读取入口，封面仅检查路径。以上测试不验证硬件出声、线上音源或完整应用联调。

### 验证记录

`9256489d` 和 `88c74582` 补充 [PlaybackCallbackTests](../../../Packages/LXPlayback/Tests/PlaybackCallbackTests.swift)。严格并发定向测试和 `--no-parallel` 各 94 项通过，1 项真机交接跳过。Release 静态库使用独立驱动回放 11 种同步时序、50 次排队通知和 40 次监听器重入。旧游标超时未触发新位置重试，定位至 30 秒后新故障停在 30 秒，已有曲尾也不会被迟到的故障改写。驱动替身不能证明实际设备已出声。

`a03de1c5` 的历史复验中，`LXPlaybackTests` 共 84 项，83 通过、1 跳过。新增三项测试共九组输入，覆盖原游标曲尾、缓冲期间的断流计时、新游标曲尾和提交前后取消。

此前宿主机严格并发复验中，`LXPlaybackTests` 共 81 项，80 通过、1 跳过。跳过项为 AVPlayer 与本地分块 PCM 真机交接。`resumeAfterFailedSeek` 的五组输入分别核对继续播放、取消定位、再次暂停、停止和切歌。恢复时原位置保持为 4 秒，旧游标的进度无效，新游标可推进至 5 秒。

### 首次交付时的环境记录

宿主机最初已跑通 66 项。新增 11 项后，测试声明增至 77 项。使用 Apple Swift 6.4.4 对当时的 LXPlayback 源码和全部测试独立执行 Swift 6 严格并发编译检查（含 SIL 生成），`-warnings-as-errors -strict-concurrency=complete` 零警告通过。

当时按上方命令执行自检，进程级模块缓存位于 `.build/ModuleCache`。SwiftPM 在加载清单时因嵌套沙盒报错 `sandbox-exec: sandbox_apply: Operation not permitted`，退出码为 1。未关闭或绕过沙盒，测试进程未启动。该次运行没有产生测试通过证据。
