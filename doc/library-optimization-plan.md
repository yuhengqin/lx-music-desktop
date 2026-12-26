# LX Music Desktop 曲库与性能优化方案

**v7 已实现，v8 仅在隔离库演练** · 代码基线 `master` / `23955514` · 应用基线 `v0.0.12` · 数据库 `6 → 7`

沿用 Electron、Vue 3、TypeScript、better-sqlite3 和 SQLite。先减少每次操作需要读取、传输和重写的数据，再逐步实现歌曲数据共享。目标是在拥有 10 万首歌曲的曲库中，点歌、切歌、收藏和浏览仍能快速响应。

本方案承接[上一轮技术架构与性能优化](optimization-plan.md)。原方案中的 Worker、虚拟列表、缓存、双实例预加载和数据库迁移机制继续复用。下文“当前”“现有”指改造前的代码基线。数据库结构版本与应用发布版本独立。实际选择、验证结果和限制见[实施记录](#十七实施记录)。

起播、搜索和后台内存的后续改动及同机复测见[运行性能任务清单](runtime-optimization.md)。

## 阅读导航

- [一、目标与性能基线](#一目标与性能基线)
- [二、整体架构](#二整体架构)
- [三、数据库表结构](#三数据库表结构)
- [四、歌单排序与增量写入](#四歌单排序与增量写入)
- [五、歌单分页与数据虚拟化](#五歌单分页与数据虚拟化)
- [六、内存索引与缓存](#六内存索引与缓存)
- [七、播放队列与点歌](#七播放队列与点歌)
- [八、搜索](#八搜索)
- [九、设备同步与备份](#九设备同步与备份)
- [十、其他存储与后台任务](#十其他存储与后台任务)
- [十一、缓存一致性与并发](#十一缓存一致性与并发)
- [十二、数据库迁移与回退](#十二数据库迁移与回退)
- [十三、实施顺序](#十三实施顺序)
- [十四、测试与验收](#十四测试与验收)
- [十五、本轮范围](#十五本轮范围)
- [十六、交付建议](#十六交付建议)
- [十七、实施记录](#十七实施记录)

## 一、目标与性能基线

### 1.1 用户能感知的变化

| 场景 | 前期实测中位数或样本值 | 建议目标 |
|---|---:|---:|
| 5 万首歌单首次打开，点击至首行进入 DOM | 206.3 ms | ≤ 30 ms |
| 再次打开同一歌单 | 2.0 ms | ≤ 5 ms |
| 5 万首普通歌单置顶添加一首歌 | 95.71 ms | ≤ 5 ms |
| 重复添加已存在歌曲，无其他编辑意图 | 92.89 ms | ≤ 1 ms |
| 5 万首列表、有屏蔽规则时计算普通下一首候选 | 32.29 ms | ≤ 1 ms |
| Node Worker 向调用方返回首屏所需数据 | 127.14 ms，当前返回整表 | ≤ 2 ms，只返回首屏 |
| 万首歌单缓存搜索计算 | 中位数 1.71 ms，P95 2.88 ms | 保持约 2 ms 的中位数 |
| 聚合搜索首批结果，四快一慢的模拟网络 | 505 ms | 约 150 ms |
| 空歌单页面，主进程与主窗口私有内存合计 | 141.3 MiB | ≤ 125 MiB |
| 5 万首歌单置顶新增一首的排序记录变更量 | 100,001 条 | 常规操作 1–3 条 |

目标以同口径中位数为主，另报 P95、样本数和最慢样本。置顶新增的统计只计算排序记录，另有一条歌曲记录。首次打开指渲染层未缓存、数据库 Worker 已缓存，首行进入 DOM 不代表实际画面已绘制。

### 1.2 选型依据

前期在 Apple M5、16 GiB 内存、macOS arm64 上使用合成数据做了两组实验。实验使用一次性目录，未使用个人曲库。下表保留选型依据，实施前应把固定样本和关键测量补入仓库基准。

**存储引擎对照。** Rust Release 构建，5 万首不同歌曲、8 张歌单、7.5 万条关联，统一歌曲去重、顺序和反向索引，三轮轮换运行。SQLite 3.55.0 使用 WAL、FULL 和 fullfsync，LMDB 通过 heed 0.23.1 调用，redb 5.0.1 使用 Immediate。每轮重开后核对最终 83,066 条关联的内容与顺序。下表以毫秒计，读取为预热后的数据访问与字节复制，不含界面、IPC 或完整同步协议。

| 场景 | SQLite | LMDB | redb |
|---|---:|---:|---:|
| 读取前 100 首 | 0.031 | 0.019 | 0.019 |
| 已知游标，读取第 4 万首附近 100 首 | 0.031 | 0.019 | 0.019 |
| 完整读取 1 万首 | 4.53 | 3.50 | 3.34 |
| 完整读取 5 万首 | 23.12 | 22.25 | 18.95 |
| 读取 5 万个有序歌曲 ID | 1.43 | 0.41 | 1.00 |
| 读取 7.5 万条关联对应的歌曲数据 | 34.15 | 32.43 | 28.17 |
| 初次写入整个样本库 | 121.85 | 50.94 | 189.08 |
| 置顶添加一首 | 3.92 | 4.00 | 4.00 |
| 批量导入 1,000 首 | 5.99 | 4.02 | 6.00 |

**项目路径对照。** 使用项目的 Node.js、better-sqlite3 和现有持久化设置，在隔离副本中保留原表，试验稀疏排序、两列排序索引和分页 SQL。5 万首置顶新增从 95.71 ms 降到 3.43 ms，重复添加从 92.89 ms 降到 2.40 ms。Worker 返回缓存整表为 127.14 ms，查询并返回前 100 首为 0.34 ms。两者返回的数据量不同，反映的是改变请求范围的收益。

两组实验的语言、持久化设置和返回值不同，不能跨表比较绝对耗时。Rust 基准使用简化的关系模型，不能视为下文 v8 结构的验收。未覆盖断电、长期碎片、真实网络或 Windows、Linux。选择 SQLite 的主要依据是首屏引擎差距只有约 12 微秒，而减少传输和重写已经带来毫秒至百毫秒级收益。

## 二、整体架构

现有 [Database Worker](../src/main/worker/dbService/index.ts) 通过 Comlink 向主进程提供数据，主进程再通过 [Electron IPC](../src/main/modules/commonRenderers/list/rendererEvent.ts) 返回给渲染端。[虚拟列表](../src/renderer/components/base/VirtualizedList.vue) 已经控制 DOM 数量，但[歌单页面](../src/renderer/views/List/MusicList/useListInfo.js)仍会读取并复制整张歌单。

```text
Vue 页面、播放控制、搜索和歌单管理
  ├─ 可见页摘要、选中状态、滚动锚点
  └─ 活动播放序列、游标、当前曲与预载曲
                    │ 类型化 IPC
Electron 主进程     │ 路由、提交后通知、同步任务协调
                    │ Comlink
Database Worker
  ├─ 歌单读写、索引和版本
  ├─ 分页、成员查询、完整歌曲读取
  └─ 备份与同步快照
                    │ 事务
SQLite              │ 持久化歌曲、歌单、顺序、来源状态及独立业务记录
```

- SQLite 是持久化数据的权威来源。Database Worker 统一处理曲库读写和索引维护，主进程不再长期保留新的完整曲库副本。
- 界面只请求当前操作需要的字段。播放器独立持有正在播放的轻量序列，切换页面或淘汰页面缓存不能中断播放。
- 歌单内搜索按 8.1 由 Database Worker 处理，渲染端普通 Worker 继续负责文件、繁简转换、导出等任务。仅在实测冷建索引拖慢写入时再评估把搜索拆到独立线程。
- 保留单一写入入口。所有可以重建的缓存都必须能在失效后从已提交的数据恢复。

## 三、数据库表结构

### 3.1 当前结构与约束

[数据库定义](../src/main/worker/dbService/tables.ts)中的 `my_list_music_info` 按 `(id, listId)` 保存歌曲。同一首歌放进多张歌单会复制完整信息。`my_list_music_info_order` 单独保存位置，现有结构不能保证每条歌曲记录恰好对应一条排序记录。

[歌曲类型](../src/common/types/music.d.ts)和[按歌单更新逻辑](../src/main/worker/dbService/modules/list/index.ts)允许相同歌曲 ID 在不同歌单保留不同内容。手选换源、封面、时长、本地路径、音质和平台专属字段都可能不同。不能只凭 ID 或歌名、歌手合并歌曲。

### 3.2 v7 先保留旧表，v8 再共享完全相同的歌曲数据

目标关系为 `my_list → playlist_tracks → track_payloads`。保留 `my_list` 的来源、显示顺序和位置更新时间，保留 `my_list_source_sync` 的三方合并数据。内置的 `default`、`love`、`temp` 继续使用原 ID。现有内置歌单没有普通 `my_list` 记录，不能直接对所有 `listId` 添加指向该表的外键。

以下为 v8 候选结构，用于迁移演练和性能验证。实际列、约束和索引以兼容测试、查询计划和体积对照为准。

```sql
CREATE TABLE track_payloads (
    payloadId INTEGER PRIMARY KEY,
    musicId TEXT NOT NULL,
    source TEXT NOT NULL,
    name TEXT NOT NULL,
    singer TEXT NOT NULL,
    albumName TEXT,
    interval TEXT,
    meta TEXT NOT NULL,
    contentHash BLOB NOT NULL
);

CREATE INDEX idx_track_payload_lookup
    ON track_payloads(musicId, contentHash);

CREATE TABLE playlist_tracks (
    listId TEXT NOT NULL,
    musicId TEXT NOT NULL,
    payloadId INTEGER NOT NULL,
    rank INTEGER NOT NULL,
    PRIMARY KEY (listId, rank),
    UNIQUE (listId, musicId),
    FOREIGN KEY (payloadId) REFERENCES track_payloads(payloadId)
) WITHOUT ROWID;

CREATE INDEX idx_playlist_tracks_music
    ON playlist_tracks(musicId, listId);

CREATE INDEX idx_playlist_tracks_payload
    ON playlist_tracks(payloadId);
```

| 字段或约束 | 业务用途 |
|---|---|
| `payloadId` | 本机内部数据引用，不进入外部协议 |
| `musicId` | 保持原有歌曲标识，关联播放、收藏、搜索和同步 |
| `contentHash` | 定位可能相同的数据，命中后再核对全部内容 |
| `albumName` | 列表和搜索的提取字段，与 `meta` 在同一写入路径生成 |
| 最小身份字段（如 `songId`，按 5.2 评估） | 避免分页读和红心、心动菜单判断时仍逐行解析 `meta` |
| `(listId, rank)` | 歌单内顺序和游标读取 |
| `(listId, musicId)` | 单张歌单去重和成员判断 |
| `(musicId, listId)` | 查询歌曲被哪些歌单收藏 |
| `payloadId` 索引 | 检查歌曲数据是否仍被其他歌单引用 |

`playlist_tracks` 若采用 `WITHOUT ROWID`，其三个二级索引都会携带完整主键 `(listId, rank)`。由于 `listId` 为长字符串，局部重排修改 `rank` 会放大全部二级索引的写成本，也会增加 `idx_playlist_tracks_payload` 的体积。v8 演练应将上述候选与普通 rowid 表（以及必要的整型歌单代理键）做读取、重排耗时和文件体积对照后再定型。

当前 [db.ts](../src/main/worker/dbService/db.ts) 尚未启用 `PRAGMA foreign_keys = ON`。v8 必须在每次打开连接后、执行迁移和业务事务前显式开启并核实外键检查。上面的外键只保证引用存在，写入时还要核对成员和数据的 `musicId` 一致。将该约束加入迁移校验与回归测试，必要时评估复合外键的额外索引成本。普通用户歌单须在事务内确认仍然存在。

### 3.3 写时复制

1. 按原歌曲 ID 和完整内容寻找可复用记录。保留空值、缺失字段、平台专属字段及原始元数据的语义。内容有疑义时保留独立记录。
2. 歌单 A、B 共用数据 #101。只修改 A 的歌曲信息时，创建或复用数据 #102，事务内将 A 的引用改到 #102。B 继续引用 #101。
3. 歌曲 ID 变化时，沿用 `musicReplace` 的替换语义。以提交时的位置为准，核对目标曲是否已存在以及用户是否确认替换，保留远端手动编辑意图。
4. 删除或替换成员后，只回收已经没有任何引用的数据。批量导入、回滚或恢复未完成时不能提前清理。最近播放和下载记录保留可独立恢复的快照。

## 四、歌单排序与增量写入

主要改造 [musicsAdd、musicsMove、musicReplace 和 musicsPositionUpdate](../src/main/worker/dbService/modules/list/index.ts)、[写入事务](../src/main/worker/dbService/modules/list/dbHelper.ts)和[查询语句](../src/main/worker/dbService/modules/list/statements.ts)。

### 4.1 稀疏整数排序

建议新分配位置的初始步长为 1024。旧歌单保持现有可用顺序，编辑时逐步应用新规则。

| 操作 | 计算方法 | 示例 |
|---|---|---|
| 初始建表或全量排序 | 顺序分配间隔 | A=1024，B=2048，C=3072 |
| 置顶 | 最小值减一个步长，可为负 | X=0，再插入 Y=-1024 |
| 追加 | 最大值加一个步长 | D=4096 |
| 插入两项之间 | 取间隙内安全整数 | A 与 B 之间取 1536 |
| 批量插入 | 为整批预留足够位置，按请求顺序写入 | 避免逐首置顶颠倒顺序 |

所有整单写入路径（`musicOverwrite`、`listDataOverwrite`、`importListBackup`、`applyRemoteListBackup`、`updateSourceList`、`applyRemoteSourceListUpdate`、`applySourceListOrder` 及 `toDBMusicInfo`）都应统一按初始步长 1024 分配位置，避免在同步、导入或来源合并后退回步长为 1 的密集排序。

`musicReplace` 在现有 `replaceMusicInfo` 中会删除并重写整张歌单的排序记录。采用稀疏排序后，原位换源只需复用旧曲的 `order`（存在重复目标曲时一并删除旧重复项），可将排序写入从 O(n) 降到 O(1)。

此外，现有 `musicsAdd`、`musicsRemove`、`musicsMove`、`musicReplace` 和 `musicsPositionUpdate` 在未命中缓存时会调用 `readListMusics` 解析整张歌单的完整 `meta`。改造后，普通本地歌单应直接用索引查询 `MIN("order")` / `MAX("order")` 并借 `idx_music_list_lookup` 去重；来源歌单的 `getSourceListEditState` 实际也只消费有序 ID，均不应为增量写入解析全部完整歌曲对象。

移动多首歌曲时，先从逻辑顺序中移除待移动项，再按目标位置和传入 ID 顺序插入。沿用 [moveListItems](../src/common/utils/listOrder.ts) 对已删除及重复 ID 的处理。跨歌单移动在同一事务中更新两端成员、排序及来源状态。

### 4.2 局部重排

先直接利用当前位置之间的整数间隙。在两项之间批量插入 `k` 首且间隙满足 `next - prev - 1 >= k` 时，按间隙均匀分布（`prev + floor((next - prev) * i / (k + 1))`），其中 `i` 从 1 到 `k`，中间乘除使用精确整数运算（如 `BigInt`），转换回 `number` 前核实边界、严格递增和无重复。只限制最终值不能避免乘法溢出安全整数范围。空间不够时依次尝试相邻 64、256、1,024 条记录，极端情况下重排整单。窗口大小属于初始实验参数。设定远低于 `Number.MAX_SAFE_INTEGER` 的 JavaScript 安全整数保护阈值（如 `±2^50`），越界时触发整单重排并归中回 `1024 * (i + 1)`，防止极端置顶或追加导致位置精度丢失。

v7 的 `my_list_music_info_order` 没有 `(listId, "order")` 唯一约束，局部重排可沿现有 `index_my_list_music_info_order` 直接 `UPDATE`。v8 具有唯一排序键，重排时可在事务内暂存受影响的关联行，再删除并按新位置插回，避免中间状态出现重复位置。两种结构都必须保留完整歌曲引用和外部可见顺序。

常规新增、移动一首只改常数条排序记录，移动 k 首通常修改 O(k) 条。全量排序仍为 O(n)。索引维护、来源状态计算和缓存更新另计。

### 4.3 重复添加与来源歌单

普通本地歌单优先用已有成员集合或数据库唯一索引判断。全部重复且没有额外语义时，不重写排序、不重建整单集合，同时跳过 `list_changed` 和设备同步广播，避免触发无意义的全库序列化、MD5 快照和网络广播。仍须检查目标歌单存在，并通过 IPC 返回明确的无变化结果以完成 `cacheWrites` 确认，不让调用方等待超时。

来源歌单单独处理 `remoteEdit`、`localAddedIds`、`localRemovedIds`、`preserveLocalOrder` 和首次合并状态。即使最终成员集合相同，设备传来的手动加入或删除意图仍可能需要落库。只在确认没有任何业务变化时跳过写入和广播。

### 4.4 v7 的排序索引与查询

与 [tables.ts](../src/main/worker/dbService/tables.ts) 的引号风格保持一致，避免与 `verifyDB` 的精确 SQL 比对产生偏差：

```sql
CREATE INDEX "idx_playlist_order_range" ON "my_list_music_info_order" ("listId", "order");
```

保留原有 `(listId, musicInfoId)` 查找索引。新增分页查询由排序表驱动，再按歌曲和歌单 ID 关联歌曲表，并使用 `(order, rowid)` 复合游标利用 SQLite 普通 rowid 表二级索引隐式携带 `rowid` 的特性：

```sql
SELECT o."order", o.rowid, m.id, m.name, m.singer, m.source, m.interval, m.meta
FROM my_list_music_info_order AS o
JOIN my_list_music_info AS m
  ON m.listId = o.listId AND m.id = o.musicInfoId
WHERE o.listId = ?
  AND (o."order", o.rowid) > (?, ?)
ORDER BY o."order" ASC, o.rowid ASC
LIMIT ?;
```

首屏使用不带游标条件的独立语句，避免漏掉负位置。后续页使用行值比较。当前 SQLite 3.54.1 对等价的两个 `OR` 分支只以 `listId` 查索引，行值比较则能按 `listId` 和 `order` 定位。游标绑定本次数据库会话、歌单和版本，不持久化 `rowid`，过期时按歌曲 ID 重定位。相同序号的不同歌曲要与完整读取的顺序一致。缺行、同一成员重复关联、无效位置或不能证明顺序一致的旧歌单，须回到可诊断的兼容读取，不静默漏歌。完整性检查按版本复用，不能每页都扫描整单。

**已知回归。** 前期试验直接增加 `(listId, order, musicInfoId)` 索引后，原有 LEFT JOIN 在 SQLite 3.54.1 上改用只能按 `listId` 限定的覆盖索引，仍需临时排序。3,000 首样本由 3.12 ms 增至 267.10 ms，5 万首实验一分钟未完成，已终止。两列索引配合新查询在测试中保留了原有精确关联路径。此外，[db.ts](../src/main/worker/dbService/db.ts) 启动时会执行 `PRAGMA optimize;`，生成 `sqlite_stat1` 后可能改变连接顺序。验收时必须同时在运行 `PRAGMA optimize` / `ANALYZE` 前后，以及大小歌单倾斜分布（如 1 张 5 万首加多张小歌单）下核查新旧 `EXPLAIN QUERY PLAN`、实际耗时及结果顺序。

## 五、歌单分页与数据虚拟化

### 5.1 分页策略

首屏建议读 100 首。顺序浏览时向前预取 1 页、向后预取 2 页，滚动方向反转时调换优先级。当前歌单先试最多 8 页的热缓存，非活动页面按预算淘汰。大幅拖动滚动条时取消无用预取，直接请求目标区域。

页面使用总条数、行高和可见区间计算滚动范围，只为已加载范围生成展示对象。避免创建 5 万个响应式占位对象。滚动到尚未返回的范围时保留正确行高，不能让旧歌曲出现在新下标上。

### 5.2 拟议的数据访问接口

在 [IPC 名称与类型](../src/common/ipcNames.ts)、[主进程入口](../src/main/modules/commonRenderers/list/rendererEvent.ts)、[Worker 歌单模块](../src/main/worker/dbService/modules/list/index.ts)及[渲染端访问层](../src/renderer/store/list/listManage/rendererListManage.ts)同步定义以下能力。名称可随现有模块风格调整。

| 接口 | 输入和返回约定 |
|---|---|
| `getPlaylistSummary` | 歌单 ID → 数量、版本及必要状态 |
| `getPlaylistPage` | 歌单、版本、游标或目标范围、数量 → 摘要行、实际起始下标、下一游标及版本 |
| `getPlaylistTrackIds` | 歌单、版本 → 有序 ID 序列，按需获取 |
| `getPlaylistTrack` | 歌单与歌曲 ID → 完整歌曲或明确的已移除状态 |
| `getPlaylistTracks` | 歌单与多个 ID → 按请求顺序返回，标记缺失项 |
| `getPlaylistTrackIndex` | 歌单与歌曲 ID → 当前下标、版本或未找到 |
| `hasPlaylistTrack` | 歌单与歌曲 ID → 成员状态，复用现有检查能力 |
| `getTrackPlaylistIds` | 歌曲 ID → 所属歌单，复用反向查询 |
| `searchPlaylistTracks` | 歌单、版本和关键词 → 匹配 ID、位置及必要字段 |
| `getPlaylistSnapshot` | 在一致的读取视图中取得备份、同步或批量处理所需的完整数据 |

首次请求可以同时返回总数和首屏，避免串行等待两次 IPC。校验请求范围、数量、版本和 ID。缓存未命中、版本已过期、歌单不存在及读取失败必须可区分。

```ts
interface PlaylistTrackSummary {
  id: string
  name: string
  singer: string
  albumName: string
  source: LX.Source
  interval: string | null
  songId: string | number
}
```

核实 [SongRow.vue](../src/renderer/components/material/SongTable/SongRow.vue)、[NeteaseLikeBtn.vue](../src/renderer/components/common/NeteaseLikeBtn.vue)、[likeMatch.ts](../src/renderer/store/heartMode/likeMatch.ts) 和 [useSongMenu.ts](../src/renderer/components/material/SongTable/useSongMenu.ts) 后，列表行渲染直接读取 `meta.albumName`，网易云红心与同步右键菜单中的「开启心动模式」（`seedId`）依赖 `meta.songId`；跨平台红心匹配还会读取 `meta.albumId`、`meta.copyrightId`（`mg`）、`meta.albumAudioId`（`kg`）及 `meta.toggleMusicInfo`（`wy`）。摘要应至少包含 `songId` 等最小展示与身份字段，跨平台匹配所需的平台扩展字段可按需纳入轻量摘要，或在开启红心展示时仅对停留在视口内的可见行按 ID 补全。同时为 `SongTable` 提供兼容适配，避免破坏在线搜索等既有 `Song[]` 调用方。

列表展示只用摘要。点播、下载、换源、菜单操作执行及批量操作按需解析完整对象。保留 `getListMusics` 作为仍需全量数据的兼容入口，逐个迁移调用方，不能让原本返回完整歌曲的接口悄悄改成返回部分数据。以下重点调用方须纳入迁移，防止绕过分页拉取整表：

- [useDataInit.ts](../src/renderer/core/useApp/useDataInit.ts)：启动恢复上次播放进度时目前会全量加载上次播放歌单，5 万首歌单将在启动阶段拖慢耗时并拉高内存，需改为按单曲与定位接口恢复。
- [ListSortModal.vue](../src/renderer/views/List/MyList/components/ListSortModal.vue) 和 [DuplicateMusicModal.vue](../src/renderer/views/List/MyList/components/DuplicateMusicModal.vue)：整单排序与查重仅需轻量摘要字段，不应将 5 万个完整对象传至渲染进程。
- [useHandleEnvParams.ts](../src/renderer/core/useApp/useHandleEnvParams.ts)、[heartResume.ts](../src/renderer/core/player/heartResume.ts) 和 [heartMode.ts](../src/renderer/core/player/heartMode.ts) 中仅用于按 ID 查找或取轻量字段的歌单读取入口。

### 5.3 深分页与随机跳转

v8 的顺序读取可以使用以下查询。

```sql
SELECT p.musicId, p.rank, t.name, t.singer, t.albumName, t.source, t.interval
FROM playlist_tracks AS p
JOIN track_payloads AS t ON t.payloadId = p.payloadId
WHERE p.listId = ? AND p.rank > ?
ORDER BY p.rank
LIMIT ?;
```

顺序滚动使用游标。任意跳转优先用顺序索引或分段锚点获取目标位置。索引尚未就绪时可先用只读位置列的定位查询，再按范围读完整摘要。首次打开不等待全量顺序索引。单独测量无锚点跳转，不能把已知游标的基准当成任意跳转延迟。

### 5.4 页面和操作语义

改造 [VirtualizedList](../src/renderer/components/base/VirtualizedList.vue)、[SongTable](../src/renderer/components/material/SongTable/index.vue)、[useListInfo](../src/renderer/views/List/MusicList/useListInfo.js)、[useListScroll](../src/renderer/views/List/MusicList/useListScroll.js)、[useSongMenu](../src/renderer/components/material/SongTable/useSongMenu.ts) 和 [useSelection](../src/renderer/components/material/SongTable/useSelection.ts)。共享组件继续支持现有的普通数组输入，先在“我的列表”接入分页，避免改变在线搜索等页面的既有语义。

[VirtualizedList.vue](../src/renderer/components/base/VirtualizedList.vue) 当前存在双 `requestAnimationFrame` 调度：`handleReset` 在 `nextTick` 后调用 `rAF`，进入 `updateView` 后非展开态又套了一层 `rAF`。在 60 Hz 屏幕上可能引入额外帧等待，实际延迟需在可见窗口测量，直接影响首屏 30 ms 目标。切换歌单和首屏挂载时应合并并消除冗余的第二次 `rAF`。

| 操作 | 分页后的行为 |
|---|---|
| 全选 | 记录全选范围、版本和排除集合，不逐首创建选中对象 |
| Shift 连选及跨页多选 | 保存有序范围、锚点和稳定 ID，版本变化时重定位或明确取消过期选择 |
| 批量删除、移动、下载 | 操作前在数据层解析目标集合，并核对选择时的版本 |
| 调整序号与整单排序 | 当前「我的列表」歌曲不使用拖拽排序（拖拽仅用于左侧歌单栏和播放队列面板）。`MusicSortModal` 改为按歌曲 ID、目标序号和版本校验提交；`ListSortModal` 基于轻量摘要排序后提交有序 ID |
| 正在播放的高亮 | 用歌单与歌曲 ID 识别，避免插入或删除后错位 |
| 返回页面 | 用歌曲 ID 和行内偏移恢复，歌曲缺失时使用相邻位置或备用下标。现有 [useListScroll.js](../src/renderer/views/List/MusicList/useListScroll.js) 持久化旧版基准行高像素值（`rowPosition * 37`），升级格式时须兼容既有数值记录并保留回退 |
| 搜索定位 | 按结果 ID 确认最新位置，再请求相应页面 |
| 歌曲菜单与换源确认 | [useSongMenu.ts](../src/renderer/components/material/SongTable/useSongMenu.ts) 的 `menus` 计算属性继续基于摘要和 `rowState` 同步生成（依赖摘要中的 `songId` 判断心动模式入口）；执行加入、移动、下载、换源、详情页或稍后播放时再按 ID 异步解析完整歌曲并校验版本、来源与重复项 |

## 六、内存索引与缓存

### 6.1 轻量索引

```ts
interface PlaylistIndex {
  listId: string
  revision: number
  orderedIds: string[]
  indexById?: Map<string, number>
  rankById?: Map<string, number>
}
```

| 数据 | 建立时机 | 失效条件 |
|---|---|---|
| 歌单目录、数量和版本 | 启动或打开页面 | 新建、删除、重命名、成员变化 |
| 有序歌曲 ID | 开始播放、完整排序或需要随机定位时 | 成员或顺序改变 |
| 成员集合、收藏集合 | 频繁判断成员时，低频判断直接走数据库索引 | 加入、移除、换源、恢复 |
| 下标和排序值映射 | 首次定位或深分页时 | 相关顺序改变 |
| 可播放和屏蔽状态 | 活动播放列表需要时 | 规则、歌曲信息或下载完成状态改变 |
| 搜索字段 | 打开歌单内搜索时 | 可搜索内容或成员变化 |

不要为每张歌单同时创建全部索引。首次打开只加载必要页面。活动播放序列以外的完整 ID 顺序也要受预算控制。

头部插入会改变所有后续数组下标。先维护成员集合和轻量顺序，令过时的位置映射失效，按需重建。若频繁编辑超大歌单仍引发长任务，再评估每块 256–512 首的分块顺序索引。只有实测证明有收益时，才用内部整数 ID 和 TypedArray 替换部分字符串数组。

### 6.2 缓存预算初值

| 缓存 | 初始预算 | 主要内容 |
|---|---:|---|
| 渲染端分页缓存 | 8 MiB | 当前可见及邻近页摘要 |
| 数据库 Worker 索引 | 16 MiB | 有序 ID、成员与定位映射 |
| 完整歌曲对象缓存 | 8 MiB | 当前歌曲、即将播放及最近使用数据 |
| 歌单搜索索引缓存 | 16 MiB | 标准化名称、歌手、专辑等（与 8.1 统一归入 DB Worker；若评估回退至独立 Worker 则同口径计入总预算） |

预算只覆盖应用维护的数据结构，不是进程总内存承诺。用堆快照校准估算值，记录淘汰、重载和保护项超额。复用[现有缓存保护与淘汰逻辑](../src/renderer/store/list/listManage/cache.ts)，保护当前显示页、正在提交的操作、播放和临时队列必需的数据。

当前 [dbService/modules/list/index.ts](../src/main/worker/dbService/modules/list/index.ts) 硬编码常驻保护 `default`、`love` 两个完整 `MusicInfo[]` 数组，[cache.ts](../src/renderer/store/list/listManage/cache.ts) 硬编码常驻保护 `love`、`temp` 的完整数组。随着全量读取方迁移完成，应解除对完整数组的长期常驻保护，改由分页摘要与轻量 ID/成员索引承担，防止 5 万首收藏或试听列表在双进程长期钉死内存。优先释放非活动页面和可重建索引，避免三处重复持有完整歌单。

## 七、播放队列与点歌

### 7.1 分离播放顺序、游标和展示

当前 [ordinaryPlan](../src/renderer/core/player/playQueue.ts) 会为选择下一首过滤歌曲、创建集合并构造队列行。[PlayQueue.vue](../src/renderer/components/common/PlayQueue.vue) 已通过 `v-if="queueOpen"` 条件挂载，关闭面板时的主要开销来自 `toggleTrack` 与 `getNextPlayMusicInfo` 调用 `queuePlan()`；面板打开时同样会构造包含全部完整歌曲的 `QueueRow`。建议拆开三个职责，继续使用现有[播放队列语义](play-queue.md)。

- **播放顺序**维护普通歌曲 ID、移除状态、随机轮次及插播位置。
- **播放游标**维护当前锚点、方向和历史，在切歌时只寻找所需候选。
- **队列视图**仅在面板打开时按可见窗口取摘要，跳转或打开操作菜单时再解析完整歌曲。

```ts
interface PlaybackSequence {
  listId: string | null
  revision: number
  ids: string[]
  cursor: number
  removed: Set<string>
}
```

`getList`、`updatePlayIndex` 由 [store/player/action.ts](../src/renderer/store/player/action.ts) 提供，`playList`、`playListById`、`jumpQueue` 在 [core/player/action.ts](../src/renderer/core/player/action.ts)，`ordinaryCandidate`、`queuePlan` 在 [playQueue.ts](../src/renderer/core/player/playQueue.ts)。普通列表采用轻量序列与当前曲、相邻候选热缓存。缺失完整曲目时异步按 ID 读取，并在每个等待点核对 `beginListPlayback` 意图、列表版本、当前队列和最新播放尝试。启动恢复不应抢占主动点播。预览和预载不创建抢占式点播意图。[useWatchList.ts](../src/renderer/core/useApp/usePlayer/useWatchList.ts) 结合变更类型、成员状态和版本判断移除，`affectedIds` 包含当前曲并不等于当前曲已被删除。

普通连续切歌根据游标取得候选 ID，再获取完整歌曲并校验预加载。常规查找接近 O(1)，连续屏蔽、删除或跨轮时另计。预览、预加载与实际消费使用同一顺序，只有正式切歌才能推进游标。

### 7.2 必须保持的行为

| 模式或入口 | 约束 |
|---|---|
| 顺序播放、列表循环 | 保留曲尾停止与回绕区别，删除当前曲后按原锚点继续 |
| 单曲循环、禁止自动切换 | 区分手动切歌与自然结束 |
| 随机播放 | 复用已生成的当前轮、下一轮和上一轮历史，预览不重抽 |
| 心动模式 | 保留推荐队列、补充、换批、退出恢复与账号校验 |
| 稍后播放 | 同曲多次插播具有不同条目标识，拖动和移除只影响指定条目 |
| 下载列表 | 仅已完成任务参与普通播放，保留任务和原曲映射 |
| 临时播放 | 保留下载映射（解析 `LIST_IDS.TEMP` 歌曲时继续叠加 `tempListMeta.downloads`）、分页补充、最新点播意图及退出时的恢复处理 |

`PlaybackSequence` 仅持有 `ids: string[]`，不包含 `name`、`singer`。不应为了过滤不喜欢规则把 5 万首完整歌曲拉回渲染进程，而应由 Database Worker 按现有规则标准化歌曲和歌手，按 `(session, listId, listRevision, dislikeRulesRevision)` 计算并缓存受屏蔽 ID 集合（或直接提供跳过屏蔽后的候选查询）。单曲变化时只更新相关条目；规则整体变更时先使旧结果与预加载失效，再按需重建，重建期间对即将播放的候选做即时校验，防止播放已屏蔽歌曲。

### 7.3 点歌与预加载

[在线点歌入口](../src/renderer/components/material/OnlineList/usePlay.ts)当前会执行 `await getListMusics(defaultList.id)` 并在写入后按下标读取完整试听列表。先让 `addListMusics` 返回目标歌曲身份、提交版本和可定位信息（或结合调用方已持有的 `start` 曲目直接按 ID 起播），随即移除对 `defaultList.id` 的整表读取，逐步解除按下标读取整张歌单的依赖。

1. 发起点播时记录本次意图。目标已在列表中时按 ID 定位，跳过没有业务变化的写入。
2. 在具备取消和隔离能力后，并行准备地址和提交试听列表变更。准备阶段不得抢播、写入最近播放或推进队列。
3. 核实写入应答、缓存更新、最新点播意图及目标仍有效后再播放。失败或被新点播打断时释放此次资源。
4. 保留[临时列表接管](../src/renderer/core/player/listPlayback.ts)和[预载交接](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)对曲目、发行、音质、解析源、有效期、设备、账号和队列版本的约束。手动切歌复用备用播放器需独立验证。
5. 区分点击至开始加载、加载至 `playing`、实际音频输出三个阶段，避免将地址解析或音频设备延迟归因于数据库。

## 八、搜索

### 8.1 歌单内搜索

保留[现有搜索算法](../src/renderer/worker/main/list.ts)对歌名、歌手、专辑、非连续字符和相似度的匹配顺序，并将纯匹配与评分逻辑（子序列匹配、`similar` 和分级）抽至 `@common/` 共享模块。为消除渲染端 Web Worker 方案与 5.2 节 `searchPlaylistTracks` 接口的重复链路，建议由 Database Worker 直接执行 `searchPlaylistTracks` 并按会话、歌单、成员及可搜索字段版本缓存轻量搜索索引。匹配结果同时核对顺序版本，结果过多时按范围返回。仅将匹配结果摘要与定位信息返回 [SearchList.vue](../src/renderer/views/List/MusicList/components/SearchList.vue)，省去 5 万条字段经 Comlink → 主进程 → IPC → 渲染进程 → Web Worker 的多跳复制。

- 增删或更名时更新对应条目，纯排序变化复用已标准化文本并更新位置。
- `SearchList.vue` 不再依赖 `this.list[index]`，直接渲染返回的摘要；点击结果后通过 `getPlaylistTrackIndex` 确认最新位置并加载对应页面。
- 实施时需监控 5 万首冷建搜索索引对 Database Worker 写入线程的阻塞耗时；若出现明显写入排队，再分片让出或评估独立后台线程。
- 丢弃过期查询结果。现有万首搜索已在毫秒级，本轮先优化首次建立、复用和内存占用。跨歌单全文检索、拼音和 FTS5 另行评估。

### 8.2 在线聚合搜索

[歌曲与歌单共享的合并逻辑](../src/renderer/store/search/songlist/action.ts)默认使用 500 ms 窗口。建议以 150 ms 作为实验起点，沿用已有的取消和进度通知接口。

| 条件 | 行为 |
|---|---|
| 所有来源均已完成 | 立即发布最终结果 |
| 首批结果已足够填充可见区域且已接近稳定 | 结合 [search-results.md](search-results.md) 的同曲聚合与原位展开交互，避免单快源先到即提前发布导致二次重排抖动；仅在监测重排幅度可控时提前展示 |
| 达到窗口且已有有效结果 | 发布首批并结束首屏等待 |
| 窗口结束仍无有效结果 | 等待首个有效结果或全部完成 |
| 慢平台返回 | 邻近返回的慢平台可做短合并（如 50–100 ms），再合并发行、音源、分页信息和缺失歌曲，避免连续全量更新 |
| 用户已展开、选中或操作条目 | 保持已操作行的身份、位置及音源选择 |

四个来源分别在 60、75、100、120 ms 返回，第五个在 800 ms 返回的模拟中，135 ms 窗口将首批从 505 ms 提前至 137 ms。最终展示内容和分组仍应与同一查询一次性聚合一致。慢源全部失败、空结果、强制刷新和跨查询取消应遵循[搜索结果约定](search-results.md)。

## 九、设备同步与备份

### 9.1 数据版本

Database Worker 在提交成功后维护全库版本和歌单版本。需要跨进程重建时附加会话标识，避免新 Worker 的初始版本误命中旧缓存。版本只用于本机判断，设备间仍校验实际内容。

| 变更 | 失效范围 |
|---|---|
| 加入、删除、跨单移动 | 两端相应成员、顺序、数量和同步状态 |
| 拖动排序 | 顺序索引、受影响页面和队列位置 |
| 封面、时长变化 | 对应歌曲、可见摘要及包含该数据的快照 |
| 歌名、歌手、专辑变化 | 额外失效搜索字段及相关屏蔽判断 |
| 换源 | 旧 ID、新 ID、重复项位置、播放候选和来源编辑状态 |
| 来源快照或歌单名称、位置变化 | 相关同步内容及全库快照，即使歌曲集合不变 |
| 全量恢复、重开或 Worker 重建 | 重建版本上下文，丢弃无法证明仍有效的缓存 |

可按实际需要细分 `revision`、`orderRevision`、`metadataRevision`。不要让每个封面更新都触发重建整张顺序索引。

### 9.2 同一版本复用一次快照

[服务端广播](../src/main/modules/sync/server/modules/list/sync/localEvent.ts)已在同一批内共享发送快照。[设备确认](../src/main/modules/sync/server/modules/list/manage.ts)还会重新建立当前快照，且对不支持 `sourceListSync` 的旧设备会从磁盘重读整份快照 JSON 并重算 `withoutSourceSyncState` 后的 MD5，需重点优化这一段。

1. 以数据库会话、已提交曲库版本、来源状态范围及序列化格式区分快照。相同请求共享在途任务，成功后仅缓存 `{ key, legacyKey }` 和版本。只有仍指向当前版本且已持久化的键才能复用。需要完整数据的广播、历史键、旧端成员或时间差异核实、文件清理和重连恢复仍按需读取。按现有机制生成并校验快照，不能用缓存绕过设备确认。
2. 在一致的读取视图内获取数据与版本。快照保存成功后才可发布引用。没有已就绪的设备时，保留现有跳过广播的行为。
3. 收到设备确认时，仍核实对端真实内容、确认令牌和当前提交版本。版本未改变时可复用已验证快照。编辑在途、版本改变或缓存丢失时重新读取。
4. 在推进共同基线前再次排除过期确认。不得用本地版本号替代远端内容校验。
5. 限制快照持有量，优先缓存快照键和必要信息，避免为每台设备保留一份全库对象。

继续支持远端来源快照、首次合并、解除关联、手动加删、保留本地顺序、批量备份原子导入、断线重放及旧版消息。保持旧端可见的字段、数组顺序及摘要输入格式。后续可按歌单维护变化记录，具备双方能力协商和完整恢复路径后再考虑修改设备协议。

## 十、其他存储与后台任务

| 模块 | 处理原则 |
|---|---|
| 播放地址 | 保留内存与 SQLite 两级缓存、解析源版本、音质、有效期和写入序号 |
| 歌词 | 保留原始歌词、编辑结果和重置逻辑，避免覆盖用户修改 |
| 最近播放 | 保留 300 首去重历史和歌曲快照，删除原歌单后仍可使用 |
| 下载 | 保留独立任务状态、原曲、文件身份和完成恢复逻辑 |
| 不喜欢列表 | 复用标准化规则和成员集合，规则变化触发候选复核 |
| 换源候选 | 按需读取并控制过期数据，不混淆临时选择和持久换源 |
| 来源状态 | 保留独立的三方合并信息和备份恢复语义 |
| 临时列表 | 独立处理写入确认、接管、撤销、补页及退出恢复 |

[播放地址缓存](../src/renderer/core/music/urlCache.ts)可独立试验合并短期重复的使用时间更新、共享同条件解析和减少起播等待。清缓存、换源、取消和迟到响应不得回填旧结果。不能为提速牺牲下载完成记录或用户编辑的持久化保证。

[渲染端两个 Worker](../src/renderer/worker/index.ts)当前在[全局初始化](../src/renderer/core/globalData.ts)时一起创建。除搜索、导入、备份和本地文件解析外，普通 Worker（`window.lx.worker.main`）还被用于繁简转换 `langS2t`（[utils/index.ts](../src/renderer/utils/index.ts)）、本地/已下载音频的封面与歌词读取（`getMusicFilePic` / `getMusicFileLyric`）、歌单排序（`sortListMusicInfo`）和查重（`filterDuplicateMusic`）。建议在 [renderer/worker/index.ts](../src/renderer/worker/index.ts) 优先使用惰性属性或首次业务调用时创建的代理，分别缓存 `main` 和 `download`：普通 Worker 在首次调用上述能力时初始化，下载 Worker 在创建、恢复或删除未完成任务（需清理 `tempPath`）等真实操作时初始化。避免框架探测 `then`、符号或 Comlink 控制属性意外启动 Worker，保持方法、回调和取消语义。并发调用共享初始化结果，失败后给出可识别的错误，活动任务期间不能释放实例。

前期空库对照中，仅延迟下载 Worker 后主进程与主窗口私有内存合计约 132.5 MiB，两个都延迟后约 123.9 MiB。验收时还应记录首次使用的增加耗时、GPU 和辅助进程占用。

## 十一、缓存一致性与并发

### 11.1 统一提交与通知

沿用 [ListEvent](../src/main/event/ListEvent.ts) 和 [cacheWrites](../src/renderer/store/list/cacheWrites.ts) 对 IPC 应答与变更通知的关联。建议新增本地版本信息，示意如下。

```ts
interface PlaylistChange {
  listId: string
  previousRevision: number
  revision: number
  type: 'insert' | 'remove' | 'move' | 'update' | 'replace' | 'reset'
  affectedIds: string[]
  requestId?: string
}
```

事务内完成目标存在性、数据版本和用户确认条件检查，再提交成员、排序和来源编辑状态。成功后更新 Worker 索引、版本和渲染缓存。跨歌单事务按一次提交发布一组变化。超大变更可用 `reset` 和新版本代替传输全部 ID。

当前 [rendererListManage.ts](../src/renderer/store/list/listManage/rendererListManage.ts) 中 `moveListMusics`、`updateListMusics`、`clearListMusics`、`updateSourceListMusics` 与 `uncollectSourceList` 尚未接入 `cacheWrites`（缺少 `requestId` 确认）。在统一提交与版本通知改造时应一并补齐确认与版本契约。 对返回数量、布尔值及数组参数的调用保持原业务返回值，`requestId` 仅用于本机。一次请求对应多条通知时，最后一条或统一提交回执才表示本次操作已完整应用。无变化、操作失败、退出中断和跨设备更新均须单测。

- 连续版本按变更增量更新。重复通知不重复应用，但不能丢失对应请求的完成信号。
- 旧版本不得覆盖新结果。跳过版本或无法可靠定位时，只失效并重新获取受影响范围。
- 无数据变化的成功请求也必须完成原有确认流程，可返回明确的无变化结果。不能因省略通知而让调用方等待到超时。
- 应答与通知两者满足现有契约后，调用方才能读取已更新状态。退出打断时保留原有核对与恢复逻辑。
- 页面区分未加载、加载中、可用、确实为空和失败。缓存淘汰不能触发清队列、停止播放或空数据覆盖。

### 11.2 合并重复请求

按会话、歌单 ID、版本、范围及字段集合构造请求键。相同条件共享进行中的读取，完成或失败后移除在途记录。单个页面取消时只解除该页面的等待，没有其他使用方时才取消底层任务。

读回后检查会话、版本、目标页面和播放意图。写入失败时保持旧版本和旧缓存可用。写入已提交但通知丢失时应核对权威数据，不盲目重试可能产生重复副作用的操作。

## 十二、数据库迁移与回退

当前 [DB_VERSION](../src/main/worker/dbService/tables.ts) 为 6。[历史迁移测试](../tests/db-v5-migration.test.cjs)验证了 v4 读写升级后数据库、v6 再次启动保留旧端写入的路径。[结构校验](../src/main/worker/dbService/verifyDB.ts)按名称和 SQL 定义核对已有表及索引。旧版校验失败可能进入[移走原库再初始化](../src/main/app.ts)的流程，仅修改新版校验无法改变旧端行为。

### 12.1 v7 兼容升级

1. 保留 v1–v6 的迁移路线和旧表、旧索引的名称与定义。新建库和迁移库都使用同一份新增索引定义。当前 [migrate.ts](../src/main/worker/dbService/migrate.ts) 使用硬编码版本数组 `['1', '2', '3', '4', '5']` 和字符串比较 `version < '4'`（版本号升至两位数时字典序会出错），v7 升级时应改为整数版本解析与数值比较。
2. 在 v7 的 [db.ts](../src/main/worker/dbService/db.ts) 和 [migrate.ts](../src/main/worker/dbService/migrate.ts) 中显式拦截高版本数据库（`Number(version) > Number(DB_VERSION)`），直接抛出明确的版本过高错误，既不执行无意义的升级前备份，也不进入 `verifyDB === null` 触发 [app.ts](../src/main/app.ts) 移走原库并重建空库的分支，为后续 v8 演进与回退提前兜底。
3. 沿用[升级前备份](../src/main/worker/dbService/db.ts)，确保备份包含未写回主文件的 WAL 内容，并检查备份版本及完整性。备份失败时保留原库并停止升级。
4. 在[迁移事务](../src/main/worker/dbService/migrate.ts)中幂等建立排序索引并校验。成功后再更新版本。迁移异常抛出明确错误，避免落入普通结构损坏后的重建路径。
5. 检查历史歌单的缺失排序、重复关联、冲突位置和损坏元数据。旧端仍可能写入连续位置，按需分配新间隙。无可靠顺序依据时保留可诊断的兼容读取，不静默丢歌。
6. 用固定的 v4、v5、v6 结构和实际查询读写升级后的库，覆盖旧端新增、重排、删除、新版重开以及 `PRAGMA optimize` / `ANALYZE` 前后的查询计划回归检查。确认旧端再次写入后没有沿用旧会话的内存索引。

### 12.2 v8 去重迁移演练

先在隔离副本统计跨歌单同 ID 的数量、完整数据一致率、预估可省字节、索引额外体积及迁移峰值空间。低重复率曲库也要纳入对照。

```text
检查原库和可用空间 → 创建并核验完整备份 → 构建候选新库
→ 按旧版可见顺序复制歌曲和关联 → 逐单比对内容
→ 验证备份往返和新旧同步结果 → 验证回退转换 → 决定是否切换
```

逐单核对目录、位置、数量、有序 ID、完整元数据、平台扩展、换源、本地路径、临时列表和来源状态。另核对歌词、下载、最近播放、地址缓存、设备快照、数据库完整性与外键关系。迁移中断、磁盘不足或校验失败时，原库保持可用，不能以空库继续运行。

### 12.3 兼容性决策与退出条件

- v7 维持旧版同库直接读写能力，支持独立回退应用代码。
- 只要旧客户端仍需直接读写同一个文件，就不能删除旧结构，也不能留下过期的旧表供它读取。v8 在此期间只做隔离演练，不长期维护两份完整可写数据。
- v8 正式切换前要明确最低兼容客户端及回退方式。若结束同库降级支持，使用隔离文件路径，并验证从最新数据完整转换回旧格式的流程。单纯恢复升级前备份会丢失升级后的编辑。
- 新旧客户端跨设备同步和备份互通是独立契约，即使物理结构改变也必须继续验证。

## 十三、实施顺序

每项任务独立测量、验证和回退。任务编号只在本方案内使用。

| 编号 | 任务 | 优先级 | 复杂度 | 依赖 |
|---|---|---|---|---|
| 01 | 固定样本、性能基线、数据与顺序对照 | P0 | 低 | 无 |
| 02 | 稀疏排序、增量写入和重复添加 | P0 | 中 | 01 |
| 03 | v7 迁移、范围索引和查询计划 | P0 | 中 | 01 |
| 04 | 数据访问接口、版本管理、请求合并 | P0 | 高 | 02、03 |
| 05 | 成员、位置、顺序索引和缓存预算 | P0 | 高 | 04 |
| 06 | 分页列表、跨页选择、`VirtualizedList` 双 `rAF` 清理、摘要兼容 | P0 | 高 | 04、05，切换前集成 07 的按 ID 播放和 08 的列表搜索 |
| 07 | 按 ID 播放、启动恢复、播放游标与队列增量维护 | P0 | 高 | 04、05，按 ID 入口和启动恢复与 06 同批 |
| 08 | DB Worker 歌单搜索索引及在线聚合首批展示 | P1 | 中 | 04、05，在线部分可独立验证 |
| 09 | Worker 按需初始化和资源生命周期 | P1 | 中 | 01 |
| 10 | 点歌并行准备及预加载复用评估 | P1 | 高 | 04、07 |
| 11 | 设备确认期间的快照复用 | P1 | 高 | 04 |
| 12 | v8 歌曲数据共享、迁移与回退演练 | P2 | 很高 | 02–11 的稳定基线 |

| 交付批次 | 任务 | 进入下一批前的验收 |
|---|---|---|
| 第一批 | 01、02、03、09 | 常规置顶只写新增排序记录，旧版往返可用，Worker 延迟初始化无任务丢失 |
| 第二批 | 04、05、06、07 的按 ID 入口与启动恢复、08 的歌单内搜索 | 首屏不传整表，启动恢复、播放、红心、跨页搜索与菜单均可脱离完整数组，过期读取不会回填 |
| 第三批 | 07 的队列优化、08 的在线搜索、10、11 | 切歌与队列一致，慢源不打乱已操作结果，并发同步和退出恢复通过 |
| 第四批 | 12 | 量化去重净收益，完成新旧读写及恢复评估，明确兼容策略后决定切换 |

## 十四、测试与验收

### 14.1 数据与性能基准

扩展 [run-perf-benchmarks.cjs](../tests/run-perf-benchmarks.cjs)。使用固定随机种子、临时磁盘库和合成数据，覆盖 100、1,000、10,000、50,000 首单歌单及 10 万首以上总曲库。包括中英文混排、跨单重复、同 ID 不同元数据、本地文件、多音源、失效音源、空列表和历史格式。

同一硬件与构建模式下对比基线和候选，分开记录数据库读取、应用缓存命中、首次建索引、跨进程传输、界面首行和实际绘制。常规操作预热后建议至少 20 次采样，报告样本数、P50、P95、峰值内存、传输字节、变更行数及失败次数。首次启动、迁移和大库导入单列。避免与构建或大量并行测试争用 CPU。

- **数据库**：置顶、追加、中间插入、连续拖动、局部重排、重复加入、跨单移动、批量导入、深分页、旧查询计划及重开一致性。
- **内存与 IPC**：并发冷读合并、分页淘汰、内存预算、请求取消、完整 ID 读取、页面切换及连续打开 20 张大歌单。
- **播放与搜索**：顺序与随机切歌、长屏蔽段、预加载命中与失效、快速点播、搜索建立与增量更新、慢源及失败组合。
- **同步与迁移**：快照生成次数、设备数放大、兼容序列化、断线重放、WAL、备份冲突、磁盘不足、迁移中断和回退。

### 14.2 业务回归入口

| 模块 | 现有用例与重点 |
|---|---|
| 歌单和来源合并 | [列表操作](../tests/list-operations.test.cjs)、[来源合并](../tests/source-list-merge.test.cjs)、[来源数据库](../tests/source-list-sync-db.test.cjs)。核对增删、移动、换源、重复确认、旧歌单首次合并及解除关联 |
| 缓存与点播 | [LRU](../tests/p2-list-lru-cache.test.cjs)、[点播意图](../tests/player-list-intent.test.cjs)、[列表播放](../tests/heart-mode/list-playback.test.cjs)、[预载取消](../tests/preload-cancel.test.cjs)。核对淘汰、过期请求、乱序通知、无变化应答和退出 |
| 播放与心动 | [播放回归](../tests/heart-mode/playback.test.cjs)、[心动队列](../tests/heart-mode/queue.test.cjs)、[红心匹配](../tests/heart-mode/likeMatch.test.cjs)、[屏蔽重连](../tests/dislike-reconnect.test.cjs)、[预载交接](../tests/dual-instance-handoff.test.cjs)、[进度恢复](../tests/play-progress-persistence.test.cjs)、[心动桌面验收](../tests/heart-mode/electron.cjs)。核对五种模式、插播、补页、换批及退出恢复 |
| 搜索与界面 | [列表搜索](../tests/list-search.test.cjs)、[分批展示](../tests/search-staged-display.test.cjs)、[搜索导航验收](../tests/search-navigation.electron.cjs)、[工具栏导航验收](../tests/toolbar-navigation.electron.cjs)。核对匹配排序、发行分组、取消和滚动位置 |
| 备份与同步 | [备份](../tests/backup.test.cjs)、[来源备份](../tests/backup-source.test.cjs)、[设备快照](../tests/sync-snapshots.test.cjs)、[双实例同步](../tests/source-list-device-sync.electron.cjs) |
| 迁移与独立数据 | [数据库升级](../tests/db-v5-migration.test.cjs)、[播放地址](../tests/music-url-cache.test.cjs)、[歌词](../tests/lyric-db.test.cjs)、[最近播放](../tests/recent-plays.test.cjs)。另覆盖下载任务及文件映射 |

### 14.3 生产构建与平台验收

优先运行受影响的单项测试，跨模块集成后再使用仓库的统一入口。

```sh
npm run typecheck
npm run lint
npm test
npm run test:perf
```

在独立副本内运行 `npm run build` 和 `npm run test:electron`。构建脚本会清空输出目录，依赖应与目标 Electron 匹配。使用隔离资料目录、受控响应及测试音频，不接触个人曲库或真实下载。

在生产构建中快速拖至歌单末尾、跨页多选、执行批量编辑，在点歌时切页、在播放中同步或移除当前曲，反复启动与退出。观察焦点、键盘操作、滚动恢复、选择状态、空白行、错误反馈、超过 50 ms 的主线程任务、后台 CPU、各进程内存及首次使用延迟。分别记录 macOS、Windows、Linux 的结果，不跨平台推断通过。

## 十五、本轮范围

| 暂不实施 | 重新评估的依据 |
|---|---|
| 迁移到 LMDB 或 redb | 完成分页和索引后，同口径端到端测试仍能定位到数据库引擎瓶颈 |
| 引入 Redis 或其他独立服务 | 出现当前嵌入式单机架构无法承担的明确共享服务需求 |
| 全量歌曲常驻内存 | 有可量化的命中率收益和可接受的后台内存预算 |
| 全面重写搜索引擎 | 新增跨曲库检索要求，或现有匹配算法实测不达标 |
| 迁移 Tauri 或原生音频引擎 | 独立完成多平台资源、音频及兼容性对照 |
| 降低 SQLite 持久化保障 | 本方案不通过降低可靠性换取基准成绩 |

## 十六、交付建议

前三批交付 v7 的增量写入、按需读数、轻量内存索引、播放和同步改造。优先确认数据不丢失、旧客户端可回退、首屏与切歌耗时不再随完整歌曲对象数量显著增长。

第四批用隔离库验证 v8。只有在共享数据的净空间收益、读写性能、一致性和降级恢复都达到预期后，再决定物理结构切换。若重复率低或旧版同库兼容仍然必要，保留已经验证的 v7 路径。

## 十七、实施记录

### 17.1 实际落地范围

应用使用 SQLite v7。保留旧歌单、歌曲和排序表，新增两列范围索引。共享歌曲数据的 v8 结构仅存在于测试目录。没有切换数据库引擎或更改设备同步协议。

| 任务 | 实际实现与边界 |
|---|---|
| 01–03 数据与迁移 | [排序分配](../src/main/worker/dbService/modules/list/musicOrder.ts)使用步长 1024，顺次尝试现有间隙、64、256 和 1024 行窗口。必要时才整单归中。旧单首次编辑检查关联并按需修复。[迁移](../src/main/worker/dbService/migrate.ts)先核对版本，低版本经含 WAL 已提交数据的备份和校验后升级。过高版本拒绝打开。 |
| 04–05 查询与缓存 | [queryPlaylist](../src/main/worker/dbService/modules/playlistQueries.ts)统一提供摘要、分页、ID、单曲、批量曲目、位置和搜索。[临时触发器](../src/main/worker/dbService/libraryRevision.ts)在同一事务内记录变化，读取时生成连接内的版本。目录移动单独更新同步版本。客户端合并相同在途请求，写入以请求 ID 关联通知和应答，重复加入且无额外编辑意图时直接完成。 |
| 06 页面 | [歌单视图](../src/renderer/views/List/MusicList/playlistPages.ts)每页 100 条摘要，当前视图最多缓存 8 页，按估算字节淘汰。页面订阅期间额外保留最近两张歌单的首屏，每张最多 256 KiB。更新通知会使对应首屏失效。跨页选区、排序、查重和移动确认都校验版本。失效后重新选择，避免用旧下标写入。 |
| 07、10 播放 | [播放顺序](../src/renderer/store/player/sequence.ts)按需获取 ID、位置和屏蔽结果。[队列面板](../src/renderer/core/player/queueWindow.ts)只解析可见窗口。普通在线单曲可并行准备地址，确认写入及点播意图后再播放。临时列表和下载保留快照及映射。自然曲尾可交接预载实例，手动切歌仍按正式流程取源。 |
| 08–09 搜索与启动 | [匹配算法](../src/common/utils/playlistSearch.ts)由两个 Worker 共享。数据库 Worker 分片处理本地歌单，单曲变更只重读对应字段，重排和删除复用已有文本。连续版本缺失或同时改写多首时重新核对字段。歌曲与歌单聚合窗口改为 150 ms，全部返回时提前结束。两个渲染 Worker 在首次调用时启动。 |
| 11 同步 | [快照管理](../src/main/modules/sync/server/modules/list/manage.ts)按库版本合并生成请求，缓存当前摘要键、兼容键及文件版本。仍校验远端内容、确认令牌和本地版本，断线恢复会校验实际快照。 |
| 12 去重演练 | [隔离迁移](../tests/library-v8-fixture.cjs)核对同 ID 不同内容、写时复制、孤立记录、备份与反向恢复。候选库只写入测试临时目录。 |

版本仅用于当前连接的一致性校验，可合并多笔已经提交的修改。它不充当持久化日志或跨设备时钟。发生旧版本错误时作废在途结果，涉及删除和移动的写入需要重新核对目标。受保护的临时播放、写入交接以及旧接口整单返回值仍可能短期占用较多内存。数据库和渲染进程各自的完整歌曲缓存按每首约 1 KiB 折算为 8,192 首，实际堆占用会随元数据大小变化。

- **点播时序**。主动选定单曲会撤销此前尚未执行完的自动切歌。点播发起后原曲才结束时，先等点播结果，失败后仍可继续原队列。启动恢复跳过已删除的普通歌单。按下标定位遇到换版时最多重算一次，确定歌曲 ID 后只按该 ID 重试。
- **写入确认**。删除未命中、空调序、清空空歌单等操作经数据库确认无变化后直接应答，不发变更广播。来源同步的手动编辑意图也计入判断。普通歌单写入成功应答后，若 10 秒内仍缺少通知，窗口会使相关缓存和在途读取失效，通知页面和播放器重读，同时向调用方报告超时。旧通知不能再次应用，临时播放交接仍走原有核对与恢复流程。

### 17.2 本机验证结果

macOS arm64，Node 26.15.0，SQLite 3.54.1。使用固定种子 `20261226` 的临时磁盘库，共 10 万首独立歌曲、10.2 万条关联、25 张歌单。关库重开后逐单核对顺序与完整数据，25 张均一致，完整性检查通过。以下操作各采样 20 次，时间单位为毫秒。写入计入变更追踪和读取提交版本，不含 Electron 通知与绘制。

| 场景 | P50 | P95 | 最慢 | 说明 |
|---|---:|---:|---:|---|
| 5 万首置顶新增 | 0.0682 | 0.1103 | 0.2184 | 1 条歌曲和 1 条排序记录 |
| 重复添加 | 0.0073 | 0.0122 | 0.0328 | 0 条变更，库版本不变 |
| 追加 | 0.0558 | 0.0996 | 0.1014 | 1 条歌曲和 1 条排序记录 |
| 移至中间 | 2.60 | 4.96 | 13.56 | 连续插入同一区域，可能触发局部重排 |
| 跨单移动 | 0.26 | 1.35 | 1.48 | 来源和目标共同提交 |
| 每批导入 1,000 首 | 15.27 | 38.29 | 50.09 | 整批事务，峰值仍需留意 |
| Worker 返回整单 | 183.98 | 316.04 | 458.02 | 50,000 首，序列化约 11.70 MB |
| Worker 返回 100 条摘要 | 0.29 | 0.50 | 0.97 | 14,241 字节，首次调用另计 14.13 ms |
| Worker 返回 5 万个 ID | 1.21 | 1.88 | 2.06 | 首次调用 20.96 ms |
| Worker 万首搜索 | 1.73 | 3.40 | 4.05 | 首次调用 16.45 ms |
| Worker 5 万首搜索 | 5.85 | 14.07 | 16.37 | 首次调用 74.32 ms，按 512 条分片让出执行权 |

完整数组超过预算后不再常驻，强制整单读取可能比改造前更慢。常用的打开、定位、启动恢复和切歌已迁移。表中传输量使用 V8 序列化估算，不包含 IPC 信封。基准进程峰值 RSS 约 1,168 MiB，包含合成数据、预期结果、完整数组和 Worker，不能用作应用空闲内存。

[Electron 验收脚本](../tests/library-view.electron.cjs)使用隔离资料目录、隐藏窗口和本地合成曲目。每轮新建 5 万首歌单，待导入结束后首次点击，再交替打开空歌单和大歌单 20 次。三轮中每轮只取一次大歌单首屏，无整单读取。

| 轮次 | 首次点击到首行进入 DOM | 重复打开 P50 | P95 | 最慢 | 空歌单主进程与主窗口私有内存合计 |
|---|---:|---:|---:|---:|---:|
| 1 | 26.80 ms | 2.55 ms | 5.00 ms | 5.30 ms | 124.60 MiB |
| 2 | 27.50 ms | 4.60 ms | 6.00 ms | 9.00 ms | 124.67 MiB |
| 3 | 28.00 ms | 5.00 ms | 6.60 ms | 6.90 ms | 126.44 MiB |

首屏与重复打开的中位数达到建议目标，重复打开仍高于前期约 2 ms 的热缓存样本。空歌单内存有一轮高于 125 MiB。大批量写入后立即切页且同时运行其他任务时，开发过程曾观测到 62.1 ms 的首行延迟。隐藏窗口时间不含可见窗口最终绘制，三轮样本也不足以给出稳定的冷启动 P95。

[播放回归](../tests/library-playback.test.cjs)中，5 万首歌单预热后 100 次候选计算 P50 为 0.0005 ms，P95 为 0.0010 ms。只测候选选择，不含建索引、取源、解码和音频设备。在线聚合的 150 ms 采用[受控时钟](../tests/search-staged-display.test.cjs)验证，未测真实网络延迟。

### 17.3 v8 取舍和复测

[候选布局基准](../tests/library-v8-benchmark.test.cjs)使用 4 张各 25,000 首的合成歌单。低重复组有 3,437 条可复用关联，两个布局分别节省约 10.5% 和 12.2%。高重复组有 61,875 条可复用关联，分别节省约 42.5% 和 44.2%。空间差额同时受表结构和索引影响。两组的 64 行局部移位中，普通 rowid 表 P50 约 0.07 ms，WITHOUT ROWID 表约 0.21 ms，前者写入的 WAL 也较少。没有使用个人曲库估算重复率。当前保留 v7，待真实重复分布、峰值空间及旧端同库兼容要求明确后再决定是否切换。

在第十四节的隔离环境中可复测。最后一条需要该副本已完成生产构建并安装匹配 Electron 的 SQLite 绑定。

```sh
npm run test:perf -- --full
LX_LIBRARY_V8_FULL=1 node -r ./tests/heart-mode/register.cjs --test tests/library-v8-benchmark.test.cjs
node tests/library-view.electron.cjs --full
```

Apple M5 上的类型检查、项目 lint、1,222 项 Node 测试及隔离生产构建通过。7 组 Electron 回归全部通过，包括 17 个播放场景、5 万首歌单跨页移动与删除、菜单操作、搜索导航、双实例同步、歌词窗口隔离与自定义音源取消。搜索菜单的指针操作先等缩放过渡结束，避免点击时目标仍在移动。

本轮覆盖 macOS 本机、合成音频、模拟音源和隔离双实例。Windows、Linux、真实声卡输出、真实断电和磁盘耗尽未做实机验收。迁移失败和空间不足采用故障注入验证。
