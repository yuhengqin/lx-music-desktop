# B04 连续播放与预载交接

2026-12-27 在 arm64 Mac、Apple Swift 6.4.4 上以固定响应和内存媒体替身验证。Swift Testing 通过 30/30 项，展开为 92/92 个用例，0 失败、0 警告。Release 静态库构建成功。测试分别记录进入驱动的 `start`、替身执行播放和协调器发布 `started`，不测量真实出声。

## 旧版对照

旧版取自 `src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts`、`src/renderer/core/player/action.ts`，回归依据为 `tests/dual-instance-handoff.test.cjs` 和 `tests/player-music-requests.test.cjs`。本次只读对照，未运行 Electron。

| 旧版行为或用例 | B04 行为与差异 | Swift 测试 |
| --- | --- | --- |
| `updatePreloadWindow` 在恰好剩 10 秒时释放，短曲不预载 | 默认窗口 10 秒，时长必须大于窗口，剩余时间严格在 0 和窗口之间。最后一帧保留已有候选。禁用、无候选和同发行循环均不新建预载 | `window`、`configuration`、`singleLoop` |
| `setProgress` 回拖释放三个阶段的资源，重新定位后走满 3 秒才重试 | 窗内定位保留已有任务，窗外取消。显式定位更换游标，旧进度和旧结束无效。普通进度回退不重设计时基准 | `seekBack`、`window` |
| `consumeReadyPreload`、`detachPreload` 手动下一首接管在途取址、缓冲或就绪媒体 | 同一请求转为正式播放，预载位立即清空。后续旧进度不能取消正式任务。按 B04，真正的队列版本变化仍会阻止尚未起播的交接 | `manual`、`continuous`、`invalidateTransferred`、`bindRace` |
| `playNext(true, { naturalEnd: true })` 就绪时交接，缓冲未完则放弃。旧版“下一首接管在途取址，自然结束”也接受尚未返回的取址 | B04 收紧为仅 `ready`。其余状态释放旧请求，按当前候选新建正式请求。一次结束只消费一次候选 | `natural`、`manualWinsBeforeBinding` |
| 媒体初试与刷新均失败后，重复进度和回拖不再取址 | B04 采用单次准备。离开窗口时先检查有效期。同一候选失败或过期后保留终态，是否先读快照都不自动重试。正式选择可重新准备 | `noRetry`、`expiredBeforeSeek`、`expiryDuringWork` |
| `describeMusic`、`mismatch` 核对发行、音质、来源、账号与有效期 | 使用完整 `ReleaseIdentity`，拒绝摘要。要求整个 `SourceRequest` 相等。固定发行，分别只改请求 ID、账号范围、脚本版本、脚本修订或音源代次，均拒绝缓冲 | `differentRelease`、`wrongResponse`、`invalidate` |
| 插播、移除、清空、来源或设备变化使旧预载失效 | 队列层提供过滤后的下一首。同一播放尝试可同版换候选，旧尝试的同版更新无效。换版、换候选、换源或切换输出释放旧预载。接管后换源，旧回包在新播放前返回也不能绑定或起播 | `invalidate`、`candidateChange`、`staleCandidate`、`invalidateTransferred` |
| 连切和同曲重复选中时，迟到结果不覆盖最新播放，只记录一次起播 | 取址、缓冲和绑定可逆序返回。首播加十次连续交接，替身按请求 ID 顺序播放 11 次，每个播放尝试各收到一次 `started` | `rapidSwitch`、`sameRelease`、`continuous`、`reentry` |
| 等待设备时地址到期、输出漂移、设备不可用，禁止从其他设备播放 | 预载只缓冲，不绑定设备。绑定返回时距到期 1 纳秒通过，墙钟回拨后单调时间耗尽仍拒绝。路由复核结束时恰好到期或越过 1 毫秒均释放资源，替身播放次数为零 | `bindingExpiry`、`expiryAtStart`、`expiredStandby`、`bindRace`、`deviceFailure` |
| 停止和卸载撤销监听及任务，旧回执不产生新事件 | 同步撤回所有权并取消任务和媒体。取址、缓冲、绑定分别验证取消后迟到回包和响应取消自行退出。销毁期间任务弱引用协调器 | `sourceFailure`、`stop`、`cooperativeStop`、`destruction` |

## 状态、所有权与接入

- 每次 `play` 或自然切歌消费并清空下一首。队列层用 `updateQueue(version:next:attemptId:)` 提交候选，传入计算候选时捕获的播放尝试 ID。准备中取自 `PlaybackIntent`，起播后也可取自 `cursor`，无进行中的尝试时传 `nil`。归属不符或版本回退抛出 `superseded`，保留现有候选。单曲循环传当前发行，`next: nil` 表示播完停止。进度和结束回调捕获当时的 `cursor`，定位后改用 `seek` 返回的新游标。
- 预载从 `idle → fetchingURL → buffering → ready`，异常可进入 `failed` 或 `expired`。底层明确取消或换代可分别报告 `cancelled` 和 `superseded`。外部作废清空预载位。每个实例持有独立的 `requestId`、`attemptId`、队列版本和音源代次。预载的 `preloadId` 等于请求 ID，直接播放为 `nil`。
- 正式播放从接管时的阶段继续，经过 `binding → playing`。预载阶段不发布正式播放事件。直接播放顺序为 `selected → resolving → resolved → buffering → mediaReady → started`。接管缓冲或已就绪资源时从 `selected` 跳到 `buffering` 或 `mediaReady`。取消、被替换、结束、停止或失败只记录一次终止事件。定期调用 `drainEvents()` 消费事件，释放历史发行信息。
- `expiresAt` 保留契约中的 Unix 毫秒，`nil` 表示未提供截止时间。取址回包时记录墙钟和单调时间，任一达到有效期即失效。进度、读取快照、接管、异步回执和绑定返回时按需核对，无轮询任务。已起播的媒体不因原地址到期而停播。过期在资源上标为 `expired`，正式播放事件按冻结契约记作 `failed / sourceResolveFailed`。
- `PlaybackHandoffDriver` 按请求隔离媒体，缓冲接收已解析的 `SourceResult`，不得再次取址。设备选择变更时通知 `outputDeviceChanged()`，迟到的异步确认不得改写路由。绑定返回后协调器先复核资源和设备。驱动在 `start(requestId:generation:validateBeforeStart:)` 内复核设备代次、实际路由和媒体，再同步执行 `validateBeforeStart()`，通过后紧接着调用实际播放方法。闭包核对选曲代次、资源归属、音源、队列、输出、取消状态和有效期。检查抛错须原样传出，不得播放或回退至其他设备。B03 的实际设备调用未接入本次测试。
- 选曲、停止和无下一首的自然结束递增选曲代次。协调器先移交或撤销两个槽位，再取消旧请求。同步回调若停止或另选歌曲，外层操作返回后按代次和资源归属放弃后续写入。若实际播放方法已被调用才触发重入，替身会记录这次调用，旧尝试随即释放，协调器不会提交其 `playing`、游标或 `started`。
- `stop()` 同步通知驱动按请求释放。需要等待退出时再调用 `waitForPreparation()`，只覆盖调用前已登记的任务。驱动须响应取消才能保证等待结束。测试闸门支持多个等待者，可自动响应任务取消，也可手动放行迟到回包。

## 复验

从 `native-macos/` 运行，构建与模块缓存保留在工作树已忽略的目录中。

```sh
export CLANG_MODULE_CACHE_PATH="$PWD/.clang-module-cache" SWIFTPM_MODULECACHE_OVERRIDE="$PWD/.clang-module-cache"
swift test --disable-sandbox --filter LXPlaybackTests -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete \
  --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security
swift build --disable-sandbox -c release --product LXPlayback \
  --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security
```

10 项非参数化测试包含原有模块测试，另有 20 项参数化测试展开为 82 个用例。用可控时钟和异步闸门推进，无等待固定时长的断言。未采集性能原始数据。

未验证真实网络长时播放、缓存读写和多来源降档、实际解码与硬件路由、B06 音效链和 C03 应用联调。媒体时钟、数字回环、物理输出、切歌间隙、突变、削波和重叠留待 B07 同设备对照。本次结果不能证明实际出声或物理无缝播放。
