# D02 曲库读写和分页

## 使用范围

`LibraryDatabaseStore(at:pathGuard:)` 接收父目录已存在的隔离文件路径。每个文件共用一个 actor，调用方通过 `await` 读写并在使用结束后调用 `close()`。测试仅使用 `FileManager.default.temporaryDirectory` 下的独立样本。已通过 SQLite 适配器与 C02 分页协议、F03 固定响应联调。未接入正式数据、应用启动或真实平台。

```swift
let store = try LibraryDatabaseStore(at: isolatedURL)
let first = try await store.loadPage(listId: "love", limit: 100)
if let cursor = first.cursor {
    let next = try await store.loadPage(
        listId: "love", expectedVersion: first.version,
        offset: cursor.offset, limit: 100, cursor: cursor
    )
    // 使用 next.rows 更新下一页。
}
try await store.close()
```

## 数据库与版本

- 沿用 D01 的 `LegacyPathGuard`。正式目录及其子树始终禁用。可写入口将系统的 /tmp、/var 映射到 /private，逐级拒绝其他软链接。主库和日志必须是单链接普通文件，回滚日志或无主库的残留侧车会阻止打开。额外样本的只读放行不授予写权限。
- 新库独占创建，直接执行 `SQLiteV7Schema.definitions` 的 12 张表、7 个索引及唯一的文本版本记录。初始化失败时核对设备号和文件号，清理本次新建的主库及日志。已有文件先只读检查 v7、核心 DDL 和 `integrity_check`。错误、缺表或已有空文件均拒绝，绝不原地升级。可写连接使用 WAL、5000 毫秒忙等待和 NORMAL 同步。
- 关闭连接后系统仍可保留空的 `-wal` 和 `-shm`。D01 离线读取会拒绝任何带 `-wal` 或 `-journal` 的主文件。需要离线核对时，先用 `SQLiteSnapshotService.snapshot(from:to:requireV7:)` 生成独立快照，再用 `LibrarySnapshotReader` 读取快照。禁止直接丢弃日志。
- 读操作使用同一连接上的读事务。写操作从 `BEGIN IMMEDIATE` 到提交之间没有挂起点。语句失败和提交失败都会回滚。在受控写入口返回实际变更分类且提交成功后，才发布会话 UUID 加单调序号。未命中、原位移动、重复添加和无异常的去重均保留原版本。外部连接提交后，下一次事务根据 `data_version` 保守地使已有版本与缓存全部失效。
- 改名与目录调序只改目录和曲库版本。临时歌单只改自身版本。来源快照、成员和字段变化会使该单旧页失效。受控删除、非空歌单首尾增补和元数据编辑保留原排序版本。歌单新建、删除、整单归中及实际移动会使旧锚点过期。
- 目录拖动时用 `reorderPlaylists(orderedIds:movedIds:)` 传入主动移动的歌单，只有这些歌单更新 `locationUpdateTime`。只提供最终顺序时，用序列差异推断最少移动项。相邻交换等情况无法仅凭结果还原用户的实际选区。
- 必须命中一行的操作与整单清理都核对影响行数。条件更新影响零行时复核实际数据，区分等值写入和触发器静默跳过。写入不完整时抛出 `unexpectedRowCount` 并回滚。

## 排序、分页与定位

`SparseOrderPlanner` 从 1024 起按 1024 递增，边界为正负 2 的 50 次方。区间等分用 `multipliedFullWidth` 与 `dividingFullWidth`。批量移动按选中 ID 首次出现的顺序，在移除选区后计算目标位置，负值从尾部起算。按 0、64、256、1024 扩窗，只更新位置发生变化的行。无可用区间时仅重建排序关联。旧单缺行优先，重复关联取最早坐标，孤立行忽略。只读查询不修复，显式去重和需要可用排序的编辑才在事务内重建。修复同时置顶时按去重后的新增数量预留位置，整单仍从 1024 开始。

页长为 1 至 500，偏移允许等于总数。首次读取既有歌单时检查成员与排序覆盖索引，之后复用已验证的行数和最近 64 个页边界。游标通过 `PlaylistCursor.status` 校验同一快照下的歌单、版本、偏移和前行坐标。连续翻页由 `idx_playlist_order_range` 驱动，按 `(order, rowid) > (?, ?)` 续读。随机跳页只在排序索引上查分界。定位先按成员键找坐标，再在索引上数前驱，返回从零开始的 `rowIndex`。旧单排序不可靠时，使用兼容查询按偏移读取，省略游标与播放锚点。验证锚点同时返回当前可定位的行。

提交前按整数主键范围检查该单的排序行号。`rowid` 超过正负 9,007,199,254,740,991 时，即使此前顺序已验证，也改为按偏移读取，不发出游标与播放锚点。

与 [D01](D01-backup-and-read.md) 和[冻结契约](../Contracts/README.md)一致，歌单和成员参数为 SQLite 的 TEXT 键，按 UTF-8 字节区分。文本键 `7`、`7.0` 各自保留，不从后缀猜测原始类型。`meta.songId`、专辑及平台发行标识使用 `LegacyJSON` 与 `RawID` 保留数字原文。写入和分页共用 `LibraryReleaseFields` 校验，只有读页时构造摘要，省略完整播放用的 `releaseKey`。读取损坏元数据会报告目标行错误，不影响其他页或按 ID 定位。

## 来源歌单

`SourceListRepository` 是供 F03 使用的公开 actor 协议。原始快照以 `LegacyJSON` 读写。合并和本地编辑使用旧版的 `remoteIds`、`appliedIds`、`localAddedIds`、`localRemovedIds` 与 `preserveLocalOrder`。来源、歌曲、排序和编辑意图在同一事务内核对或写入。

- 仅在解释来源编号 `my_list.sourceListId` 时沿用旧端规则。形如 `-?[0-9]+\.0` 的完整字符串，没有同一歌单、平台及原文编号的同步记录时去掉末尾 `.0`，保留符号和前导零。目录、查重、写锁内建单复核和同步快照关联共用该编号，读取不改写旧库。新建时明确传入这类文本编号会在同一事务写入 v7 的 `hasRemoteSnapshot: false` 状态，使两端冷读后仍能区分 `42.0` 与 `42`。D01 原始快照保持逐字读取。
- 更新、保存快照和取消收藏都必须传入调用方在操作前读取的 `expectedVersion`。`applySourceListSync`、`updateSourceList`、`saveSourceListSync` 和 `uncollectSourceList` 在取得写锁后核对来源和版本。即使重建歌单沿用原编号、名称和成员，旧版本也会触发 `staleVersion`。
- `createIncompleteSourcePlaylist` 与 `applySourceListSync` 在写事务内准备返回数据。事务开始前、取得写锁后、提交前检查取消。提交成功后直接返回已提交的状态与发布后的版本，避免再次读库时把已提交的操作报成取消。首次收藏的建单与写曲分两次提交，两次提交间取消仍可从未完成标记继续。
- `saveSourceListSync`、来源更新与本地编辑共用快照保存入口。在写事务内读取实际保存的原文，原文字节相同则复用已验证状态。若触发器改写了原文，重新解码并核对来源、远端及应用顺序、手动增删集合、保序标志、远端快照标志、重置标识和完成状态。`applySourceListSync` 还会核对目录、实际曲目数和完整有序成员键。触发器调整名称或更新时间后，返回记录使用调整后的值，改名时同步推进目录版本。
- `.merge` 可传 `baseIds`，省略时使用已保存的远端基线。首次传入基线只补推未记录的差异，已明确删除后又加回的歌曲仍受保护。没有基线的旧单首次合并保留本地顺序与本地独有成员。
- `location` 由调用方传入实际的 `list.addMusicLocationType`，省略时沿用旧版默认值 `.top`。保留本地顺序时，远端新增歌曲按设置置顶或追加。跟随远端顺序时，本地独有歌曲按设置放在远端歌曲之前或之后。两种方向都保留共有歌曲的本地元数据。
- `.overwrite` 以去重后的远端为准，更新基线并重置手动意图。调用方应只提交已获取完整的远端结果。
- 取消收藏时事务内复核来源、来源歌单标识和名称。`.keep` 只解除关联并删除快照。`.remove` 额外逐一比较完整有序成员键，版本一致但来源、名称或所确认的成员不符时抛出 `sourceListConflict`。

## 五万首测量

2026-12-29 在 arm64 macOS 27.0、Swift 6.4.4 上，用 `swiftc -O` 单独编译 LXDomain、LXLibrary 和计时入口，调用 `LibraryPerformanceTests.swift` 的 `libraryLargePlaylist()`。使用同一临时 SQLite 文件与 50,000 条合成歌曲，样本准备时间不计入写入。三个 TEMP 计数器分别覆盖歌曲、排序和来源表的 INSERT、UPDATE、DELETE。先断言两张业务表各写入 50,000 次，再清零、反向选择置顶入口重复添加全部成员，核对曲库、歌单和排序版本。以下为定向修复后的单次原始输出。

```text
D02 五万首（毫秒） 初次写入=225.602 重复添加=51.834 首屏100=8.910 游标续页100=8.565 定位43210=1.170 重开校验=61.697 冷读首屏100=15.527
D02 重复添加 歌曲写入=0 排序写入=0 来源写入=0 版本保持=true
```

重开校验包括重新建立连接、版本、DDL 和物理完整性检查。冷读首屏另计首次排序核对与摘要读取。重开前后核对首屏、续页、坐标和定位下标。没有清空系统文件缓存。数据是单次曲库层测量，不能推算点击至首帧、界面滚动耗时或多轮分位数。

## 自检与限制

在 `native-macos` 下执行以下自检。

```sh
swift test --scratch-path .build --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter LXLibraryTests
```

首次交付时的自检在包清单阶段退出，退出码为 1。首次执行时默认 Clang 模块缓存目录不可写。仅在当前进程将 `CLANG_MODULE_CACHE_PATH` 和 `SWIFTPM_MODULECACHE_OVERRIDE` 指向测试临时目录后，SwiftPM 报出 `sandbox-exec: sandbox_apply: Operation not permitted`。按约束停止，未关闭或绕过沙盒。需要允许 SwiftPM 正常创建子沙盒的环境才能完成自检。

定向修复后，已用 `swiftc` 按 Swift 6、完整严格并发和警告视为错误编译 LXDomain 与 LXLibrary，对 D01 的 27 项和 D02 的 31 项测试做类型检查，均通过。五万首断言先解包坐标，再以两个 `Int64` 比较，避免测试宏将可选值与乘法表达式转为 `AnyHashable` 比较。

独立的临时库检查覆盖建库失败清理、来源基线与置顶及追加、非法快照和发行字段、目录删除被忽略、超界行号、旧单修复与置顶、D01 快照读取。批量移动、删除、更新和去重分别在中途触发 `RAISE(ABORT)` 和 `RAISE(IGNORE)`，8 组均保留版本与原页面，重开后数据一致。后续宿主机已复跑完整 SwiftPM 套件。

## 旧端来源编号与五万首逐页对照

`5e1fccc1` 修正数值来源编号。`legacyNumericSourceLookup` 核对锁内查重、负数和前导零，`legacyNumericSourceEdit` 覆盖有无规范编号快照两种旧单。`legacyNumericSourceID` 经实际协调器执行收藏、合并和冷重开。`legacyNumericSourceExplicitText` 验证新建文本单不串到整数编号。

用 `44a2e28a` Release 库独立回放。旧端 `tables.ts` 的 v7 样本含 WAL 中已提交和未提交的事务。两种 D01 备份都只读出三张已提交的歌单，原始主库、WAL、SHM 的 SHA-256 均未改变。两份副本都能用 `42` 命中旧单，合并后重新收藏没有增加歌单。在副本中另建显式文本单 `42.0` 后，原生目录和旧端 `queryAllUserList` 读出的来源编号均为 `42`、`43.0`、`group.0`、`42.0`，三份已有同步状态都通过旧端 `isSourceListSyncState` 校验。

旧端 `musicOverwrite` 将 P0-03 五万首写入文件库，`SQLitePlaylistAdapter` 每次读取 100 行。500 页的成员 ID 与旧端次序逐一相同，定位 `mg_43210` 返回从零计的 43,210，冷重开末页一致。这里验证适配器，`PlaylistViewModel` 和 `PlaylistProbe` 仍使用夹具，SQLite 界面接入留待 G02。

## 来源写入与分页复验

`266453b7` 和 `5625e7ee` 补齐来源写操作的版本约束和提交边界。`libraryStaleSourceWrite` 逐项验证合并、覆盖、保存快照、保留和移除。`librarySourceCommitCancellation` 通过 SQLite `SQLITE_TRACE_PROFILE` 在 `COMMIT` 完成且自动提交已恢复时取消任务。三种写入均返回提交后的版本，成员、快照和完成标志与冷重开一致。写锁等待期间的取消和双连接竞争仍由 `SourceListSyncIntegrationTests` 验证。

`f7c0083c` 增补真实 SQLite 文件验证。`persistedSourceRecord` 在合并和覆盖时由触发器写入时间 `777` 和新名称，核对返回记录等于立即重读的记录、可直接继续同步、冷重开后一致。`invalidPersistedSourceRollback` 注入坏快照、快照成员不符、缺失排序行、缺失歌曲行四种情况。`libraryPersistedSnapshotRollback` 在直接保存、普通来源更新和本地编辑中注入坏快照。七种异常均在提交前回滚，旧版本与原始数据保持不变。提交后取消仍由 `librarySourceCommitCancellation` 核对。

`9951525c` 两轮严格并发全包测试的 `LXLibrary` 各通过 65 项，零跳过。五万首重复添加的歌曲、排序和来源写入均为零，版本保持不变。Debug `SQLitePlaylistAdapter` 两轮首屏 100 行分别为 17.840 和 18.869 ms，定位 43,210 分别为 1.102 和 1.133 ms，冷重开首屏为 90.588 和 93.727 ms。

`01f440e6` 的 `sourceEditIntentRollback` 分别在本地删后重加、后续合并时注入清空 `localAddedIds` 的触发器。两次均拒绝事务并保留原版本，关库重开后复核原始快照和歌曲顺序。去掉测试触发器，重试必要的编辑并合并只剩第二首的远端，重加的第一首仍在。`invalidPersistedSourceRollback` 又覆盖了篡改远端基线、排除集合、保序标志、远端快照标志与重置标识。时间和名称调整的正例仍可连续更新。

五万首同成员同顺序合并通过 `SQLiteSourceListStore.apply` 测量。先写入完整歌单，再仅更新快照时间，每版预热 1 次、计时 7 次，逐次核对有序歌曲键和快照。Swift 解释执行下，`2bc29955` 与 `01f440e6` 的文件库中位数分别为 253.08 和 142.14 ms，内存库分别为 248.64 和 137.83 ms。两版文件库均关库重开核对五万首成员、快照、更新时间和完成状态。相同顺序时省去差集计算，写入后仍在事务内核对目录、快照、实际曲目数与完整有序键。计时不含准备远端数据及重开。

`28b2fa13` 两轮严格并发全包测试中，五万首重复添加均为歌曲、排序、来源零写入，版本不变。Debug `SQLitePlaylistAdapter` 首屏 100 行分别为 18.766 和 18.407 ms，定位 43,210 分别为 1.144 和 1.095 ms，冷重开首屏为 92.806 和 90.528 ms。

`2797c28b` 在 `recordSourceEdit` 与 `updateSourceList` 落盘快照后于同一写事务内补充 `verifiedSourceIDs` 回读，拦截触发器在不修改 `state` 时反删或篡改曲目与排序行的脱节状态。`sourceEditTriggerTrackDesyncRollback` 覆盖增删两种触发器反例，均回滚并在冷重开后保留原曲目与快照。两轮严格并发全包测试中，`LXLibrary` 各通过 65 项（零跳过），五万首重复添加零写入且版本不变；Debug `SQLitePlaylistAdapter` 两轮首屏 100 行分别为 17.841 和 18.258 ms，定位 43,210 分别为 1.164 和 1.124 ms，冷重开首屏为 93.783 和 95.673 ms。

在 `c99ae3fc` 对应代码上，严格并发全包两轮的 `LXLibrary` 各通过 64 项、跳过 0 项。五万首重复添加在歌曲、排序、来源表均为零写入，版本未变。Debug `SQLitePlaylistAdapter` 两轮首屏 100 行分别为 18.241 和 18.565 ms，定位 43,210 均为 1.148 ms，冷重开首屏分别为 91.577 和 92.043 ms。只测适配器，界面切换待 G02。

## 宿主机独立复跑与 C02 真实 SQLite 复测

2026-12-30 已在宿主机完成验收缺陷修复（`940d8dfa`）及完整复验（无沙盒绕过）：

- 宿主机 `swift test -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete` 独立复跑：框架总计 **588 项、实际通过 551 项、跳过 37 项、0 失败、0 警告**（`LXLibraryTests` 实际通过 60/跳过 0，`3.333 s`；`LXNetworkTests` 实际通过 90/跳过 1；`LXPlaybackTests` 实际通过 77/跳过 1；`LXSourceTests` 实际通过 132/跳过 0；`LXInterfaceTests` 实际通过 26/跳过 10；`LXDomainTests` 实际通过 33/跳过 0；`LXAudioTests` 实际通过 133/跳过 25）。
- `LXLibraryTests` Debug 五万首单次基准：`初次写入=667.577ms 重复添加=113.524ms 首屏100=10.191ms 游标续页100=9.983ms 定位43210=1.234ms 重开校验=58.511ms 冷读首屏100=16.616ms`（重复添加歌曲/排序/来源写入均为 `0`、版本保持 `true`）。
- `LXInterfaceTests` 中 `SQLitePlaylistAdapter` 的 C02 真实 SQLite 50,000 首长文本复测（`SQLitePlaylistIntegrationTests.swift`，Debug 单次原始输出）：

```text
C02_SQLITE_50K write=632.131ms first100=18.581ms cursor100=18.245ms jump25k=18.735ms locate43210=1.120ms coldReopenFirst100=91.113ms
```

  覆盖首屏 100 行、游标续页 100 行、随机跳页 25,000、按 ID 定位 43,210、锚点校验、`staleVersion`/`invalidCursor` 错误映射、关闭后冷重开首屏一致性及旧锚点失效。
- 生产级 `SQLiteSourceListStore` 与 `SourceListSyncIntegrationTests.swift`（`940d8dfa`）覆盖：500/501/50,000 首来源歌单完整读取与再合并、完整 `remoteIds` 基线、双连接写锁与取消 4 组事务竞争、首次收藏原子建单回滚、五平台黄金发行身份冷重开保真及三平台残缺快照拒收。
- D01 两种快照策略（`onlineBackup` 收尾 `PRAGMA journal_mode = DELETE` 与 `vacuumInto`）产物均通过只读校验、再备份及交付 D02 打开写入与冷重开；硬链接主库与侧车读取/快照均拒绝。
- Release `arm64` `xcodebuild` 与 `verify_xpc.sh` 通过，`LXMusicNative` 链接 `-lLXLibrary` 与 `-lsqlite3` 且零 `JavaScriptCore`/`JSContext`。

边界说明：目前 `C02` 替换仅完成 `SQLitePlaylistAdapter` 单测层实测，`PlaylistViewModel`/`PlaylistProbe` 界面层仍使用 `FixturePlaylistAdapter`，待 `G02` 切换。未测真实用户库、持续跨进程写入、并发替换文件路径、物理断电、低版本 macOS、在线来源外网连通性、真实 `NSTableView` 20 轮 UI 探针接入真实 SQLite 和端到端播放。并发约定为同一 actor 内多个任务共享连接，跨进程的锁持有时间不受该约定保证。
