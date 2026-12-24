# LX Music Desktop 技术架构与性能优化方案

**待实施** · 基于个人定制版 `v0.0.11` 及后续提交 `577cd4ee` · 数据库版本 `4`

保留 Electron、Vue 3、TypeScript 和 SQLite，沿用现有产品定位、界面风格与操作习惯。本次修订将原六阶段 19 项任务收敛为 **3 个推进阶段（P0 / P1 / P2）**，并把低投入产出比或缺少前置条件的重型改造移出主路线图。

首批（P0）直接修复已核实的稳定性与性能硬伤：弱网缓冲跳播与预加载泄漏、SQLite 索引/去重/持久化阻塞、歌单内搜索的过期键/正则回溯/排序退化。后续围绕五平台聚合搜索体验、播放设备兼容与连续播放、首屏与后台资源占用、高风险安全边界及工程效率推进。

## 阅读导航

- [目标与测量口径](#目标与测量口径)
- [目标架构](#目标架构)
- [第一阶段（P0）稳定性与底层硬伤修复](#第一阶段p0稳定性与底层硬伤修复)
- [第二阶段（P1）搜索与播放核心体验](#第二阶段p1搜索与播放核心体验)
- [第三阶段（P2）资源占用、安全边界与工程效率](#第三阶段p2资源占用安全边界与工程效率)
- [暂不纳入主路线图（按需触发）](#暂不纳入主路线图按需触发)
- [实施顺序与版本建议](#实施顺序与版本建议)
- [验证与回退](#验证与回退)

## 目标与测量口径

下表为建议目标。不单独用「建立完整基准框架」阻塞确定性缺陷修复；在各阶段实施前，于同一台机器、同一构建模式和同一组数据下采集对应的轻量基线即可。P95 表示第 95 百分位耗时，报告样本数、中位数和 P95，分别记录冷启动、热启动、缓存命中及未命中。

| 指标 | 建议目标 | 测量方式 |
|---|---|---|
| 本地歌曲起播 | P95 ≤ 200 ms | 从发出播放指令到当前资源首次触发 `playing`，排除旧资源事件 |
| 预加载命中的切歌间隔 | P95 ≤ 150 ms | 自然播完到下一首 `playing`，另测实际输出间隙与爆音 |
| 弱网恢复 | 不主动跳过音乐片段 | 模拟断流，记录中断位置、主动定位请求及恢复后的播放位置 |
| 预加载资源清理 | 取消后无残留下载与监听 | 队列变更、频繁切歌后检查预加载 `audio.src`、网络请求及监听计数 |
| 聚合搜索首批结果 | 不被最慢平台长期阻塞 | 四个平台已返回有效数据、第五个平台仍等待时，首批结果可操作 |
| 重复搜索 | 有效期内避免重复请求 | 统计每个平台的实际调用次数，单独验证强制刷新与总超时预算 |
| 万首歌单模糊搜索 | 计算耗时 P95 ≤ 20 ms | 区分 Worker 计算、数据传输和结果渲染耗时，另测长串不匹配输入 |
| 大型歌单滚动 | 60 Hz 屏幕下接近 60 FPS | 固定窗口、字体与滚动距离，记录掉帧、长任务和可见行数 |
| 歌词和地址查询 | 按 ID 查询走索引且无重复堆积 | 检查 SQLite 查询计划、Prepared Statement 复用、批量读取耗时与行数 |
| 主进程写盘阻塞 | 开启保存进度时不出现周期性卡顿 | 开启 `player.isSavePlayTime` 播放时测量主进程事件循环延迟 |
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
│   └── HTMLAudioElement、Web Audio、AudioContext.setSinkId、防爆音微淡入淡出
├── 数据与缓存
│   ├── L1 内存缓存（LRU + TTL，含歌单内存上限）
│   ├── L2 SQLite（索引、Statement 缓存、WAL 调优、lyric 去重、地址缓存隔离）
│   └── 异步防抖 JSON Store（before-quit 同步刷盘兜底）
├── 网络服务
│   ├── musicSdk 收口内部重试并透传 AbortSignal / cancel
│   ├── 请求去重、并发、总超时预算与错误分类
│   └── 逐步将渲染进程 needle 收敛至 undici
└── Electron 基础设施
    ├── 主进程、Preload、IPC
    ├── 数据库 Worker、计算 Worker、下载 Worker
    └── 自定义音源隔离窗口（收紧边界与沙盒评估）
```

在现有单机与设备同步场景下，继续使用 SQLite、内存缓存、IPC 和 WebSocket。暂不引入 Redis、Kafka、Elasticsearch 或额外的微服务集群。

## 第一阶段（P0）稳定性与底层硬伤修复

本阶段聚焦已核实的源码缺陷与直接性能瓶颈，改动相对独立、收益确定、可逐项回退。

### 1.1 弱网缓冲恢复与现有预加载泄漏修复

**现状。**

1. [进度处理](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)在缓冲 3 秒后随机向前定位 3–6 秒。恢复播放时，`clearBufferTimeout()` 提前清空了 `mediaBuffer.playTime`，导致预期回退逻辑成为死代码。模拟事件中，关闭「出错自动跳过」后，第 60 秒遇到缓冲仍可能跳到第 63 或 65 秒。
2. [现有预加载](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)的 `resetPreloadInfo()` 只递增 `generation`，没有清空预加载 `audio.src`、停止后台下载，也未移除挂起的 `canplay` / `error` 监听器。队列变动或频繁切歌时，旧预加载仍会占用带宽并保留悬空监听。

**实施。**

1. 统一检查[取源](../src/renderer/core/player/action.ts)、[媒体事件](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)、[加载超时及错误重试](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts)与进度恢复的定时器。一个播放尝试只允许一条恢复流程推进。
2. 收到 `waiting` 后保存当前播放尝试编号和最后有效进度，移除随机跳转。短暂卡顿由浏览器自行恢复。
3. 持续检查实际播放进展。进度恢复后取消定时器。原连接已自然恢复时不再额外定位。
4. 长时间无进展时刷新地址。新资源可定位后从保留位置继续。用户在等待期间拖动进度条时，以最新位置为准。
5. 刷新失败后遵循现有换源边界。聚合曲目只在已确认的同一录音候选中尝试，普通单曲沿用已有规则。
6. 全部失败后按「出错自动跳过」决定是否切歌。暂停、切歌、清空队列及用户主动停止都会使旧恢复任务失效。
7. 修复 [usePreloadNextMusic.ts](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)：在 `resetPreloadInfo()`、卸载及启动新预加载前，统一执行监听器解绑、`audio.pause()`、`audio.removeAttribute('src')` 与 `audio.load()`，中断旧预加载下载。

| 参数 | 建议初值 |
|---|---:|
| 显示缓冲提示 | 1 秒 |
| 无进展检查 | 5 秒 |
| 持续无进展后刷新地址 | 10 秒 |
| 同一次故障的地址刷新上限 | 2 次 |
| 允许自动跳过时的最终等待 | 5 秒 |

上述参数用于首轮实验。合并计算取源、媒体加载与缓冲的总等待时间，避免多层重试叠加。

**验收。** 覆盖第 0 秒、曲中、曲尾、未知时长、短暂断流和持续断流。关闭自动跳过后不能自行切歌。旧事件不能恢复已暂停的播放。缓冲、换源和预加载不重复写入最近播放。普通队列、临时插播和心动模式都要验证。频繁切换队列或连续切歌时，确认旧预加载请求已中止且监听计数不增长。

### 1.2 SQLite 索引、去重与持久化调优

**现状。**

1. 当前[表定义](../src/main/worker/dbService/tables.ts)中，`music_url` 和 `lyric` 缺少按 ID 查找的索引。歌单歌曲表已有 `(id, listId)`，而[读取整个歌单](../src/main/worker/dbService/modules/list/statements.ts)主要按 `listId` 过滤。同时，`index_my_list_music_info (id, listId)` 和 `index_music_info_other_source (source_id, id)` 与对应表上的 `UNIQUE` 自动索引完全同列同序，属于确认重复的冗余索引。
2. [数据库模块](../src/main/worker/dbService/modules/music_url/statements.ts)各处每次读写都会重新执行 `db.prepare(...)` 编译语句；[数据库初始化](../src/main/worker/dbService/db.ts)只设置了 `journal_mode = WAL`，未配置 `synchronous = NORMAL`、`busy_timeout`、`temp_store = MEMORY` 与合理的 `cache_size`。
3. [歌词持久化](../src/main/worker/dbService/modules/lyric/index.ts)中，`rawLyricAdd` 只做 `INSERT` 不删旧行，而[在线歌词缓存逻辑](../src/renderer/core/music/utils.ts)在缺失 `lxlyric`/`rlyric` 或刷新歌词时会重复写入，导致 `lyric` 表同一首歌无限重复堆积；此外 `editedLyricUpdateAddAndUpdate` 仅在无记录时 `INSERT`，已有记录时直接 `UPDATE ... WHERE type=@type`，若给已编辑歌词新增了翻译或罗马音等新 `type` 会静默更新 0 行。
4. [结构校验](../src/main/worker/dbService/verifyDB.ts)将 `sqlite_master` 建表 SQL 去空白后与 [tables.ts](../src/main/worker/dbService/tables.ts) 做逐字符全等比对；一旦校验失败，[主进程启动流程](../src/main/app.ts)会弹窗把整份 `lx.data.db` 移走备份并新建空库。
5. [主进程 JSON Store](../src/main/utils/store.ts)每次 `set()` 都同步执行 `JSON.stringify`、`fs.writeFileSync` 和 `fs.renameSync` 重写整份 `data.json`。开启 `player.isSavePlayTime` 后，[进度保存](../src/renderer/store/player/playProgress.ts)每 2 秒触发一次 `save_data`，会持续阻塞主进程事件循环。

**实施。**

1. 新增以下非唯一索引，同时清理已核实重复的 `index_my_list_music_info` 与 `index_music_info_other_source`：

```sql
CREATE INDEX idx_music_url_id ON music_url(id);
CREATE INDEX idx_lyric_lookup ON lyric(id, source, type);
CREATE INDEX idx_music_list_lookup ON my_list_music_info(listId, id);
```

2. 在[迁移逻辑](../src/main/worker/dbService/migrate.ts)中将当前 v4 升至建议的 v5，兼容更早版本升级路径。迁移事务内先对 `lyric` 表按 `(id, source, type)` 去重（保留最新记录），再建立索引与删除冗余索引；新库初始化、旧库迁移和[结构校验](../src/main/worker/dbService/verifyDB.ts)使用相同定义。索引创建、去重和版本更新放在同一事务内。
3. 修复 [lyric/index.ts](../src/main/worker/dbService/modules/lyric/index.ts)：`rawLyricAdd` 和 `editedLyricUpdateAddAndUpdate` 统一改为事务内按 `(id, source)` 先删后插（或按 `(id, source, type)` upsert），避免重复堆积和新 `type` 静默丢失。
4. 在 `dbService/modules/*/statements.ts` 中按数据库连接实例缓存 Prepared Statement（连接关闭/重建时清理）；在 [db.ts](../src/main/worker/dbService/db.ts) 补齐 `PRAGMA synchronous = NORMAL;`、`PRAGMA busy_timeout = 5000;`、`PRAGMA temp_store = MEMORY;` 与合适 `cache_size`（如 `-20000` 约 20 MiB）。
5. 针对 [verifyDB.ts](../src/main/worker/dbService/verifyDB.ts) 明确升级与回退契约：可将校验逐步升级为兼容式结构检查（校验表/列/关键索引存在而非逐字符全等 SQL），或明确记录升级后不支持旧版客户端直接打开新库、降级必须恢复升级前备份。
6. 改造 [main/utils/store.ts](../src/main/utils/store.ts)：将高频 `set()` 改为异步防抖写盘（串行写入临时文件后原子 `rename`），在 `before-quit` 钩子同步刷盘兜底；也可进一步将高频播放进度从大 `data.json` 中拆出。

**已有实验。** 使用项目的建表和查询语句、Node.js 内存 SQLite 3.55.0 和合成数据，结果如下。前两行是 5 轮批量查询的中位数，最后一行是 30 次单次查询的中位数。

| 场景 | 当前结构 | 增加索引后 |
|---|---:|---:|
| 1 万条播放地址，查询 400 次 | 59.52 ms | 0.16 ms |
| 1 万条歌词，查询 400 次 | 60.45 ms | 0.20 ms |
| 10 万条歌单记录，读取其中 500 首 | 2.06 ms | 0.38 ms |

以上只反映 SQL 执行耗时。正式验收使用项目的 `better-sqlite3` 和磁盘临时库，检查 `EXPLAIN QUERY PLAN`、批量写入耗时、数据库体积、去重结果及升级失败回滚。确认原始歌词、编辑歌词（含新增翻译/罗马音 `type`）、歌单顺序、最近播放和同步快照均保留；另测开启 `player.isSavePlayTime` 时主进程无同步写盘尖峰且正常退出不丢最后进度。

### 1.3 大型歌单内搜索

**现状。**

1. [搜索窗口](../src/renderer/views/List/MusicList/components/SearchList.vue)的 `v-for` 使用了过期字段 `:key="item.songmid"`（`LX.Music.MusicInfo` 的主键是 `item.id`，`songmid` 恒为 `undefined`），导致 Vue 列表复用退化。同时每次非空查询仍传输整份列表，结果也按全部命中项渲染。
2. [搜索 Worker](../src/renderer/worker/main/list.ts)动态拼接 `a.*b.*c.*` 正则做模糊匹配，在较长不匹配输入下存在灾难性回溯风险；并且对模糊候选逐项调用 `sortInsert` 插入排序、对所有候选无剪枝地计算 Levenshtein `similar()`。

**实施。**

1. 修复 [SearchList.vue](../src/renderer/views/List/MusicList/components/SearchList.vue) 中 `:key="item.songmid"` 为 `:key="item.id"`。
2. 在 [worker/main/list.ts](../src/renderer/worker/main/list.ts) 中将动态拼接正则替换为 `O(n)` 线性子序列扫描，彻底消除回溯卡顿；将逐项插入改为统一评分后稳定降序排序，保留歌名、歌手、专辑和模糊匹配的优先级与同分原顺序；对大候选集的 `similar()` 增加长度/命中剪枝或更轻量的紧凑度评分。
3. 在 Worker 中按歌单 ID 和数据版本复用规范化检索字段。列表增删、排序、换源、同步或筛选范围变化时更新或失效。
4. 后续查询仅传递列表标识、版本和关键词，返回歌曲 ID 及位置；点击播放前按当前展示列表再次核对身份。
5. 复用[虚拟列表](../src/renderer/components/base/VirtualizedList.vue)，保留方向键、Enter、Esc、Ctrl/Command + F、滚动定位和键盘焦点。
6. 查询带请求序号。清空、关闭、切换歌单或重新输入后，旧结果不能覆盖当前状态。

**已有实验。** 在内存中将排序替换为一次稳定排序，以下 4 组合成数据的结果 ID 和顺序均与原实现一致。每组预热后取 5 次计算的中位数，未计入 Worker 传输和 DOM 渲染。

| 场景 | 当前排序 | 稳定排序 |
|---|---:|---:|
| 1,000 首，大量同分 | 0.50 ms | 0.39 ms |
| 5,000 首，大量同分 | 5.88 ms | 1.39 ms |
| 10,000 首，大量同分 | 83.53 ms | 2.97 ms |
| 10,000 首，混合匹配 | 5.62 ms | 2.10 ms |

**验收。** 补充零命中、重名不同版本、长文本不匹配输入（确认无正则回溯卡死）、快速输入后清空、搜索中删除或移动歌曲等用例。分别测量计算、传输与可操作时间。跨全部本地歌单搜索有明确需求时再评估 SQLite FTS5。

## 第二阶段（P1）搜索与播放核心体验

### 2.1 网络请求收口与聚合搜索分平台缓存

**现状。**

1. 多个平台的搜索模块内部各自写死了递归重试，且只返回 `.promise` 丢弃了 `httpFetch` 的取消句柄：[tx](../src/renderer/utils/musicSdk/tx/musicSearch.js) 最多重试 6 次、[kg](../src/renderer/utils/musicSdk/kg/musicSearch.js) 和 [mg](../src/renderer/utils/musicSdk/mg/musicSearch.js) 最多 3 次、[kw](../src/renderer/utils/musicSdk/kw/musicSearch.js) 最多 2 次。若仅在外层包裹请求管理器，底层仍会触发长尾重试且无法真正取消。
2. 项目同时维护两套 HTTP 栈：主进程使用支持连接池和 `AbortSignal` 的 [common/utils/request.ts](../src/common/utils/request.ts)（`undici`），渲染进程 [renderer/utils/request.js](../src/renderer/utils/request.js) 仍使用老旧的 `needle` + `tunnel`（并依赖 [build-config/utils.js](../build-config/utils.js) 的 `needleUrlPlugin` 补丁）。
3. [歌曲搜索](../src/renderer/store/search/music/action.ts)与[歌单搜索](../src/renderer/store/search/songlist/action.ts)的聚合模式没有复用单平台缓存。当前模拟测试中，相同条件连续搜索两次，五平台聚合共调用 10 次，单平台只调用 1 次。

**实施。**

1. **先改造 `musicSdk` 边界**：剥离 `tx` / `kg` / `kw` / `mg` 等核心搜索、歌单和排行适配器内部的硬编码递归重试，统一向外透传取消能力（`AbortSignal` 或 `cancelFn`），将超时与重试预算收口到统一请求层。参考现有[红心匹配](../src/renderer/store/heartMode/likeMatch.ts)中的进行中请求复用与限流处理。
2. **评估收敛 HTTP 客户端**：验证将渲染进程请求底层逐步从 `needle` + `tunnel` 迁移到 `undici`（或主进程代理）的代理、编码与风控兼容性，获取 Keep-Alive 连接复用并减少构建补丁，也为未来渲染进程减 Node 铺路。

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

3. **分平台缓存原始响应**：分别缓存各平台原始结果，展示时再按现有规则聚合。

| 内容 | 建议有效期 | 建议容量 |
|---|---:|---:|
| 歌曲搜索 | 5 分钟 | 100 组 |
| 歌单搜索 | 10 分钟 | 50 组 |
| 搜索建议 | 2 分钟 | 100 组 |
| 热门搜索 | 30 分钟 | 按平台 |
| 排行榜 | 10 分钟 | 按榜单 |
| 在线歌单详情 | 5 分钟 | 50 组 |

缓存键包含平台、关键词、类型、页码、每页数量和影响结果的筛选条件。账号相关数据按会话隔离。按 LRU 淘汰并设总内存上限。失败结果不能作为成功空列表缓存。主动刷新绕过旧缓存，旧请求晚返回时不得覆盖刷新后的内容。

**验收。** 单平台搜索超时或取消能真正中止底层请求，不再发生 6 次内部递归长尾重试。有效期内连续两次相同的五平台查询，全部成功时共调用 5 次。部分平台失败后普通重试只请求缺失来源。强制刷新重新请求应查平台，全部失败保留原列表及分页。

### 2.2 聚合搜索分阶段展示

现有聚合逻辑等待 `Promise.all` 结束。隔离模拟中，四个平台已成功、第五个平台仍等待时，首次搜索仍显示零行。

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

### 2.3 播放地址缓存升级（按解析源与版本隔离）

目前[地址缓存](../src/renderer/utils/ipc.ts)以歌曲 ID 和音质生成键，库表只保存 `id` 与 `url`。建议按实际平台、实际曲目、实际音质和解析服务版本区分缓存。以下为内部记录草案。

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
3. 切换解析服务或更新同一自定义源时，使旧版本缓存失效。强制刷新绕过缓存，旧预加载结果不能覆盖更新后的地址。
4. **规避 `verifyDB.ts` 降级陷阱**：优先新增独立缓存表（如 `music_url_cache`）并保留旧 `music_url` 表结构不动；若确需修改原表结构，必须先升级 [verifyDB.ts](../src/main/worker/dbService/verifyDB.ts) 的校验粒度，并在发布说明中明确「升级后不支持旧版直接读取新库，降级需恢复升级前备份」。
5. **缓存分层边界**：优先完善 L1 内存（热点查询、当前播放信息）和 L2 SQLite（地址、歌词、元数据）。仅观测 Chromium Disk Cache 命中率与封面/小资源缓存效果，**不计划自建 L3 音频流媒体文件缓存**（见[暂不纳入主路线图](#暂不纳入主路线图按需触发)）。

**验收。** 覆盖同曲不同音质、同平台不同发行、切换解析服务、更新同一服务、过期地址、未知有效期、降档、换源和请求乱序。记录缓存命中后的起播成功率、刷新次数及额外请求量。使用旧版副本验证降级行为不触发意外清库。

### 2.4 播放链路整理、设备输出兼容与双实例预加载

不额外引入为原生引擎预留的 7 模块重型抽象层，直接在现有[播放器](../src/renderer/plugins/player/index.ts)、[播放队列](../src/renderer/core/player/playQueue.ts)与 `src/renderer/core/player/` 下理清四块职责边界：状态机与定时器、Web Audio 效果链、输出设备切换、预加载与交接。

#### 1. 用 `AudioContext.setSinkId()` 解除音效与自定义设备冲突

当前 [zh-cn.json](../src/lang/zh-cn.json) 提示「自定义音频输出设备与该功能冲突，启用后会被重置为默认」，导致 [SettingPlay.vue](../src/renderer/views/Setting/components/SettingPlay.vue)、[BiquadFilter.vue](../src/renderer/components/common/SoundEffectBtn/BiquadFilter.vue)、[AudioConvolution.vue](../src/renderer/components/common/SoundEffectBtn/AudioConvolution.vue) 等处开启音效或频谱时都会强制重置回 `default`。

当前项目已基于 Electron 43，Chromium 原生支持 `AudioContext.setSinkId()`。在 [plugins/player/index.ts](../src/renderer/plugins/player/index.ts) 与 [useMediaDevice.ts](../src/renderer/core/useApp/usePlayer/useMediaDevice.ts) 中同步把 `mediaDeviceId` 应用到 `audioContext.setSinkId()`，验证通过后即可移除强制重置回 `default` 的限制与过时提示文案。

#### 2. 切歌/暂停/恢复防爆音（Anti-pop Gain Ramp）

当前切歌和暂停直接硬断并销毁重建音频元素，走 Web Audio 链路时容易出现爆音。在 `gainNode` 上对播放、暂停、停止和切歌增加 15–30 ms 的线性/指数微淡入淡出，成本极低且能明显改善听感。

#### 3. 双实例预加载（含 Web Audio 双源拓扑）

在 1.1 修复现有预加载泄漏并测量当前切歌间隔和浏览器缓存复用情况后，再验证双实例交接的收益。

- **Web Audio 拓扑约束**：单个 `HTMLAudioElement` 只能绑定一次 `createMediaElementSource()`，运行时不能解绑迁移。因此必须为 A、B 两个播放实例各自建立独立的 `MediaElementAudioSourceNode` + 通道 `GainNode`，再汇入共享的 `analyser -> biquadFilter -> pitchShifter -> convolver -> panner -> masterGain` 后级链。
- 播放器 A 播放当前歌曲，播放器 B 在曲尾约 10 秒预载下一首（通道增益置零，不推进队列、不写最近播放、不出声）。
- 预加载和正式播放共用解析规则。核对手动换源、[临时播放候选](../src/renderer/core/music/playbackSources.ts)、实际发行、音质、解析服务版本和输出设备。
- 当前歌曲结束时重新确认待播项、队列版本、账号和资源有效性。保留[点播请求校验](../src/renderer/core/player/listPlayback.ts)及[列表缓存写入确认](../src/renderer/store/list/cacheWrites.ts)，不能提前按旧行号切歌。
- 校验通过后交换 A/B 角色，打开 B 增益并接入正式事件监听，释放或重置 A。资源不匹配时释放 B 并走正常取源流程；用户指定的输出设备不可用时保留选择并提示失败，避免从默认设备意外出声。
- 手动切歌、修改音源或音质、插播、排序、删除下一首、更改不喜欢规则、切换随机模式、心动模式换批或退出、换号、清空队列及地址过期，都要触发重新校验与旧预加载取消。

**高级音频能力（双实例稳定后按需评估）。** 无缝播放（用连续音频测试样本核对实际输出间隙、重复帧与丢帧）、淡入淡出（默认关闭并与无缝播放分开验证）、ReplayGain（优先读取本地已有响度元数据，检查削波）。

**验收。** 在[普通队列](play-queue.md)和[心动模式](heart-mode.md)分别测试外接输出设备与音效共存、微淡入淡出听感、自然结束、连续快速切歌、预加载失败、缓存变更、更新歌单与改选音源。比较预加载命中率、P95 切歌间隔、重复请求字节及内存。若双实例收益不足，保留单播放器正式播放路径（但保留 `AudioContext.setSinkId()` 与防爆音）。

## 第三阶段（P2）资源占用、安全边界与工程效率

### 3.1 首屏加载、后台资源与本地导入性能

**现状核实。**

1. 首屏 bundle 体积的大头除了[路由同步引入](../src/renderer/router.ts)，更在于 [components/index.js](../src/renderer/components/index.js) 使用 `require.context('./', true, /\.vue$/)` 将 `PlayDetail`、`MusicComment`、音效弹窗、更新/日志/同步弹窗等重型非首屏组件全部同步全局注册并打入主包。
2. 桌面歌词频谱（[renderer/core/lyric.ts](../src/renderer/core/lyric.ts) 与 [renderer-lyric/AudioVisualizer.vue](../src/renderer-lyric/components/common/AudioVisualizer.vue)）**已为按需拉取**，关闭桌面歌词后不会持续传输频谱数据。真正存在后台空转的是：
   - [plugins/player/index.ts](../src/renderer/plugins/player/index.ts) 的 `startPanner()` 使用 `setInterval`（最高 100 次/秒），在暂停、停止或窗口隐藏时仍持续空转更新 `PannerNode`。
   - 主窗口 [AudioVisualizer.vue](../src/renderer/components/common/AudioVisualizer.vue) 未监听 `document.hidden`，打开播放详情后隐藏主窗口到托盘时不会显式暂停渲染循环。
3. [rendererListManage.ts](../src/renderer/store/list/listManage/rendererListManage.ts) 的 `allMusicList` 是只进不出的 `Map`，打开过的歌单对象长期常驻内存。
4. [worker/main/list.ts](../src/renderer/worker/main/list.ts) 的 `createLocalMusicInfos` 使用串行 `for await` 逐个读取元数据，导入大量本地文件耗时偏长。

**实施。**

1. 拆分 [components/index.js](../src/renderer/components/index.js) 中的重型非首屏组件为异步按需引入，并将 [router.ts](../src/renderer/router.ts) 的设置、下载等非首屏页面改为懒加载；恢复上次访问页时避免额外加载排行榜。
2. 修复后台空转：`startPanner()` 在暂停、停止和无可见输出需求时停止定时器，恢复播放时重启；主窗口 `AudioVisualizer.vue` 监听 `visibilitychange`，隐藏时暂停 `requestAnimationFrame`。
3. 为 `allMusicList` 增加歌单级 LRU 内存上限，淘汰前保护当前播放、编辑中和待同步的歌单。
4. 将 `createLocalMusicInfos` 改为有限并发池（并发 4–8），并支持按文件 `mtime` / `size` 跳过未变更条目。

**验收。** 分别采集冷启动首屏可操作时间、打开 10+ 个大歌单后的内存回落、隐藏窗口到托盘与暂停状态下的 CPU 占用（记录 >50 ms 长任务），以及批量导入本地音乐的耗时对比。验证懒加载页面、后退前进、滚动恢复与桌面歌词开关正常。

### 3.2 安全边界收紧（按风险优先级分步）

**现状。** 真正运行外部第三方脚本的是[自定义音源窗口](../src/main/modules/userApi/main.ts)，目前仍设 `sandbox: false`（其 [preload.js](../src/main/modules/userApi/renderer/preload.js) 在未沙盒化进程中持有 `needle`/`crypto`/`zlib`/`tunnel`）；同时 [app.ts](../src/main/app.ts) 在所有平台无条件追加了 `--disable-gpu-sandbox`。而主窗口（[winMain/main.ts](../src/main/modules/winMain/main.ts)）和桌面歌词窗口（[winLyric/main.ts](../src/main/modules/winLyric/main.ts)）启用了 `nodeIntegration: true`、`contextIsolation: false`、`webSecurity: false`、`sandbox: false`。

**分步策略。**

1. **优先处理高风险面**：审查并收紧 `userApi` 的请求超时、响应体积上限、防内网/本地地址访问（SSRF）及 `sandbox: true` 可行性；按平台复核 `--disable-gpu-sandbox` 是否仍必需，仅在确有兼容问题的平台保留。
2. **低风险推进桌面歌词窗口隔离**：桌面歌词窗口不依赖 `musicSdk` 和本地文件解析，可先通过类型明确的 Preload + ContextBridge 迁移，分步开启 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`。
3. **主窗口隔离的硬前置条件**：主窗口开启 `webSecurity: true` 会直接阻断无 CORS 头的跨平台音频 CDN（导致 [plugins/player/index.ts](../src/renderer/plugins/player/index.ts) 设置 `crossOrigin = 'anonymous'` 的 Web Audio 静音或加载失败）以及 `file://` 本地音频；关闭 `nodeIntegration` 与 `nodeIntegrationInWorker` 也要求先迁移 `musicSdk`、[下载 Worker](../src/renderer/worker/download/utils.ts) 和主 Worker 的 Node 依赖。因此主窗口全量沙盒化移出当前主路线图（见下节）。

参考 [Electron 安全指南](https://www.electronjs.org/zh/docs/latest/tutorial/security)和[上下文隔离指南](https://www.electronjs.org/zh/docs/latest/tutorial/context-isolation)。

### 3.3 工程效率与持续集成

1. **Webpack 5 开启持久化缓存**：保留现有 4 线程并行 Webpack 构建（[pack.js](../build-config/pack.js)），在 [build-config/](../build-config/renderer/webpack.config.base.js) 各配置中启用 `cache: { type: 'filesystem' }`，低成本缩短开发启动和二次构建耗时。
2. **TypeScript 随改随迁**：不再为集中翻写存量 JS 和 Vue 3.3 升级 3.5 单开版本。新增与改造的核心业务统一使用 TypeScript，减少核心链路中的 `any`，并补齐独立 `typecheck` 入口。
3. **精简测试入口并修正 CI**：将 [package.json](../package.json) 测试命令收敛为 4 个统一入口，并修正 [build-test.yml](../.github/workflows/build-test.yml)（当前仅监听 `dev` 分支 PR，且只跑 `lint` 和 `build`，未覆盖实际开发分支 `master` 和 [tests/](../tests) 里的自动化测试）。

| 拟议命令 | 覆盖范围 |
|---|---|
| `npm run typecheck` | 主进程、渲染进程及 Vue 组件类型检查 |
| `npm test` | 汇总运行全部无头 `node --test` 用例（并接入 CI） |
| `npm run test:electron` | 隔离 Electron 交互、播放、搜索及双实例同步回归 |
| `npm run test:perf` | 按需手工运行的固定数据性能基准（不阻断日常提交） |

保留现有有效脚本，将 CI 触发分支扩展覆盖 `master` 与 PR，并接入 `npm test`。

## 暂不纳入主路线图（按需触发）

以下项目在个人定制版中维护成本高、直接收益低或缺少前置条件，暂不排期；只有触发条件明确满足时再单独评估立项。

| 移出项 | 移出原因 | 重新评估条件 |
|---|---|---|
| 主窗口全量 `webSecurity: true` + 去 Node 沙盒化 | 与 Web Audio `crossOrigin`（需配套本地音频代理协议/CORS 注入）及渲染进程 `musicSdk`/Worker Node 依赖存在强冲突，改造成本大 | 完成主进程代理/自定义流协议设计与渲染进程 HTTP 收敛至主进程之后 |
| 自建 L3 音频首段/整曲文件缓存 | LX 已有独立下载能力；在线音源 URL 带签名时效、防盗链和 Range 限制，自建流代理缓存易触发风控且涉及授权边界 | 实测 Chromium Disk Cache 命中率极低且重复消耗流量成为明确痛点 |
| Vue 3.3 -> 3.5 集中升级与存量 JS 全面翻写 | 仓库依赖 `eslint-plugin-vue-pug`、`@vue/language-plugin-pug`、`vue-loader 17` 及大量 JS 版 `musicSdk`，集中翻写易引发隐性回归且用户无感 | 遇到明确依赖 Vue 3.5 修复的框架缺陷或新特性刚需（TS 改为随改随迁） |
| Webpack 迁移 Vite / electron-vite | 深度绑定 `require.context`、`pug-plain-loader`、`svg-sprite-loader`、`svg-transform-loader`、`node-loader`、`commonjs2` 及 `needleUrlPlugin`，迁移收益主要在开发体验且增加与上游同步成本 | 开启 Webpack 5 文件系统缓存后，开发启动与热更新耗时仍无法接受 |
| 原生音频引擎（libmpv / FFmpeg C++） | Electron 43 Chromium 已覆盖 MP3/AAC/FLAC/OGG/Opus/WAV/M4A 等主流格式；引入原生解码需承担三平台编译分发、公证签名、LGPL/GPL 合规，并重写整套 EQ/混响/变调/频谱联动 | 明确刚需支持 `.ape`、独占音频输出、原始采样率直通或采样级精确控制 |

## 实施顺序与版本建议

按下表拆分可独立验收的任务，每项单独验证和提交。P0 优先修复已复现缺陷，P1 改善核心搜索与播放体验，P2 收敛资源占用、高风险安全边界与工程效率。

| 序号 | 任务 | 优先级 | 工作量 |
|---:|---|---|---|
| 01 | 修复弱网缓冲跳播与现有预加载泄漏 | P0 | 小 |
| 02 | SQLite 索引、冗余索引清理、`lyric` 去重/upsert 与 WAL 调优 | P0 | 小 |
| 03 | Prepared Statement 缓存与 `Store` 异步防抖写盘 | P0 | 小 |
| 04 | 歌单搜索修复 `:key="item.id"`、去正则回溯、稳定排序与虚拟列表 | P0 | 中 |
| 05 | `musicSdk` 收口内部重试、透传取消并评估收敛 `undici` | P1 | 中 |
| 06 | 聚合搜索分平台缓存与请求去重 | P1 | 中 |
| 07 | 聚合搜索分阶段展示（保持选区/分组稳定） | P1 | 较大 |
| 08 | 播放地址缓存按解析源与版本隔离（规避 `verifyDB.ts` 陷阱） | P1 | 中 |
| 09 | `AudioContext.setSinkId()` 解除设备冲突与防爆音微淡入淡出 | P1 | 小 |
| 10 | 播放链路边界整理与双实例预加载（双 Web Audio 源拓扑） | P1 | 较大 |
| 11 | 拆分重型全局组件、路由懒加载、歌单 LRU、后台空转与并发导入 | P2 | 中 |
| 12 | 收紧 `userApi` 边界、复核 `--disable-gpu-sandbox` 与歌词窗口隔离 | P2 | 中 |
| 13 | Webpack 5 文件系统缓存、精简测试入口与修正 CI | P2 | 小 |

以下版本号仅供排期，实际交付时按仓库进度调整。

| 建议版本 | 主题 | 主要范围 |
|---|---|---|
| `v0.0.12` | P0 稳定性与硬伤修复 | 任务 01–04（缓冲与预加载修复、数据库与写盘调优、歌单内搜索） |
| `v0.0.13` | P1 聚合搜索体验 | 任务 05–07（请求收口、分平台缓存、分阶段展示） |
| `v0.0.14` | P1 播放体验与设备兼容 | 任务 08–10（地址缓存隔离、设备兼容与防爆音、双实例预加载） |
| `v0.0.15` | P2 资源、安全与工程效率 | 任务 11–13（首屏与后台优化、高风险安全收紧、缓存/测试/CI） |

## 验证与回退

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

- **播放。** 缓冲恢复、预加载泄漏修复、`AudioContext.setSinkId()` 与双实例交接分开交付。双实例交接不可靠时保留正常取源和单实例播放，不能重新引入曲内随机跳转或移除预加载取消逻辑。
- **搜索。** 请求收口、分平台缓存与渐进展示分开交付。若交互状态无法稳定保留，可恢复一次性聚合展示，继续保留已验证的取消、重试收口和缓存。
- **数据库与 `verifyDB.ts`。** 迁移前备份旧库副本，索引创建、去重和版本更新在同一事务内完成，失败时自动回滚。因旧版 `verifyDB.ts` 会对 `sqlite_master` 做严格全等校验并可能将不匹配库移走新建空库，修改表结构时优先新增独立表（如 `music_url_cache`）或先升级校验粒度；凡涉及不兼容旧版的表结构变更，回退客户端必须恢复升级前数据库备份。
- **安全与构建。** `userApi` 策略收紧、桌面歌词窗口隔离与 Webpack 文件系统缓存均独立提交，出现兼容问题时按单项回退。

每批记录实际基线、优化结果、测试平台、未覆盖项和兼容性结论。引入外部依赖前核对许可证、平台打包、签名和长期维护成本。
