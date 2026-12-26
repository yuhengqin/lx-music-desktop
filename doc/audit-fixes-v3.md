# 第三版复审修复清单

主仓 `/Users/laoq/Project/lx-music-desktop`，分支 master，起点 `cf7a6c29` 工作区干净。范围为第二版之后独立复审的 01–30 和四个验证边界 B01–B04。旧清单保留历史。仅本地修复和提交，不推送、合并分支、发布或接触真实账户和用户数据。

**已完成 34/34。** 共 13 个独立会话和主仓分 21 批修复，已完成集成验收。工作区的变更以主仓提交为准，无需从历史工作树重新接入。本轮止于本地，未推送或发布。完整验证证据和适用边界见文末。

## 接续与复验

1. 运行 `git status -sb`、`git log --oneline cf7a6c29..HEAD`、`git worktree list`。先查进度表和文末记录。主仓的 `[V3-批号]` 是接入依据，例如 `git log --fixed-strings --grep='[V3-KG]' --oneline`。历史会话路径可能被回收，已验收的批次不要重复操作。复验时先用进度表的主仓哈希执行 `git show --stat <哈希>`，按涉及模块运行对应测试。
2. 进度表中的前置列给出依赖顺序。下文场景描述的是修复前的行为和验收目标。历史会话 ID、路径和工作树哈希用于追溯，主仓已包含后续联调、补测与清单更新。
3. 先补能触发原问题的测试并确认以预期原因失败，再修复、复跑。Node 26，使用已有依赖，在工作树可临时链接主仓的 node_modules，测试不得改动共享依赖。例 `node -r ./tests/heart-mode/register.cjs --test tests/backup.test.cjs`。按变化执行 `node_modules/.bin/eslint <变更文件>`、`node_modules/.bin/tsc -p src/main --noEmit` 或 `node_modules/.bin/vue-tsc -p src/renderer --noEmit`。本轮每个修复提交均含对应回归测试和进度更新。
4. QA 检查编号及依赖、全量类型、Lint、单测、性能。生产构建必须在临时副本使用独立依赖，避免清理原始 dist 和 build。运行 Electron 各套件，并用 v0.0.10、v0.0.11 两个本地标签的单独构建做双向兼容回放。核实 `git diff --check cf7a6c29..HEAD`、工作区和未验证范围。失败要保留复现方式、定位原因，处理完继续。

## 进度

| 批号 | 模块 | 前置 | 状态 | 主仓定位 |
|---|---|---|---|---|
| KG | 酷狗分享与备用请求 | — | 已验收 | `ddef51ed` [V3-KG] |
| BA | 备份读写契约 | — | 已验收 | `0b6d3afb` [V3-BA] |
| BI | 备份导入跨设备回放 | BA | 已验收 | `a8314440` [V3-BI] |
| BC | 导入同 ID 冲突的重连保护 | BI | 已验收 | `2690d8ae` [V3-BC] |
| SN | 歌单和不喜欢规则快照 | — | 已验收 | `0ecf4441` [V3-SN] |
| SY | 旧客户端改名与移动 | SN、BI、BC | 已验收 | `a8757fdf` [V3-SY] |
| DL | 临时文件、成品及标签 | — | 已验收 | `907231da` [V3-DL] |
| DR | 下载完成状态恢复 | DL | 已验收 | `c2924b84` [V3-DR] |
| PQ | 退出及临时队列写入 | — | 已验收 | `17ee686b` [V3-PQ] |
| PL | 主动点播和分页接续 | PQ | 已验收 | `6f4146b2` [V3-PL] |
| MS | 系统暂停和空播 | PL | 已验收 | `48f8a912` [V3-MS] |
| LY | 歌词封面和匹配缓存 | — | 已验收 | `8a383c69` [V3-LY] |
| SR | 自定义音源切换与移除 | — | 已验收 | `fd709090` [V3-SR] |
| SG | 音源删除失败时的主进程状态 | — | 已验收 | `c945acb6` [V3-SG] |
| LC | 本地导入和列表定位 | — | 已验收 | `f35157cf` [V3-LC] |
| LG | QQ 榜单期次 | KG | 已验收 | `e2833804` [V3-LG] |
| CM | 咪咕评论末页 | — | 已验收 | `928bf471` [V3-CM] |
| OS | 首次隐藏启动 | — | 已验收 | `65085fde` [V3-OS] |
| UI | 禁用控件键盘行为 | — | 已验收 | `3788226a` [V3-UI] |
| PK | Windows 便携发布命令 | — | 已验收 | `a856d842` [V3-PK] |
| TS | Vue 模板语法检查 | PK | 已验收 | `52b5a636` [V3-TS] |
| QA | 全量集成验证 | 全部 | 已验收 | [V3-QA] |

## 复现场景与验收

下列路径相对 src 或仓库根目录。每项均须核对相关调用方和兼容路径。

### KG 酷狗分享与备用请求

renderer/utils/musicSdk/kg/songList.js，tests/online-content.test.cjs。

- 01 酷狗转接同时给 info.count=2 和 global_collection_id，主接口 500 或 502 后备用 songcount=0。禁止将两首歌覆盖为空，合法空歌单可更新。
- 04 歌曲接口先 500，分享元数据稍后 429 含 Retry-After。复用在途元数据，限流和取消后不再访问备用，保留正常故障切换和总时限。
- 08 主查询成功却和转接总数冲突，或 PC 备用给出空数组且所有来源缺总数。完整更新拒绝不可信结果，保留普通浏览。

### BA 备份读写契约

common/utils/backup.ts、renderer/utils/backup.ts 与导出入口、store/list/loadCompleteSourceList.ts 或必要的来源转换公共逻辑、tests/backup.test.cjs 及独立新测试。不要改 kg/songList.js、tests/online-content.test.cjs、数据库和同步。

- 03 QQ 缺 media_mid、酷狗缺 hash、咪咕缺 copyrightId 时，来源完整更新仍可接收，导出的 v2 备份无法回读。统一入口校验，保留合法旧数据，不允许静默丢歌或写出无法读回的成功备份，覆盖三源及历史坏库存。
- 13 v2 酷狗同 id 不同 hash 被静默去重。冲突写前拒绝，正常重复处理不变。
- 14 全量设置 common.fontSize=0 会使根字号为零，写入前拦截并验证可选值及兼容。

### BI 备份导入跨设备回放

main/event/ListEvent、dbService/modules/list、歌单变更回放、tests/backup.test.cjs 等。

- 02 批量导入普通歌单两端存在性不同。两种方向分别出现孤立行和 UNIQUE 错误。验证对端可达、一致，已改名、收藏、无关列表及通知范围受保护，考虑重连和旧版能力。

### BC 导入同 ID 冲突的重连保护

02 扩展验证。在 tests/source-list-device-sync.electron.cjs 的 checkPositionSync 断开前，新版一端私下创建 existing、对端私下创建已改名的 added，随后新版导入这两张普通歌单。核实可达、已有名称、共同基线和重连后的离线删除。新端采用对端名称后要按最新实际数据确认。v0.0.10 作服务端时没有可读元数据或条件更新，仅新建撞上已有 ID 时使用旧版同步模式选择。验证接收端选择保留自身名称、普通导入不要求重选、并发改动不被覆盖。涉及 main/modules/sync/listEvent.ts、client/modules/list/handler.ts、server/modules/list/sync/localEvent.ts、备份和双实例测试。

### SN 歌单和不喜欢规则快照

main/modules/sync/server/modules/snapshotIndex.ts、两类 snapshotDataManage、tests/sync-snapshots.test.cjs。

- 09 快照文件缺失或损坏但索引仍含键，相同内容再次保存时会确认不可读的基线。两类快照都要能安全重建或拒绝，首次确认及重连验证，保留已损坏的共同基线不得回退首次合并。

### SY 旧客户端改名与移动

main/modules/sync/listEvent.ts、server/modules/list、tests/source-list-sync-db.test.cjs 和双实例测试。

- 10 新服务端回读旧客户端后、校时写回前，旧端改名或解除收藏会被整份旧信息覆盖。不能回写未经条件保护的旧元数据，验证双向位置、改名、时间和重连删除。

### DL 临时文件、成品及标签

common/utils/download、common/utils/musicMeta、renderer/worker/download、common/types/download_list.d.ts、必要时 renderer/store/download/action.ts、tests/download-files.test.cjs 和 download-metadata。

- 05 硬链接首次清理失败后重试成功，ctime 改变导致正常标签跳过。成功成品仍应写标签，避免放宽替换保护。
- 11 最后一次写入进度后或文件关闭时外部原地等长改写 .part，暂停后再移除会误删或提交外来内容。不重新认领，确保正常暂停和续传。
- 12 硬链接或重命名提交后、清理完成前替换同名成品，不能把替换文件版本作为标签依据。覆盖正常、失败、暂停重叠和独占复制。

### DR 下载完成状态恢复

renderer/store/download、worker/download、common/utils/download、下载持久化与回归测试。

- B02 数据库和 localStorage 同时拒绝完成写入，重启误报暂停并发生同名冲突。在可写下载盘或现有可信任务记录上保留独立可核对的完成依据，避免误认外来同名文件。所有介质不可写时须可诊断，不能承诺不可实现的持久化。

### PQ 退出及临时队列写入

renderer/store/list/action.ts、store/list/cacheWrites、store/player/playProgress、退出事件及 tests/player-list-intent.test.cjs、play-progress-persistence。

- 16 覆盖已落库且通知先到，原 IPC 回复悬挂，未暂停就退出。2 秒内恢复原队列 A B 和 A 的 37 秒进度，确认可诊断，防止迟到回复抢播。
- 17 首次点播丢通知，第二次排队后暂停退出，后项掩盖前项失败。退出应汇总整批失败。
- 18 已起播临时歌单补全分页时通知丢失，退出不能等 10 秒，应在 2 秒内完成核对，保留正确已落库分页和进度。

### PL 主动点播和分页接续

renderer/core/player、useDeeplink、相关列表入口及 tests/player-list-intent.test.cjs、heart-mode/playback。

- 06 心动尾曲等待推荐时发起 searchPlay，搜索空或失败导致有推荐也停播。两种返回顺序均能恢复自动播放。
- 19 搜索先发起、原曲随后结束，命中结果不能被自动下一首抢走，失败后仍可接续。
- 20 第二次临时点播为空、失败或取消，不能废弃已起播原队列仍在途的补页。
- 21 首页 A 后插播 B 先播完，完整 A C D 迟到时应接续 C，尊重暂停、停止和新点播。

### MS 系统暂停和空播

renderer/core/useApp/usePlayer/useMediaSessionInfo.ts、播放控制及设备测试。

- B01 空播 playLater 搜索时收到系统暂停，返回 X 仍自动播放。用实际 MediaSession 回调验证，保持正常暂停、继续、设备恢复及有曲时只追加。

### LY 歌词封面和匹配缓存

renderer/core/music/local.ts、utils.ts、online.ts、必要的歌词 IPC、tests/lyric-playback.test.cjs 和 player-music-requests。不要修改 urlCache.ts。

- 07 本地文件只有无时间标签的纯文本，在线有可播放时间歌词时显示零行。保留可用歌词和真实用户编辑。
- 23 备用曲目的编辑记录不能复制成本地用户编辑并污染同路径替换后的原词，区分新旧记录的可识别范围。
- 24 同路径换文件且元数据变更，不能复用旧备用请求写入旧歌词或封面。保留相同查询去重及有效缓存。

### SR 自定义音源切换与移除

renderer/core/music/urlCache.ts、core/apiSource.ts、useInitUserApi.ts、Setting/components/UserApiModal.vue，tests/music-url-cache.test.cjs 及独立音源测试，不改 player-music-requests 或 core/music/utils.ts。

- 22 旧地址写缓存未完成时音源 A→B→相同脚本 A，迟到旧地址被使用。隔离运行实例，保持普通清缓存与磁盘版本复用。
- 29 删除当前启用的第一个自定义音源，不能回退到自身。验证还有备选、无备选、删除失败。

### SG 音源删除失败时的主进程状态

第 29 项联查发现主进程在持久化失败前就销毁了脚本窗口、移除了内存脚本。覆盖 main/modules/userApi、main/utils/store.ts 和 tests/user-api-storage.test.cjs。用临时目录验证拒写、批删、重试和清理失败，接入 SR 后复核两端。

### LC 本地导入和列表定位

renderer/worker/main/list.ts、views/List、导入反馈及四语言、tests/list-operations.test.cjs 和 vue-view-contracts，不修改导出备份逻辑。

- 15 批量选择 201 首全部读取失败或部分失败时反馈真实结果，保持顺序、删除保护和失败恢复。
- 30 首次进入列表页也要校验 scrollIndex，拒绝数组、负数、溢出和无效值，保留 0，与更新守卫共用规则。

### LG QQ 榜单期次

renderer/store/leaderboard、views/Leaderboard，tests/online-content.test.cjs。

- 25 QQ 榜单 page=2 迟到刷新期次 2 不能覆盖已收藏期次 3，整榜缓存统一且其他平台分页不受影响。

### CM 咪咕评论末页

renderer/utils/musicSdk/mg/comment.js、MusicComment、必要的 Pagination.vue、tests/online-comments.test.cjs。

- 26 咪咕最新从第 3 页跳到第 10 页，末页按钮与重试均报错。正常可点击页均可恢复，避免无上限串行请求，超远不可达目标不提供无效跳转，切歌隔离，其他平台分页保持。

### OS 首次隐藏启动

main/utils/index.ts、tests/app-lifecycle.test.cjs。

- 27 首次 -hidden 无新旧配置，读取 tray.enable 报错。以真实初始化验证，隐藏和激活行为正确。

### UI 禁用控件键盘行为

renderer/components/base/Checkbox.vue、tests/base-controls.test.cjs。

- 28 同步已启用时键盘仍可改变禁用项。禁用时键盘、焦点和事件均受保护，保留正常单选与多选。

### PK Windows 便携发布命令

package.json、tests/build-sqlite.test.cjs。

- B04 publish:win:portable 聚合命令引用已缺库的 ia32。按 x64、arm64 实际可用目标验证命令和依赖，只用模拟 builder，禁止真实发布。

### TS Vue 模板语法检查

build-config/check-vue-js.cjs、tests/build-typecheck.test.cjs 和必要的直接构建依赖。

- B03 普通 JS Vue 的 HTML 和 Pug 插值 {{ 7 + }} 及缺失闭合标签漏报，纳入类型检查入口。两端真组件、脚本与模板类型、合法对照均验证。

### QA 全量集成验证

主仓和隔离构建副本。

执行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run test:perf`、隔离的 `npm run build` 和 `npm run test:electron`、`node tests/source-list-device-sync.electron.cjs <v0.0.10/dist> <v0.0.11/dist>`。

## 会话与接入记录

- 主仓维护本清单，起点为 cf7a6c29，上一版的工作树无需重复接入。

- KG 会话 `01a2b08d-b33d-74f3-a756-8a911cff51fe`，工作树 `/Users/laoq/.codex/worktrees/6b1f/lx-music-desktop`。
- BA 会话 `01a2b08d-b325-73a3-9fb8-55c7609e4196`，工作树 `/Users/laoq/.codex/worktrees/2979/lx-music-desktop`。
- DL 会话 `01a2b08d-b321-72f0-b8d5-9030a005e9b1`，工作树 `/Users/laoq/.codex/worktrees/8f64/lx-music-desktop`。
- PQ 会话 `01a2b08d-b3b0-7e62-8a0c-cbf655b64022`，工作树 `/Users/laoq/.codex/worktrees/1f2c/lx-music-desktop`。
- LY 会话 `01a2b08d-b3c9-7350-8545-cf412952c8cf`，工作树 `/Users/laoq/.codex/worktrees/d493/lx-music-desktop`。
- SR 会话 `01a2b08d-b413-7021-8936-fdd849b21873`，工作树 `/Users/laoq/.codex/worktrees/9363/lx-music-desktop`。
- LC 会话 `01a2b08d-b34f-7651-941a-0bc855fccd30`，工作树 `/Users/laoq/.codex/worktrees/16cb/lx-music-desktop`。
- CM 会话 `01a2b08d-b575-7a33-aaf1-8a2195c7bce9`，工作树 `/Users/laoq/.codex/worktrees/ba9b/lx-music-desktop`。

- [V3-PK] B04 先用替身 builder 运行真实聚合脚本，在缺少 win32-ia32 时失败。聚合便携发布改用 x64、arm64，校验架构、SQLite 库和发布参数。build-sqlite 的 5 项通过，未实际发布。

- [V3-TS] B03 两端 HTML、Pug 和未闭合标签原先漏报。使用 Vue 编译器补足 JS 组件原始模板校验。隔离回归、全项目 typecheck 和定向 ESLint 通过，内存注入真实两端组件的 2 个语法及 8 个类型错误均被捕获。

- [V3-OS] 27 在真实空配置目录复现 tray.enable 读取异常，缺失设置按空增量合并，验证托盘落盘且未改变普通启动默认值。启动及激活 10/10，主进程 tsc 和定向 ESLint 通过。

- [V3-UI] 28 开关、多选和单选原先均能用空格改值。禁用时移出 Tab 顺序并阻止事件改值，重新启用和单选重复操作有对照。真实模板组件 10/10，渲染端 vue-tsc、定向 ESLint 通过。

- [V3-SN] 09 先复现 10 项失败。两种快照在串行队列内按字节核实最新和历史文件，只用已取得的同版本原文原子修复，读取其他已损坏共同基线仍拒绝合并。替换失败不确认且可重试，首次同步、重连和删除等 65/65，主进程 tsc 与定向 ESLint 通过。

- [V3-KG] 01、04、08 先复现 9 项失败。拦截转接数量冲突和未知总数的空覆盖，保留合法空歌单及普通浏览，备用共用同次元数据、取消信号与总时限。在线内容、收藏和列表操作 80/80。 工作树 598171da。

- LG 会话 `01a2b094-7509-7750-a3ec-9c22c23a5165`，工作树 `/Users/laoq/.codex/worktrees/26fa/lx-music-desktop`。

- [V3-LC] 15、30 已复现 201 首全失败和部分失败没有提示、首次定位参数误用。按读取结果提示，保留顺序、去重与删除保护。首次与路由更新共用校验，保留 0。列表、视图、导入 40/40，四语言核对通过。 工作树 1587a410。

- [V3-SG] 29 主进程补查。临时文件和窗口替身复现拒写丢失音源、逆序批删漏项和清理报错。先写盘再更新 Store 与脚本，清理失败仍销毁窗口并记录告警。音源、配置初始化与退出进度共 45/45，主进程 tsc 和定向 ESLint 通过。

- [V3-CM] 26 先复现 5 项失败。每次最多连续读 10 页，复用已取游标，隐藏暂不可达的末页，保留焦点与切歌隔离。评论、在线内容及视图共 58/58，工作树另以离线 Chromium 验证第 3 到第 10 页、空格重试和四语言。 工作树 33d594d4。

- [V3-LG] 25 目录或明细迟到、空榜覆盖和并发重复请求均已复现。QQ 整榜共用第 1 页，其他平台仍分页。在线内容和工具栏 60/60。 工作树 a9a02fac。

- [V3-BA] 03、13、14 已复现三源缺字段、冲突 hash、零字号和稀疏数组写出不可回读备份。完整拉取和写盘前逐首校验，字号限实际选项 14–19，保留旧版缺省设置与同版本重复。与 KG、LC、LG 合测 165/165。 工作树 54d3b19e。

- BI 会话 `01a2b098-414f-7902-a9f7-5114a15345ba`，工作树 `/Users/laoq/.codex/worktrees/ef16/lx-music-desktop`。

- [V3-LY] 07、23、24 复现纯文本零行、备用编辑污染和换文件沿用旧查询，补查空时间行与逐字播放。真实行解析、歌词库、匹配缓存和预载 66/66。旧版已落盘的编辑没有来源标记，保留历史编辑避免误删。 工作树 2ceff783。

- [V3-PQ] 16、17、18 已复现 IPC 悬挂、队尾掩盖失败与分页退出超时。退出信号中断单次等待，回读确认，2 秒内恢复 A、B 与 37 秒进度或保留已起播分页，迟到回包不抢播。联测列表、缓存和进度 122/122。 工作树 c9158823。

- PL 会话 `01a2b098-d9cf-79a3-87fb-b7381c10f0a1`，工作树 `/Users/laoq/.codex/worktrees/4f45/lx-music-desktop`。

- [V3-UI] 补查通过。用 Playwright 自带的无头 Chromium 加载真实 Checkbox 模板及样式，覆盖焦点残留、空格、回车、标签点击、禁用与恢复后的 Tab 顺序。
- 兼容构建已在临时目录单独完成两个本地标签。若临时产物丢失，按接续第 4 步重建即可。

- [V3-SR] 22、29 红灯覆盖切回同版脚本、重载、移除首选、失败与重复点击。隔离加载实例，成功后从实际剩余列表回退，保留焦点并提供四语言重试提示。含主进程 SG 的定向验证 84/84，离线 Chromium 验证焦点和重试，四语言实测插值。 工作树 4956de78。

- [V3-DL] 05、11、12 已复现清理重试丢标签、同长改写误删和同名替换误标。仅在自身写入时更新临时版本，核对硬链接、重命名和独占复制，标签编辑器延续已确认版本。回环与临时文件下载 110/110，含 MP3 标签回读、FLAC 替换和复制失败。 工作树 dd9964a9。

- DR 会话 `01a2b09a-f15a-7041-913b-ba5f5ea0dd87`，工作树 `/Users/laoq/.codex/worktrees/296c/lx-music-desktop`。

- [V3-PL] 06、19、20、21 原先 12 项预期失败。自动切歌等待主动请求，空结果与失败回到原队列。首页真正起播才转交补页，末曲按实际播放模式等待。主仓点播、心动、缓冲、列表与退出共 281/281。 工作树 c07f0c26。

- MS 会话 `01a2b0a1-c2b1-7923-b01a-69d7fb3b38c5`，工作树 `/Users/laoq/.codex/worktrees/0431/lx-music-desktop`。

- 入口补验通过。隔离 Electron 构建使用空目录与 `-hidden`，验证启用托盘、不主动显示，模拟 activate 后仅请求显示一次。
- 实例复现已确认。02 在导入前两端各有一个对方没有的歌单，原实现接收端只留一张空歌单。10 在旧客户端读取位置后立即改名、暂缓改名通知，v0.0.10 和 v0.0.11 均被校时覆盖。按 BI → SY 顺序保留这些回归。

- [V3-MS] B01 已通过实际 MediaSession 回调复现空播暂停后加载 X。移除提前返回，复用播放器的暂停与撤销逻辑。点播、设备、缓冲、心动 225/225，含有曲时只追加。 工作树 d3083d9d。

- 导入联查曾发现同 ID 不同名时，初版候选在四种组合中会丢失新名。最终结果见 BI 和 BC。

- [V3-DR] B02 已复现重启报暂停、同名冲突、静默丢写与替换文件误判。数据库与本机存储均失败时在下载盘独占暂存版本凭据，按任务与成品核对，入库后清理并补写标签。连续重启、并发移除和标签回读等 130/130。三处均不可写时提示未保存并记录错误，无法跨重启恢复。 工作树 bbe620ba。

- [V3-BI] 02 已复现孤立歌曲、重复主键、半份导入与重连名称回退。新端单事务补建和填充，核对同 ID 元数据并保留已有改名，按能力处理旧端与回执，主仓 8 组 189/189。v0.0.10 服务端的无回读冲突由 BC 接续解决。 工作树 14a39485。

- [V3-BC] 02 补验复现四种组合重连丢新名和发送前快照被错误确认。BI 修复后只余 v0.0.10 作为服务端且新版新建撞 ID 的情形，此时合并为一次旧端同步选择，以客户端刚读出的版本保护并发改动。回归 133/133，五种真实组合均通过，测试选择服务端名称优先合并。v0.0.11 作服务端在正常重连时同步名称。

- [V3-SY] 10 两个旧客户端都在真实改名竞态中丢失新名，另有 4 条单测红灯。取消对旧客户端的整行校准。单客户端核对位置和原时间后只在本机采纳时间，多端逐连接核对实际观察的时间差。主仓 175/175、五种真实双实例组合、主进程 tsc 与变更源码 ESLint 通过。

## 最终验收

- [V3-QA] 在 macOS arm64、Node v26.15.0、Electron 43.8.13 上验证主仓 `a8757fdf`，此后仅更新本清单。起点 `cf7a6c29`。01–30 及 B01–B04 各有一条原始复现场景，每个修复提交均带测试和进度，提交次序符合全部前置依赖。
- `npm run typecheck`、`npm run lint` 通过。`npm test` 通过 1,084/1,084，失败、跳过和取消均为 0。`npm run test:perf` 完成 SQLite、搜索、本地导入和歌单缓存基准，该命令无性能门槛。
- 隔离生产构建的四个目标均成功。`npm run test:electron` 通过 6/6，覆盖心动与播放、搜索、工具栏与列表、设备同步、歌词窗口、自定义源取消。
- 将本地 v0.0.10（`4ef3a0a5`）和 v0.0.11（`7390b5e4`）各自构建后，用本版执行上述双实例命令。新版互连及两个旧版各自充当客户端和服务端共五种组合，76 个检查点通过。覆盖新端双向导入、旧端回读后改名、离线删除、来源合并和重连。
- 项目 Lint 覆盖 src。额外对照检查的两个同步测试脚本没有新增 ESLint 问题。`tests/source-list-device-sync.electron.cjs` 和 `tests/source-list-sync-db.test.cjs` 分别保留 10 和 22 条原有提示，基线为 10 和 24 条。

### 使用边界

- 旧版 v0.0.10 作服务端时，若新版从备份新建的普通歌单与其已有 ID 冲突，会调用原有同步方式选择。实测选择优先保留服务端名称的合并。其移动时间在正常重连后精确对齐。v0.0.11 作服务端时冲突名称也在重连后对齐。
- 旧歌词编辑缺少来源标记，保留历史编辑。咪咕最新跳页每次最多连续读取 10 页，不能直达的末页暂不显示。
- 下载恢复要求原任务记录与已核对的成品版本可用。数据库、本机存储和下载盘均不可写时会提示未保存，无法保证重启恢复。
- 验证使用隔离数据、模拟服务和本机回环。未使用真实账号或外部音乐服务，未验证 Windows、Linux 真机、物理音频设备或真实发布。Windows 便携命令仅用模拟打包器核对 x64 与 arm64。
