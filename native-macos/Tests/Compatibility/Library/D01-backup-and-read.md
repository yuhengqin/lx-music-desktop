# D01 备份及兼容读取

## 使用边界

LXLibrary 接收调用方指定的隔离 SQLite 文件。正式版的 `~/Library/Application Support/lx-music-desktop` 整棵目录始终受保护，范围包括 `LxDatas` 和 `Partitions`。测试只在 `FileManager.default.temporaryDirectory` 下构造样本。`LegacyPathGuard` 允许添加受保护的测试前缀，`allowProtectedSourceRead` 只放行这些额外前缀的读取。

`dbcb6e7a` 同时保护 `getpwuid_r(getuid())` 返回的账户主目录、`NSHomeDirectory()` 和进程中绝对路径形式的 `HOME`，包括各自的 `/System/Volumes/Data` 映射。账户主目录查询失败时拒绝继续。用临时 `HOME` 和 `CFFIXED_USER_HOME` 运行 [productionHomes](../../../Packages/LXLibrary/Tests/SQLiteSnapshotSafetyTests.swift)，只比较路径字符串，不探测正式目录。

```swift
let version = try SQLiteSnapshotService().snapshot(from: input, to: output)
let reader = LibrarySnapshotReader()
if version == 7 {
    let library = try reader.read(from: output)
    let report = library.report
    let pending = library.pendingDownloads
}
```

这些接口同步执行，建议在后台任务中调用。`snapshot` 返回通过校验的版本，`version(at:)` 可独立查询离线文件的版本。v1 至 v6 允许备份和识别，`requireV7: true` 以及完整读取会拒绝旧版。D01 不迁移或修复旧表，不接入应用启动流程。

## 快照与源文件保护

1. 同时检查原路径和 `realpath` 解析结果。末级不存在时从最近的已存在父目录开始拼接剩余分量。拒绝源库别名、同一文件的硬链接、源库侧车路径、目录目标及已有侧车的目标。目标父目录须已存在。
2. 通过 `volumeAvailableCapacity` 检查目标卷，按主库和已有侧车的总大小估算空间，扣除估算值后须保留 `minimumFreeBytes`。写完后再次检查余量。`freeSpaceProvider` 可注入容量，便于复现写满边界。
3. 一律以 `O_RDONLY` 复制主库、已有的 `-wal` 和 `-shm` 到独立临时目录，保持文件名对应。复制前后比较文件集合、设备、文件号、大小、修改时间及状态变更时间。发现变化中止本次备份。遇到回滚日志 `-journal` 时拒绝备份，不在源目录尝试恢复。
4. SQLite 只在私有副本上处理 WAL。即便缺少 `-shm` 或源目录不可写，也能在副本中恢复已提交的帧，未提交帧不进入快照。原目录不建立 SQLite 连接，不执行 `PRAGMA optimize`。
5. 默认 `.onlineBackup()` 使用 SQLite Online Backup API，每步 64 页。源连接使用 `SQLITE_OPEN_READONLY` 和 `PRAGMA query_only = ON`，每步检查 `Task.isCancelled` 和 `shouldCancel`。`.vacuumInto` 先检查隔离副本的完整性，再绑定参数执行 `VACUUM INTO ?`。系统 SQLite 的 `query_only` 会同时阻止写入 INTO 目标，因此仅该语句另用隔离副本上的 `SQLITE_OPEN_READONLY` 连接，保留原连接的只读限制。压缩语句执行前后检查取消，执行中不会逐页中断。
6. 在目标目录生成 `.snapshot-<UUID>.tmp`。联机备份独占创建空文件，压缩策略由 SQLite 创建文件。关闭备份连接后，以只读、`query_only` 和 `immutable=1` 重新打开暂存文件，要求 `quick_check`、`integrity_check` 各自仅返回一行 `ok`，版本须与输入相同，v7 还需通过完整 DDL 检查。同步暂存文件与目标目录后用同目录的 `renameat` 原子替换，并在替换成功后再次 `fsync` 目标目录以持久化目录项。错误或取消时清理暂存文件和私有副本，保留已有目标。

## v7 读取契约

以旧版 `src/main/worker/dbService/` 的 `tables.ts`、`verifyDB.ts` 和 `migrate.ts` 为基线。`db_info` 必须恰有一条 `field_name = 'version'` 记录。值须为匹配 `^[1-9]\d*$` 的文本且不超过 9007199254740991。格式、数量或范围异常返回 `invalidSchemaVersion`，有效整数大于 7 返回 `unsupportedFutureVersion`。v7 将 `sqlite_master` 的定义与 12 张表、7 个索引逐项比对，按 `\n|\s|;|--.+` 去除空白、分号和行注释，保留引号及大小写，允许额外对象。

`read(from:)` 只接收独立快照。发现 `-wal` 或 `-journal` 时拒绝直接读取，防止忽略待处理日志。备份阶段校验 SQLite 物理完整性和结构，读取阶段再校验 JSON、列类型和歌词编码。读取失败不会把异常数据当作空列表。

`5fcf3116` 按 UTF-8 字段读取 SQLite TEXT 和 Base64 解码后的歌词。与旧端的 `better-sqlite3` 和 `Buffer.toString()` 一致，保留键与正文开头的 U+FEFF。JSON 列直接复制原始字节，只有字符串内部的 U+FEFF 可以作为正文。对象前的额外字符、非法 UTF-8 及无效 JSON 均返回字段错误。两种备份用 [snapshotLeadingScalar](../../../Packages/LXLibrary/Tests/LibraryRoundTripTests.swift) 核对键、歌词和按键取回的结果。

另用旧端 `tables.ts`、`better-sqlite3`、`musicsAdd` 和 `rawLyricAdd` 写入两首同名曲，键及标题只差开头的 U+FEFF。用 `18a98c25` Release 库分别做 Online Backup 和 `VACUUM INTO`。每份副本均可区分两个键，按 U+FEFF 搜索后只移动对应成员。两次旧端冷读均核对了来源单、目标单、歌曲编号、标题和两份独立歌词。

| 数据 | 保留与核对方式 |
| --- | --- |
| `db_info`、`my_list`、`my_list_source_sync` | 保留所有元信息、来源文本、可空时间及来源状态 JSON。SQL 的 `NULL` 与空字符串分开。 |
| `my_list_music_info`、`my_list_music_info_order` | 保留文本键、可空时长、原始 `meta`、稀疏排序值和快照内的 `rowid`。按歌单与歌曲组成的键统计孤立、缺失及多出的排序行。 |
| `dislike_list`、`music_info_other_source` | 保留规则、可空元信息和已保存的换源记录。换源按 `order` 升序。 |
| `music_url`、`music_url_cache` | 保留全部地址、提供方及修订、时间和请求序号，不更新使用时间，不过滤过期项。 |
| `download_list` | 保留旧拼写 `isComplate`、进度、可空地址及歌曲 JSON。`pendingDownloads` 只列出 `isComplate == 0` 且有临时路径的任务。优先使用非空字符串 `__lxDownload.tempPath`，缺省、null、空串或非字符串时再读顶层 `tempPath`。两种备份均用 [pendingDownloadFallback](../../../Packages/LXLibrary/Tests/LibraryRoundTripTests.swift) 核对。不访问下载文件、Chromium LevelDB 或完成凭据，不据此重下。 |
| `lyric` | 按 `rowid ASC` 保留所有行，严格验证 Base64 及 UTF-8。未知来源或类型保留原行并报告，非法编码抛出带行号的错误。 |
| `recent_play` | 按 `sequence DESC` 读取，保留可空 `downloadId` 及歌曲 JSON。 |

整数和时间戳使用 `Int64`。`LegacyJSON` 保留数字原文、成员顺序和字符串类型，SQLite 文本键不做数值推断。`releaseIdentity()` 复用 LXDomain 构造发行身份，同一歌曲的不同发行独立保留。支持 `local`，对 `xm`、`bd` 或身份字段不足的记录返回 `nil` 并保留原行。

`rawLyric(for:)` 和 `editedLyric(for:)` 分别读取 `raw`、`edited` 的 `lyric`、`tlyric`、`rlyric` 和 `lxlyric`。同一 `(id, source, type)` 取最大 `rowid` 的内容，重复行仅计数，不做原地删除。`playerLyric(for:)` 在编辑版主歌词非空时选整套编辑版，否则选整套原版，`rawlrcInfo` 始终保留原版。

`LibraryIntegrityReport` 包含版本、通过比对的对象名、各表原始行数、排序异常数、重复歌词行数、未知歌词字段诊断和待核对下载数。重复数按每组超过首行的行数计算。

## 测试和限制

Swift Testing 样本覆盖空库、全表往返、旧版本和非法版本、缺少核心对象、扩展对象、损坏页面或索引、路径保护、空间不足及取消。WAL 样本先证明单独主文件缺少新行，再分别验证两种策略的结果，同时比对源目录文件集合与 SHA-256。另覆盖缺失共享内存、只读目录以及已写出但未提交的 WAL 帧。

未接触真实用户数据。空间不足通过注入模拟，未填满物理磁盘。未做强制断电、持续并发写入或并发替换目录的压力测试。复制会占用额外的临时卷空间，检测到源文件变化时需等写入停止后重试。旧版本测试仅验证版本识别与备份，跨版本迁移、分页写入和 D04 下载完成状态收敛另行验收。
