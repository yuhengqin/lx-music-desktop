# 歌单搜索、播放与同步优化计划

基线为 `master` 的 `c7f8c2c6`，数据库为 SQLite v7。第 1–9 节保留原计划，第 10 节记录实施结果和取舍，最新复验见 [10.23](#1023-验收修复与性能复测)。保留 Electron、Vue、TypeScript、SQLite 和现有音频引擎。后台独立播放核心、窗口销毁重建、技术栈迁移均不在本轮范围内。后台内存只作为回归检查项。

**先确定正确性边界，再比较速度。** 先固定测量口径，核实数据库版本和快照字节兼容性，同步开展粘贴、在线起播和来源写入测量。随后接入按需切歌、搜索预热、来源增量写入与快照复用。最后独立评估地址异步持久化和跨提交合并，使用实际保留的方案复测预载与多设备恢复。保持现有磁盘格式和设备协议。

## 1. 已有能力和剩余开销

[曲库改造记录](library-optimization-plan.md#十七实施记录)和[运行性能记录](runtime-optimization.md)使用过不同基线。现有首屏分页、稀疏排序、开框预热、在途取址交接和同版本快照复用都要保留。下表用于决定先测什么。

| 场景 | 1,000 首 | 5,000 首 | 10,000 首 | 50,000 首 |
|---|---:|---:|---:|---:|
| 开框即粘贴，含 25 ms 等待 | 26.4 | 27.2 | 28.4 | 76.6 |
| 索引可用后换词 | 0.44 | 1.48 | 2.07 | 10.59 |
| 顶部插入一首后重新搜索 | 未测 | 3.49 | 6.94 | 34.21 |
| 带屏蔽规则首次取整单 ID | 1.46 | 6.49 | 11.38 | 56.74 |
| 有远端基线的来源歌单置顶新增一首 | 0.73 | 3.76 | 7.07 | 30.42 |
| 单张普通歌单构成全库，读取并做 V8 序列化 | 0.41 | 1.89 | 16.04 | 81.20 |

单位为毫秒。来自本轮规划时在 Apple M5、Node 26.15.0 上的合成长文本与内存 SQLite 探测，主要场景每档取 5 次中位数。粘贴用并发预热和定时器模拟，未计入真实输入事件、IPC 和绘制。整单 ID 耗时未包含取址、解码或设备输出。V8 序列化用于估算跨线程开销，不等于设备同步耗时。上述数字不作为发布门槛。

另有两个影响优先级的观察。5 万首来源歌单一次加 10 首约 29.8 ms，与加一首接近，[收藏入口](../src/renderer/components/common/ListAddModal.vue)已经整批提交。将同样规模的曲库分成 10 张各 5,000 首的歌单，整库读取与序列化仍约 73.9 ms。前者应减少每次编辑的固定成本，后者应避免反复处理没变的歌单。

## 2. 依赖和实施顺序

共 18 项任务，按 0–7 批推进。直接依赖表示必须先取得的接口、对照或实验结论。同批无文件交叉的任务可以并行。实验可采用、放弃或因证据不足暂缓，后两种情况保留原行为，并记录原因。正确性验证失败时不得采用相应优化。

| 批次 | 编号 | 任务 | 直接依赖 | 完成标志 |
|---|---|---|---|---|
| 0 | B0 | 补齐分阶段基准和正确性对照 | 无 | 可重放同一输入，能区分冷、热和等待阶段 |
| 1 | R0 | 明确数据库版本与变更分类 | B0 | 同事务多种变化不丢失，无法确认时完整核对 |
| 1 | Y0 | 固定快照序列化与兼容契约 | B0 | 重现冷热差异，明确新生成、历史读取及旧端校验的对照 |
| 1 | S1 | 粘贴跳过防抖 | B0 | 两种粘贴入口各执行一次有效搜索 |
| 1 | P1 | 在线起播分段实测 | B0 | 定位主要等待段，给出样本、失败和请求次数 |
| 1 | L1 | 来源歌单写入分解与语义对照 | B0 | 可比较编辑意图、重启结果和实际写入成本 |
| 2 | Q1 | 按方向查找未屏蔽歌曲 | R0 | 只返回候选与状态，结果与完整顺序一致 |
| 2 | L2 | 来源歌单按编辑增量更新 | L1、R0 | 简单编辑减少整单工作，合并结果保持一致 |
| 3 | S2 | 大歌单空闲预热实验 | S1、Q1 | 验证首搜收益和播放争用，决定是否保留 |
| 3 | Q2 | 共享候选，分开预览与实际切歌 | Q1 | 预览无播放副作用，只有有效切歌能推进或停止 |
| 3 | Y1 | 歌单级快照片段与失效规则 | R0、L2、Y0 | 分段和完整路径遵循同一字节契约，未变片段可复用 |
| 4 | S3 | 修改后复用搜索索引块实验 | R0、S2、L2 | 单曲修改不重复构造无关块，结果与重建一致 |
| 4 | P2 | 点播取址与有效期传递 | P1、Q2 | 保持现有落盘时序，消除可证实的重复请求 |
| 4 | Y2 | 按调用方分配顺序，接入设备确认 | Y1 | 同版本不同歌单并发请求各自完整，新旧端正确确认 |
| 5 | P2b | 地址缓存异步持久化实验 | P1、P2 | 按实测与切源契约决定是否采用，独立回退 |
| 5 | Y3 | 连续编辑合并与同步屏障实验 | Y2 | 验证入队次序、确认与断线恢复，再判断合并收益 |
| 6 | P3 | 预加载、缓冲和切歌交接优化 | P2、P2b | 在选定的持久化策略下复测弱网、取消、临期和设备切换 |
| 7 | Z | 组合验收与取舍 | S3、P2b、P3、Y3 | 逐项记录实现或实验结论、回退行为及未验证范围 |

**并行边界。** R0 统一维护版本契约，Y0 独立建立对照样本，Y1 再接入两者。Q1、S2、S3 依次修改查询层。Q2、P2、P2b、P3 在播放器上串行验证。P2b 没有收益或缺少证据时直接记录放弃或暂缓，P3 继续沿用 P2 的同步保存行为。Z 要求有 P2b 的决定，不要求采用异步方案。性能采样串行执行，避开构建和其他压力测试。

## 3. B0　基准与判断规则

扩展现有的 [数据库基准](../tests/library-perf.cjs)、[Electron 入口](../tests/library-view.electron.cjs)和[运行时场景](../tests/runtime-perf.cjs)。保留原场景以便纵向比较，新增场景单独命名。记录基线和候选提交、平台、构建模式、夹具种子、缓存状态、样本数及失败原因。

1. **规模。** 保留 1 千、5 千、1 万、5 万首四档，分别覆盖短字段和长字段。同步另测 1 × 50,000、10 × 5,000 和一大多小。区分普通歌单、带远端基线的来源歌单、首次合并的旧来源歌单。含同 ID 不同元数据、历史本地文件和重复加入。
2. **时钟。** 搜索分别记录开框、最后一次有效输入、发出查询、返回、首行进入 DOM 或空态出现。播放以同一渲染进程的点击至目标曲首次 `playbackStarted` 为主指标，另核对媒体时钟前进。Worker 和主进程各自计时，通过请求标识关联。并行等待按实际重叠区间分析，不能把不同进程的时间戳直接相减。
3. **冷热。** 区分重启后首次访问、歌单已打开但搜索索引未建、索引命中、写入换版、隐藏回收后恢复。每次测冷建前核对确实未命中。独立导入、退出再测，保留 180 ms 输入准备的历史组，另测 0 和 50 ms。真实网络与本地模拟分表。
4. **统计。** 同机同配置交替运行基线和候选。可重复操作每版每场景至少 20 次，记录 P50、P95、最慢值、成功率和请求次数。独立冷启动至少 5 轮，列原始值及中位数。少于 20 个样本不据 P95 下结论。每项改动同时与上一阶段及 B0 比较，区分叠加收益。
5. **采用条件。** 下文百分比和时延均为建议验收目标。结果正确、失败可恢复是前提。对照场景的 P95 若增加超过基线的 10% 且超过 5 ms，隔离重测并解释成因。未达主要收益时保留基准，撤去无效复杂度。内存、网络量和后台 CPU 单独比较，避免用更多常驻资源换取偶发的几毫秒。

### R0　统一提交版本与变更分类

[libraryRevision.ts](../src/main/worker/dbService/libraryRevision.ts) 当前以 `max(kind)` 和一个 `trackId` 汇总未读取的变化。插入与单曲改写可能得到相同结果，来源状态改变与删除或重排也可能得到相同结果。只按最高类别判断会漏掉同时发生的其他修改。

1. 沿用临时表、事务触发器和连接内版本。按歌单分别记录目录、来源身份或状态、成员或顺序、歌曲字段的变化，允许多类同时出现。保留库版本与单歌单版本的现有更新范围，纯改名或目录调序只改变同步视图，临时列表不进入同步库版本。
2. 只有同一连接、相邻已知版本且能证明成员和顺序未变时，才向 S3 提供单曲字段更新提示。仅来源状态改变时可复用歌曲文本，但 Y1 必须更新来源状态。插入、删除、换 ID、跨单移动须标出受影响的双方。多个提交合并、多个 ID 改写或版本跨度不明时不得推断为单曲改写。
3. 写入前读取已提交版本，事务中只记录变化，提交后再发布版本。回滚不推进版本。换连接、版本链中断或分类不足时，Q1 重新定位，L2 完整核对编辑前顺序，S3 和 Y1 分别重读所需字段和快照片段。

**验收。** 用相同最终歌曲数量构造单曲改名、删后重加、重排加字段修改、来源状态加目录改名四组区别样本。另测连续提交后一次读取、跨单移动、回滚、清空恢复及重开连接。核对库版本、单歌单版本、变化范围及可复用字段。所有增量结果均与完整读取一致，旧游标不能跨版本生效，普通重复添加仍不产生变更。

## 4. 歌单内搜索

### S1　一次粘贴只触发一次立即查询

[SearchList.vue](../src/renderer/views/List/MusicList/components/SearchList.vue) 的原生输入框使用 `v-model.trim`、同步监听和 25 ms 防抖。右键入口 `handleContextMenu` 自行读取剪贴板并写入 `text`。当前还有分页查询和旧数组 Worker 两条路径。

- 在组件内区分普通输入、输入法确认、原生粘贴、右键粘贴。原生粘贴中 `paste` 先于 `input` 触发，应在浏览器应用选区替换后取最终值；若粘贴并经 `v-model.trim` 规范化后与当前 `text` 相等（如空白剪贴板或等价文本替换），`watch.text` 不会触发，组件内“待立即搜索”标记必须在同轮微任务、下一次 `input` 或 `blur` 时清零，否则后续普通按键会误跳过防抖。右键入口 `handleContextMenu` 直接写 `this.text = value` 会绕过 `v-model.trim`，需在保留原有空白规范化与选区语义的前提下对齐首尾空白处理。两者共用一次调度，不手动改变全局防抖函数。
- 粘贴时使之前排队的请求失效。保持与 [list-search.test.cjs](../tests/list-search.test.cjs) 中 `@common/utils` `debounce` 桩函数的兼容（不假设全局 `debounce` 提供 `.cancel()`，继续用 `searchRequestId` 令旧定时器失效并防止跨定时点重复执行）。保留 `searchRequestId`、结果页 `dispose()`、页面版本和焦点保护。顺应 Vue 3 `v-model.trim` 内置的输入法组词过滤而不叠加冲突监听，空词清空，目标页尚未就绪时只补发最新请求。失败可重试。
- **验收。** 受控时钟下普通连打只提交最后一个词，最后一次输入后满 25 ms 才发出。已就绪页面粘贴不等定时器，跨过原定时点仍只有一次有效查询。验证快捷键、右键、选区替换、相同文本、空剪贴板、中文输入法、Esc、切页和迟到结果。1 千及 5 千首索引命中组，输入至首行 P50 目标缩短至少 15 ms。

### S2　只为有收益的大歌单提前建索引

目前开框已调用 [prepareSearch](../src/renderer/views/List/MusicList/playlistPages.ts)，[查询层](../src/main/worker/dbService/modules/playlistQueries.ts)按 512 首让出执行权并共享在途构建。实验只改变提前启动的时机。

1. 在 [useListInfo.js](../src/renderer/views/List/MusicList/useListInfo.js) 的当前页首屏成功（冷加载与命中 `recent` 首屏缓存两种路径）且窗口可见后调度，并监听 `visibilitychange`。先对比仅开框预热、停留 500 ms 预热、停留 1,500 ms 预热。优先对冷建明显超出输入等待的规模启用。测试阈值由 B0 选定，不增加用户设置。
2. 快速切页、换版、隐藏和卸载时同时撤销待启动定时器和 Worker 侧推测任务。Electron IPC + Comlink 及 [playlistQuery.ts](../src/renderer/store/list/playlistQuery.ts) 的 `readPlaylistOnce` 去重不会自动跨进程传播取消或调用方计数，推测性预热需带独立标记/令牌（与开框触发的正式 `prepareSearch` 在 `readPlaylistOnce` 中区分）并配轻量取消通知。在 `playlistQueries.ts` 中按块检查是否仍有调用方，一旦正式 `search` 或显式开框 `prepareSearch` 附着到同版本在途 `building` 任务，须将其升级为不可取消，确保撤销推测预热绝不中断用户搜索。仅清除渲染计时器不足以取消已进入 Worker 的工作。
3. 沿用每类索引 16 MiB 估算预算和[后台回收](../src/renderer/core/useApp/useBackground.ts)。预热不得伪装成打开的搜索框。切歌、用户查询和写入优先。预热失败不弹错，正式查询仍能重试。

**验收。** 5 万首长文本，稳定停留后开框即粘贴，较 S1 同场景 P50 再降至少 25 ms。刚进页立即开框单列，不计入停留收益。快速切换 20 张歌单不遗留排队构建，同版开框与预热只建一次。复测无搜索浏览、切歌和隐藏 30、120、150 秒，结束搜索的索引能释放，打开的结果可恢复。若多数无搜索场景只增加 CPU 和内存，保留开框预热。

### S3　减少歌单修改后的索引重建

[buildSearch](../src/main/worker/dbService/modules/playlistQueries.ts) 已能在相邻版本单曲变化时只重读相关字段，但仍可能遍历全部 ID 并重建每个 [SearchBlock](../src/main/worker/dbService/modules/query/searchBlock.ts)。先分别统计字段读取、ID 读取、重建块数和匹配耗时。

- 使用 R0 的分类结果选择复用范围。仅来源状态变化时复用文本，成员或顺序可能改变时不得按单曲字段修改处理。多类变化取各自所需的失效范围并集，不能因同时改了封面而忽略重排。
- 先处理顺序不变的单曲字段修改，以及可确认旧块完整保留的尾部追加。对排序未变的单曲元数据更新（如 [online.ts](../src/renderer/core/music/online.ts) 回写 `picUrl`），先核对 `name`、`singer`、`albumName` 是否变化：未变则 0 块重建，变化则只重建所属单块。只有区间 ID、顺序和文本均可证明不变时才复用整个块。版本跳跃、多曲改写、超预算缺块继续按现有逻辑核对。
- 置顶或删除会移动后续块边界。除 `SearchBlock.at` 依赖固定块宽取模外，`playlistQueries.ts` 的 `findMatches` / `inBatches` 也按 `offset / blockSize` 固定步长索引，不可直接复用错位块。单独比较保留现有重建和引入块内相对偏移的成本。只有置顶场景确有收益才扩大实现。
- **验收。** 与[完整匹配](../src/common/utils/playlistSearch.ts)逐项对照 ID、原下标、四级排序和同分顺序，覆盖第 511–513 首、跨块移动、连续写入、Unicode 大小写及宽泛查询。5 万首单曲修改后再次搜索 P50 降低至少 30%，分别报告字段修改和置顶结果。切页、写入、关闭搜索框期间旧版本不得回填。

## 5. 带屏蔽规则的顺序切歌

### Q1　按需查找第一首允许播放的歌曲

当前 [adjacentPosition](../src/renderer/core/player/playQueue.ts) 对超过 500 首的未编辑普通顺序歌单走相邻位置查询。存在屏蔽规则时转入 [ensureSequence](../src/renderer/store/player/sequence.ts)，首次要取得整单 ID 和屏蔽结果。后续已有缓存，优化目标是第一次预览或切歌。

1. 在[查询类型](../src/common/types/playlist.d.ts)增加内部候选查询。通过现有 [list_query](../src/main/modules/commonRenderers/list/rendererEvent.ts) 传入歌单、已读版本、锚点 ID、方向、是否允许回绕及规则。校验枚举与必填项，返回最终歌曲完整对象（`track: LX.Music.MusicInfo | null`）、原始下标 `index`、`total`、版本及明确状态（区分找到、到达边界、全单不可播、锚点失效），正常命中时一次 IPC 即可取得目标。查询本身不停止播放、不修改当前曲或队列。剩余方向无候选只证明到达边界，须确认整单均不可播放才返回 `all_blocked`：不回绕模式扫到末尾时，若当前锚点自身未被屏蔽，即可直接判定为 `end`（无需回扫锚点之前）；仅当锚点自身也被屏蔽且剩余方向无候选时，才需检查另一侧是否存在任意一首可播歌曲（找到首条即停并返回 `end`，全无才返回 `all_blocked`）。数据库错误不能被解释成空队列。
2. 在 [PlaylistOrder](../src/main/worker/dbService/modules/query/playlistOrder.ts) 用排序值和 rowid 定位，从锚点两侧按正确顺序读取小批 ID、歌名和歌手。沿用 `blockedBy` 的规范化和转义逻辑，先试 64 条起步；找到候选就停，只为最终歌曲取完整信息。反向扫描要同时反转两个排序字段。
3. 依据方向和播放模式最多走一圈，跨批次让出 Worker 并检查版本，禁止逐首 IPC。遇到旧库异常排序、无可靠锚点或无法证明顺序时沿用完整顺序路径。密集屏蔽时，未命中按阶梯放大批次（如 64 → 256 → 512）或在累计扫描超过阈值后转入 `readIds` 构建并缓存 `order.blocked`，避免连续屏蔽近万首时拆成上百次小查询且下次切歌重复扫描。

**验收。** 以完整顺序算法为对照，比较候选 ID、原位置、到尾和停止语义。覆盖空单、单曲、零命中、当前曲也被屏蔽、仅当前曲可播、全部屏蔽、连续屏蔽 9,999 首、同序号、删除锚点及读取中换版。5 万首稀疏屏蔽组若首批内有可播项，只扫描一批，零整单 ID 返回，首次候选查询 P50 较 B0 降低至少 70%。最坏情况下扫描有界，写入可以在批次间提交。

### Q2　统一预览和实际选曲

[getNextPlayMusicInfo 与 selectAdjacent](../src/renderer/core/player/action.ts) 共用 Q1 的候选查找和有效性检查，分别处理查询结果。顺序与列表循环沿用 `ordinaryCandidate` 的回绕条件。只有实际切歌入口在提交前再次确认播放尝试、歌单与队列版本、锚点、模式和规则仍有效后，才可以改变播放状态。

| 查询结果 | 预览与曲尾后台预载 | 实际手动或自动切歌 |
|---|---|---|
| 找到候选 | 返回候选，允许准备备用资源，不移动游标 | 复核后接管或正式播放，手动回绕沿用原语义 |
| `all_blocked` | 返回空候选，取消未接管的备用任务，当前曲继续播放 | 对齐 `{ stop: true }`，仅此时执行 `handleToggleStop()` |
| `end` | 无候选，不改播放或历史 | 顺序模式自动到尾只结束推进，既不回绕也不清空队列 |
| `anchor_missing`、版本过期或查询失败 | 丢弃过期候选，必要时刷新定位，禁止清队列 | 按现有次数重定位，锚点已删时按原位置和完整顺序续播。读取失败走错误路径 |

- 复用 [sequence.ts](../src/renderer/store/player/sequence.ts) 的有限热缓存。候选与歌单版本、锚点、方向、回绕条件、规则和队列版本绑定。当前 `invalidateSequence()` 会在 `dislikeInfo.rules` 变化时清空 `revision`、`total` 与 `positions`；对未展开整单 ID 的分页歌单（`!source.ready`），仅规则变更（如点击不喜欢当前歌曲 `dislikeMusic()`）不得清空 `revision`、`total` 和锚点位置，只淘汰绑定旧规则的候选预览并同步 `source.rules`，否则会立刻退回整单 `ids` 扫描；仅在 `source.ready === true` 时才需作废已缓存的整单屏蔽集。预览不能前移游标。每次异步返回后复核点播意图、播放尝试、模式和规则，换版只按现有上限重试。
- 保留随机、单曲循环、心动、插播、下载、临时列表、手动重排及[队列窗口](../src/renderer/core/player/queueWindow.ts)需要的完整顺序。展开队列后再切歌，当前项、总数和原歌单位置必须一致。

**验收。** 5 万首、相邻 1–3 首被屏蔽的本地夹具，首次点击下一首至目标起播 P50 目标缩短至少 25 ms。重复预览同一有效候选不发新查询。预览期间新增屏蔽、切源、插播、删歌、连按前后曲，过期目标不得起播。更新[旧测试](../tests/library-playback.test.cjs)中固定要求 `track → ids → track` 的断言，保留密集屏蔽、完整顺序和队列回退的独立覆盖。

**专测预载误停。** 当前曲仍在播放，进入最后 10 秒前使整单被屏蔽。分别主动预览和触发预载，断言没有取址、暂停、停止、换曲、清空历史或新增播放记录，当前播放时钟继续前进。再用独立用例触发真实曲尾和手动下一首，确认各只停止一次。若预览返回前解除屏蔽或重新点歌，旧的不可播结果不得使新歌曲停止。

## 6. 真实在线起播与预加载

### P1　找出点歌后实际在等什么

沿[在线列表点播](../src/renderer/components/material/OnlineList/usePlay.ts) → [首源准备](../src/renderer/core/player/prepareClick.ts) → [正式选曲](../src/renderer/core/player/action.ts) → [媒体资源](../src/renderer/plugins/player/index.ts) → [首次起播事件](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)记录同一次用户操作。一次点播可包含多次播放尝试和换源，分别记录操作号、尝试号、预载接管与最终结局。

| 阶段 | 记录内容 | 需要回答的问题 |
|---|---|---|
| 点击至选曲确认 | 写入或去重、缓存通知、按 ID 定位、首源准备起点 | 写入与取址实际重叠了多久 |
| 获取地址 | 初始化、内存与 SQLite 命中、首源、换源、刷新、缓存写入 | 取得有效地址后还有哪些等待或重复请求 |
| 媒体加载 | 设备选择、设置资源、首次响应、可播、缓冲次数、首次播放和时钟前进 | 主要耗时发生在网络、媒体准备还是应用调度 |
| 交接 | 预载启动、取址中、缓冲中、已就绪、失效原因、额外请求和字节 | 何时能安全接管，提前多少才有价值 |

**两组测量都要保留。** 入口同时覆盖两条在线点播路径：(a) 在线搜索/榜单列表点播（`OnlineList/usePlay.ts`，含 `addListMusics` + `prepareOnlineClick` + `locateTrack`），并单独采样当前会跳过 `prepareOnlineClick` 的单平台搜索组（`allowSearchFallback: true`），以判断其写入与定位等待是否值得在 P2 纳入带校验的并行准备；(b) 歌单内在线曲目点播（`MusicList` → `playListById`，无写入但含 `locateTrack`），再加手动/自动切歌。受控组扩展 [runtime-perf.cjs](../tests/runtime-perf.cjs) 的 `handoff`，固定取址 180 ms、媒体响应 120 ms，另加快网、慢响应、断流、过期和首源失败场景。真实组使用获准使用的音源和测试曲目，基线与候选交替测同一发行、音质、设备与网络，区分冷启动、冷地址、缓存命中、点播、手动切歌和自然曲尾。正常频率取样，遇限流停止该组并记录。

**验收。** 每次点击都能追踪至成功、取消、失败或超时。按组列成功样本耗时、总操作数、失败率、取消数和重试次数。只保留匿名统计，不记录地址、凭据、脚本内容或歌曲名称。真实组无法取得首字节时标为未测，不用 `loadstart` 替代。没有物理回环测量时只报告起播事件和媒体时钟。真实样本不足时只确认受控行为，保留真实组待验收。

### P2　缩短在线点播路径

当前已支持部分点播并行准备首源，正式播放仍须确认列表写入和选曲意图。P2 只优化取址与结果传递，保持 [finish](../src/renderer/core/music/urlCache.ts) 的保存和切源复核时序。按 P1 排名逐项复测，落盘延迟单列给 P2b。

| P1 观察到的现象 | 试验及限制 |
|---|---|
| 同一目标重复读取或取址 | `prepareOnlineClick` 在缓存命中时返回 `null`，正式取址会重新检查。分别统计内存命中、数据库回读和真实音源请求。只有原有有效期、切源、清缓存和点播意图核验均可保留时才省去重复读取。共享取址要求发行、音质、实际来源、音源版本、账号和刷新语义一致。最后一位使用者退出再中止，不合并下载或不同发行 |
| 预载回读有效期或换源后失去预载 | [预载路径](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts) 目前按原请求键回读。让内部结果携带 URL、有效期、实际命中的歌曲 ID、发行、来源、音质及解析源版本，覆盖缓存命中、换源、降档和正常解析。保留原请求身份以核验选曲，禁止把备用源地址存到首选键。无法确认对应关系则回退正式取址，兼容只消费字符串的调用方 |
| 回退或网络请求占主导 | 先消除重复失败和无效重试，保留手选发行、音质及来源优先级。只有网络本身慢时记录外部耗时，不并发请求所有音源，不扩大重试预算 |

**验收。** 检查首源成功、缺失和超时，单来源模糊回退、跨平台手选、同 ID 不同发行、写入失败、预取后暂停和快速 A→B→C。有效点播只记一次最近播放，取消或失败零记录。受控组重复成功取址降至每个目标一次，必要刷新单列。对 P1 已证实的等待段，目标场景点击至起播 P50 降低至少 10% 或 20 ms，P95、成功率和请求量无实质退步。不能证明用户收益时保留现有流程。 对实际换源或降档样本，核对预载使用的命中键、地址和过期时间，结构化结果完整时不为查询有效期额外回读 SQLite。保留[缓存写入期间切源](../tests/player-music-requests.test.cjs)和[同一脚本重新加载](../tests/music-url-cache.test.cjs)两组既有断言。

### P2b　地址缓存异步持久化实验

**已明确的播放契约。** 缓存保存成功不是起播的必要条件。保存返回 `false` 或抛错时，只要地址仍有效、音源和播放意图未变，当前点播仍可继续。保存尚未应答时，保留[切源回归测试](../tests/player-music-requests.test.cjs)的装载边界。若此时从 A 切到 B，旧地址 A 不得交给播放器。依据为 [R20 修复要求](audit-fixes-v2.md#mu-取址与歌词封面)、[同脚本重载要求](audit-fixes-v3.md#sr-自定义音源切换与移除)和[当前缓存处理](../src/renderer/core/music/urlCache.ts)。

**实验范围。** 以 P2 为对照，先从 P1、P2 的正常负载中量出缓存保存给起播实际增加的等待，扣除与列表写入和取址重叠的时间。优先试验提前准备缓存数据、让保存与其他必要工作并行。正式装载前仍须等本次保存应答并复核当前请求。若收益只能来自提前装载旧地址、放宽现有断言或人为延长保存时间，记录不采用，直接进入 P3。

1. **分开管理播放和缓存。** 请求内暂存不对其他调用方可见。只有[主进程](../src/main/modules/winMain/rendererEvent/music.ts)与[数据库](../src/main/worker/dbService/modules/music_url/dbHelper.ts)接受写入，且会话、解析源代次、清理界限和请求序号仍有效时，才发布相应内存条目。拒写或异常时只丢弃该次暂存，保留较新值。保存异常须可诊断。
2. **复核任务归属。** [click.consume 后的清理](../src/renderer/core/player/action.ts) 会调用 `click.cancel()`。区分取址取消、已移交的媒体和已提交的写入。保存成功不能恢复已被切源、暂停或换曲撤销的播放意图。预载接管也必须复核实际发行、音质和有效期。

**正确性验收。** 用可控的保存应答逐步检查 `setResource` 装载序列、备用媒体接管、首次起播计数、内存命中和数据库回读。保留现有断言，补齐以下交错。

| 场景 | 必须满足的结果 |
|---|---|
| A 已解析，保存延迟后成功，全程不切源 | 应答前 `loaded` 为空，应答后仍有效才装载 A 一次，实际起播只计一次 |
| 保存返回 `false` 或抛错，地址与播放意图仍有效 | 两种结果分别验证。当前曲正常装载一次，不因缓存失败重试取址或跳歌，失败条目不发布为缓存命中 |
| A 保存未回复时切到 B，再放行 A 的成功或失败应答 | 切源前 `loaded` 为空，B 就绪后装载序列只有 B。A 不得短暂装载、接管备用媒体或产生起播记录 |
| A→B→同一脚本 A，第一次 A 的应答迟到 | 第一次 A 的尝试取消。新 A 只能使用当前有效结果，原本有效的同版本磁盘缓存仍可命中，见[重载测试](../tests/music-url-cache.test.cjs) |
| 暂停、换曲、旧写晚于新写、清缓存或重建窗口 | 迟到回复不抢播、不覆盖新值。清缓存不打断已确认的当前播放。重启回读确认已清理的条目不会复活，旧窗口不能污染新会话 |

**采用与退出。** 全部正确性用例通过后，再比较正常负载下点击至目标曲首次 `playbackStarted` 的时间。相对 P2，P50 至少降低 10% 或 20 ms，且满足 B0 的回归要求，才采用实验。任一正确性用例失败或收益不足则撤去实验路径，证据不足则暂缓。两种情况均保留 P2 和回归用例，记录决定后继续 P3。

### P3　预加载时机与缓冲交接

先登记 P2b 结论并固定对照版本。实验未采用时以 P2 为基线，已采用时以 P2b 为基线。[预载逻辑](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts) 当前在曲长超过 10 秒且剩余不足 10 秒时启动。已有在途取址接管，普通手动下一首可接管缓冲中的备用媒体，自然曲尾沿用就绪条件。

1. 先统计未命中的原因，区分尚未触发、排队、临期、设备变化、候选变化和媒体失败。只在“准备太晚”占主要损失时试验按近期取址和缓冲耗时调整提前量，保留固定窗口对照，限定最大提前量、地址有效期和一个备用媒体。
2. 保持 [activateStandbyResource](../src/renderer/plugins/player/index.ts) 对当前尝试和设备的复核。测试取址中、媒体缓冲中、已就绪三种接管点。变更队列或屏蔽规则后取消过期任务，不得释放已转交给正式播放的资源。细化 `usePreloadNextMusic.ts` 的 `setProgress` 行为：向回拖动进度条离开预载窗口时，当前不会释放已缓冲的 `standbyAudio`，须及时取消并释放过期备用媒体，避免陈旧地址长驻直至过期；`setProgress` 现有 3 秒冷却（`curTime - preProgress < 3`，而 `runtime-perf.cjs` 直接改 `currentAudio.currentTime` 绕过了该事件），测试须同时覆盖真实进度拖动与直接时钟推进；调整重试和重武装时机时保留单曲失败上限（如沿用 `preloadMusicInfo.info` 或有限次数），避免失败后随每次 `timeupdate` 反复重试。
3. 弱网下记录 `waiting`、恢复时间、有效 Range 请求、重复传输和跳过歌曲造成的浪费。优先恢复当前有效资源。过期或不可恢复时沿用已有故障预算，设备失败不得意外外放。

**验收。** 固定交接夹具首曲加 10 次切歌仍为 11 次成功取址，10 次接管逐次核对目标，不用这 10 次单独断言 P95。分别比较手动点击与自然 `ended` 至下一首起播。调整时机需让目标弱网组的 P95 至少降低 15%，同一播放脚本总媒体字节增幅不超过 5%，快网、暂停、错误跳过和无预载路径不退步。无法可靠计量字节时暂不扩大预载范围。

## 7. 来源歌单写入

来源歌单保存用户在两次在线更新之间的编辑意图。设备快照保存两端上次确认一致的曲库。两者共享提交后的版本信息，不能互相替代。

### L1　拆分写入成本并建立旧实现对照

[addMusics](../src/main/worker/dbService/modules/list/index.ts) 已通过成员查询去重并稀疏插入。绑定来源后还会读取整单 ID，`getSourceListEditState` 先后对编辑前后调用 [accountSourceListEdits](../src/common/utils/listSync.ts)，最后将完整状态写入 [my_list_source_sync.state](../src/main/worker/dbService/modules/list/dbHelper.ts)。

- 给数据库基准增加无远端快照、有效远端快照和手动排序三组，分开计时成员检查、顺序校验、读取 ID、解析与验证状态、编辑意图计算、序列化（单独统计 `remoteIds` 与 `appliedIds` 占比，便于 L2 评估复用未变 `remoteIds` 序列化片段的价值）、提交和版本发布。统计读取行数、业务表变更行数、状态字节、WAL 增量，区分首次编辑和连接内复用。不要把临时版本表的变更计入歌曲行数。
- 将基线实现作为测试对照，固定时间和生成的标识，逐步重放置顶、追加、批量、移除再加回、重复添加、换源、跨单移动、重排、远端重放、备份恢复及下一轮合并。对照中间状态和最终顺序，不能只核对净增删数量。

**验收。** 对比 10 次单加和 1 次加 10 首，分别覆盖头尾插入及批内重复。两组按各自操作定义校验顺序。每种写入都验证重启读取和事务失败后的回滚。若主要时间在完整 JSON 读写，明确给出 v7 保持格式时可消除的部分。

### L2　简单编辑增量计算，复杂编辑保留完整核对

1. 第一批只优化本地置顶、追加和删除。已有来源状态合法、来源身份相同且已确认 `appliedIds` 与编辑前顺序一致时，直接按实际新增或删除的 ID 更新意图集合和顺序。首次读取先核实，之后用连接内已提交的歌单版本证明可复用。不可仅根据数量相同推断顺序相同。 按 R0 校验连接与变化范围，来源身份或成员变化无法追溯时重新核对。
2. 保持 `remoteIds`、`appliedIds`、`localAddedIds`、`localRemovedIds`、`preserveLocalOrder`、`hasRemoteSnapshot` 和 `resetId` 的现有含义及排序。若仅远端手动意图有变化，仍要提交。陈旧来源、未知基线、旧端回写、重排、换源和跨单移动先走旧分支，按 L1 结果决定下一批范围。
3. 歌曲、排序、来源状态在同一事务提交。[libraryRevision.ts](../src/main/worker/dbService/libraryRevision.ts) 的 `getPlaylistRevision()` 在 `db.inTransaction` 为真时会抛错，因此 L2 必须在 `editMusics` 开启事务前核对提交前版本，事务内不得原地改写缓存数组/集合（确保回滚不污染内存），事务提交后再读取新版本并发布缓存与通知。沿用 [ListEvent](../src/main/event/ListEvent.ts) 和[写入确认](../src/renderer/store/list/cacheWrites.ts)，完全无变化时直接应答，不广播、不推进版本。集合缓存有大小上限，绑定连接和歌单版本，须覆盖所有非增量写入路径的失效（`removeUserLists`、`updateUserLists`、`musicOverwrite`、`listDataOverwrite`、`importListBackup`、`updateSourceList`、`applyRemoteSourceListUpdate`、`applySourceListOrder`、`musicsMove`、`musicReplace`、`musicsPositionUpdate`、`musicsClear`），并接入 `trimPlaylistCaches` 在窗口隐藏后释放。
4. v7 仍需写出完整 JSON，不承诺常数时间。若剩余成本主要来自全量序列化，记录上限并停止该路径。拆表、持久化操作日志和协议升级需要另行评估迁移与回退。

**验收。** L1 全部重放结果与现有算法一致。5 万首有效来源歌单连续简单编辑的 P50 目标降低至少 40%，同时报告首次校验成本。重复操作零业务写入，普通歌单正常新增仍只写一首歌曲和一条排序记录。故障注入覆盖写状态失败、提交失败、通知迟到、关库重开和同 ID 重建歌单。

## 8. 歌单级快照复用与多设备同步

### Y0　先确定快照的字节兼容规则

**已复现的差异。** 在基线的内存 SQLite 中，用 `musicOverwrite` 写入一首按 `name、singer、interval、source、id、meta` 排列字段的歌曲。读取 `getListDataForSync(true)`，再执行 `trimMusicLists(null, null)` 并重读。[热缓存](../src/main/worker/dbService/modules/list/index.ts) 保留了传入顺序，`readListMusics` 从数据库重建时以 `id` 开头。两次库版本相同、字段值深比较相等，JSON 字节却不同。旧路径没有唯一的字节结果。

1. 先把上述样本加入[数据库同步测试](../tests/source-list-sync-db.test.cjs)。保留基线的热读、淘汰后冷读、关库重开样本及两种协议视图。补充嵌套元数据、数字和字符串 ID、空值、缺失字段、同 ID 不同内容及目录调整。对照同时记录业务内容、实际输出字节和现有协议摘要。
2. **新生成的快照。** 以同一已提交数据按数据库冷读规则完整重建的结果作为候选参照。热读、冷读、片段复用、客户端确认和覆盖前核验共用该定义，各协议视图独立比较。不得在序列化时原地改写缓存对象。先验证字段与类型往返无损，若内容本身不同，定位差异并暂停相关优化。
3. **历史文件与旧设备。** 历史文件按原始字节和已有键读取校验，禁止重写历史或替换已确认基线。用旧端实际发出的内容和预期摘要验证双向同步、断线合并和覆盖前置条件。保留现有协议允许的兼容分支，不凭深比较相等忽略摘要不符，不得把旧回复当作新版本确认。

**验收。** 基线用例能稳定重现差异。新生成的同一协议视图在缓存命中、淘汰、后台清理和重启后输出一致。旧文件仍可读取，旧端不会因字段顺序变化反复同步或误判冲突。增加真实改动的反例，旧的 `expectedMD5` 必须阻止覆盖。原始输出本就稳定的样本仍须与原版逐字节一致。若历史兼容或一致性不能同时满足，保留受影响路径的完整旧实现，Y1、Y2 不得在该路径启用片段复用。

### Y1　跨版本复用未变歌单

[ListManage](../src/main/modules/sync/server/modules/list/manage.ts) 已合并同版本在途任务，确认时可复用摘要键。[getVersionedListData](../src/main/worker/dbService/index.ts) 在新版本仍会返回整库。优化目标是只改一张歌单时，避免把其他歌单重新读成完整对象并跨线程传输。

1. 在数据库 Worker 按同一个已提交视图取得库版本、目录顺序、各歌单版本和必要的元数据。按 R0 区分目录、来源状态和歌曲内容。纯目录变化重组目录，复用未变歌曲数组。若分批读取时允许写入插队，发布前再核对库版本，发生变化则丢弃混合结果，合并到最新任务。
2. 依照 Y0 的完整读取参照缓存歌曲数组片段。不得直接拼接 SQLite 的原始 `m.meta` 文本。按 `readListMusics` 解析并校验歌曲字段，分别组装目录与来源状态，避免为两个协议版本常驻两份完整数据。只在同步有需求时建立，按实际字节计量，先试 8 和 16 MiB 两档，接入 `trimPlaylistCaches`。与完整歌曲缓存共同观察，禁止额外常驻无限制的曲库副本。
3. 用 [buildUserListInfoFull](../src/common/utils/listSync.ts) 与 [withoutSourceSyncState](../src/main/modules/sync/listEvent.ts) 构造两种视图。保持字段顺序、数字与字符串 ID、缺失字段与 `null`、数组顺序和来源状态。以各自完整 JSON 字节计算现有协议摘要，不能用分段摘要拼接替代。[listDataOverwrite](../src/main/worker/dbService/modules/list/index.ts) 的 `expectedMD5` 校验采用 Y0 对应视图，校验与覆盖之间不得插入其他提交。

| 变化 | 复用与失效 |
|---|---|
| 单曲元数据、歌曲顺序、来源手动意图 | 使对应版本失效，跨单移动涉及两张。相同歌曲 ID 在不同歌单中不得共用未经核对的内容 |
| 歌单改名、目录调序、位置时间变化 | 重读目录，重组对应字段。仅靠歌曲版本无法发现全部目录变化 |
| 来源切换、覆盖、备份导入、删除后重建 | 重新核对身份和受影响范围，范围不明时整库失效 |
| 数据库重开、用户空间切换、片段缺失或超预算 | 隔离旧缓存，按需重读。无法证明一致时使用原完整路径，损坏数据明确报错 |
| 临时播放列表、未提交或回滚的写入 | 维持现有同步范围，不发布新的同步基线 |

**验收。** 两种协议分别以 Y0 通过兼容性验证的完整读取结果为参照。分段生成与完整生成的字节、摘要必须一致，历史文件仍按原始内容校验。10 张各 5 千首、片段全部可容纳且预热后，只改一张，未变的 9 张不重读歌曲行。目录单独变化不重读歌曲。另测单张 5 万首、缓存淘汰和重启，报告实际复用率、峰值与稳态内存。只有一张歌单且整张变化时，不预设相同收益。

### Y2　接入广播、设备确认和恢复

- **分开共享快照和查询顺序。** [ListManage](../src/main/modules/sync/server/modules/list/manage.ts) 当前按库版本共享在途任务。共享部分只包含同一用户空间、数据库连接和已提交版本的快照生成与保存结果。数据库 Worker 负责片段、完整 JSON 及 `key` 和 `legacyKey`，主进程负责文件、索引与 `fileRevision`。需要保存时仅向落盘方转交独立的字节缓冲，不得转移缓存片段的底层缓冲或对同一缓冲重复转移。
- **各调用方独立取得 `sourceOrders`。** [本地广播](../src/main/modules/sync/server/modules/list/sync/localEvent.ts) 按批次收集受影响的歌单，[对端写入](../src/main/modules/sync/server/modules/list/sync/handler.ts) 按实际提交结果收集。沿用 [getSourceListOrders](../src/main/modules/sync/listEvent.ts) 的适用范围，跨单移动核对两端。按共享任务实际返回的版本向 Worker 查询各自的顺序，结果按动作和设备能力分发。不能将首个请求的歌单集合视为该版本全部需求。仅需摘要的请求不查询顺序。
- **处理迟到请求和换版。** 已有顺序结果只复用同版本已覆盖的 ID，晚到的调用方补查缺项。区分普通歌单无需顺序、已删除与未查询。补查时发生换版，放弃跨版组合，重新取得同一视图的快照和所需顺序，保持动作队列顺序。重试仍不一致时走现有失败恢复，不确认旧版本。不得为顺序补查重新解析整个快照。首次同步、历史合并及备份仍支持完整读取。同步更新 [Worker 测试桩](../tests/library-snapshot.test.cjs) 和[设备同步测试桩](../tests/source-list-sync-db.test.cjs)。
- **客户端。** [list_sync_get_md5](../src/main/modules/sync/client/modules/list/handler.ts) 按本端实际数据和 `includeSourceSyncState` 生成对应摘要，可让 Worker 直接返回结果。保留覆盖操作前的预期摘要核验。收到服务端版本号不能直接确认内容相同。
- **共同基线。** 保持[快照文件校验](../src/main/modules/sync/server/modules/list/snapshotDataManage.ts)、[索引提交](../src/main/modules/sync/server/modules/snapshotIndex.ts)、设备确认令牌、本地版本与文件版本复核。旧设备的时间修正、成员一致兼容分支按现有条件运行。文件缺失、内容损坏、保存失败、确认迟到均不得提前推进基线。

**并发验收。** 用可控等待点固定以下交错，断言调用方各自收到的歌单集合、来源身份、ID 顺序、手动排序标志和版本，不能只统计生成次数。

| 同一库版本下的请求 | 期望结果 |
|---|---|
| 设备甲请求 A，乙请求 B，交换先后顺序再测 | 只生成一份快照，甲收到 A，乙收到 B，均无缺项或串单 |
| 先请求摘要，再请求 A、A+B 及跨单移动 | 摘要不含歌曲对象，后续请求仍能拿到各自顺序，移动含受影响的两张来源歌单 |
| 快照已保存，顺序补查前发生新提交 | 不得发送旧键配新顺序，晚到确认不能推进共同基线 |
| 同时存在新旧设备、一个请求取消或写盘失败 | 取消不影响其他有效调用方，旧端沿用兼容格式，保存失败不发布成功结果 |

**性能验收。** 无就绪设备时不为本地编辑生成同步快照。分别验证 1 台、2 台和 8 台新旧混合设备，单次无并发编辑每个实际读取版本只生成一次服务端快照。10 × 5,000 只改一张时，预热后 Worker 返回给主进程的完整歌曲对象数量及序列化字节分别统计，摘要请求不得返回完整歌曲。服务端从开始生成至快照可用的 P50 目标降低至少 30%，另列客户端摘要时间和所有设备确认时间。若文件写入或网络占主导，单列耗时，不按重读行数推算端到端收益。

### Y3　连续编辑减少重复生成

目前同一提交已按 `list_changed` 批量发送，单设备发送也已串行。先用每隔 50 ms 加一首、连续 10 次的脚本记录实际生成次数、发送次序和确认时延。另测一次批量加 10 首。若重复生成已被在途合并消除，结束实验。

若跨提交仍反复生成，只对可证明兼容的连续编辑试验最多 100 ms 的合并等待，从第一条操作计时。任何后续操作都不能延长该截止时间。明确区分三个可观察的时点。

| 时点 | 完成条件 | 后续动作 |
|---|---|---|
| T1 本地提交 | 歌曲、顺序和来源意图已提交，变更已登记到有序批次 | 可按原契约应答本地操作，不能宣称设备已同步 |
| T2 快照就绪并入队 | 对应版本快照已保存，顺序核验完成，批次已按提交顺序挂入相关在线设备的发送队列 | 后继操作可以继续，无须等待远端网络回复 |
| T3 对端确认 | 对端实际内容通过现有协议校验，本地库版本、文件版本和设备令牌仍有效，共同基线索引提交成功 | 只有该设备可推进到已确认基线 |

[localEvent.ts](../src/main/modules/sync/server/modules/list/sync/localEvent.ts) 的 `flush()` 当前以 `void` 发起广播，`sendListActions` 另行登记 `pendingWrites`。增加可等待的本地入队完成信号，覆盖已经开始生成和仍在合并窗口的早期批次。关掉计时器和调用 `flush()` 都不代表到达 T2。

- [接收对端动作](../src/main/modules/sync/server/modules/list/sync/handler.ts)、[进入首次同步或重连](../src/main/modules/sync/server/modules/list/sync/sync.ts)、覆盖、备份建单、来源合并或重置、旧端位置更新及需要回复的操作，先关闭合并窗口。对需要保持顺序的前序批次等待 T2，再执行依赖这些批次的读写或入队。不得在同一设备的请求处理链上等待对方回调完成 T3。
- 不跨网络等待持有数据库事务。快照生成或入队失败须给等待者明确失败结果，后继动作不得越过失败批次宣告成功。无就绪设备时跳过广播。停止服务或断线时取消待发定时器，对仍在线的设备保持顺序，对不可达设备终止等待、保留最后确认基线，重连后重新核对。
- **顺序验收。** 人为暂停第一批快照保存，再插入第二批、本地覆盖或对端动作，验证 T2 前不能抢先入队。放行本地保存但延迟对端回复，确认后继请求能继续、基线仍停在旧值。再测试双方同时编辑并互发请求、确认乱序、执行中断线和停止后重启。所有等待都有终态，无相互等待、漏发、乱序或迟到确认回退。
- **收益验收。** 连续操作的生成次数较 Y2 至少减少 30%，单次合并额外等待不超过 100 ms，持续编辑不会无限推迟首批。分别记录 T1 至 T2、T2 至 T3，不能把网络时延算成合并等待。两端最终歌曲、顺序、来源意图和共同基线符合原协议。若节省不足或需要改变协议，保留 Y2。

## 9. Z　组合验收与回退

### 9.1 各阶段的测试入口

以下是基线已存在的入口。新增场景按任务补到对应套件。执行局部测试时只将表内相关的 `*.test.cjs` 文件接在 `node --require ./tests/heart-mode/register.cjs --test` 后。基准通过下方 npm 脚本运行，Electron 入口单独执行。路径相对仓库根目录。

| 任务 | 优先扩展的测试 |
|---|---|
| B0、R0 | [数据库基准](../tests/library-perf.cjs)、[运行性能基准](../tests/runtime-perf.cjs)、[版本与索引](../tests/library-queries.test.cjs)、[写入和回滚](../tests/library-order.test.cjs)、[版本与快照](../tests/library-snapshot.test.cjs) |
| S1–S3 | [搜索匹配](../tests/list-search.test.cjs)、[分页与失效](../tests/library-queries.test.cjs)、[歌单视图](../tests/library-view.test.cjs)、[后台清理](../tests/background-idle.test.cjs)、[Electron 歌单](../tests/library-view.electron.cjs) |
| Q1–Q2 | [歌单查询](../tests/library-queries.test.cjs)、[歌单播放](../tests/library-playback.test.cjs)、[点播意图](../tests/player-list-intent.test.cjs)、[模式与插播](../tests/heart-mode/playback.test.cjs) |
| P1、P2、P3 | [音乐请求](../tests/player-music-requests.test.cjs)、[缓存](../tests/music-url-cache.test.cjs)、[预载交接](../tests/dual-instance-handoff.test.cjs)、[缓冲恢复](../tests/player-buffering-recovery.test.cjs)、[输出设备](../tests/media-device-sound-effect.test.cjs)、[音源取消](../tests/user-api-cancel.electron.cjs) |
| P2b | [写入期间切源](../tests/player-music-requests.test.cjs)、[写入序号、清理与重载](../tests/music-url-cache.test.cjs)、[预载交接](../tests/dual-instance-handoff.test.cjs) |
| L1–L2 | [排序与写入](../tests/library-order.test.cjs)、[空操作](../tests/library-noop.test.cjs)、[写入应答](../tests/library-ipc.test.cjs)、[来源合并](../tests/source-list-merge.test.cjs)、[来源状态](../tests/source-list-sync-db.test.cjs)、[备份](../tests/backup-source.test.cjs) |
| Y0 | [冷热与覆盖前核验](../tests/source-list-sync-db.test.cjs)、[文件与共同基线](../tests/library-snapshot.test.cjs)、[旧端双向联测](../tests/source-list-device-sync.electron.cjs) |
| Y1–Y3 | [歌单快照](../tests/library-snapshot.test.cjs)、[快照保存](../tests/sync-snapshots.test.cjs)、[多实例和旧版本](../tests/source-list-device-sync.electron.cjs) |

在隔离副本及临时资料目录中运行。构建脚本会清理 `dist` 和 `build`，不要在他人正在使用的副本上构建或替换共享原生依赖。上表的 `*.electron.cjs` 在生产构建后用 `node` 直接运行，不传给 Node 单测运行器。以下为集成阶段现有命令。

```sh
npm run typecheck
npm run lint
npm test
npm run test:perf -- --full
npm run build
npm run test:electron
node tests/library-view.electron.cjs --full
npm run test:perf:runtime -- --long
npm run test:perf:runtime -- --handoff --full
npm run test:perf:runtime -- --memory --full --long --stay
npm run test:perf:runtime -- --memory --full --long --search-open
node tests/search-navigation.electron.cjs cold-search
```

`cold-search` 测模拟五平台聚合搜索。歌单内立即粘贴、变更后重搜、带规则首次切歌、新版快照分段统计、地址保存等待和真实音源组要按 B0、P1、P2b 补测。另将可用旧版生产构建的 `dist` 路径作为参数传给 `node tests/source-list-device-sync.electron.cjs`，记录版本组合和双向同步结果。缺少旧版时单列兼容性缺口。

### 9.2 跨模块场景

| 用户操作 | 通过条件 |
|---|---|
| 连续打开大歌单，开框粘贴，马上点播并切换歌单 | 首行、滚动、选中歌曲和最近播放都属于最终有效操作，旧预热不拖延新查询 |
| 搜索结果可见时同步插入、删除或重排，再按 Enter | 旧下标不能指向另一首，结果换版后按当前 ID 重新定位或取消 |
| 开启屏蔽，预载中修改规则，连按下一首，期间收到设备更新 | 预览与起播一致，不播放新屏蔽项，不重复取址，旧任务不抢播 |
| 剩余不足 10 秒时全单被屏蔽，随后解除屏蔽或切换歌曲 | 纯预览不停止当前曲，实际推进才应用停止语义，迟到结果不能影响新选择 |
| 点播取址后延迟缓存写入，切源、清空缓存并重建窗口 | 旧地址不抢播或重新写回，内存和数据库均不覆盖较新的有效条目 |
| 新旧设备同时修改不同来源歌单，清理缓存后重连 | Y0 对照成立，顺序按请求分发，快照键与顺序同版，设备只在 T3 推进基线 |
| 两台设备同时编辑同一来源歌单，一台断线，再合并和恢复备份 | 核对顺序、手动意图、已删除项和共同基线。两端重启仍一致，错误有明确结果 |
| 开框和关框各测一组，另做无搜索对照，播放与暂停后隐藏再恢复 | 30 秒清理不误删活动数据，120 秒后可释放空闲 Worker。150 秒恢复后可搜索、切歌、下载，活动任务不中断 |

每组同时报告主进程、主窗口、GPU、整组物理占用和数据库线程堆，注明可用的统计口径。不得将堆、共享页和进程总量重复相加。L2 来源状态缓存与 Y1 歌单快照片段缓存必须全部接入 `trimPlaylistCaches`（对应 [useBackground.ts](../src/renderer/core/useApp/useBackground.ts) 的 30 秒隐藏清理），确保 150 秒隐藏回归检查能真实覆盖新增缓存的释放与上限。新缓存要证明有界、可淘汰、无持续累积。若同场景隐藏 150 秒后整组中位数增加超过 10 MiB，先按进程定位并复测，必要时缩小预算。无须为了单次波动强制 GC。

### 9.3 交付与回退

- 每项记录实际提交、对照版本、场景、有效样本、前后数据、正确性结果和未覆盖范围。先用 macOS 复现现有基线，Windows、Linux 分别验证粘贴与输入法、媒体设备、切歌和重连。按实际平台给结论。
- 出现错播、漏歌、基线回退、旧客户端不一致或恢复失败时停止采用对应改动。S 组先撤推测性预热或块复用，Q 组恢复完整顺序候选。P2b 可独立恢复 P2 的同步保存，复测切源和 P3 交接。调用方先停止使用新增查询，再撤查询实现。
- L 组保留原来的完整编辑核对路径。Y 组先撤 Y3 合并等待，恢复逐批入队，再撤 Y2 按需返回和 Y1 片段复用，按 Y0 核对历史文件、旧端和覆盖前校验。S3、L2、Y1 不再依赖新分类后才能撤回 R0。只丢弃可重建的内存缓存，保留已提交数据和最后一次确认有效的共同快照。回退后复测重启、离线重连和下一次来源合并。

## 10. 实施记录

基线提交 `c7f8c2c6`（分支 `master`，SQLite v7）。环境：Apple Silicon macOS (`darwin`/`arm64`)，Node `v26.15.0`（基准进程），Electron `43.8.13`（内置 Node `v24.22.3`），SQLite `3.54.1`，夹具种子 `20261226`。本轮未推送远程。

### 10.1 B0　分阶段基准和正确性对照

- **变更**：扩展 `tests/library-perf-fixture.cjs`、`tests/library-perf.cjs`、`tests/library-perf-worker.cjs`、`tests/run-perf-benchmarks.cjs`、`tests/runtime-perf.cjs`、`tests/library-view.electron.cjs`，新增 `tests/perf-b0-scenarios.cjs`。保留全部旧输出键，新增 `b0` 分组及 Electron `--b0-stages` 模式。
- **验证**：`node --check`（7 文件）、`npm run typecheck`、`npm run build`（对齐 `c7f8c2c6` SQLite v7）、`npm run test:perf -- --full`（105 组统计）、`--runtime --b0-stages`（1k/5k/50k 各 3 轮）、`--handoff --full`、`--runtime --long`、`library-view.electron.cjs --full` 全部通过。
- **核心基线数据（`test:perf -- --full`，常规组 `samples=20`，独立冷启动 `samples=5`）**：
  - 独立冷启动（50k `init+page`）：中位数 `11.37 ms`，原始值 `[12.54, 11.37, 15.79, 9.20, 8.73] ms`。
  - 搜索索引冷热矩阵（P50 / P95 ms）：
    - 1k 短/长：冷建 `1.24/1.85`、`1.43/1.60`；换词 `0.42/0.50`、`0.46/0.47`；置顶后重搜 `0.95/1.27`、`0.98/1.03`。
    - 5k 短/长：冷建 `6.31/6.96`、`7.20/7.90`；换词 `0.81/0.93`、`0.91/0.99`；置顶后重搜 `3.50/4.16`、`3.38/4.07`。
    - 10k 短/长：冷建 `12.01/15.62`、`14.98/17.76`；换词 `1.14/1.42`、`1.52/1.67`；置顶后重搜 `6.16/7.15`、`6.82/7.76`。
    - 50k 短/长：冷建 `64.09/91.55`、`99.69/129.00`；换词 `4.82/7.08`、`7.79/10.47`；置顶后重搜 `34.58/52.19`、`47.59/71.92`。
  - 带屏蔽规则首次整单 ID（Q1 基线，P50 / P95 ms，返回 V8 字节）：
    - 5k：无屏蔽 `1.76/2.83`（46,486 B），屏蔽 1/2/3 首 `8.61/13.42`、`6.29/6.99`、`6.45/7.32`。
    - 10k：无屏蔽 `4.02/6.62`（93,985 B），屏蔽 1/2/3 首 `18.48/44.23`、`21.18/32.49`、`22.74/40.12`。
    - 50k：无屏蔽 `23.30/29.62`（513,988 B），屏蔽 1/2/3 首 `90.44/129.43`、`108.52/200.12`、`93.50/120.30`。
  - 来源歌单写入基线（L1 预备，P50 ms）：
    - 1k：普通置顶 `0.074` / 来源置顶 `0.610`（批 10：`0.211` / `0.676`）。
    - 5k：普通置顶 `0.082` / 来源置顶 `3.124`（批 10：`0.209` / `3.116`）。
    - 10k：普通置顶 `0.067` / 来源置顶 `7.385`（批 10：`0.205` / `6.891`，状态 JSON `207,952 B`）。
    - 50k：普通置顶 `0.130` / 来源置顶 `38.259`（尾加 `38.781`、批 10 `37.977`、重复 `0.044`，状态 JSON `1,127,954 B`）。
  - 同步快照全库读取与 V8 序列化（Y1/Y2 基线，含/不含来源状态，P50 ms）：
    - `1x50000`：含状态冷 `167.51`（读 `135.14` + 序列化 `31.81`，`16,362,306 B`）、热 `167.82`。
    - `10x5000`：含状态冷 `168.52`（读 `129.89` + 序列化 `37.46`，`15,717,562 B`）、热 `159.95`（仅复用 1 张）；不含状态冷 `148.68`、热 `129.96`。
    - `1_large_many_small`（1×50k+5×1k）：含状态冷 `180.08`（`17,930,920 B`）、热 `171.87`（复用 5 张）；不含状态冷 `156.88`、热 `149.55`。
- **Electron 生产构建基线**：
  - `handoff --full`：冷播 `336.6 ms`，10 次手动切歌 P50 `210.7 ms` / P95 `214.9 ms` / max `214.9 ms`，成功取址 `11` 次；150 秒隐藏完成 2 轮回收并释放 1 个空闲 Worker。
  - `runtime --long`：首播 `38.8 ms`，下一首 `10.5 ms`，冷搜 `44.4 ms`，20 次换词 P50 `37.1 ms` / P95 `41.6 ms`。
  - `--b0-stages`（各 `samples=3`，仅作链路验证；S1/S2/Q2 正式对比另跑 `samples>=20`）：1k `input0` 总 `28.0 ms`（`inputToQuery` `26.1 ms`），`paste` `28.0 ms`（`26.3 ms`）；50k `input0` `73.8 ms`（`queryRoundTrip` `46.4 ms`），`input50` `30.5 ms`，`paste` `35.8 ms`（`inputToQuery` `26.2 ms`）。
- **未验证范围**：真实在线音源、旧版生产构建 `dist` 跨版本联测、Windows/Linux 平台。

### 10.2 R0　统一提交版本与变更分类（提交 `8f1c3dd4`）

- **状态**：已采用并提交。
- **变更**：改造 `src/main/worker/dbService/libraryRevision.ts` 与 `src/main/worker/dbService/modules/playlistQueries.ts`，按歌单分别记录目录、来源状态、成员顺序和歌曲字段四类变化，消除 `max(kind)` + 单 `trackId` 混叠。新增 `getPlaylistChanges()`、`getLibraryChanges()`，保留 `getTrackChanges()`（仅在同连接、相邻单提交且成员顺序未变并确认单一 `trackId` 改写时返回提示；连续提交/多曲/跳版/换 ID 均保守放弃）。
- **验证**：`library-queries.test.cjs`、`library-order.test.cjs`、`library-snapshot.test.cjs` 共 61/61 通过，主进程 `tsc` 与局部 `eslint` 通过。

### 10.3 Y0　快照序列化与兼容契约（方案 C 已采用，提交 `34f906c7`）

- **状态**：**已按用户裁定（方案 C）采用并提交**。
- **冲突证据（SQLite v7）**：以 `musicOverwrite` 写入非规范字段顺序歌曲（`name, singer, interval, source, id, meta`）后：
  - 原版热读 vs 冷读/重启差异：含来源状态 `55576893fcdb4a211f74ad82ea4aa6fa` vs `43844e0c940753470970cb25b19c577b`（547 B）；不含来源状态 `6cfbd542f3e7ab4131d4b113eb222c55` vs `5b6739973f0120c944ee3992924937e5`（367 B）。
  - 旧端对照（`v0.0.11`/`v0.0.12`）：同样声明 `sourceListSync` 且无序列化规范版本位，强切冷读规范字节时旧端对非规范热缓存会连续 3 次抛出 `LIST_SYNC_CHANGED` 并以 close code `4101` 断开。
- **实施与验证（方案 C）**：在 `src/main/worker/dbService/modules/list/index.ts` 新增纯函数 `canonicalizeMusicInfo()`（仅规范顶层键序为 `id, name, singer, source, interval, meta`，不原地改写内存缓存对象），`getListDataForSync()` 目录可空字段统一补为 `null`；历史快照仍按原始字节和原文件名 MD5 校验，真实改动后旧 `expectedMD5` 触发 `LIST_SYNC_CHANGED`。已清理临时工作树 `/tmp/lx-wt-y0`。6 组单测 152/152、`typecheck`、`lint`、`build`、`source-list-device-sync.electron.cjs`（25/25）全部通过；非规范热/冷/重开输出 MD5 均稳定为 `43844e0c…` / `5b673997…`。

### 10.4 S1　粘贴跳过防抖

- **状态**：已采用。
- **变更**：修改 `src/renderer/views/List/MusicList/components/SearchList.vue`（并补充 `tests/list-search.test.cjs`、`tests/library-view.test.cjs`）。区分普通输入、IME 组词确认、原生 `paste`（含 `inputType === 'insertFromPaste'` 核对）和右键 `handleContextMenu`；等价替换/空剪贴板/失焦均清零标记；对齐 `v-model.trim` 首尾规范化；保持与无 `.cancel()` 的 `debounce` 桩兼容；同时修复 `Ctrl+V`/`Command+V` 原先被 `@keydown.control.prevent`/`@keydown.meta.prevent` 阻止默认粘贴的问题。
- **验证**：`list-search.test.cjs`、`library-view.test.cjs` 30/30 通过，`vue-tsc`、`eslint`、`npm run build` 通过。
- **Electron 正式对比（`--runtime --b0-stages --full`，每组 `samples=20`，索引命中）**：
  - 1,000 首：粘贴总耗时 P50 `1.8 ms` / P95 `3.9 ms` / max `4.2 ms`（`inputToQuery` P50 `0.1 ms`，`queryRoundTrip` P50 `0.9 ms`，20 轮共 40 次 IPC）；较基线（约 `28.0 ms`）缩短 `26.2 ms`（达到 ≥15 ms 目标）。对照普通输入 `input0` P50 `28.5 ms`（`inputToQuery` `26.5 ms`）。
  - 5,000 首：粘贴总耗时 P50 `2.4 ms` / P95 `4.6 ms` / max `9.2 ms`（`inputToQuery` P50 `0.1 ms`，`queryRoundTrip` P50 `1.5 ms`，20 轮共 40 次 IPC）；较普通输入 `input0` P50 `28.0 ms`（`inputToQuery` `26.3 ms`）缩短 `25.6 ms`（达到 ≥15 ms 目标）。
- **未验证范围**：Windows/Linux 平台粘贴键位与真实系统输入法。

### 10.5 L1　来源歌单写入分解与语义对照

- **状态**：已采用并提交（仅测试与基准，无 `src/` 业务改动）。
- **变更**：扩展 `tests/library-perf.cjs`、`tests/perf-b0-scenarios.cjs`（新增 `--b0-only --l1 --full/--quick`，结果位于 `b0.l1`），并在 `tests/source-list-merge.test.cjs`、`tests/source-list-sync-db.test.cjs`、`tests/library-order.test.cjs`、`tests/backup-source.test.cjs` 补齐确定性重放对照（固定时间与生成 ID、逐步重开、旧端等长换曲、备份恢复与故障回滚）。
- **50k 有效远端快照成本分解（`samples=20`，P50 ms）**：
  - 首次头插/尾插总耗时 `43.65 / 46.05 ms`；连接内复用（`checkedOrders` 命中）头插/尾插 `35.94 / 35.80 ms`。
  - 复用头插分项：成员检查 `0.006`、顺序校验 `0.034`、读取整单 ID `2.89`、状态读取 `0.14`、JSON 解析 `3.72`、状态验证 `5.69`、编辑意图计算 `18.42`、JSON 序列化 `2.88`、状态写入 `0.32`、事务提交 `1.54`、版本发布 `0.018`。
  - 状态 JSON `1,127,978 B`，独立探测 WAL 增量 `1,174,232 B`。其中 `remoteIds` 占 `563,890 B`（49.99%，序列化耗时约 49.1%–49.2%，即 `1.44–1.49 ms`），`appliedIds` 占 `563,914 B`（49.99%，耗时约 50.7%–50.8%）。
  - 结论：L2 优先消除整单 ID 读取、状态读取解析验证及两次完整意图计算（理论省约 `31 ms`）；叠 `remoteIds` 片段复用上限约 `32.3 ms`（约 89%–90%），仍需生成变化后的 `appliedIds` 并写入完整 v7 JSON 提交事务。
- **批量对照（50k 有效快照、连接复用，P50 ms）**：`10×1` vs `1×10` 头插 `399.96` vs `41.75`，尾插 `408.86` vs `40.09`，头插含重复 `347.26` vs `37.12`，尾插含重复 `298.75` vs `37.07`。
- **关键基线发现**：单歌单备份恢复（`importListBackup`）会重写歌单目录，导致旁边未修改歌单的版本也会推进。
- **验证**：4 组单测 83/83 通过；完整模式 2,880 样本（144 组）全部通过。

### 10.6 P1　在线起播分段实测（受控组）

- **状态**：已采用并提交（仅轻量匿名诊断钩子与受控基准，无播放/缓存行为改动）。
- **变更**：在 `usePlay.ts`、`prepareClick.ts`、`action.ts`、`plugins/player/index.ts`、`usePlayerEvent.ts` 挂载可选 `window.__lxPlayTrace`（未挂载零分配，严禁记录 URL/凭据/脚本/歌名）；在 `tests/runtime-perf.cjs`、`tests/library-view.electron.cjs` 新增 `--p1-stages`（13 组受控场景，合成 HTTP/WAV 协议）。
- **验证**：`player-music-requests.test.cjs`、`music-url-cache.test.cjs`、`dual-instance-handoff.test.cjs`、`player-list-intent.test.cjs` 133/133 通过，`vue-tsc`、`eslint`、`npm run build` 通过；宿主机真实 Electron `npm run test:perf:runtime -- --p1-stages --full`（13 组 × 20 样本，成功率均为 100%）通过。
- **关键数据（Electron 生产构建，`samples=20`，P50 ms）**：
  - `online`（180/120 ms，含 `addListMusics` + `prepareOnlineClick`）：总 `306.0` / P95 `309.1`（选曲 `1.3` + 取址 `180.6` + 媒体 `123.9`，`writeUrlOverlap` `0.6`，`urlCacheSaveWait` `0.3`）。
  - `single`（`allowSearchFallback: true`）：总 `309.4` / P95 `312.3`（选曲 `1.1` + 取址 `183.9` + 媒体 `124.3`，`write` `0.5`、`locate` `0.2`、`urlCacheSaveWait` `0.3`）。
  - `playlist`（歌单内点播）：总 `315.3` / P95 `320.6`（选曲 `1.1` + 取址 `186.4` + 媒体 `127.2`，`urlCacheSaveWait` `0.7`）。
  - `fallback`（首源失败换源）：总 `488.8` / 40 请求（取址 `363.0` + 媒体 `124.7`）。
  - `manual`（取址中接管）：`207.6`；`buffering`（缓冲中接管）：`93.7`；`natural`（就绪交接）：`3.5`。
  - `expired`：`315.3`（40 请求）；`cache`（内存命中）：`13.0`（0 请求）；`sqlite`（磁盘缓存命中）：`136.1`（取址 `5.4` + 媒体 `128.3`，0 请求）；`fast`（20/20）：`50.1`；`slow`（400/300）：`714.6`；`interrupted`：`773.1`（20 次重试，40 请求，媒体 `400.0`，`urlCacheSaveWait` `1.6`）。
- **结论与瓶颈排名**：常规在线点播瓶颈依次为 `url → media → selection → handoff`；正常负载下 `urlCacheSave` 净等待仅 `0.3–0.7 ms`（最高 `1.6 ms`），为 P2/P2b 提供直接定量依据。
- **未验证范围**：真实在线音源与凭据网络测量、真实首字节 `firstByteP50Ms`（协议层模拟未提供，保持 `null`）、物理音频回环。

### 10.7 Q1　按方向查找未屏蔽歌曲

- **状态**：已采用并提交。
- **变更**：在 `src/common/types/playlist.d.ts`、`rendererEvent.ts`、`playlistQueries.ts`、`playlistOrder.ts`、`playlistQuery.ts` 新增 `type: 'candidate'` 内部查询，复用 `list_query` 通道一次 IPC 返回完整歌曲、原始下标、总数与版本；精确区分 `found`、`end`、`all_blocked`、`anchor_missing`；双向按 `(order, rowid)` 扫描（反向同时反转两个字段），批大小 `64 → 256 → 512`，累计 2,048 首后回退并缓存 `order.blocked`；批次间让出并核对 R0 版本。
- **验证**：`library-queries.test.cjs`、`library-ipc.test.cjs` 49/49 通过（覆盖空单、单曲、仅锚点可播回绕、同序号双向、连续屏蔽 9,999 首、换版、损坏 `meta` 抛错），主进程 `tsc`、渲染端 `vue-tsc`、局部 `eslint` 通过。
- **基准对比（Worker 交替采样 `samples=20`，连续屏蔽 1–3 首，P50）**：
  - 5k：B0 首次 `ids` `4.23–4.66 ms` → Q1 `0.060–0.066 ms`（降幅 ≥98.58%）。
  - 10k：B0 首次 `ids` `8.92–9.24 ms` → Q1 `0.064–0.075 ms`（降幅 ≥99.18%）。
  - 50k：B0 首次 `ids` `50.27–53.82 ms` → Q1 `0.082–0.102 ms`（降幅 ≥99.81%）。
  - 全部稀疏屏蔽样本仅扫 1 批（64 条），零整单 ID 返回（达到 ≥70% 目标）。
- **未验证范围**：播放器预览/切歌接入与真实 Electron IPC 首切耗时留给 Q2。

### 10.8 L2　来源歌单按编辑增量更新

- **状态**：已采用并提交。
- **变更**：改造 `src/main/worker/dbService/modules/list/index.ts`、`dbHelper.ts`、`src/common/utils/listSync.ts`、`src/main/worker/dbService/index.ts`。仅对已验证的本地置顶、追加和删除走增量状态更新；事务前核对 R0 提交版本，事务内只构造新状态（回滚不污染内存），提交后发布缓存；复杂编辑保留完整核对。覆盖全部 12 条非增量写入路径失效，缓存按数据库连接隔离（限 12 张 / 估算 8 MiB），接入 `trimPlaylistCaches`（隐藏 30 秒释放）。保留原生 `JSON.stringify(state)`（复用已验证 `remoteIds` 数组）。
- **验证**：`library-order.test.cjs`、`library-noop.test.cjs`、`library-ipc.test.cjs`、`source-list-merge.test.cjs`、`source-list-sync-db.test.cjs`、`backup-source.test.cjs`、`background-idle.test.cjs` 共 123/123 通过（含状态写入/提交回滚、外层事务回滚、通知迟到、重开库、同 ID 重建、后台释放验证），另通过 1,000 次随机种子重放；主进程 `tsc` 与局部 `eslint` 通过。
- **宿主机 50k 有效远端快照对比（`--b0-only --l1 --full`，`samples=20`，P50 ms）**：
  - `top.firstEdit`：`43.65 → 38.62`；`top.reuse`：**`35.94 → 4.53`（-87.4%，P95 `6.24`）**。
  - `bottom.firstEdit`：`46.05 → 38.93`；`bottom.reuse`：**`35.80 → 4.33`（-87.9%，P95 `5.71`）**。
  - 复用分项：`queryMusicIds`、`stateRead`、`parse`、`validate`、`accountSourceListEdits` 均降至 `0 ms`；剩余主要为 `stringify` `2.61–2.66 ms` 与 `commit` `1.41–1.44 ms`（v7 单列 JSON 下限）。
  - 批量对照：`top.unique10x1` `399.96 → 45.61`（-88.6%），`unique1x10` `41.75 → 4.52`（-89.2%）；`bottom.unique10x1` `408.86 → 49.72`（-87.8%），`unique1x10` `40.09 → 4.56`（-88.6%）。
  - 远超 ≥40% 目标。

### 10.9 Q2　共享候选，分开预览与实际切歌

- **状态**：已采用并提交。
- **变更**：改造 `src/renderer/core/player/action.ts`、`playQueue.ts`、`src/renderer/store/player/sequence.ts`、`usePreloadNextMusic.ts`，更新 `tests/library-playback.test.cjs` 与 `tests/runtime-perf.cjs`（新增 `--q2-blocked`）。预览与实际切歌共用 Q1 候选查询与有限热缓存（绑定 `revision/anchorId/direction/wrap/rules/queueRevision`）；修复 `invalidateSequence()` 在 `!source.ready` 仅 `dislikeInfo.rules` 变更时不清空 `revision/total/positions`；严格分离预览 `all_blocked`（只返回空候选、取消未接管备用任务，绝不停播）与实际切歌（复核有效后才执行 `handleToggleStop()`）；保留 P1 匿名诊断钩子。
- **验证**：`library-playback.test.cjs`、`player-list-intent.test.cjs`、`heart-mode/playback.test.cjs`、`dual-instance-handoff.test.cjs` 共 278/278 通过；预载误停专测全部通过（整单屏蔽后主动预览与曲尾预载均未取址/暂停/停止/换曲/改变历史，播放时钟从 89s 继续走到 96s；真实曲尾与手动下一首各停一次）；`vue-tsc`、`eslint`、`npm run build` 通过。
- **Electron 正式对比（`--q2-blocked --full`，50k 本地夹具，`samples=20`，点击下一首至 `playbackStarted` P50）**：
  - 相邻屏蔽 1 首：`90.4 ms`（P95 `96.1`，40 IPC）→ **`15.2 ms`（P95 `19.1`，20 IPC）**，缩短 **`75.2 ms`**。
  - 相邻屏蔽 2 首：`90.8 ms`（P95 `98.4`，40 IPC）→ **`16.1 ms`（P95 `17.4`，20 IPC）**，缩短 **`74.7 ms`**。
  - 相邻屏蔽 3 首：`87.7 ms`（P95 `107.3`，40 IPC）→ **`16.0 ms`（P95 `19.1`，20 IPC）**，缩短 **`71.7 ms`**。
  - 全部成功率 100%，远超 ≥25 ms 目标。

### 10.10 S2　大歌单空闲预热实验

- **状态**：**采用**（默认阈值 `≥20,000` 首、停留 `500 ms` 后预热）。
- **变更**：改造 `useListInfo.js`、`playlistPages.ts`、`playlistQuery.ts`、`rendererEvent.ts`、`dbService/index.ts`、`playlistQueries.ts`、`ipcNames.ts`，并补齐 13 个 S2 单测与 `--s2-prewarm` 基准入口。冷加载与 `recent` 命中均在首屏成功且窗口可见后调度；推测预热携带独立令牌并经轻量取消通道传播，Worker 每 512 首检查取消；一旦正式 `search` 或显式开框 `prepareSearch` 附着同版本构建，立即升级为不可取消，确保不中断用户搜索；保持 16 MiB 索引预算与后台回收。
- **验证**：`library-queries.test.cjs`、`library-view.test.cjs`、`background-idle.test.cjs` 共 63/63 通过，双端 `tsc`/`vue-tsc`、`npm run build` 通过；50k 长文本 Node Worker + Comlink 验证单独撤销仅读 1 块，正式接管完整读完 98 块。
- **Electron 正式对比（`--s2-prewarm --full`，50k 长文本，`samples=20`，输入至首行 DOM P50）**：
  - 停留 2 秒后开框即粘贴（`dwell`）：`off` `108.1 ms`（P95 `176.2`）→ **`500 ms` `15.2 ms`（P95 `20.1`，缩短 `92.9 ms` / -85.9%）**；`1500 ms` `15.6 ms`（P95 `18.5`，缩短 `92.5 ms`）。远超 ≥25 ms 门禁。
  - 刚进页立即开框（`immediate`，单列）：`off` `93.4 ms`、`500 ms` `94.2 ms`、`1500 ms` `93.5 ms`（无退步）。
- **选型理由**：`500 ms` 与 `1500 ms` 稳态收益一致，前者额外覆盖 0.5–1.5 秒停留场景；后台内存与无搜索场景回归将在 Z 阶段继续核实。

### 10.11 P2　缩短在线点播路径（保持同步保存时序）

- **状态**：已采用并提交。
- **变更**：改造 `src/renderer/core/music/index.ts`、`online.ts`、`urlCache.ts`、`src/renderer/core/player/prepareClick.ts`、`usePreloadNextMusic.ts`，保留 `finish()` 同步保存与切源复核时序及 P1 诊断钩子。点播缓存命中直接返回已核验有效地址（失效则回退正式取址）；消除无分组首源失败后的重复请求（保留单平台模糊换源边界）；预载通过结构化结果直接携带实际命中的 `musicId/source/quality/expiresAt/url`（不再额外回读 SQLite，备用地址只写实际命中键）。同时修复 `tests/runtime-perf.cjs` 中 `p1Scroll` 未等待 `.list-item` 就绪导致的偶发 `PLAYLIST_STALE` 夹具竞态。
- **验证**：`player-music-requests.test.cjs`（保留 74 条原断言）、`music-url-cache.test.cjs`（保留 98 条原断言）、`dual-instance-handoff.test.cjs`、`player-list-intent.test.cjs` 共 184/184 通过，补充回归 121/121 通过，`vue-tsc`、`eslint`、`npm run build` 通过。
- **受控对照收益（每组 20 次，模拟音源/媒体）**：普通预载缓存读取 `40 → 20`，换源音源请求 `60 → 40`，降档音源请求 `40 → 20`，换源/降档预载接管 `0/20 → 20/20`。
- **Electron 13 组 × 20 样本验证（`--p1-stages --full`，成功率均 100%，`preloadVerifyStart` 全部归零）**：`online` `314.6`（`saveWaitP50` `0.9`）、`single` `319.4`（`0.8`）、`fallback` `498.4`（`0.9`）、`playlist` `317.3`（`0.5`）、`manual` `208.5`（`0.5`）、`buffering` `93.4`（`0`）、`natural` `3.7`（`0`）、`expired` `319.5`（`0.6`）、`cache` `15.7`（`0`）、`sqlite` `138.1`（`0`）、`fast` `50.1`（`0.3`）、`slow` `715.7`（`0.8`）、`interrupted` `778.4`（`1.5`）。注：常规 `online/single/fallback` 绝对毫秒数因后台 S3 任务与会话抖动较 P1 高约 8–10 ms，受控夹具收益体现在消除冗余读取与请求。

### 10.12 S3　修改后复用搜索索引块实验

- **状态**：**采用**（含块内相对偏移以支持置顶/删除/尾加前缀复用）。
- **变更**：改造 `src/main/worker/dbService/modules/playlistQueries.ts`、`src/main/worker/dbService/modules/query/searchBlock.ts`，扩展 `library-perf.cjs`、`perf-b0-scenarios.cjs`（新增 `--b0-only --s3 --full`）与 `library-queries.test.cjs`、`list-search.test.cjs`。接入 R0 `getPlaylistChanges()`：仅来源状态变更或仅封面回写（`name/singer/albumName` 未变）0 块重建；单曲改名仅重建所属单块；置顶/删除/尾加保留已核对的块并传递块内相对位置；混合修改、跳版和缺块保守核对。
- **验证**：`library-queries.test.cjs`、`list-search.test.cjs` 共 58/58 通过，主进程 `tsc`、局部 `eslint` 通过；固定种子 360 次查询逐项比对 337,259 条匹配记录 100% 一致；四档基准 1,920 次请求全成功、零 P95 回归。
- **50k 同机交替对比（基线 `192bd6c8` → S3，`samples=20`，P50 ms）**：
  - 单曲改名：短 `27.64 → 10.70` / 长 `30.22 → 12.27`（**-59.4%**，重建 1 / 复用 97）。
  - 仅封面回写：短 `26.70 → 10.72` / 长 `29.69 → 12.33`（**-58.5%**，重建 0 / 复用 98）。
  - 置顶新增：短 `22.65 → 13.21` / 长 `24.88 → 14.74`（**-40.7%**，重建 1 / 复用 98；较历史 B0 `47.59 ms` 降 **69.0%**）。
  - 删除首曲：短 `26.73 → 17.75` / 长 `29.92 → 19.59`（**-34.5%**，重建 1 / 复用 97）。
  - 尾部追加：短 `21.84 → 12.87` / 长 `24.74 → 14.35`（**-42.0%**，重建 1 / 复用 97）。
  - 全部超过 ≥30% 采用目标。

### 10.13 P2b　地址缓存异步持久化实验

- **状态**：**放弃异步持久化，保留 P2 同步保存与切源边界**。
- **决策依据**：P1 与 P2 两次 20 样本真实 Electron 生产构建实测中，正常负载 `urlCacheSaveWaitP50Ms` 仅 `0.3–0.9 ms`（`online` `0.9`、`single` `0.8`、`playlist` `0.5`、`manual` `0.5`、`fast` `0.3`、`slow` `0.8`、`interrupted` `1.5 ms`），远低于采用门槛（较 P2 降 ≥10% 或 ≥20 ms）。因此不修改生产保存时序、不放宽 `player-music-requests.test.cjs` 装载边界断言。
- **变更与验证**：仅在 `tests/player-music-requests.test.cjs`、`tests/music-url-cache.test.cjs`、`tests/dual-instance-handoff.test.cjs` 新增 15 项回归用例，完整覆盖 5 组交错场景（延迟成功、保存 `false`/抛错、保存未回复切源及备用媒体接管、A→B→同脚本 A 迟到、暂停/换曲/旧写乱序/清缓存不中断播放/SQLite 重开与旧窗口隔离）；143/143 全部通过，未发现既有缺陷。

### 10.14 P3　预加载时机与缓冲交接优化

- **状态**：已采用并提交（**保留固定 10 秒预载窗口**，沿用 P2 同步保存路径）。
- **变更**：改造 `src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts`、`src/renderer/plugins/player/index.ts`、`src/renderer/core/player/action.ts`，补齐 `dual-instance-handoff.test.cjs`、`player-buffering-recovery.test.cjs` 和 `runtime-perf.cjs` 覆盖。修复真实 `setProgress` 向回拖动离开预载窗口时未取消在途取址及未释放 `standbyAudio` 的缺陷（保留 3 秒冷却和单曲失败上限，兼顾 `currentAudio.currentTime` 直接推进路径）；新增六类匿名未命中原因上报（`not_triggered`/`queued`/`expiring`/`device_changed`/`candidate_changed`/`media_failed`）；确保正式接管后不会误释放资源、设备复核失败不意外外放。
- **提前量决策**：弱网合成样本未显示 `not_triggered`/`queued` 为主要损失，且无法可靠计量客户端实际接收总字节，未满足自适应提前量试验门禁，保留固定 10 秒窗口。
- **验证**：`dual-instance-handoff.test.cjs`、`player-buffering-recovery.test.cjs`、`media-device-sound-effect.test.cjs`、`library-playback.test.cjs` 共 204/204 通过，`vue-tsc`、`eslint`、`npm run build`、`node tests/user-api-cancel.electron.cjs` 通过。Electron `--handoff --full` 交接核心指标通过：冷播 `443.4 ms`，10 次手动切歌 P50 `213.1 ms` / P95 `216.5 ms` / max `216.5 ms`，请求 `11` 次、成功 `11` 次、接管 `10` 次逐次核对匹配（注：该轮后续 `sampleHidden` 因 `document.hidden === false` 未触发回收，将在 Z 阶段复核）。
- **未验证范围**：真实弱网、客户端实际接收总字节与物理音频输出。

### 10.15 Z　全量验收、审查修复与收尾

- **状态**：除高风险暂停的 **Y0–Y3** 外，第 0–7 批（B0、R0、S1、L1、P1、Q1、L2、Q2、S2、P2、S3、P2b、P3、Z）已全部完成验证并完成本地原子提交（未推送远程）。
- **审查修复提交（`c091174c`）**：
  - 主进程 DB（`libraryRevision.ts`、`modules/list/index.ts`）：引入独立 `getDirectoryRevision()`（仅随 `my_list` 表自身变更推进，1,500 张普通歌单连续追加 100 次 0 次目录重读）与内存 `bumpLibraryRevision()`；统一 `updateUserLists()` 与 `importListBackup()` 的等值目录回读（缺省来源字段规范化为 `null` 以对齐 `v0.0.12`，并避免 `confirmDeviceSnapshot()` 漂移）；保留无变更重复添加零写入且不淘汰 `musicLists`；受控删除/更新/清空延续已验证排序校验（50k 删除/更新后追加排序重扫均 0 次）；连续导入备份延续未修改歌单歌曲缓存版本。热/冷非规范字段顺序统一问题明确留归暂停的 Y0，不在 L2 做局部键序改写。
  - 渲染端播放器与缓存（`playQueue.ts`、`useWatchList.ts`、`action.ts`、`urlCache.ts`、`online.ts`、`prepareClick.ts`、`usePreloadNextMusic.ts`）：小歌单（`<=500`）保留完整 ID 顺序并按最新版本刷新（501 首以上保留 Q1/Q2 候选查询），切歌及判定播完前核对数据库版本；修复预载退出窗口 `remaining >= PRELOAD_WINDOW`（恰好 10 s 释放）；引入 `UrlWrite` 追加链并等待较新 `pending` 写入终态，区分投机读取与正式消费及 `storedRequestSeq` 磁盘原始序号，避免跨发行串播或并发保存失败误丢有效地址；拆分搜索提示与实际换源计数 `urlSourceToggle`。
  - 配套与诊断：`src/common/types/playlist.d.ts` 修复两处 ESLint 缩进错误；`tests/runtime-perf.cjs` 将 `p1Scroll` 改造为原子可重试等待并增加匿名化异常栈输出，消除 `--p1-stages --full` 中 `weakSkip` 的 `Script failed to execute` 竞态。
- **核心前后指标对照（基线 `c7f8c2c6` / B0 → 最终 Stage-Z）**：
  - `test:perf -- --full`（Stage-Z 首轮 `b14284bf`）：50k 冷启动 `11.37 → 7.77 ms`（-31.7%）；50k 长文本搜索置顶后重搜 `47.59 → 14.79 ms`（-68.9%）、短文本 `34.58 → 13.41 ms`（-61.2%）、冷建 `99.69 → 66.61 ms`（-33.2%）；50k 屏蔽 1/2/3 首候选查询 `90.44 / 108.52 / 93.50 ms → 0.091 / 0.094 / 0.095 ms`（-99.9%）；`sqlite url400` `0.701 → 0.478 ms`（-31.8%）。
  - `test:perf -- --b0-only --l1`（最终 `c091174c`）：50k `withRemoteSnapshot` 连接内复用 P50 `top` **`4.15 ms`**（P95 `11.19`）/ `bottom` **`4.13 ms`**（P95 `7.19`），较 L1 `35.94 / 35.80 ms` 降 **88.5%**；`manualOrder` `4.40 / 4.48 ms`。
  - `library-view.electron.cjs --full`（`z2`）：空歌单 `123.50 MiB`，50k 首开 `22.50 ms`，复开 P50 `5.80 ms` / P95 `7.40 ms`；`search-navigation.electron.cjs cold-search` 首行 `55.90 ms`。
  - `runtime --q2-blocked --full`（`z2`，50k 屏蔽 1/2/3 首）：`92.2 → 16.8`（-75.4）、`91.5 → 18.5`（-73.0）、`91.9 → 19.1`（-72.8 ms），全部 20/20 达标。
  - `runtime --long`（`z`）：首播 `38.8 → 22.0 ms`、下一首 `10.5 → 7.0 ms`、冷搜 `44.4 → 46.7 ms`、换词 P50 `37.1 → 34.7 ms` / P95 `41.6 → 37.8 ms`。
  - `runtime --p1-stages --full`（最终 `c091174c`）：**16/16 组 × 20 样本 = 320/320（100%）**；`online` `314.9 ms`、`fallback` `497.1 ms`（`req=40, toggle=20`）、`manual` `209.8 ms`、`natural` `5.6 ms`、`expired` `321.2 ms`、`weakSkip` `1121.3 ms`，正常 `urlCacheSaveWaitP50Ms` `0.7–1.1 ms`。
  - `runtime --handoff --full`（最终 `c091174c`）：冷播 `344.8–384.8 ms`（末轮 `384.8 ms`），10 次手动切歌 P50 `209.1 ms` / P95 `211.8 ms` / max `211.8 ms`，请求 `11` 次、成功 `11` 次、接管 `10` 次；隐藏 150 s 主进程 `80.92 MiB`、渲染进程 `75.64 MiB`（合计 `156.57 MiB`，较 B0 `76.19 + 70.91 = 147.10 MiB` 增 `+9.47 MiB`，≤ `10 MiB`），完成 2 轮回收并释放 1 个空闲 Worker。
  - 150 s 后台隐匿内存分项（`--memory --full --long --stay` / `--search-open`）：
    - `stay`（`z3`）：`hidden-5` 主 `137.94` / 渲染 `89.58` / GPU `63.47` / 整组 `317.65` / DB 堆 `21.18 MiB` → `hidden-150` 主 `107.22` / 渲染 `77.25` / GPU `51.16` / 整组 `261.10` / DB 堆 `4.901 MiB`（`trims=2, released=1`）。
    - `search-open`（`z`）：`hidden-5` 主 `137.85` / 渲染 `92.14` / GPU `83.20` / 整组 `340.07` / DB 堆 `21.34 MiB` → `hidden-150` 主 `109.89` / 渲染 `78.13` / GPU `68.47` / 整组 `282.10` / DB 堆 `18.24 MiB`（`trims=2, released=1`）。
  - 最终静态与全套回归（`c091174c`）：`npm run typecheck` 通过、`npm run lint` 0 错误 0 警告、`npm test` **1,538/1,538** 通过、`npm run build` 通过、`npm run test:electron` **7/7** 通过。
- **未验证范围**：
  - 真实在线音源与真实弱网、客户端实际接收总字节与物理音频输出。
  - 旧版生产构建 `dist` 的跨版本 Electron 联测（已用本地 `v0.0.11`/`v0.0.12` Git 标签同步源码模块对照验证）。
  - Windows 与 Linux 平台（含粘贴快捷键与系统输入法）。
  - 高风险暂停的 **Y0–Y3**（已在下方 10.3、10.16–10.19 按方案 C 推进完成并全量复测）。
  - 最后一轮渲染/DB 收口修复（`c091174c` 中最后 6 项修复）按用户指令不再开启额外只读 Codex 复审循环，已由全部 1,538 项单测及 Electron 全套件验证通过。

### 10.16 Y1　数据库 Worker 歌单快照片段复用（提交 `1bc7a484`）

- **状态**：已采用并提交。
- **变更**：新建 `src/main/worker/dbService/modules/list/snapshotCache.ts`，按数据库连接隔离（`WeakMap`），缓存经 Y0 规范化与合法 ID 校验后的歌曲数组 JSON 片段（数字 ID / 缺省时长用 `WeakRef` 匹配原 `hotList` 数组）；接入 `trimPlaylistCaches` 在窗口隐藏 30 s 后全量释放。导出 `getVersionedListSnapshot()` 直接输出完整/旧版 JSON 与 MD5。
- **基准对比（`--b0-only --y1`，`samples=20`，`byteIdentical: true`）**：
  - `10x5000`（`16 MiB` 预算，占用 `12.31 MB`）：只改 1 张未变 9 张 0 行重读（`hitLists=9, missLists=1, readSongRows=5000`），P50 **`46.18 ms`** / P95 `50.80 ms`（vs B0 `168.52 ms` **-72.6%**）；纯目录改名 0 行重读（`hitLists=10`），P50 **`37.94 ms`** / P95 `42.36 ms`（**-77.5%**）。
  - `1x50000`（单张 `12.11 MB`）：`8 MiB` 预算超上限不驻留（改名 `106.08 ms` / 改 1 首 `107.57 ms`）；`16 MiB` 预算改名 P50 **`17.04 ms`**（0 行重读，vs B0 `167.51 ms` **-89.8%**）、改 1 首 `108.54 ms`。
  - 淘汰与重开：`8 MiB` 淘汰保留 6/10 张（`7.42 MB`）；重开库 `hitLists=0`。
- **验证**：123/123 定向单测、`typecheck`、`lint`、`--b0-only --y1` 全部通过。

### 10.17 Y2　按需快照、UTF-8 传输与来源顺序查询（提交 `3cdd5b46`）

- **状态**：已采用并提交。
- **变更**：Worker 新增 `getListDataMD5()`、`getVersionedSourceListOrders(revision, listIds)` 及独立 UTF-8 `fullBytes: Uint8Array` 输出；默认片段预算设为 `16 MiB`（依据 Y1 实测使 `10x5000` `12.31 MB` 避免 LRU 颠簸，仍由 30 s 隐藏释放）。`ListManage` 改为单次取快照并共享元数据，各调用方按需补查同版来源顺序（换版重试最多 2 次，失败保留旧基线）；`snapshotIndex.ts` 扩展支持 `Uint8Array` 零二次编码落盘与比较；`localEvent.ts` 无就绪设备跳过生成；`client/modules/list/handler.ts` `list_sync_get_md5` 优先走 `getListDataMD5()`。
- **基准对比（`--b0-only --y2`，`10x5000` 只改 1 张，`samples=20`）**：
  - 旧 `getVersionedListData`：P50 `201.96 ms`，返回 `50,000` 个完整歌曲对象，`v8Bytes` `12.03 MB`。
  - 修正前 Y2（双重调用 + `8 MiB` 颠簸 + UTF-16）：P50 `253.25 ms`，命中 `0/10`，`v8Bytes` `24.21 MB`。
  - 修正后 Y2（单次调用 + `16 MiB` + UTF-8 `fullBytes`）：P50 **`53.01 ms`** / P95 `56.75 ms`（保存 `3.70 ms`），较旧降 **73.8%**（达 ≥30% 目标），命中 **`9/10`**，重读 **`5,000`** 行，返回 **`0`** 个完整歌曲对象，`v8Bytes` `12.44 MB`。
  - `clientMD5`：含状态 P50 **`36.81 ms`**、不含状态 P50 **`37.29 ms`**（`v8Bytes` 仅 **`36 B`**）。
  - 1 / 2 / 8 混合设备：均只生成 **`1` 次**快照，就绪 `42.6 / 42.8 / 43.5 ms`，总确认 `43.1 / 43.6 / 47.4 ms`。
- **验证**：137/137 定向单测（含方案 §8 Y2 并发验收表全部 4 组交错）、`typecheck`、`lint`、`build`、`source-list-device-sync.electron.cjs`（25/25）、`--b0-only --y2` 全部通过。

### 10.18 Y3　连续编辑合并窗口实验（放弃，保留 Y2）

- **状态**：**放弃 100 ms 合并窗口，保留 Y2（`3cdd5b46`）**。
- **实测依据（`10x5000` 每隔 50 ms 加 1 首 × 10 vs 单批加 10 首）**：
  - Y2 基线：连续 10 次生成 **`10` 次**、`confirmed=10`、`inOrder=true`、`t1ToT2P50Ms=17.68 ms`、`t1ToT3P50Ms=185.08 ms`；单批 10 首生成 `1` 次、`t1ToT2P50Ms=17.17 ms`、`t1ToT3P50Ms=30.71 ms`。
  - Y3 试验（100 ms 固定窗口 + T2 屏障）：连续 10 次虽然确认批数降至 `5`，但确认阶段 `confirmDeviceSnapshot` 再次对最新库状态调用 `createSnapshot()`，导致实际快照生成仅从 **`10 → 9`（-10%，未达 ≥30% 门禁）**，且 `t1ToT2P50Ms` 升至 **`121.62 ms`**（+103.94 ms）、`t1ToT3P50Ms` 升至 **`232.32 ms`**（+47.24 ms）。
- **处理**：按方案 §8 Y3 退出条件直接回退 5 个试验文件至 `3cdd5b46`，保留 Y2。

### 10.19 Z（最终收官）　Y0–Y2 合入后全量验收

- **静态与全套回归（基于 `3cdd5b46`）**：`npm run typecheck` 通过、`npm run lint` 0 错误 0 警告、`npm test` **1,565/1,565** 通过、`npm run build` 通过、`npm run test:electron` **7/7** 通过（含 `source-list-device-sync.electron.cjs` 25/25）。
- **150 s 后台隐匿内存核验（`--memory --full --long`）**：
  - `stay`：`hidden-5` 主 `135.44` / 渲染 `92.69` / GPU `58.16` / 整组 `314.52` / DB 堆 `21.17 MiB` → `hidden-150` 主 **`66.97`** / 渲染 **`66.86`** / GPU **`49.77`** / 整组 **`211.04`** / DB 堆 **`4.936 MiB`**（`trims=2, released=1`，较合入前 `261.10 MiB` 再降 `50.06 MiB`）。
  - `search-open`：`hidden-5` 主 `137.47` / 渲染 `96.34` / GPU `83.77` / 整组 `345.84` / DB 堆 `21.38 MiB` → `hidden-150` 主 **`80.63`** / 渲染 **`68.94`** / GPU **`73.16`** / 整组 **`250.10`** / DB 堆 **`18.275 MiB`**（`trims=2, released=1`，较合入前 `282.10 MiB` 再降 `32.00 MiB`）。
- **未验证范围**：真实在线音源、真实弱网、客户端实际接收总字节与物理音频输出；旧版生产构建 `dist` 跨版本 Electron 联测（已用 `v0.0.11`/`v0.0.12` Git 标签同步源码模块对照验证）；Windows 与 Linux 平台。

### 10.20 播放与同步复验

在 `060e6072` 上修复复验发现的问题。保留 SQLite v7、现有音频引擎、搜索索引复用、来源增量写入和歌单快照片段。10.3、10.16、10.19 描述的是当时的实现与验证范围。

- **播放**　超过 500 首的顺序歌单只为当前歌曲保留一个排序位置。纯删除后按仍在列表中的前序歌曲数查找后继，再排除屏蔽项。重排、重建或排序不可靠时不沿用旧位置。重复预览仍复用候选，正式使用预览结果前核对数据库版本，覆盖命中、到尾和全部屏蔽。正常直接切歌仍只查一次候选。
- **数字 ID 与来源编辑**　按 SQLite 已有的文本键处理历史数字 ID，包括目录、成员、变更通知、来源编辑和三方合并。数字 `7` 对应 `"7.0"`，与字符串 `"7"` 分开。缺省时长与冷读一致。清缓存和重启后快照字节稳定，远端部分清空保留本地新增，下一次合并也不会恢复已删除的歌。
- **旧版同步**　新增可选能力 `canonicalList`。新版之间继续走 Worker 摘要。连接旧版桌面服务端时，仅为格式有差异的记录保存字段顺序、缺省字段和原 ID，按当前内容重新计算摘要。旧客户端的摘要不一致时，只有完整内容按旧格式逐字节一致、双方版本仍有效，才用旧端原摘要作条件写入并重新确认。历史文件仍按原始字节校验。旧格式有差异时可能增加一次全量读取或同步写入。

在 macOS arm64、Node 26.15.0、Electron 43.8.13 上使用隔离库验证。类型检查、Lint、生产构建和 1,579 项 Node 测试通过。Electron 全套 7 组通过后，仅调整了同步逻辑及测试，最终构建重跑同步套件。用 `v0.0.10`、`v0.0.11`、`v0.0.12` 标签构建的旧版与新版互换服务端、客户端，共 103 个检查点通过。对后两个版本额外核对了缺省来源、歌曲字段顺序、数字 ID、清缓存、离线删除和重新连接后的设备基线文件。

**性能复验**　按场景串行运行，每档每组 20 次。下表单位均为 ms。

| 场景 | 对照 P50 → 修复后 P50 | 对照 P95 → 修复后 P95 | 核对结果 |
|---|---:|---:|---|
| 5 万首来源歌单，预热后逐首置顶 | 33.21 → 4.00 | 39.54 → 6.40 | 与 `c7f8c2c6` 交替写入，核对歌曲和来源状态 |
| 10 张各 5 千首，仅修改一张 | 209.71 → 55.57 | 244.89 → 78.62 | 完整读取与片段快照对照。复用 9 张，重读 5 千行，跨线程返回 0 个完整歌曲对象 |
| 榜单点播，首源持续失败 | 682.4 → 499.1 | 693.9 → 506.5 | 与 P2 前的 `192bd6c8` 交替两轮，各 40 次全部起播。取址 120 → 80 次 |
| 5 万首，屏蔽相邻 1 首 | 93.3 → 14.0 | 105.3 → 19.9 | 完整顺序与候选切歌交替测量 |
| 5 万首，屏蔽相邻 2 首 | 97.7 → 15.0 | 123.1 → 18.1 | 每次直接切歌仅一次候选查询 |
| 5 万首，屏蔽相邻 3 首 | 96.2 → 16.7 | 100.6 → 20.2 | 三组候选均 20/20 正确起播 |

[运行时基准](../tests/runtime-perf.cjs) 的 `--q2-blocked --full` 在计时结束后还检查了预载目标已删除但通知迟到、同时删除当前歌曲和前一首两个场景。两次均实际播放首个可用后继。搜索按 `--b0-only --s3 --full` 跑完 960 个样本，5 万首长文本歌单改名、换封面、置顶后重搜的 P50 分别为 7.42、7.33、14.47 ms，各复用 97、98、98 个索引块。

新增的 `--p1-stages --p2-board --full` 通过真实榜单按钮点播，使用模拟平台接口和本地测试信号，固定取址 180 ms、媒体响应 120 ms，同时核对目标歌曲、请求次数、起播事件和媒体时钟。基线使用同一夹具并按旧实现检查三次取址。收益仅适用于未分组榜单的首源失败换源场景。常规首源成功点播未证明提速。本轮未测真实外部音源、真实弱网、物理音频输出、Windows 和 Linux。

### 10.21 播放与同步回归验收

以 `6f87056d` 为修复前对照。播放修复见 `252352e9`，同步修复见 `279b2fbd`。保留 SQLite v7、现有协议和已采用的性能优化。10.20 记录此前的验证范围。

- **Q2**　直接点播也为尚未展开的小歌单保存排序坐标。删除当前曲和前序歌曲后，按存活的前序歌曲数定位。点击队列中的已预览歌曲时复核版本。插播期间原曲删除、预览判定全屏蔽后若又有歌曲加入，实际推进前复核歌单，避免误停。内存队列仍可同步跳播。
- **P2、P3**　普通播放、无分组换源和指定发行换源在地址保存返回后检查有效期。过期时使用原有有限刷新次数，耗尽后不装载、不记起播。保留同步保存、预载复用和接管检查。
- **Y0、Y2**　按 SQLite 文本键处理来源覆盖、增量、共同基线和顺序查询。数字歌单 ID 与数字来源 ID 同时出现时，远端创建、全量写入和后续编辑使用同一键。酷我缺失时长和历史数字零统一为 `null`，旧端确认时按原格式还原。
- **旧版互通**　向 v0.0.10 回传它当前使用的数字键，冷读改回文本键后清除映射。连接 v0.0.11、v0.0.12 服务端时，仅将数字 ID 映射按配对原子保存到同步客户端目录，随映射清空删除。歌曲、摘要、字段顺序不写入此文件。v0.0.12 的非规范歌曲布局可能在缓存淘汰后变化，增量摘要就绪后会额外请求一次合并复核，复用原有条件写保护。新版之间仍按需读取 Worker 摘要。

**正确性**　在 macOS arm64、Node 26.15.0、Electron 43.8.13 的隔离库执行。类型检查、Lint、生产构建、1,596 项 Node 测试和 7 组 Electron 回归通过。套件后仅调整同步代码及测试，最终构建再次与 v0.0.10、v0.0.11、v0.0.12 标签构建双向联测，104 个常规检查点通过。前一轮另覆盖旧授权缓存无效时重新配对。测试直接核对双方曲目、来源状态及设备基线文件，覆盖并发整单更新、缓存淘汰、客户端重启后离线删除和重连。5 万首完整视图、模拟五平台冷搜索、粘贴与输入分段、16 组受控播放各 3 次、10 次预载交接和后台恢复均通过。分段小样本仅核对行为。

**基准**　全量数据库基准首轮在冷读第 7 次发现 V8 二进制变化。V8 用于估算跨线程成本，同一文本可能有不同的内部编码。[基准](../tests/perf-b0-scenarios.cjs) 现对冷热视图使用同一份协议 JSON 对照，遇到 V8 字节变化时额外检查原值和解码后的值。重跑通过，三种布局、两种协议共 240 次读取，记录到 4 次编码变化，业务值与协议 JSON 均一致。

下表各组 20 次，单位为 ms。来源置顶按版本轮换，同机复测快照，切歌在同一构建内交替执行完整顺序与候选查询。独立专项测量与后台功能测试存在时段重叠，数字用于检查回归。

| 场景 | 对照 P50 / P95 | 修复后 P50 / P95 | 核对结果 |
|---|---:|---:|---|
| 5 万首来源歌单，预热后逐首置顶 | 4.27 / 6.93 | 4.23 / 6.63 | 原始基线 `c7f8c2c6` 为 36.29 / 39.66，冷读核对顺序和来源状态 |
| 10 张各 5 千首，仅改一张，按需快照 | 55.15 / 59.31 | 55.91 / 60.33 | 复用 9 张，重读 5 千行，未返回完整歌曲对象。同期完整读取 209.94 / 223.05 |
| 5 万首，屏蔽相邻 1 首 | 76.6 / 108.0 | 7.3 / 13.4 | 每次一次候选查询 |
| 5 万首，屏蔽相邻 2 首 | 65.7 / 76.8 | 5.8 / 8.0 | 每次一次候选查询 |
| 5 万首，屏蔽相邻 3 首 | 64.1 / 73.2 | 6.1 / 11.9 | 三组候选共 60 次均正确起播 |

S3 共 960 个样本通过，5 万首长文本改名、换封面、置顶后重搜 P50 分别为 7.95、7.78、15.17 ms，复用 97、98、98 个索引块。L1 共 2,880 个写入样本通过。未分组榜单首源持续失败的受控组起播 20/20，取址 40 次，P50 / P95 为 488.8 / 495.4 ms。

**后台**　5 万首长文本隐藏 150 秒，同机复核的进程物理占用见下表，单位 MiB。整组包含辅助进程，数据库列为 Worker 已用堆，不另计入整组。每组完成两轮清理和一次空闲 Worker 释放，恢复后可搜索。独立交接组验证恢复播放及线程重建。对照各取一轮，仅用于排查异常增长，不作内存收益结论。

| 状态 | 修复前整组 | 修复后主进程 | 主窗口 | GPU | 整组 | 数据库堆 |
|---|---:|---:|---:|---:|---:|---:|
| 暂停，搜索框关闭 | 272.01 | 107.99 | 71.45 | 53.44 | 258.55 | 4.96 |
| 暂停，搜索框打开 | 280.60 | 110.02 | 71.69 | 71.49 | 278.98 | 18.29 |
| 播放，未搜索 | 未测 | 104.33 | 83.47 | 46.72 | 260.38 | 4.82 |

**范围**　未验证真实外部音源、真实弱网、物理音频输出或跨机同步。Windows 测试机两次连接超时，Linux 测试机缺少 Node 和图形测试环境，未进行这两平台的运行验收。

### 10.22 在途选曲、发行缓存和旧版离线删除复验

本轮以 `2d80e8d2` 为修复前版本，沿用 SQLite v7、原有播放引擎和设备协议。

- **选曲**　`4c053f97` 让正式点播和切歌独立查询当前提交版本。重复预览继续共享在途查询。预览已完成时仍复用候选并核对版本。5 万首 Electron 测试先扣住预览 B 的 IPC 回复，删掉 B 后让 A 播完，确认 C 的媒体时钟已经前进，再释放旧回复，期间只起播 C。另测到尾、全部屏蔽、已展开队列和重复点播。
- **地址**　`6123a4f3` 在原解析版本列中组合脚本版本和发行指纹。同 ID、同音质的不同专辑可分别从磁盘命中。旧地址没有发行凭据，升级后首次使用时重新取址。保留 200 条内存缓存、同步保存和预载接管校验。回归覆盖内存淘汰、重开 SQLite、重建渲染模块、换源和补封面。
- **v0.0.10 客户端**　`3af58079` 先核对旧端实发内容与它的摘要，再按旧字段布局对照本机快照。普通歌单省略来源字段、歌曲字段顺序不同都能确认共同基线。真实改名和迟到的旧摘要不能推进基线，不对旧客户端做无条件覆盖。
- **v0.0.12 服务端**　`6dd91180` 只在共同基线合并时处理已有数字别名的普通歌单成员。旧端把数字 `7` 冷读成 `"7.0"` 时，先确认真实合并结果，再按现有版本检查删除对应行，由旧端的有限重试完成同步。保留字符串 `"7"` 和另一端新增的曲目。两次合并之间，配对文件暂存待删除的 ID 与行校验值，完成后清理。若此时断线，曲目可能暂时可见，重连时会复核本机编辑后继续。首次同步、明确覆盖及来源歌单不推断这类删除。

**验收**　在 macOS arm64、Node 26.15.0、Electron 43.8.13 的隔离库完成。类型检查、Lint、生产构建和 1,619 项 Node 测试通过。Electron 全套 7 组通过后补强了重复点播和旧版重连保护，重测受影响的播放与同步路径。分别用 v0.0.10、v0.0.11、v0.0.12 标签生产构建与新版互换角色，[双实例联测](../tests/source-list-device-sync.electron.cjs) 共 106 个检查点通过，核对了两端歌曲和设备基线文件。

**性能**　每轮每组取 20 次样本，下表为毫秒。切歌列出修复后首轮数据，在同一构建内交替测量完整顺序与按需候选，均核对 IPC 路径、目标和媒体时钟。

| 场景 | 对照 P50 / P95 | 修复后 P50 / P95 | 核对结果 |
|---|---:|---:|---|
| 5 万首，屏蔽相邻 1 首 | 94.6 / 100.5 | 17.6 / 20.5 | 每次直接切歌只查一次候选 |
| 5 万首，屏蔽相邻 2 首 | 96.2 / 100.2 | 17.7 / 21.9 | 每次直接切歌只查一次候选 |
| 5 万首，屏蔽相邻 3 首 | 94.4 / 97.4 | 17.8 / 26.1 | 三组共 60 次候选均正确起播 |
| 10 张各 5 千首，仅改一张 | 206.53 / 231.56 | 55.08 / 66.26 | 与完整读取对比。复用 9 张，重读 5 千行，返回 0 个完整歌曲对象 |
| 5 万首来源歌单，预热后逐首置顶 | 33.42 / 36.90 | 3.91 / 6.44 | 与 `c7f8c2c6` 交替写入，重开库核对顺序和来源状态 |

**切歌复核**　[运行时基准](../tests/runtime-perf.cjs) 的 `--q2-blocked --full` 另测了修复前已优化的版本。下表只比较候选查询，按实际运行顺序记录 P50 / P95，单位为 ms。

| 构建 | 屏蔽 1 首 | 屏蔽 2 首 | 屏蔽 3 首 |
|---|---:|---:|---:|
| 修复后首轮 | 17.6 / 20.5 | 17.7 / 21.9 | 17.8 / 26.1 |
| 修复前 `2d80e8d2` | 16.9 / 20.5 | 16.3 / 19.8 | 16.5 / 20.3 |
| 修复后第二轮 | 17.3 / 20.0 | 15.2 / 20.5 | 13.8 / 23.1 |
| 修复后第三轮 | 5.6 / 7.7 | 10.6 / 22.2 | 9.0 / 19.6 |

修复后三轮 180 次候选切歌均正确起播，每次一次查询。与各轮完整顺序对照相比，P50 降低 53.0–86.5 ms，均超过 25 ms 目标。不同轮次耗时有波动，与修复前版本相比未观察到稳定的变慢或提速。

第二轮计时完成后，队列旧行点击检查曾超时。在隔离构建连续诊断 35 次，3 次合成点击与 Vue 按钮事件绑定同毫秒，均被忽略，未发出选曲查询。仅调整计时外的测试，等行绘制后再点击，保留旧行不得起播和新行可点播两项断言。再测 35 次均触发版本核验并通过，第三轮全量基准及计时外检查也通过。

S3 搜索 960 个样本通过，5 万首长文本改名、换封面、置顶后分别复用 97、98、98 个索引块。1、2、8 台模拟设备确认同一版本时，服务端每组只生成一次快照。

受控榜单首源持续失败时，20 次均起播，共取址 40 次，P50 / P95 为 500.6 / 503.6 ms。另测 16 组受控播放，每组 3 次，全部通过，内存和 SQLite 命中组均未发起取址请求。预载交接 10 次通过。播放使用模拟接口和本地测试信号，未测真实外部音源、真实弱网、物理音频输出、跨机同步或 Windows、Linux 运行表现。

### 10.23 验收修复与性能复测

复验起点为 `64d8156b`，生产构建对应 `6f1ac8c9`。沿用 SQLite v7、现有同步协议、同步保存地址和 10 秒预载窗口。保留分块搜索、稀疏排序、按需候选、来源增量写入和快照片段复用。

- **来源身份和缓存**　`3bb768d4`、`92207174` 用来源快照核对以 `.0` 结尾的字符串 ID，保留 `"42.0"` 和非数字后缀。没有对应快照的历史数值仍按原兼容规则读取。共享歌曲时更新单行，重复使用同一数组时只复制后续引用，独立数组继续直接入缓存。核对热读、快照片段、条件写入、重开库和下一次来源合并。
- **删除后续播**　`99a6112c` 在首尾插入歌曲时，若原有行的排序未变，保留用于定位后继的播放锚点。歌单版本照常更新，修复排序、重建和重新排序仍使旧位置失效。通过真实 IPC 删除当前曲及前一首并立即在末尾追加歌曲，核对下一首歌曲和媒体时钟。
- **取址和设备绑定**　`deaddb15` 在点播首选失败后复核同发行、同音质的并发刷新。正式播放和备用媒体绑定设备后、写入媒体地址前再次核对有效期。过期时沿用有限刷新或撤销预载。覆盖刷新失败、其他发行、换源、缓存命中、在途接管和设备绑定延迟。
- **旧版桌面同步**　`6f1ac8c9` 按配对保留数字身份，迟到的改名消息没有时间戳时，保留已保存的移动时间。v0.0.12 普通删除兼容热缓存数字键和冷读文本键，保留同名字符串。旧端重启把数字歌单 ID 读成文本后，按共同成员指纹保留双方离线增删，来源歌单单独核对删除后重新加入的意图。本机发出的编辑收到回执后再更新配对记录。v0.0.11、v0.0.12 沿用条件重试，v0.0.10 仅在补回离线编辑后再请求一次共同快照合并。

旧配对缺少成员指纹时，无法区分一端离线新增和另一端删除，普通歌单首次遇到数字 ID 转文本时优先保留双方现有曲目。首次同步和明确覆盖不按旧记录推断删除。普通歌单的成员对照和来源删除记录只保存指纹，重放期间可能暂存待恢复的歌曲元数据。配对文件以 `0600` 模式写入，重放后清除待处理项。确认中断时歌曲可能暂时显示或缺失，重连后复核来源、重置标记、原行和版本。

**回归检查**　在 macOS arm64、Node 26.15.0、Electron 43.8.13 的隔离环境完成。通过类型检查、Lint、生产构建和 1,643 项 Node 测试。与 v0.0.10、v0.0.11、v0.0.12 标签的生产构建互换客户端和服务端，[双实例联测](../tests/source-list-device-sync.electron.cjs) 通过 114 个检查点。新增用例覆盖数字目录双方重启后各自增删、来源歌单分别加回已删曲目、旧服务端在线淘汰缓存及再次重连，核对两端内容和设备基线文件。

最终生产构建运行 Electron 全套测试时，6 组通过，工具栏测试在右键更新菜单展开后等待弹窗超时。`24e1a774` 仅调整测试取坐标的时机，等菜单展开和位移完成后再发送鼠标事件。使用同一份生产构建单独重跑工具栏组，导航、焦点、重启自动合并和解除来源关联均通过。7 组分次通过。

**性能复测**　下表每组 20 次有效样本，单位为 ms。切歌和快照在同一构建内交替测量。切歌核对实际 IPC、目标曲和媒体时钟。来源写入在三个版本间交替执行。

| 场景 | 对照 P50 / P95 | 修复后 P50 / P95 | 结果 |
|---|---:|---:|---|
| 5 万首，屏蔽相邻 1 首 | 85.8 / 101.1 | 13.3 / 19.7 | 比完整顺序缩短 72.5 ms |
| 5 万首，屏蔽相邻 2 首 | 82.2 / 95.5 | 12.3 / 22.6 | 缩短 69.9 ms |
| 5 万首，屏蔽相邻 3 首 | 86.2 / 108.0 | 13.6 / 17.9 | 缩短 72.6 ms，三组共 60 次候选均正确起播，每次一次查询 |
| 10 张各 5 千首，仅改一张 | 212.29 / 224.34 | 54.69 / 67.88 | 对照为完整读取。复用 9 张，重读 5 千行，返回 0 个完整歌曲对象 |
| 5 万首来源歌单，预热后逐首置顶 | 35.19 / 38.14 | 4.05 / 6.29 | 对照为 `c7f8c2c6`。修复前 `64d8156b` 为 4.09 / 7.59 |

来源写入第一次校验与置顶合计耗时依次为 42.58、41.53、41.37 ms（计划基线、修复前、修复后）。各版本重开库核对 50,021 首的顺序、远端基线、应用顺序及本地新增。1、2、8 台模拟设备每组只生成一次快照。完整读取和复用路径的 Worker 返回值序列化均值分别为 12,030,445 和 12,438,325 字节，收益来自重读和对象处理减少。带来源状态及不带状态的客户端摘要 P50 分别为 38.84 和 42.40 ms。

**搜索与播放**　S3 分块搜索 960 个样本通过，5 万首长文本改名、换封面和置顶后分别复用 97、98、98 个块。5 千首索引命中后粘贴至首行就绪 20 次均成功，P50 / P95 为 2.4 / 4.6 ms。并行构建和检查期间，1 万首混合搜索含建索引的 P95 曾达到 24.28 ms。构建结束后单独测试为 3.73 ms，完整 Node 套件为 4.72 ms，保留 20 ms 门槛。

受控榜单首源持续失败时，20 次均起播，取址 40 次，P50 / P95 为 498.2 / 504.4 ms。另测 16 组受控播放，每组 3 次，全部通过。内存和 SQLite 命中组均为零取址请求。预载交接 10 次均成功，含首曲共 11 次成功取址。

**范围**　使用模拟接口、本地测试信号、隔离库和回环网络。部分基准与独立的 Electron 功能测试同时运行，时延用于本机对照。未实测真实外部音源、物理音频输出、跨机弱网、Windows 或 Linux，本轮未重测隐藏 150 秒的整组内存。
