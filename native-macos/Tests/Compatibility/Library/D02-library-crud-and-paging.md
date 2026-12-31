# D02 曲库读写和分页

## 使用范围

`LibraryDatabaseStore(at:pathGuard:)` 接收父目录已存在的隔离文件路径。每个文件共用一个 actor，通过 `await` 读写，结束时调用 `close()`。`--list-probe` 的真实 `NSTableView` 和 F03 的收藏、更新均使用该存储。普通播放器仍使用合成分片。正式用户库须先完成 D05 迁移与回退验证。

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

## 跨歌单移动

从仓库根目录运行 `native-macos/Scripts/test.sh D02`。该命令使用仓库的 TypeScript 和与当前 Node.js 匹配的 `better-sqlite3`。[旧端对照](verify_d02.cjs) 用原版建表和歌单模块写入冻结的五万首样本，冷读生成期望 ID 和独立移动序列。[原生探针](D02Reference.swift) 链接当前 Release 库，对两种快照各逐页核对 50,000 个 ID、游标、定位和冷重开末页，再对另一份副本执行移动。旧端逐步核对原生结果并回读文件。发生差异时命令以非零状态退出。临时库随测试结束清理。

`moveTracks(from:to:ids:location:expectedSourceVersion:expectedDestinationVersion:)` 在同一 `BEGIN IMMEDIATE` 中校验双端版本，从来源读取所选成员，沿用原始 `meta` 字节。按 ID 在请求中首次出现的顺序置顶或置底。目标已有的同键歌曲保留原发行和位置，来源中对应成员仍移除。同单、空批或均未命中时不写入。目标全部重复时只发布来源的版本。单内移动仍由 `moveTracks(in:ids:to:expectedVersion:)` 完成。

`b506e468` 的 [跨单测试](../../../Packages/LXLibrary/Tests/CrossPlaylistMoveTests.swift) 覆盖 503 首、UTF-8 不同但显示相同的键、双连接过期、旧游标和六种故障。两端曲目、排序和手动增删快照一同提交，提交后再发布内存版本。旧端建库后，向来源删除注入失败，双端冷读仍为 `[a,b,c]` 和 `[d,b]`。解除故障后置顶移动 `a,b`，两端分别为 `[c]` 和 `[a,d,b]`，旧端可读回两张单的 `appliedIds` 和本地增删意图，目标原有的 `b` 没有被覆盖。

另以固定种子 `2126907` 构造四张歌单，其中三张有来源。将一份旧端 v7 库复制成两份，分别调用旧端 `musicsMoveWithResult` 和原生 `moveTracks`。176 次操作中置顶 99 次、置底 77 次，80 批包含重复选择，39 批与另一张目标单有重合。双端各有 155 次变更、21 次无变化。每步比较四张单的成员顺序、标题、歌手、时长、远端基线、应用顺序、手动增删及保序标记，704 组均一致。每 11 步关库重开，共 16 次。最后再用旧端读取原生文件，四张单仍一致。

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

旧端 `musicOverwrite` 将 P0-03 五万首写入文件库，`SQLitePlaylistAdapter` 每次读取 100 行。500 页的成员 ID 与旧端次序逐一相同，定位 `mg_43210` 返回从零计的 43,210，冷重开末页一致。这次历史复测仅覆盖适配器。后续 `776dc223` 接入了真实表格，见下文。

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

以上为历史适配器读数。仍未验证真实用户库、持续跨进程写入、并发替换文件路径、物理断电、低版本 macOS、真实平台及端到端播放。同一 actor 内多个任务共享连接，跨进程持锁时长不受该约定保证。

## SQLite 窗口复测

`776dc223` 将 [列表探针](../../../Packages/LXInterface/Sources/PlaylistProbe.swift) 与手动面板接到 `SQLitePlaylistAdapter`。常规首屏只查询首批 100 行，滚动通过异步任务补页。筛选复用 C02 的精确匹配语义，结果仍由当前版本的 SQLite 主键和排序坐标生成。筛选隐藏选中项时保留锚点，清空后恢复，跨单按成员重新定位。快速换词不会丢掉尚未到达的选择，旧代页面不能覆盖新表格。缺排序的旧单走兼容读取，不生成不可靠的播放锚点。

[窗口回归](../../../Packages/LXInterface/Tests/SQLitePlaylistViewTests.swift) 在无 JSON 的目录中检查真实标题、辅助标签、跨页选择、旧版本、异常行和输入副本。`verify_scripts.sh` 另测采样正常结束与中断，均须清理本轮数据库。运行方法及计时边界见[列表脚本](../../../Scripts/README.md#c02-原生大列表)。D03 的正式搜索索引和 G02 的完整菜单、多选与编辑交互仍待验。

`b7ef50e1` 区分空表首开和已有行的换词。空表交给 AppKit 在布局时创建可见行，已有行仍原位填充。回归检查从空单进入、连续筛选复用同一个标题控件、零匹配后清除筛选并恢复原选择。

在相同 Release 可执行文件上，另传未分片的 P0-03 JSON 跑 `open50k`，传历史分页格式跑 `search20`。两个入口都先导入 v7，报告 `sqliteLibraryAdapter`、首批 100 行、缓存最多 200 行，首尾是 `kw_0` 与 `wy_49999`。历史分片换词 20 次均返回 11 条。输入文件的 SHA-256 前后相同，退出后没有残留本轮临时库。这两轮仅核对兼容性，未纳入下方窗口时延。

### Release 直接读取

`b7ef50e1` 在旧端 v7 生成的五万首样本上运行独立 `swiftc -O` 探针，每轮新建并关闭 `LibraryDatabaseStore`，不清理系统文件缓存。逐项核对 ID、游标、总数和位置。下表每项请求 20 次，失败 0 次，单位为毫秒。这里的 P50 取中间两值均值，P95 取排序后的第 19 项。各项分位数分别计算。

| 操作 | P50 | P95 | 最大 |
|---|---:|---:|---:|
| 开库与完整性检查 | 63.86 | 65.00 | 86.60 |
| 开库后首次读取 100 行 | 7.60 | 7.71 | 8.09 |
| 从开始开库到首批完成 | 71.45 | 72.70 | 94.69 |
| 游标续读 100 行 | 0.87 | 0.93 | 0.93 |
| 跳至第 25,000 行 | 1.13 | 1.18 | 1.18 |
| 按 ID 定位第 43,210 行 | 1.00 | 1.03 | 1.03 |
| 同库重复读取首批 | 0.82 | 0.85 | 0.91 |

### Release 窗口实测

在同一台接交流电的 Apple M5 上，开盖，使用固定刷新率屏幕和无调试器的 arm64 Release。分别运行 `Scripts/bench.sh open50k`、`pasteCold`、`search20`，每个场景 `--rounds 20`，每轮新进程。对照版本 `5289b3cc` 和复验版本 `b7ef50e1` 均为干净克隆，样本和预建库摘要一致。每轮从空单切到尚未读取的五万首，计时仍从选择动作开始，直到实际表格可见标题与数据库首行相符。首帧单列 AppKit 提交绘制后的首个有效窗口刷新回调。

`open50k` 在进程外一次性准备 v7 文件耗时 276.99 ms。应用隔离复制、校验和开库在点击之前完成。点击后才核对目标单版本与排序并读第一页。下表为 `b7ef50e1` 的毫秒读数，分位数与 `bench.mjs` 一致，取升序第 ⌈样本数 × 分位⌉ 项。阶段分位数分别计算。

| 观测点 | 请求 | 失败 | P50 | P95 | 最大 |
|---|---:|---:|---:|---:|---:|
| 点击前隔离复制、校验与开库 | 20 | 0 | 226.58 | 242.97 | 245.91 |
| 点击后版本与排序核验 | 20 | 0 | 6.90 | 7.59 | 7.65 |
| 首批查询 | 20 | 0 | 1.10 | 1.15 | 1.16 |
| 点击至首行就绪 | 20 | 0 | 15.76 | 19.10 | 20.30 |
| 点击至首帧刷新回调 | 20 | 0 | 29.54 | 36.85 | 37.11 |
| 立即粘贴至首行就绪 | 20 | 0 | 215.34 | 235.09 | 239.22 |
| 首次预热输入至首行就绪 | 20 | 0 | 225.10 | 230.72 | 233.22 |
| 预热后连续换词至首行就绪 | 400 | 0 | 4.85 | 7.83 | 11.15 |

`5289b3cc` 的首行 P50 为 26.46 ms，首帧回调为 34.88 ms。更改空表装载方式后，首行 P50 低于建议的 20 ms，20 轮中 19 轮在 20 ms 内就绪。按中间两项均值计算的首行中位数为 15.81 ms。连续换词达到 25 ms 的建议目标。每个进程的首次显式搜索仍要从库中读取五万首的匹配字段并建立精确索引，冷粘贴明显更慢。这里保留首次建索引的完整耗时，D03 的分块索引和预热尚待实现。

正式列表脚本共生成 464 行 JSONL，均通过契约检查。每轮首批 100 行，缓存最多 200 行。检查第 99/100、199/200 行边界、第 25,000 行、末行和回到顶部。快速换单取消三次旧请求，选择恢复到 `wy_1`。冷粘贴与连续换词每次均有 11 条预期命中。

- 固定 60 Hz 屏幕以 `scroll60` 运行 20 秒，1,201 个间隔中有 6 个超过一帧，约 0.50%。`scroll120` 无对应设备，按契约记为未测。
- 现有 [JSONL 计数器](../../Performance/electron_to_jsonl.mjs) 只接受 60/120 Hz。另以独立 Swift 探针调用同一 Release 的 `runPlaylist`，在 75 Hz 主屏按每秒两个视口下行 10 秒、再上行 10 秒。窗口可见，回程到顶。按上次 `CADisplayLink.targetTimestamp` 判定，1,499 个间隔中 2 个超时，约 0.13%。抽查已提交视口的首尾共 3,000 个标题，空白和错行均为零。
- 系统报告该屏固定周期 13.338208 ms，按此周期计数同为 2 个。仅按标称 `1000/75` 得到的 13.333333 ms 短于实际周期，机械套用会把 1,499 个间隔全部算作超时。75 Hz 保留为独立读数，不混入 60/120 Hz 数据。

### 采样路径复核

`run_c04_memory.mjs --quick --with-window` 使用临时签名的 Release 验证包。七个场景均正常退出，窗口释放和重开 20 次，采集器确认每轮子进程已经退出。列表使用 `sqliteLibraryAdapter`，播放器仍使用 `prototypeFixtureAdapter`。本轮前台首开有 3 个完整采样窗口，footprint 稳定值与峰值分别为 76.72 和 78.70 MiB。连续换词有 7 个完整窗口，分别为 84.36 和 93.14 MiB。此项仅检查采集路径，播放驻留为 8 秒。66 行 JSONL 通过契约校验，其中 52 行有读数、14 行未测，不据此更新 C04 长驻或双端配对结论。
