# LX Music Desktop 技术架构与性能优化方案

**P0–P2 共 13 项已实现，分支 `perf/optimization-plan`** · 基于个人定制版 `v0.0.11`（`package.json` 版本未修改）及后续提交 `577cd4ee` · 数据库版本 `4` → `6`

后续改动见[曲库与性能优化方案](library-optimization-plan.md)及[运行性能任务清单](runtime-optimization.md)。

保留 Electron、Vue 3、TypeScript 和 SQLite，沿用现有产品定位、界面风格与操作习惯。方案分 **3 个阶段、13 项任务**，优先保证播放正确、数据可恢复，再根据测量结果决定性能改造的范围。

- **P0（01–05）** 分别处理弱网跳播、预加载取消、SQLite 增量索引、歌词写入和歌单内搜索。
- **P1（06–11）** 评估数据库与进度写盘开销，改善五平台聚合搜索、地址缓存、设备切换和连续播放。
- **P2（12–13）** 优化首屏和后台资源，分步收紧进程权限，完善构建与持续集成。

## 阅读导航

- [目标与测量口径](#目标与测量口径)
- [目标架构](#目标架构)
- [第一阶段（P0）播放稳定性与数据正确性](#第一阶段p0播放稳定性与数据正确性)
- [第二阶段（P1）持久化、搜索与播放体验](#第二阶段p1持久化搜索与播放体验)
- [第三阶段（P2）资源占用、安全边界与工程效率](#第三阶段p2资源占用安全边界与工程效率)
- [暂不纳入主路线图（按需触发）](#暂不纳入主路线图按需触发)
- [实施顺序与版本建议](#实施顺序与版本建议)
- [验证与回退](#验证与回退)

## 目标与测量口径

下表为建议目标。已复现的缺陷先补回归用例，性能改造在各任务实施前采集对应基线。使用同一台机器、同一构建模式和同一组数据比较，分别记录冷启动、热启动、缓存命中与未命中。报告样本数、中位数和第 95 百分位耗时（P95）。

| 指标 | 建议目标 | 测量方式 |
|---|---|---|
| 本地歌曲起播 | P95 ≤ 200 ms | 从发出播放指令到当前资源首次触发 `playing`，排除旧资源事件 |
| 预加载命中的切歌间隔 | P95 ≤ 150 ms | 自然播完到下一首 `playing`，另测实际输出间隙与爆音 |
| 弱网恢复 | 不主动跳过音乐片段 | 模拟断流，记录中断位置、主动定位请求及恢复后的播放位置 |
| 预加载资源清理 | 取消后释放媒体资源，旧任务不能写回 | 分开检查取源请求、媒体下载、监听器、等待中的 Promise 和缓存写入 |
| 聚合搜索首批结果 | 不被最慢平台长期阻塞 | 四个平台已返回有效数据、第五个平台仍等待时，首批结果可操作 |
| 重复搜索 | 有效期内避免重复请求 | 分别统计平台调用与 HTTP 请求，验证补查、强制刷新、取消和总超时预算 |
| 万首歌单模糊搜索 | 计算耗时 P95 ≤ 20 ms | 区分 Worker 计算、数据传输和结果渲染耗时，另测长串不匹配输入 |
| 大型歌单滚动 | 60 Hz 屏幕下接近 60 FPS | 固定窗口、字体与滚动距离，记录掉帧、长任务和可见行数 |
| 歌词和地址查询 | 按 ID 查询走索引且无重复堆积 | 检查 SQLite 查询计划、Prepared Statement 复用、批量读取耗时与行数 |
| 主进程写盘与退出 | 避免周期性阻塞，正常退出保留最后进度 | 开启 `player.isSavePlayTime`，记录事件循环延迟，在节流窗口内退出并重启核对 |
| 启动速度与内存 | 同等条件下争取缩短首屏耗时 20% | 记录首屏可操作时间、打开多歌单与隐藏到托盘后的内存和 CPU |
| 数据兼容性 | 现有数据、设置和同步能力完整 | 使用旧库副本升级、重启并进行双实例同步验证，明确降级约束 |

媒体事件只能反映播放状态。判断是否达到采样级无缝播放，需要再检查实际音频输出。性能记录只保留阶段耗时、结果类型和计数，排除登录凭据、完整播放地址及个人搜索内容。

## 目标架构

沿用当前多窗口与 Worker 分工，直接在现有模块上理清职责边界，暂不为近期无计划引入的原生引擎做重型抽象。

```text
LX Music Desktop
├── 界面
│   ├── Vue 3、TypeScript、Vue Router（按需加载）
│   ├── 统一歌曲表格、虚拟列表
│   └── 播放栏、按需拆分的重型弹窗与播放详情、桌面歌词
├── 业务服务
│   ├── 播放控制、队列、音源选择与换源
│   ├── 聚合搜索、分阶段展示、歌单管理、红心与账号
│   └── 下载与设备同步
├── 音频播放（现有 plugins/player 与 core/player 边界收敛）
│   ├── 播放尝试编号、定时器与弱网缓冲恢复
│   ├── 预加载取消与双实例交接（双 MediaElementSource 拓扑）
│   └── HTMLAudioElement、按需启用的 Web Audio、设备选择与增益控制
├── 数据与缓存
│   ├── L1 内存缓存（LRU + TTL，含歌单内存上限）
│   ├── L2 SQLite（增量索引、歌词去重、地址缓存隔离，按测量结果调优）
│   └── 进度持久化（渲染端提交、主进程串行写入、退出前确认）
├── 网络服务
│   ├── musicSdk 收口内部重试并透传 AbortSignal / cancel
│   ├── 请求去重、并发、总超时预算与错误分类
│   └── 保留平台适配器，评估渲染进程从 needle 迁移到 undici
└── Electron 基础设施
    ├── 主进程、Preload、IPC
    ├── 数据库 Worker、计算 Worker、下载 Worker
    └── 自定义音源隔离窗口（收紧边界与沙盒评估）
```

在现有单机与设备同步场景下，继续使用 SQLite、内存缓存、IPC 和 WebSocket。暂不引入 Redis、Kafka、Elasticsearch 或额外的微服务集群。

## 第一阶段（P0）播放稳定性与数据正确性

### 1.1 弱网缓冲恢复（01）

**已完成**（分支 `perf/optimization-plan`）。

[进度处理](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)在缓冲满 3 秒后使用 [`getRandom(3, 6)`](../src/common/utils/common.ts) 向前定位 3–5 秒，上限 6 不包含在内。恢复播放时，`clearBufferTimeout()` 又会提前清空原位置。模拟中即使关闭「出错自动跳过」，第 60 秒遇到缓冲也可能跳至第 63 或 65 秒。

实际实施结果：
- 在 [state.ts](../src/renderer/store/player/state.ts) 新增 `recovery` 状态（`paused`、`stalledAt`、`restorePlayTime`、`refreshes`）与互斥定时器 `scheduleRecovery` / `clearRecoveryTimer`，统一收口 [action.ts](../src/renderer/core/player/action.ts)、[usePlayerEvent.ts](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)、[usePlayProgress.ts](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts) 和 [usePlayEvent.ts](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts)。
- 完全移除随机前跳；缓冲满 1 秒提示、5 秒检查进展、10 秒无进展刷新地址；单次故障加载超时、媒体错误和持续断流共用 2 次刷新预算；实际播放推进后重置预算；自动跳过关闭时不切歌，开启时等待 5 秒最终延迟。
- 缓冲时歌词和进度暂停，播放栏、快捷键和系统控件仍允许用户暂停。暂停会撤销恢复任务并拦截迟到的媒体事件。定时停止也会取消未完成的取源与点播，避免旧操作重新起播。
- 验收：[player-buffering-recovery.test.cjs](../tests/player-buffering-recovery.test.cjs) 24 项通过，`npm run test:heart` 218 项通过（同步调整 [playback.test.cjs](../tests/heart-mode/playback.test.cjs) 中“资源加载超时、音频错误与缓冲超时共用连续失败计数”用例的新计时断言），主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

1. 统一检查[取源](../src/renderer/core/player/action.ts)、[媒体事件](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)、[加载超时及错误重试](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts)与进度恢复的定时器。一次故障只允许一条恢复流程推进，刷新地址产生的新播放尝试继承剩余重试预算。
2. 收到 `waiting` 后保存播放尝试编号和最后有效进度，移除随机跳转。当前 `waiting` 也会发送 `pause` 状态通知，需单独识别用户的暂停意图，避免缓冲流程取消自身。
3. 检查实际播放进展。原连接自然恢复后取消定时器，不再额外定位。长时间无进展时刷新地址，新资源可定位后从保留位置继续。用户在等待期间拖动进度条时，以最新位置为准。
4. 刷新失败后遵循现有换源边界。聚合曲目只在已确认的同一录音候选中尝试，普通单曲沿用已有规则。
5. 全部失败后按「出错自动跳过」决定是否切歌。用户主动暂停、停止、切歌或清空队列时，终止旧任务并忽略迟到的媒体事件。

| 参数 | 建议初值 |
|---|---:|
| 显示缓冲提示 | 1 秒 |
| 无进展检查 | 5 秒 |
| 持续无进展后刷新地址 | 10 秒 |
| 同一次故障的地址刷新上限 | 2 次 |
| 允许自动跳过时的最终等待 | 5 秒 |

上述参数用于首轮实验。合并计算取源、媒体加载与缓冲的总等待时间，避免多层重试叠加。

**验收**覆盖第 0 秒、曲中、曲尾、未知时长、短暂断流和持续断流。关闭自动跳过后不能自行切歌。等待中主动暂停，再收到旧资源的 `playing` 也不能恢复播放。缓冲、换源和预加载不重复写入最近播放。普通队列、临时插播和心动模式都要验证。

### 1.2 预加载取消与资源清理（02）

**已完成**（分支 `perf/optimization-plan`）。

[预加载模块](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)的 `resetPreloadInfo()` 重置状态并递增 `generation`，但没有释放媒体资源或结束正在等待 `canplay` / `error` 的任务。另一个时间差发生在[在线取源](../src/renderer/core/music/online.ts)内部，地址可能在预加载方检查代次前就已提交缓存写入。

实际实施结果：
- 新增取消辅助 [cancellation.ts](../src/renderer/core/music/cancellation.ts)，将可选 `AbortSignal` 透传至 [music/index.ts](../src/renderer/core/music/index.ts)、[online.ts](../src/renderer/core/music/online.ts)、[utils.ts](../src/renderer/core/music/utils.ts)、[download.ts](../src/renderer/core/music/download.ts) 和 [local.ts](../src/renderer/core/music/local.ts)。
- 取消后立即停止重试与换源通知，并在 `saveMusicUrl` 前再次核对 `!signal?.aborted`；共享 `getOtherSourcePromises` 仅解除当前消费者等待，不影响其他消费者；独占底层请求在中止时调用 `cancelHttp()`。
- 自定义音源的 `cancelHttp()` 按请求 ID 取消 IPC 等待。脚本窗口通过异步上下文中止该次取源发起的 `lx.request`，保留并行的正式播放请求。见[自定义音源取消回归](../tests/user-api-cancel.electron.cjs)。
- [usePreloadNextMusic.ts](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts) 取消时中止在途请求、移除监听器、释放音频元素（`pause()`、`removeAttribute('src')`、`load()`）并以 `'cancelled'` 结束等待，不触发刷新或覆盖新任务状态；补齐 `stop` 事件与卸载清理。
- 验收：[preload-cancel.test.cjs](../tests/preload-cancel.test.cjs) 18 项通过，`npm run test:heart` 218 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

- **取源。** 在重置、卸载和开始新预加载前使旧任务失效。底层支持取消时中止无其他消费者的请求。不能中止时停止后续重试，忽略迟到的结果。将有效性检查传到缓存写入前，避免已取消任务发起写入。任务 09 再处理跨任务的写入顺序。
- **媒体下载。** 解绑本次监听器，让等待中的 Promise 明确以取消结束，取消不触发刷新或换源。对仍归预加载任务所有的元素执行 `pause()`、`removeAttribute('src')` 和 `load()`。已经交接给正式播放的元素由播放器负责释放。
- **验收。** 分别在等待地址、等待媒体就绪、刷新地址时切歌、改队列、清空或卸载。确认旧媒体下载停止、监听器和等待任务数量回落，旧结果不会写缓存、误播或清除新任务的状态。共享请求仍可供其他消费者使用。

### 1.3 SQLite 增量索引与兼容迁移（03）

**已完成**（分支 `perf/optimization-plan`）。

[表定义](../src/main/worker/dbService/tables.ts)中，`music_url` 和 `lyric` 缺少按 ID 查找的索引。歌单歌曲表已有 `(id, listId)`，而[读取整个歌单](../src/main/worker/dbService/modules/list/statements.ts)主要按 `listId` 过滤。建议 v5 仅新增以下非唯一索引。

```sql
CREATE INDEX idx_music_url_id ON music_url(id);
CREATE INDEX idx_lyric_lookup ON lyric(id, source, type);
CREATE INDEX idx_music_list_lookup ON my_list_music_info(listId, id);
```

实际实施与磁盘实测（项目 `better-sqlite3`，WAL 临时磁盘库，同机同数据）：
- 升级 `DB_VERSION = '5'`，保留旧表及旧索引定义不变，兼容旧版 v4 `verifyDB`。
- [db.ts](../src/main/worker/dbService/db.ts) 在迁移前使用 `VACUUM INTO ?` 生成包含 WAL 已提交内容的一致性备份，并执行 `PRAGMA quick_check` 与版本校验；备份或验证失败时抛出异常并终止启动，[app.ts](../src/main/app.ts) 弹窗提示且不移动或重建原库。
- [migrate.ts](../src/main/worker/dbService/migrate.ts) 将 v1–v4 升级、幂等创建三条索引、结构核对（失败回滚）和版本更新放在同一事务中。

| 场景（磁盘 WAL，`better-sqlite3`） | v4 基线（P50 / P95） | v5 索引后（P50 / P95） | 查询计划变化 |
|---|---:|---:|---|
| 1 万条播放地址，查询 400 次 | 25.49 / 25.80 ms | 0.44 / 0.60 ms | `SCAN` → `SEARCH USING INDEX idx_music_url_id` |
| 1 万条歌词，查询 400 次 | 58.35 / 58.55 ms | 0.54 / 0.68 ms | `SCAN` → `SEARCH USING INDEX idx_lyric_lookup` |
| 10 万条歌单记录，30 次读 500 首 | 1.88 / 2.00 ms | 0.28 / 0.32 ms | `SCAN` → `SEARCH USING COVERING INDEX idx_music_list_lookup` |
| 批量写入 12 万行耗时 / 文件体积 | 244.74 ms / 16.73 MB | 285.55 ms / 19.96 MB | +16.7% 写耗时 / +3.23 MB |

- 验收：[db-v5-migration.test.cjs](../tests/db-v5-migration.test.cjs)、[source-list-sync-db.test.cjs](../tests/source-list-sync-db.test.cjs) 和 [recent-plays.test.cjs](../tests/recent-plays.test.cjs) 共 35 项通过（含 WAL 脏页备份、备份冲突保留原库、事务回滚、v4 兼容读写及重复启动），主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

**保留旧索引。** `index_my_list_music_info` 和 `index_music_info_other_source` 虽与对应的唯一约束同列同序，但 v4 的[结构校验](../src/main/worker/dbService/verifyDB.ts)逐项检查旧表和索引的名称及 SQL 定义。内存库验证中，仅新增三条索引时旧校验通过，删除两条旧索引后失败。校验失败会进入[移走原库并重新初始化的流程](../src/main/app.ts)。新版放宽校验也无法改变旧客户端的行为。

**迁移步骤**

1. 迁移前建立并验证包含 WAL 已提交内容的一致性备份。备份失败时停止迁移，保留原库。启动时的异常库搬移流程不能替代迁移前备份。
2. 在[迁移逻辑](../src/main/worker/dbService/migrate.ts)中保留 v1–v3 到 v4 的升级路径，再从 v4 升至建议的 v5。新增索引、结构核对和版本更新放在同一事务中，新建库与升级库共用定义。任务 04 的歌词写入修复独立验证和提交。
3. 保持旧版依赖的表、索引名称和定义不变。冗余索引清理延后至读写收益明确且旧版兼容要求解除后再评估。

**已有实验。** 使用项目的建表和查询语句、Node.js 内存 SQLite 3.55.0 和合成数据，结果如下。前两行是 5 轮批量查询的中位数，最后一行是 30 次单次查询的中位数。

| 场景 | 当前结构 | 增加索引后 |
|---|---:|---:|
| 1 万条播放地址，查询 400 次 | 59.52 ms | 0.16 ms |
| 1 万条歌词，查询 400 次 | 60.45 ms | 0.20 ms |
| 10 万条歌单记录，读取其中 500 首 | 2.06 ms | 0.38 ms |

以上只反映 SQL 执行耗时。正式验收使用项目的 `better-sqlite3` 和磁盘临时库，检查 `EXPLAIN QUERY PLAN`、批量写入耗时、数据库体积、迁移失败回滚和重复启动。用副本验证新库初始化、各旧版本升级、旧版重新打开及再次升级，核对歌单顺序、最近播放、歌词和同步快照。

### 1.4 歌词去重与写入（04）

**已完成**（分支 `perf/optimization-plan`）。

[原始歌词保存](../src/main/worker/dbService/modules/lyric/index.ts)直接插入新行，[在线歌词刷新](../src/renderer/core/music/utils.ts)可能反复写入相同类型。已有编辑记录时，按类型执行 `UPDATE` 可能因新增翻译或罗马音尚无对应行而更新零行。

实际实施结果：
- 保持 `lyric` 表非唯一索引 `idx_lyric_lookup` 不变，兼容旧版 v4 重复写入。
- 在 [dbHelper.ts](../src/main/worker/dbService/modules/lyric/dbHelper.ts) 实现幂等事务去重 `deduplicateLyrics(db)`（仅在检测到重复键时按 `(id, source, type)` 保留最大 `rowid`），并于 [db.ts](../src/main/worker/dbService/db.ts) 初始化校验通过后调用（升级与旧版回写后重开均自动去重）。
- [statements.ts](../src/main/worker/dbService/modules/lyric/statements.ts) 增加按类型删除语句并给查询加上 `ORDER BY rowid ASC`；`rawLyricAdd/Update` 和 `editedLyricAdd/Update/UpdateAddAndUpdate` 均改为单事务内按本次传入类型（含显式空字符串）先删后插，未传字段保持原样，修复编辑歌词无法新增翻译/罗马音/逐字歌词的缺陷。
- 验收：[lyric-db.test.cjs](../tests/lyric-db.test.cjs) 5 项及全部数据库用例共 40 项通过（覆盖事务回滚、幂等去重、编辑重置回退及 v4 重复写入后重开 v5 去重），主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

**采用普通索引和事务内按类型替换。** 内存库验证了两个限制。普通索引无法支持以三列为冲突目标的 [SQLite UPSERT](https://www.sqlite.org/lang_upsert.html)。改建唯一索引虽然能通过旧版结构校验，却会使[旧版原始歌词插入](../src/main/worker/dbService/modules/lyric/statements.ts)在重复写入时违反唯一约束。

- **历史数据。** 按 `(id, source, type)` 分组清理重复行。旧表没有时间戳，以最大 `rowid` 近似选择最后插入的记录。先验证备份和去重前后各组保留的内容。清理在独立事务中执行，失败回滚，可重复运行。
- **后续写入。** 同一次保存放在一个事务内。只对本次提供的类型按三列删除旧行并插入新行，分别处理 `raw` 和 `edited`。未提供的字段保持原样，明确提供的空字符串遵循已有保存语义。删除整组或重置编辑歌词走显式删除入口。
- **验收。** 重复刷新不增加同一键的行数。只更新原文不会丢失翻译、罗马音或逐字歌词。已有编辑记录能新增类型，重置编辑后能恢复原始歌词。失败中断不留下半组数据。使用旧版重复写入后再升级，验证仍能读取并重新去重。

### 1.5 大型歌单内搜索（05）

**已完成**（分支 `perf/optimization-plan`）。

[搜索窗口](../src/renderer/views/List/MusicList/components/SearchList.vue)使用了失效的 `item.songmid` 键，每次非空查询都传输整份列表，并一次渲染所有命中项。[搜索 Worker](../src/renderer/worker/main/list.ts)拼接含多个 `.*` 的正则进行模糊匹配，长串不匹配时存在回溯风险。候选较多时，逐项插入排序也会退化。

实际实施与同机实测结果：
- Worker 改为线性子序列匹配 + 单轮 `similar` 评分 + 稳定降序排序，保留原有优先级与同分顺序，并新增容量 10 份歌单的 LRU 缓存 `searchListMusicCached`（命中仅传 ID/版本/关键词，未命中仅传轻量投影字段）。
- [useListInfo.js](../src/renderer/views/List/MusicList/useListInfo.js)、[index.vue](../src/renderer/views/List/MusicList/index.vue) 和 [useSearch.js](../src/renderer/views/List/MusicList/useSearch.js) 维护单调 `listVersion`，定位与延迟 600 ms 播放前均按歌曲 ID 核对。切换歌单、取消滚动、页面卸载或新的点播会使旧请求失效。
- [SearchList.vue](../src/renderer/views/List/MusicList/components/SearchList.vue) 改用 `id` 键和 46 px 固定行高 [VirtualizedList](../src/renderer/components/base/VirtualizedList.vue)，新增 `searchRequestId` 丢弃过期异步结果，保留方向键、Enter、Esc、Ctrl/Command+F、悬停与滚动定位。

| 场景（同机计算耗时，P50 / P95） | 优化前 `searchListMusic` | 优化后 `searchListMusic` | 缓存命中 `searchListMusicCached` |
|---|---:|---:|---:|
| 1,000 首，大量同分 | 0.57 / 1.21 ms | 0.24 / 0.68 ms | — |
| 5,000 首，大量同分 | 8.16 / 8.51 ms | 0.72 / 1.05 ms | — |
| 10,000 首，大量同分 | 74.03 / 83.18 ms | 1.47 / 2.19 ms | 1.02 / 1.17 ms |
| 10,000 首，混合匹配 | 31.36 / 32.04 ms | 3.34 / 3.75 ms | 0.45 / 0.47 ms |
| 10,000 首，长串不匹配 | > 10,000 ms（正则回溯卡死） | 2.15 ms（含造表 5.82 ms） | — |

- 验收：[list-search.test.cjs](../tests/list-search.test.cjs) 8 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。实机视觉与行高交互待在 P0 Electron 阶段核对。

1. 改用 `:key="item.id"`，通过线性子序列扫描筛选模糊候选。沿用原相似度评分，统一评分后稳定降序排序，保留歌名、歌手、专辑和模糊匹配的优先级与同分原顺序。若评分仍是瓶颈，先验证剪枝前后结果一致。
2. 由[父组件](../src/renderer/views/List/MusicList/index.vue)传入歌单 ID 和当前展示数据的版本。首次查询、版本变化或 Worker 缓存被淘汰时传入检索字段。列表增删、原地编辑、排序、换源、同步或筛选范围变化时更新版本。
3. 缓存命中后只传列表标识、版本和关键词，返回歌曲 ID 及位置。点击播放前按当前展示列表再次核对身份。
4. 复用[虚拟列表](../src/renderer/components/base/VirtualizedList.vue)，保留方向键、Enter、Esc、Ctrl/Command + F、滚动定位和键盘焦点。
5. 查询带请求序号。清空、关闭、切换歌单或重新输入后，旧结果不能覆盖当前状态。

**已有实验。** 在内存中将排序替换为一次稳定排序，以下 4 组合成数据的结果 ID 和顺序均与原实现一致。每组预热后取 5 次计算的中位数，未计入 Worker 传输和 DOM 渲染。

| 场景 | 当前排序 | 稳定排序 |
|---|---:|---:|
| 1,000 首，大量同分 | 0.50 ms | 0.39 ms |
| 5,000 首，大量同分 | 5.88 ms | 1.39 ms |
| 10,000 首，大量同分 | 83.53 ms | 2.97 ms |
| 10,000 首，混合匹配 | 5.62 ms | 2.10 ms |

**验收**覆盖零命中、重名不同版本、长文本不匹配、快速输入后清空、同词切换歌单、原地编辑、移动歌曲和缓存淘汰后重查。比较结果顺序，分别测量计算、传输与可操作时间。跨全部本地歌单搜索有明确需求时再评估 SQLite FTS5。

## 第二阶段（P1）持久化、搜索与播放体验

### 2.1 预编译语句复用与 SQLite 参数评估（06）

**已完成**（分支 `perf/optimization-plan`）。

[播放地址查询](../src/main/worker/dbService/modules/music_url/statements.ts)等路径会反复执行 `db.prepare()`。优先测量高频查询的编译次数和总耗时。对有收益的固定 SQL 按数据库连接复用 Prepared Statement，关闭或重建连接时释放缓存。通过不同库交替初始化验证不会跨连接复用。

实际实施与实测结果：
- 新增 [statementCache.ts](../src/main/worker/dbService/statementCache.ts) 按 `(dbConnection, sql)` 在 `WeakMap<Database, Map<string, Statement>>` 中缓存预编译语句，并在 [db.ts](../src/main/worker/dbService/db.ts) 关闭/重建/退出时显式清理；全部 7 个模块（`music_url`、`lyric`、`list`、`download`、`dislike_list`、`music_other_source`、`recentPlay`）已接入，兼容仅 stub `getDB()` 的测试桩。
- 10,000 次 `music_url` 查询（内存库基准）：总耗时 `54.85 ms → 5.01 ms`（-90.9%），P50 `3.79 µs → 0.42 µs`，P95 `12.63 µs → 0.54 µs`。磁盘 WAL 库 `url10k`：`46.65 / 48.84 ms → 10.26 / 10.31 ms`；`lyric10k`：`61.71 / 74.09 ms → 38.36 / 38.86 ms`；`list200`（每页 500 行）：`48.31 / 49.84 ms → 49.34 / 49.57 ms`（行反序列化主导）。
- 默认 PRAGMA 实测：`journal_mode=wal`、`synchronous=1`、`busy_timeout=5000`、`temp_store=0`、`cache_size=-16000`。对比实验（`list200` P50/P95，写入 3 万行，RSS）：默认 `49.88 / 50.39 ms`、`58.8 ms`、`79.5 MB`；`temp_store=MEMORY` 为 `50.55 / 51.12 ms`、`56.2 ms`、`88.5 MB`；`cache_size=-32000` 为 `49.49 / 50.60 ms`、`56.6 ms`、`88.6 MB`；`temp_store=MEMORY + cache_size=-64000` 为 `50.61 / 51.47 ms`、`56.4 ms`、`88.6 MB`。无明确收益且多占约 9 MB RSS，保留默认参数。
- 验收：[db-statement-cache.test.cjs](../tests/db-statement-cache.test.cjs) 及全部数据库测试共 44 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

[数据库初始化](../src/main/worker/dbService/db.ts)显式启用了 WAL。当前安装的 `better-sqlite3` 默认配置已包含 WAL 下的 `synchronous=NORMAL`、5,000 ms 超时和 `cache_size=-16000`。先在实际打包版本的临时库读取 `journal_mode`、`synchronous`、`busy_timeout`、`temp_store` 和 `cache_size`，再决定是否调整。

**验收**分别比较语句缓存和参数变更前后的查询、批量写入、锁等待、内存峰值及出错恢复。只有确认存在瓶颈时才试验 `temp_store=MEMORY` 或更大的页缓存。无明确收益时沿用默认参数，单独记录各项结果。

### 2.2 进度写盘与退出保存（07）

**已完成**（分支 `perf/optimization-plan`）。

[渲染端进度](../src/renderer/store/player/playProgress.ts)通过两秒节流合并更新。[主进程接收端](../src/main/modules/winMain/rendererEvent/data.ts)收到 `save_data` 后调用 [Store](../src/main/utils/store.ts) 同步序列化、写临时文件并重命名。模拟中，第 62 秒退出前主进程只收到第 61 秒进度。仅在主进程刷盘无法补回尚未发送的值。

实际实施与实测结果：
- [store.ts](../src/main/utils/store.ts) 新增 `setAsync`（合并写入 + 有上限等待 + 单并发串行原子写临时文件重命名 + `immediate` 立即落盘 + 失败删临时文件保留完整旧文件）、`flush` 与 `flushAllStores`；同步 `set()`/`override()` 与在途异步写入安全协调。
- 50 次连续进度更新的事件循环延迟实测：同步写入 `5.39 ms`（基线 `5.63 ms`）→ 异步合并写入 `0.04 ms`。
- [playProgress.ts](../src/renderer/store/player/playProgress.ts) 与 [heartResume.ts](../src/renderer/core/player/heartResume.ts) 均支持可取消定时器与退出立即提交；主动清空立即删除并阻断旧定时器回写；其他低频配置保留原同步保存语义。
- [app.ts](../src/main/app.ts)、[winMain/main.ts](../src/main/modules/winMain/main.ts) 与 [autoUpdate.ts](../src/main/modules/winMain/autoUpdate.ts) 统一接入幂等 `flushBeforeQuit(timeoutMs=2000)`，覆盖普通退出、关闭最后一个窗口和更新重启，隐藏到托盘不触发；超时或写盘失败记录警告并放行退出。
- 普通进度写入期间若发生切歌或清空，退出前继续提交最新快照。更新安装失败后恢复托盘设置，重新退出时再次保存。[退出保存回归](../tests/play-progress-persistence.test.cjs)覆盖临时磁盘文件、清空后重播和安装失败重试。

1. **先测写盘成本。** 开启保存进度，区分序列化、文件写入和主进程事件循环延迟。优先改造高频进度路径，保留其他设置和账号数据原有的保存语义。
2. **合并并串行写入。** 对同一文件只保留最新待写快照，限制最长等待时间。按顺序写临时文件后原子替换。主动清空播放记录时使旧任务失效，并确认清空结果已持久化，避免旧写入覆盖新状态。
3. **正常退出前先提交。** 在渲染窗口销毁前取消节流定时器，发送最新待保存进度或清空标记。主进程确认接收，等待在途写入完成，提交最新快照，成功后才确认保存完成并继续退出。写入失败或等待超时时保留最后一份完整文件，明确报告未保存。
4. **区分退出路径。** 普通退出、关闭最后一个窗口并退出、重启更新都要在窗口仍可通信时触发提交。隐藏到托盘不算退出。[Electron 的退出事件](https://www.electronjs.org/docs/latest/api/app#event-before-quit)在不同路径下顺序不同，`app.exit()` 不触发 `before-quit`。强制退出或异常终止仅保证可读取上一次成功落盘的状态。

**验收**覆盖两秒节流窗口内退出、异步写入中退出、连续退出请求、主动清空后立即退出、更新重启、写入失败和保存进度关闭。重启后逐项核对曲目、队列与进度，清空后不能恢复旧曲目。

### 2.3 网络请求与分平台缓存（08）

**已完成**（分支 `perf/optimization-plan`）。保持 `needle` + `tunnel` + `needleUrlPlugin` 链路，Undici 迁移待代理/编码兼容性独立验证后再评估。

实际实施结果：
- [request.js](../src/renderer/utils/request.js) 的 `httpFetch` 支持 `AbortSignal`（提前取消不发请求、进行中调用 `abort`、结算后清理监听器）。
- 每次请求尝试拥有独立的取消信号。并发子请求部分失败时，先中止其余子请求，再按原总时限和错误类型决定是否重试。
- 收口 `kw`、`kg`、`tx`、`wy`、`mg` 五平台 `musicSearch` / `songList` / `leaderboard` 的内部递归重试并逐层透传 `signal`；网易云空结果补查复用同一信号与总超时预算，取消后不再补查；保持 `searchForLike` 和心动限流逻辑不变。
- 新增 [platformCache.ts](../src/renderer/store/search/platformCache.ts)（分类型 TTL 与 LRU 上限、总超时预算、瞬时读错误最多 1 次重试、引用计数进行中去重、`force` 代次防旧覆盖），并接入 [search/music/action.ts](../src/renderer/store/search/music/action.ts)、[search/songlist/action.ts](../src/renderer/store/search/songlist/action.ts)、[leaderboard/action.ts](../src/renderer/store/leaderboard/action.ts) 和 [songList/action.ts](../src/renderer/store/songList/action.ts)。
- 聚合与单平台共享同一份分平台缓存：两次相同的五平台查询仅调用 5 次平台适配器（原 10 次），聚合切单平台直接复用缓存（同步更新 [search.test.cjs](../tests/heart-mode/search.test.cjs) 中 2 处旧调用次数断言）；部分失败非强刷重试仅补请求缺失来源，全部刷新失败保留旧列表。
- 验收：[search-request-cache.test.cjs](../tests/search-request-cache.test.cjs) 15 项、[toolbar-refresh.test.cjs](../tests/toolbar-refresh.test.cjs) 18 项、[needle-url.test.cjs](../tests/needle-url.test.cjs) 2 项、候选/热搜 6 项、`npm run test:heart` 218 项、主/渲染进程 `tsc` 与修改文件 `eslint` 全部通过。

**现状**

1. 多个平台在搜索适配器内部递归重试，调用方拿不到完整的取消句柄。按首次请求之后的额外尝试计数，[tx](../src/renderer/utils/musicSdk/tx/musicSearch.js) 最多重试 5 次（共 6 次请求），[kg](../src/renderer/utils/musicSdk/kg/musicSearch.js)、[mg](../src/renderer/utils/musicSdk/mg/musicSearch.js) 和 [kw](../src/renderer/utils/musicSdk/kw/musicSearch.js) 最多各重试 2 次（共 3 次请求）。
2. 主进程通过 [Undici](../src/common/utils/request.ts) 使用连接池和 `AbortSignal`。渲染进程的 [Needle 与 Tunnel](../src/renderer/utils/request.js) 还依赖 [needleUrlPlugin](../build-config/utils.js) 构建补丁。
3. [歌曲搜索](../src/renderer/store/search/music/action.ts)与[歌单搜索](../src/renderer/store/search/songlist/action.ts)的聚合模式没有复用单平台缓存。当前模拟测试中，相同条件连续搜索两次，五平台聚合共调用 10 次，单平台只调用 1 次。

**先统一请求行为，再评估更换 HTTP 客户端。** 在 `musicSdk` 的搜索、歌单和排行适配器内移除重复的递归重试，向调用方透传 `AbortSignal` 或取消函数。按一次业务操作分配总超时预算，重试及[网易云空结果补查](../src/renderer/utils/musicSdk/wy/musicSearch.js)都计入预算。取消后不再启动补查，保留[红心匹配](../src/renderer/store/heartMode/likeMatch.ts)的独立查询及限流暂停规则。

迁移到 Undici 或主进程代理前，分别核对连接复用、代理配置、编码和各平台响应兼容性。下表为首轮实验值。

| 请求 | 建议超时 | 重试上限 | 优先级 |
|---|---|---|---|
| 当前歌曲地址 | 按音源契约 | 2 次 | 最高 |
| 用户主动搜索 | 8 秒 | 1 次 | 高 |
| 歌单详情 | 10 秒 | 1 次 | 高 |
| 歌词、封面 | 8 秒 | 1 次 | 中 |
| 下一首预加载 | 10 秒 | 1 次 | 低 |
| 后台匹配 | 8 秒 | 遵循限流策略 | 低 |

- 相同请求共享进行中的 Promise。单个视图退出只撤销自身订阅，最后一个消费者离开后再取消底层请求。
- 对不支持中止的适配器，丢弃过期结果并停止后续重试。限流时遵循服务端提供的等待时间。
- 只对可安全重复的读取操作做有限重试。登录、收藏、红心等写入结果不明时先核实状态。

**分平台缓存。** 保存各平台原始结果，展示时再按现有规则聚合。

| 内容 | 建议有效期 | 建议容量 |
|---|---:|---:|
| 歌曲搜索 | 5 分钟 | 100 组 |
| 歌单搜索 | 10 分钟 | 50 组 |
| 搜索建议 | 2 分钟 | 100 组 |
| 热门搜索 | 30 分钟 | 按平台 |
| 排行榜 | 10 分钟 | 按榜单 |
| 在线歌单详情 | 5 分钟 | 50 组 |

缓存键包含平台、关键词、类型、页码、每页数量和影响结果的筛选条件。账号相关数据按会话隔离。按 LRU 淘汰并设总内存上限。失败结果不能作为成功空列表缓存。主动刷新绕过旧缓存，旧请求晚返回时不得覆盖刷新后的内容。

**验收**分别统计平台调用和底层 HTTP 请求。有效期内两次相同的五平台查询，全部成功时共调用 5 次平台适配器。计入首次请求、补查和重试后，HTTP 次数可能更多。验证超时和取消能中止支持取消的底层请求，取消后不再重试或补查，部分失败时普通重试只请求缺失来源。强制刷新重新请求应查平台，全部失败保留旧列表与分页。

### 2.4 聚合搜索分阶段展示（08）

**已完成**（分支 `perf/optimization-plan`）。

现有聚合逻辑等待 `Promise.all` 结束。隔离模拟中，四个平台已成功、第五个平台仍等待时，首次搜索仍显示零行。

实际实施结果：
- 歌曲与歌单聚合搜索（[search/music/action.ts](../src/renderer/store/search/music/action.ts)、[search/songlist/action.ts](../src/renderer/store/search/songlist/action.ts)）引入默认 `500 ms` 首批合并窗口（支持 `mergeWindowMs` 与 `onProgress`）：窗口内全部返回则一次性展示；到期已有非空有效结果则先行展示并增量合并慢源；到期仍无非空结果则等待首批非空或全部结束。
- `ListInfo` / `SearchListInfo` 增加 `queryToken` 区分新查询与同查询增量更新；强制刷新保持旧列表直至有效新结果到达，四种语义（`success`/`partial`/`failed`/`stale`）完整保留。
- [Search/MusicList/useList.ts](../src/renderer/views/Search/MusicList/useList.ts) 与 [Search/SongListList/useList.ts](../src/renderer/views/Search/SongListList/useList.ts) 在首批到达即清除 loading；用户已操作后保留原行序并将慢源新增项追加至末尾，按成员 ID 重映射手选发行/音质、红心目标及展开行位置。
- [OnlineList/index.vue](../src/renderer/components/material/OnlineList/index.vue) 透传 `queryToken` 至 [SongTable](../src/renderer/components/material/SongTable/index.vue)，[useSelection.ts](../src/renderer/components/material/SongTable/useSelection.ts) 与 [useSongMenu.ts](../src/renderer/components/material/SongTable/useSongMenu.ts) 在同一查询增量合并时按原歌曲成员重新定位选区、Shift 锚点与打开的菜单。合组后选区去重，新查询时清空选区并关闭菜单。
- 验收：[search-staged-display.test.cjs](../tests/search-staged-display.test.cjs) 10 项及全部搜索回归测试共 74 项通过、`SongTable` `queryToken` 保留验证通过，`npm run test:heart` 218 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

建议从发起搜索开始设置 400–600 ms 首批合并窗口。平台全部提前完成时立即显示。窗口结束时若已有有效结果，先展示这些结果。仍无有效结果则继续等待首批非空返回或全部结束。

| 示例时刻 | 预期行为 |
|---|---|
| 200 ms | 第一个平台返回，短暂合并相近的响应 |
| 500 ms | 已有多个来源，展示可操作的首批结果 |
| 3,500 ms | 慢平台返回，补充来源、版本和缺失歌曲 |

上述时间仅为模拟场景。实现时遵循[歌曲与歌单搜索结果约定](search-results.md)。

- 区分新查询与同一查询的增量更新。当前[搜索视图](../src/renderer/views/Search/MusicList/useList.ts)会在列表替换时重置手选、展开和多选，需要先处理该行为。
- 使用稳定的分组身份和成员 ID 关联选择。合组后保留已选发行、音质、红心目标、当前行、展开区、选区和滚动锚点。
- 用户尚未操作时，所有平台结束后的分组、排序及分页与现有一次性聚合保持一致。用户已操作时，避免正在点击的行移动。若合组存在选择冲突，延后应用影响该行的重排。
- 已播放、已插播和已加入队列的项目沿用操作当时的播放方案。补入来源不能改变当前播放或扩大同录音换源范围。
- 保留「成功空结果」「部分失败」「全部失败」「已过期」四种语义。刷新期间保留旧内容，快速切词、翻页、返回和切换平台不得回写过期结果。

**验收。** 使用可控的五源响应次序，验证首批可操作时间、慢源补齐、手选后合组、跨平台红心、批量操作目标、强制刷新、分页恢复和全部失败。歌曲与歌单搜索分别验证。

### 2.5 播放地址缓存与写入顺序（09）

**已完成**（分支 `perf/optimization-plan`）。

目前[地址缓存](../src/renderer/utils/ipc.ts)以歌曲 ID 和音质生成键，库表只保存 `id` 与 `url`。建议按实际平台、实际曲目、实际音质和解析服务版本区分缓存。以下为内部记录草案。

实际实施结果：
- 数据库升级至 `DB_VERSION = '6'`（保留旧 `music_url` 表与 `idx_music_url_id`，兼容 v4/v5 `verifyDB`），新增独立表 `music_url_cache`（主键 `(musicId, source, quality, providerId, providerRevision)`，含 `resolvedAt`、`expiresAt`、`lastUsedAt`、`requestSeq`），[migrate.ts](../src/main/worker/dbService/migrate.ts) 支持 v1–v5 幂等事务升级至 v6。
- [urlCache.ts](../src/renderer/core/music/urlCache.ts) 保留 200 条内存记录，持久化到 SQLite。自定义源初始化成功后按脚本内容指纹确定 `providerRevision`，脚本未变时可跨启动命中。每次重载单独标识在途任务，脚本变更后旧地址失效。未知有效期保持 `null`，过期按未命中处理。
- 统一 [online.ts](../src/renderer/core/music/online.ts)、[utils.ts](../src/renderer/core/music/utils.ts) 和 [local.ts](../src/renderer/core/music/local.ts) 按实际返回曲目与音质写入；渲染端检查当前音源与取消状态，数据库按渲染会话和地址键核对 `requestSeq`，防止迟到的预加载覆盖新地址。主窗口重建后允许新会话从头计数。见[音源生命周期回归](../tests/user-api-lifecycle.test.cjs)。
- 缓存统计与清理同步覆盖 `music_url_cache` 和旧 `music_url` 两张表；旧 `music_url` 行按未命中处理。
- 验收：[music-url-cache.test.cjs](../tests/music-url-cache.test.cjs) 11 项及全部数据库/预加载测试共 75 项通过，`npm run test:heart` 218 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

```ts
interface MusicUrlCache {
  musicId: string
  source: string
  quality: string
  providerId: string
  providerRevision: string
  url: string
  resolvedAt: number
  expiresAt: number | null
  lastUsedAt: number
}
```

1. 统一[在线取源](../src/renderer/core/music/online.ts)和[换源、降档逻辑](../src/renderer/core/music/utils.ts)中的缓存读写。地址只归属实际返回的曲目和音质。
2. 解析服务明确提供的有效期到达后不再使用。未知有效期保留 `null`，结合已确认的地址失效和失败统计再制定复用策略。保持现有只返回 URL 的自定义音源契约。
3. 发起请求时固定解析服务 ID、版本和请求序号。切换服务或更新同一自定义源时使旧版本失效。强制刷新绕过缓存。按最终资源键在提交写入时核对版本和序号，拒绝已取消或晚于新结果到达的旧写入，不能只在渲染端取源完成后检查。
4. 优先新增独立缓存表（如 `music_url_cache`），保留旧 `music_url` 表及旧版依赖的索引。无法确认来源或版本的旧地址按未命中处理。设置中的缓存统计和清理同步覆盖新旧表，避免清理后读回旧地址。
5. 先完善 L1 内存和 L2 SQLite。观测 Chromium Disk Cache 命中率与封面缓存效果，[暂不自建音频文件缓存](#暂不纳入主路线图按需触发)。

**验收**覆盖同曲不同音质、不同发行、换源、降档、源更新、已过期和未知有效期。专门模拟同一解析版本下旧预加载先发起、正式刷新先成功、旧响应最后到达，最终只能读到新地址。检查切源后的隔离、命中后起播成功率、刷新次数、额外请求量和旧客户端读写兼容性。

### 2.6 设备输出与双实例预加载（10–11）

沿用[播放器](../src/renderer/plugins/player/index.ts)、[播放队列](../src/renderer/core/player/playQueue.ts)及现有控制逻辑，明确状态与定时器、音效链、设备切换、预加载交接的职责。暂不为原生引擎增加额外抽象。

#### 输出设备与音效共存（10）

**已完成**（分支 `perf/optimization-plan`）。

当前[播放设置](../src/renderer/views/Setting/components/SettingPlay.vue)、[均衡器](../src/renderer/components/common/SoundEffectBtn/BiquadFilter.vue)和[卷积混响](../src/renderer/components/common/SoundEffectBtn/AudioConvolution.vue)等入口对高级音频功能与自定义输出设备有互斥限制。调整时同步核对[设备冲突提示](../src/lang/zh-cn.json)及其他语言版本。

实际实施结果：
- [plugins/player/index.ts](../src/renderer/plugins/player/index.ts) 新增 `canAudioContextSetSinkId()`、`getActiveMediaDeviceId()` 和 `ensureAdvancedAudioOutput()`；支持 `AudioContext.setSinkId()` 时（将 `'default'` 归一化为 `''`）自定义输出设备可与均衡器、混响、声像、变调、可视化和最大声道数共存，不支持时保留原重置确认与提示。
- [useMediaDevice.ts](../src/renderer/core/useApp/usePlayer/useMediaDevice.ts) 落实安全失败策略：手动切换失败保留原有效设备并提示（绝不静默回退并保存 `'default'`）；切歌继承或启动缺设备时保留选择、暂停并提示；设备移除按 `player.isMediaDeviceRemovedStopPlay` 决定立即暂停或允许切换；连续切换仅提交最后一次有效选择。
- 防爆音增益渐变实验：普通播放绝不创建 `AudioContext`；仅在 Web Audio 已启用且运行中时，软暂停先执行 20 ms 线性淡出再暂停，快速恢复/停止/设备移除立即取消渐变（设备移除与停止零延迟）。真实耳机插拔波形与听感待实机复测。
- 验收：[media-device-sound-effect.test.cjs](../tests/media-device-sound-effect.test.cjs) 9 项、[audio.test.cjs](../tests/heart-mode/audio.test.cjs) 6 项及 `npm run test:heart` 218 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

普通播放继续使用媒体元素的 `setSinkId()`。启用 Web Audio 时先检测 [AudioContext.setSinkId()](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/setSinkId) 的可用性及设备权限，等待目标输出就绪后再接通音频。分别验证首次创建音效链、已有音效链切换设备和关闭音效后的实际输出。仅在验证通过的路径移除强制重置和对应提示。

[设备选择逻辑](../src/renderer/core/useApp/usePlayer/useMediaDevice.ts)目前在部分失败路径回退并保存默认设备。建议按场景区分。

| 场景 | 目标行为 |
|---|---|
| 手动选择失败 | 保留原有效设备并提示，原设备也不可用时暂停 |
| 切歌继承指定设备失败 | 保留用户选择并暂停提示，不自动从默认设备出声，不触发换源或跳歌 |
| 耳机拔出或设备移除 | 遵循 `player.isMediaDeviceRemovedStopPlay`。开启时先暂停，关闭时沿用用户允许的正常设备切换行为 |
| 创建或切换音效链失败 | 保留可用的原输出路径，无法保证输出设备时暂停，不以默认扬声器试播 |
| 连续选择设备或同时切歌 | 只提交最后一次有效选择，旧请求的成败不能改变输出或设置 |

**防爆音实验。** 当前暂停时调用 `audio.pause()`，设置新播放资源时会重建元素。先比较两种场景的实际输出波形和听感。仅在已启用 Web Audio 且确认存在突变时试验 15–30 ms 的增益渐变。避免为普通播放强制创建 AudioContext。连续暂停、恢复或切歌时取消旧渐变，设备移除需要立即静音时不延迟。无明确改善则保持原路径。

#### 双实例预加载与交接（11）

**已完成**（分支 `perf/optimization-plan`）。

完成任务 02、09、10 后，测量当前切歌间隔和浏览器缓存复用情况，再验证双实例交接的收益。

实际实施结果：
- [plugins/player/index.ts](../src/renderer/plugins/player/index.ts) 新增备用播放实例与 `prepareStandbyResource` / `activateStandbyResource` / `releaseStandbyResource`；启用 Web Audio 时每个媒体元素仅创建一次 `MediaElementAudioSourceNode` 并以独立通道增益切换（A=0、B=1）；普通播放绝不创建 `AudioContext`。
- [usePreloadNextMusic.ts](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts) 记录经校验的预加载快照（曲目/发行/音质/解析源/版本/过期时间/输出设备/队列版本/账号），提供 `consumeReadyPreload`，任何失效条件均释放备用元素并回退正式取源。
- [action.ts](../src/renderer/core/player/action.ts) 与 [usePlayer.ts](../src/renderer/core/useApp/usePlayer/usePlayer.ts) 仅在自然播完切歌（排除手动切歌、错误跳过与刷新）时尝试交接，并保持首次有效 `playing` 只记一次播放记录、旧元素迟到事件全部丢弃。
- 模拟取源延迟 15 ms 实测：单实例切歌 `21.69 ms` → 双实例预加载交接 `0.17 ms`（未重复取源）。真实 Electron 音频输出间隙与内存占用待实机复测。
- 验收：[dual-instance-handoff.test.cjs](../tests/dual-instance-handoff.test.cjs) 及相关专项测试共 96 项通过，`npm run test:heart` 218 项通过，主/渲染进程 `tsc` 与修改文件 `eslint` 通过。

- 启用 Web Audio 时，每个媒体元素只创建一次 `MediaElementAudioSourceNode`。A、B 分别连接自己的通道增益，再汇入现有频谱、均衡器、变调、混响、声像和主增益链。普通播放保留不创建音效链的路径。
- 播放器 A 播放当前歌曲，B 在曲尾约 10 秒时静音预载下一首。预载不推进正式播放位置或队列，不写最近播放，不触发心动历史。
- 预加载和正式播放共用解析规则。核对手动换源、[临时播放候选](../src/renderer/core/music/playbackSources.ts)、实际发行、音质、解析服务版本和输出设备。
- 当前歌曲结束时重新确认待播项、队列版本、账号和资源有效性。保留[点播请求校验](../src/renderer/core/player/listPlayback.ts)及[列表缓存写入确认](../src/renderer/store/list/cacheWrites.ts)，不能提前按旧行号切歌。
- 校验通过后先确认正式队列选择、绑定播放尝试与事件监听、核对起始位置和设备，再启动 B 并恢复目标音量。首次有效的 `playing` 只记录一次。解绑并释放或重置 A，忽略其迟到事件。资源不匹配时释放 B，按现有路径重新取源。
- 手动切歌、修改音源或音质、插播、排序、删除下一首、更改不喜欢规则、切换随机模式、心动模式换批或退出、换号、清空队列及地址过期，都要触发重新校验与旧预加载取消。

**高级音频能力（双实例稳定后按需评估）。** 无缝播放（用连续音频测试样本核对实际输出间隙、重复帧与丢帧）、淡入淡出（默认关闭并与无缝播放分开验证）、ReplayGain（优先读取本地已有响度元数据，检查削波）。

**验收**在[普通队列](play-queue.md)和[心动模式](heart-mode.md)分别测试上表各场景、自然结束、快速切歌、预加载失败、缓存变更、更新歌单和改选音源。验证无漏播、错播、重复计数或意外外放。分别比较增益渐变与双实例交接的听感、预加载命中率、P95 切歌间隔、重复请求字节和内存。双实例收益不足时保留单实例播放，设备选择与增益实验分别决定是否交付。

**P1 阶段 Electron 隔离回归验收（macOS）：** 适配测试桩对任务 09（`winMain_get_music_url_cache` / `getMusicUrlCache` 与 L1 缓存刷新版本）、任务 07（测试强退前显式等待 `winMain_before_quit_flush` 落盘确认）和任务 10（`AudioContext.setSinkId` 支持时不再弹互斥确认框）的新契约后，`npm run test:heart:electron`（16/16 阶段）、`node tests/search-navigation.electron.cjs songs`、`node tests/toolbar-navigation.electron.cjs` 和 `node tests/source-list-device-sync.electron.cjs`（16/16 双实例同步场景）全部通过。

## 第三阶段（P2）资源占用、安全边界与工程效率

### 3.1 首屏、后台资源与本地导入（12）

**已完成（12a + 12b）**（分支 `perf/optimization-plan`）。

12a 实际实施结果：
- 首屏拆包：[router.ts](../src/renderer/router.ts) 将 7 个业务路由改为动态懒加载（保留根路径 `/` 空占位）；[components/index.js](../src/renderer/components/index.js) 将 11 个重型非首屏弹窗/浮层移出同步 `require.context` 并改为 `defineAsyncComponent`；[PlayDetail/index.vue](../src/renderer/components/layout/PlayDetail/index.vue) 将评论组件拆为异步 chunk（首次打开才加载，并通过 `commentReady` 保证首次挂载后正常触发数据请求）。
  - 产物实测：`dist/renderer.js` `1.86 MiB` → `1.39 MiB`（`-25.3%`），入口 `renderer` `2.01 MiB` → `1.46 MiB`（`-27.4%`），首屏 CSS `155 KiB` → `78.1 KiB`（`-49.6%`）。注：`App.vue` 仍直接挂载部分浮层，对应分包可能在启动时异步拉取。
- 后台资源：[AudioVisualizer.vue](../src/renderer/components/common/AudioVisualizer.vue) 监听 `visibilitychange`，隐藏时停止 RAF，恢复可见且播放中时仅重启单条循环；桌面歌词频谱保持独立。
- 空间声像：[plugins/player/index.ts](../src/renderer/plugins/player/index.ts) 为 `stopPanner()` 补齐 `if (panner)` 防护并导出 `isPannerRunning()`；[useSoundEffect.ts](../src/renderer/core/useApp/usePlayer/useSoundEffect.ts) 仅在播放中且开启音效时运行定时器，暂停/停止/错误/关闭音效时停止，最小化到托盘播放时继续运行。
- 本地导入：[worker/main/list.ts](../src/renderer/worker/main/list.ts) 实现默认并发 6（限 `[1, 8]`）的并发读取及 2000 条 `(path, mtimeMs, size)` LRU 元数据缓存，保持输入顺序与重复项、隔离单文件失败且不缓存失败。
  - 60 个临时 WAV 实测：冷导入 `49.82 ms` → `32.06 ms`（`-35.6%`），重复导入 `11.76 ms` → `0.19 ms`（`-98.4%`）。
- 验收：[p2-resources-import.test.cjs](../tests/p2-resources-import.test.cjs) + `list-search.test.cjs` 13 项、`npm run test:heart` 218 项、主/渲染进程 `tsc`、`eslint` 和 `npm run build`（14.47s）通过。

12b 实际实施结果：
- 新增 [listManage/cache.ts](../src/renderer/store/list/listManage/cache.ts)，为渲染端 `allMusicList` 与数据库 Worker [dbService/modules/list/index.ts](../src/main/worker/dbService/modules/list/index.ts) 的 `musicLists` 增加默认上限 `12` 的有界 LRU 淘汰；淘汰后回读均经 IPC/SQLite 重新加载（不把未加载当作空歌单）。
- 保护集合：渲染端始终保护 `LOVE`、`TEMP`、当前展示列表（`List/index.vue`）、`playInfo.playerListId`、`playMusicInfo.listId`、`tempPlayList` 涉及列表以及并发编辑/同步中的引用计数锁定列表；DB Worker 始终保护 `DEFAULT`、`LOVE` 与当前操作涉及列表。
- 从在线结果点播时，试听列表从读取、写入确认到播放器接手全程受保护。其他歌单全部受保护时允许短暂超过容量，释放后重新执行淘汰。
- 15 个歌单 × 5,000 首（75,000 首）实测：渲染端堆内存增量 `27.11 MB`（15 份驻留）→ `21.68 MB`（12 份封顶，`-20.0%`）。
- 验收：[p2-list-lru-cache.test.cjs](../tests/p2-list-lru-cache.test.cjs) 及相关 DB/搜索测试 40 项、`npm run test:heart` 218 项、主/渲染进程 `tsc` 与 `eslint` 通过。

| 范围 | 现状与改动 | 验收 |
|---|---|---|
| 首屏 | [全局组件](../src/renderer/components/index.js)使用同步 `require.context`，[路由](../src/renderer/router.ts)也同步引入页面。先分析产物，再按需拆分播放详情、评论、音效及其他非首屏弹窗，懒加载设置和下载页 | 比较冷启动到首屏可操作的耗时及首次访问各页的成本。恢复上次页面不额外加载排行榜，保留导航和滚动位置 |
| 频谱绘制 | [桌面歌词频谱](../src/renderer-lyric/components/common/AudioVisualizer.vue)已按需拉取[频谱数据](../src/renderer/core/lyric.ts)。[主窗口频谱](../src/renderer/components/common/AudioVisualizer.vue)根据可见性停止或恢复绘制 | 主窗口隐藏时不再主动绘制，恢复时只启动一个循环。独立歌词窗口可见时仍正常显示 |
| 空间声像 | [播放器的 `startPanner()`](../src/renderer/plugins/player/index.ts)定时更新实际音频输出。暂停、停止或关闭效果时停用定时器，恢复播放时按设置重启 | **最小化到托盘仍在播放时，继续执行已开启的空间声像效果。** 对比前后台听感、定时器数量及 CPU 占用 |
| 本地导入 | [元数据读取](../src/renderer/worker/main/list.ts)目前串行执行。试验 4–8 个并发任务，按路径、修改时间和大小复用已验证的结果 | 比较大批量导入耗时与内存，保持输入顺序，覆盖单文件失败、修改后重导和重复导入 |

**歌单缓存。** [渲染进程](../src/renderer/store/list/listManage/rendererListManage.ts)会复用 `allMusicList`，并在[移除歌单](../src/renderer/store/list/listManage/action.ts)时删除对应条目，目前缺少容量淘汰。[数据库 Worker](../src/main/worker/dbService/modules/list/index.ts)也持有 `musicLists` 缓存。分别测量两端及搜索 Worker 的常驻内存，再按收益设置上限。

- LRU 只淘汰可重建且未在使用的条目。同时保护当前展示列表、原播放队列所属列表、当前曲目实际所属列表、临时插播列表、编辑中及待同步的列表。[插播期间两种播放索引](../src/renderer/store/player/action.ts)可能来自不同列表。
- 缓存缺失时重新加载并核对版本，避免把未加载当作空歌单。对比连续打开至少 10 个大歌单后的内存、切换耗时和超过 50 ms 的主线程任务。
- 验收时在 A 歌单播放，插播 B 的歌曲，浏览多个大歌单触发淘汰，再核对当前曲目、返回 A 后的下一首与播放索引。覆盖编辑、同步和淘汰后重新搜索。

### 3.2 安全边界（13）

**已完成（13a + 13b）**（分支 `perf/optimization-plan`）。

13a 实际实施结果：
- 新增纯校验模块 [requestGuard.js](../src/main/modules/userApi/renderer/requestGuard.js) 并接入 [userApi preload.js](../src/main/modules/userApi/renderer/preload.js)：仅允许 `http:`/`https:`，拦截 `localhost`、`*.local`、loopback、RFC1918、CGNAT、link-local、组播/保留 IPv4、混淆 IPv4、私有/保留 IPv6 与 IPv4 映射 IPv6（注：不含 DNS 解析后的地址检查）；超时取整并限制为 60 秒；响应上限 5 MiB（同时校验 `content-length`、流式分块字节和 `resp.raw` 长度）；禁止自动重定向（`follow_max: 0`）；修复 `handleShowUpdateAlert` 原逻辑缺陷。
- 沙盒评估：自定义源 `preload.js` 当前仍依赖 Node.js `crypto`、`zlib`、`Buffer` 与 `needleRequest`/`tunnel`，故暂保持 `sandbox: false`；全量沙盒化需先将网络与加密能力迁至主进程或 utilityProcess 代理。
- GPU 沙盒：[main/app.ts](../src/main/app.ts) 仅在 `process.platform == 'linux'` 时自动追加 `disable-gpu-sandbox`，macOS/Windows 默认启用（仍保留显式命令行覆写）；macOS Electron（`search-navigation.electron.cjs songs`）已验证正常启动通过。
- 验收：[user-api-security.test.cjs](../tests/user-api-security.test.cjs) 14 项、主进程 `tsc`、`eslint`、`npm run build`（13.74s）及 macOS Electron 冒烟通过。Windows/Linux GPU 沙盒行为待实机核验。

13b 实际实施结果：
- 新增类型化沙盒预加载桥 [winLyric/preload.ts](../src/main/modules/winLyric/preload.ts)（仅依赖 `electron` 与 `@common/ipcNames`），通过 `contextBridge.exposeInMainWorld('lxLyric', ...)` 仅暴露固定操作，支持 `MessagePort` 就绪前缓冲/替换与就绪后立即转发。
- [renderer-scripts/webpack.config.base.js](../build-config/renderer-scripts/webpack.config.base.js) 增加 `lyric-preload` 入口；[renderer-lyric/webpack.config.base.js](../build-config/renderer-lyric/webpack.config.base.js) 切换为 `target: 'web'` 并移除 `commonjs2`。
- [src/renderer-lyric](../src/renderer-lyric) 移除 `@root/common/error`、`@common/rendererIpc`、`process.env`、`setImmediate` 和 `@common/utils` `isWin`，全部经 `window.lxLyric` 与浏览器 API 运行；[winLyric/main.ts](../src/main/modules/winLyric/main.ts) 启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`。
- 产物检查：`dist/renderer-lyric.js` 从 `472 KiB` 降至 `340 KiB`（`-28.0%`），零 `require(`/ `process.` / `setImmediate`；`dist/lyric-preload.js` 仅外部引用 `require("electron")`。
- 验收：[lyric-window-isolation.test.cjs](../tests/lyric-window-isolation.test.cjs) 5 项、隔离 Electron 测试 [lyric-window-isolation.electron.cjs](../tests/lyric-window-isolation.electron.cjs)（验证沙盒下 `require`/`process` 不可用及真实 `MessagePort` 歌词/频谱往返）、三端 `tsc`、`eslint` 和 `npm run build`（12.85s）全部通过。

[自定义音源窗口](../src/main/modules/userApi/main.ts)执行第三方脚本，当前 `sandbox: false`，[Preload](../src/main/modules/userApi/renderer/preload.js) 依赖 Node.js 模块。[主进程](../src/main/app.ts)还追加了 `--disable-gpu-sandbox`。[主窗口](../src/main/modules/winMain/main.ts)和[桌面歌词窗口](../src/main/modules/winLyric/main.ts)均启用了 Node.js 集成，关闭了上下文隔离、Web 安全策略和沙盒。

1. 优先审查自定义源请求的超时、响应体积和本地及内网访问边界，评估沙盒兼容性。按平台复核 GPU 沙盒参数，只在有实证的兼容场景保留例外。
2. 先迁移桌面歌词窗口。通过类型明确的 Preload 和 ContextBridge 暴露必要操作，逐步禁用 Node.js 集成、启用上下文隔离和沙盒，验证歌词、快捷键、窗口控制与频谱。
3. 主窗口单独评估。启用 Web 安全策略前，要验证无 CORS 响应头的远程音频、[播放器](../src/renderer/plugins/player/index.ts)的 `crossOrigin`、Web Audio 和本地文件播放。停用 Node.js 集成前要迁移 `musicSdk`、[下载 Worker](../src/renderer/worker/download/utils.ts)及主 Worker 的相关依赖。主窗口全量迁移暂不排期。

参考 [Electron 安全指南](https://www.electronjs.org/zh/docs/latest/tutorial/security)和[上下文隔离指南](https://www.electronjs.org/zh/docs/latest/tutorial/context-isolation)。

### 3.3 工程效率与持续集成（13）

**已完成（13c + 13d）**（分支 `perf/optimization-plan`）。

13c 实际实施结果：
- 在 [build-config/utils.js](../build-config/utils.js) 新增 `createFilesystemCache(targetName, mode, extraDeps)`，为 `main`、`renderer`、`renderer-lyric`、`renderer-scripts` 四套目标的 `dev`/`prod` 配置分别启用文件系统缓存，按 `<target>-<mode>` 隔离，并通过 `buildDependencies.config` 跟踪共享与目标配置文件。
- [build-config/pack.js](../build-config/pack.js) 改为 `compiler.run(...)` 完成后先调用 `compiler.close(...)` 再结束 worker，确保并行构建在退出前完整落盘缓存。
- 实测：冷构建 `15.33s` → 热构建 `1.74s`（`-88.6%`，`8.8x` 加速）；修改共享配置 `webpack-build-config.js` 后缓存正确失效重编（`15.67s`），还原后恢复热构建（`1.77s`）。四个独立缓存目录（`main-production`、`renderer-production`、`renderer-lyric-production`、`renderer-scripts-production`）互不覆盖。

13d 实际实施结果：
- 在 [package.json](../package.json) 保留全部既有脚本与版本 `0.0.11`，新增 `typecheck`、`test`、`test:electron`、`test:perf` 四个统一入口，并新增 [run-electron-tests.cjs](../tests/run-electron-tests.cjs) 与 [run-perf-benchmarks.cjs](../tests/run-perf-benchmarks.cjs)。
- 更新 [.github/workflows/build-test.yml](../.github/workflows/build-test.yml)：PR 触发范围扩展为 `dev` 和 `master`，依次执行 `npm ci`、`npm run lint`、`npm run typecheck`、`npm test` 和 `npm run build`。
- 适配 [needle-url.test.cjs](../tests/needle-url.test.cjs)：`renderer-scripts` 用例经本地测试代理请求公网目标以保留 URL 编码/鉴权/零 `url.parse` 验证，同时断言直连 `127.0.0.1` 被 Task 13a 拦截、非法 URL 被拒绝。
- 初版实施记录（macOS）：`npm run lint` 通过、`npm run typecheck`（三端）通过、`npm test` **503/503** 通过、`npm run build` 热构建通过、`npm run test:perf` 通过、`npm run test:electron` **5/5 套件全部通过**（`heart-mode`、`search-songs`、`toolbar-navigation`、`source-list-device-sync`、`lyric-window-isolation`）。

1. **Webpack 持久化缓存。** [生产构建](../build-config/pack.js)并行运行四套配置。分别为 [main](../build-config/main/webpack.config.base.js)、[renderer](../build-config/renderer/webpack.config.base.js)、[renderer-lyric](../build-config/renderer-lyric/webpack.config.base.js) 和 [renderer-scripts](../build-config/renderer-scripts/webpack.config.base.js) 启用文件系统缓存，以编译目标和开发或生产模式区分 `cache.name`。通过 [`cache.buildDependencies.config`](https://webpack.js.org/configuration/cache/#cachebuilddependencies) 跟踪实际配置入口、基础配置和共享构建工具。验证并行构建不互相覆盖，修改配置能使对应缓存失效，比较冷构建与二次构建耗时。
2. **TypeScript 随改随迁。** 新增或修改核心业务时补齐类型，减少 `any`，保留现有框架版本，提供独立的类型检查入口。
3. **测试与 CI。** 保留 [package.json](../package.json) 现有有效脚本，增加下表四个统一入口。[构建检查](../.github/workflows/build-test.yml)目前只监听面向 `dev` 的 PR，建议补充 `master` 和相关 PR 的检查，接入 [tests](../tests) 中适合无头环境的测试。

| 拟议命令 | 覆盖范围 |
|---|---|
| `npm run typecheck` | 主进程、渲染进程及 Vue 组件类型检查 |
| `npm test` | 汇总运行全部无头 `node --test` 用例（并接入 CI） |
| `npm run test:electron` | 隔离 Electron 交互、播放、搜索、双实例同步、歌词窗口与自定义音源取消回归 |
| `npm run test:perf` | 按需手工运行的固定数据性能基准（不阻断日常提交） |

权限调整、窗口隔离、Webpack 缓存和 CI 各自验证、独立提交。性能基准按需运行，避免机器负载波动阻断日常提交。

## 暂不纳入主路线图（按需触发）

以下项目暂不排期。达到对应条件后再单独评估收益和维护成本。

| 移出项 | 移出原因 | 重新评估条件 |
|---|---|---|
| 主窗口全量 `webSecurity: true` + 去 Node 沙盒化 | 与 Web Audio `crossOrigin`（需配套本地音频代理协议/CORS 注入）及渲染进程 `musicSdk`/Worker Node 依赖存在强冲突，改造成本大 | 完成主进程代理/自定义流协议设计与渲染进程 HTTP 收敛至主进程之后 |
| 自建 L3 音频首段或整曲文件缓存 | 已有独立下载能力，在线地址还受时效、Range 和音源授权约束 | 实测 Chromium 缓存命中率低、重复传输显著，且音源明确允许缓存 |
| Vue 3.3 -> 3.5 集中升级与存量 JS 全面翻写 | 仓库依赖 `eslint-plugin-vue-pug`、`@vue/language-plugin-pug`、`vue-loader 17` 及大量 JS 版 `musicSdk`，集中翻写易引发隐性回归且用户无感 | 遇到明确依赖 Vue 3.5 修复的框架缺陷或新特性刚需（TS 改为随改随迁） |
| Webpack 迁移 Vite / electron-vite | 深度绑定 `require.context`、`pug-plain-loader`、`svg-sprite-loader`、`svg-transform-loader`、`node-loader`、`commonjs2` 及 `needleUrlPlugin`，迁移收益主要在开发体验且增加与上游同步成本 | 开启 Webpack 5 文件系统缓存后，开发启动与热更新耗时仍无法接受 |
| 原生音频引擎（libmpv / FFmpeg C++） | 需评估三平台编译分发、签名、许可证和现有 Web Audio 音效链的改造成本 | 明确需要 APE、独占输出、原始采样率直通或采样级控制，且现有引擎实测无法满足 |

## 实施顺序与版本建议

13 项任务按交付目标分组。任务内能独立验证或回退的改动分别提交。性能实验先记录基线，再决定是否保留。

| 序号 | 任务 | 优先级 | 工作量 |
|---:|---|---|---|
| 01 | 弱网缓冲与原位恢复 | P0 | 小 |
| 02 | 预加载取消、等待任务结束与资源释放 | P0 | 小 |
| 03 | SQLite 增量索引、迁移与旧版兼容 | P0 | 小 |
| 04 | 歌词历史去重、按类型写入与回退验证 | P0 | 中 |
| 05 | 歌单搜索键、线性匹配、稳定排序、Worker 缓存与虚拟列表 | P0 | 中 |
| 06 | Prepared Statement 复用与 SQLite 参数评估 | P1 | 小 |
| 07 | 播放进度异步持久化与退出确认 | P1 | 中 |
| 08 | 平台重试与取消、缓存去重、聚合结果分阶段展示 | P1 | 较大 |
| 09 | 播放地址按解析源及版本隔离，防止旧结果覆盖 | P1 | 中 |
| 10 | 输出设备与音效兼容，评估防爆音增益渐变 | P1 | 中 |
| 11 | 双实例预加载与正式播放交接 | P1 | 较大 |
| 12 | 首屏、后台资源、多处歌单缓存和本地导入 | P2 | 较大 |
| 13 | 自定义源与歌词窗口隔离、构建缓存和 CI | P2 | 较大 |

以下版本号仅供排期，实际交付时按仓库进度调整。

| 建议版本 | 主题 | 主要范围 |
|---|---|---|
| `v0.0.12` | P0 稳定性与数据正确性 | 任务 01–05（缓冲、预加载取消、增量索引、歌词写入、歌单内搜索） |
| `v0.0.13` | P1 持久化与聚合搜索 | 任务 06–08（语句复用、进度保存、网络请求与分阶段展示） |
| `v0.0.14` | P1 播放与设备兼容 | 任务 09–11（地址隔离、设备与音效、双实例交接） |
| `v0.0.15` | P2 资源、安全与工程效率 | 任务 12–13（首屏与后台、歌单缓存、导入、安全、构建与 CI） |

## 验证与回退

### 分支修复后的复测

本轮修复了 9 个验收问题。在 Apple Silicon Mac 上使用隔离的生产构建、临时数据库和本地测试响应。`npm run lint`、`npm run typecheck`、`npm run build` 和 `npm run test:perf` 均通过。`npm test` 通过 525 项，无跳过。首轮搜索测试在滚动后打开批量菜单时超时。补齐滚动与悬浮提示的等待条件后，`npm run test:electron` 串行通过全部 6 套，包含新增的自定义音源取消回归。安装器故障通过模拟错误验证，未执行实际系统更新。

| 测量项目 | 样本 | 中位数 | P95 |
|---|---:|---:|---:|
| 本地文件点播到首次 `playing` | 20 | 6.65 ms | 38.30 ms |
| 预加载命中后从 `ended` 到下一首 `playing` | 20 | 2.30 ms | 4.60 ms |
| 万首歌单缓存命中后的查询计算 | 20 | 1.43 ms | 2.30 ms |

播放测量使用静音窗口和本地 WAV 文件。点播在预热后重复执行。交接测量让两个测试条目交替播放，每次定位到曲尾前约 1.2 秒，等待自然结束并核对下一首复用的预载元素。20 次均命中。事件间隔无法证明实际输出无间隙或无爆音。Windows、Linux、物理耳机插拔和音频波形仍需单独验证。

### 现有验证入口

按变更范围选用已有入口。运行 Electron 测试前先构建，使用隔离数据目录、受控网络响应和项目测试素材。数据库测试只使用临时库或副本。

| 范围 | 已有入口或用例 |
|---|---|
| 播放、队列、心动和列表写入 | `npm run test:heart`，含[列表点播回归](../tests/heart-mode/list-playback.test.cjs) |
| 聚合、刷新、历史与搜索建议 | `node --require ./tests/heart-mode/register.cjs --test tests/toolbar-refresh.test.cjs tests/navigation-history.test.cjs tests/search-candidates.test.cjs` |
| 歌单迁移与同步 | [数据库用例](../tests/source-list-sync-db.test.cjs)、[合并用例](../tests/source-list-merge.test.cjs)、[双实例同步](../tests/source-list-device-sync.electron.cjs) |
| Electron 播放 | `npm run build` 后运行 `npm run test:heart:electron`，参见[隔离验证](play-queue.md#隔离验证) |
| Electron 搜索与导航 | 构建后运行 `node tests/search-navigation.electron.cjs` 和 `node tests/toolbar-navigation.electron.cjs` |
| 代码与构建 | `npm run lint`、`npm run build` |

### 回退边界

- **播放。** 缓冲恢复、预加载取消、设备切换、增益渐变和双实例交接独立验证。双实例出现回归时退回单实例，保留原位恢复和预加载取消。设备失效时继续遵循任务 10 的输出策略。
- **搜索。** 请求取消、分平台缓存与分阶段展示分开交付。展示不稳定时可恢复一次性聚合，保留已验证的请求管理与缓存。
- **数据库。** v5 保留 v4 依赖的表和索引，歌词不增加唯一约束。索引迁移和歌词清理各自保证事务完整性。用副本验证旧版打开、重复写歌词、更新歌单和再次升级，不能只看结构校验。若后续确需不兼容变更，降级前先保存当前库并核对升级后的新增数据，再使用经过验证的兼容副本。禁止直接用旧备份覆盖用户的新数据。
- **进度保存。** 异步写入出现回归时可恢复原同步写盘路径，保留退出前的末次进度提交、防止旧写入覆盖及清空语义。
- **安全与构建。** 自定义音源、歌词窗口、GPU 沙盒、Webpack 缓存和 CI 分开验收。仅回退出现兼容问题的单项改动。

每批记录实际基线、优化结果、测试平台、未覆盖项和兼容性结论。引入外部依赖前核对许可证、平台打包、签名和长期维护成本。
