# 全仓审计修复清单

起点为 `master@5d27498d`。目标是解决下表 01–40 和附加核实项 A–G。按业务依赖执行，每批独立修复、回归、记录进度并在本地提交。没有推送、合并远端分支或发布授权。原审计为历史记录，验收按当前源码和以下可观察行为判断。

## 当前进度

原审计 01–40、A–G 均已验收。交叉复核增加 DX、PX 两批，均已完成。所有修复已接入主仓本地 master，代码验收点为 5a42bd8b。各并行会话已结束，工作树内的原提交与主仓提交哈希不同，勿重复接入。最后一次提交仅更新本清单。没有待执行的批次。

## 如何接续

1. 在主仓库运行 `git status --short --branch`、`git worktree list`、`git log --all --oneline 5d27498d..`。用表内批号与末尾记录定位工作。若有进行中的会话或工作树，先核实其状态，勿覆盖其他人改动。前置批次接入主仓后再开始依赖它的批次。仅当清单存在未验收项且工作树有尚未接入的独立提交，在主仓库检查差异后依次用 `git cherry-pick <提交>` 接入，保留其他批次的记录。若只有未提交改动，先核实归属和测试结果。
2. 状态为待办、进行中、已验收或阻塞。批号不表示先后，依赖列为前置条件。并行会话只负责各自指定文件，主会话维护本表。每批记录命令、结果、已知限制与提交定位，提交标题含批号。例如 `git log --oneline --fixed-strings --grep='[SY]'` 可定位歌单同步的主仓提交。若基线变动，重查相关接口。回归测试必须能区分修复前后，优先从下列场景构造最小用例。
3. 本机 Node 26，沿用已有依赖。单测入口为 `node -r ./tests/heart-mode/register.cjs --test tests/具体文件.test.cjs`。隔离临时目录、内存 SQLite、伪设备、合成字节和本地回环，禁用真实账户、个人数据和发布。Electron 先在临时副本中构建，构建脚本会清空 dist 和 build。禁止在共享依赖目录运行原生库替换。全量测试与构建分开跑，避免 CPU 竞争使耗时断言失真。
4. 完成后在一个稳定快照依次执行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run test:perf`、`npm run build`、`npm run test:electron`，复核失败、兼容性和未验证平台。最后核对工作区、所有提交和本表。无需另写报告。

## 批次与验收

| 批号 | 依赖 | 状态 | 主仓提交 | 所有权、复现场景与验收条件 |
|---|---|---|---|---|
| DL | 无 | 已验收 | 01412da4 | 下载文件与调度。01 切换目录续传遇同名文件、416、尾块不符不得删除已有文件，任务应有独占临时文件。02 移除完成项不能中断其他下载或清除部分文件。03 两个同名任务各 4096 字节并发不可拼接，检查冲突、暂停及失败清理。入口 renderer/store/download、worker/download、common/utils/download。 |
| DR | DL | 已验收 | 25829d43 | 29 下载持久化。dbService/modules/download 保存分组来源和续传路径，兼容旧库。重启后 60% 不为 0，未完成不显示 100%，顶部批量新增顺序不变。 |
| LS | 无 | 已验收 | dd00d225 | 歌单操作。04 SQLite 移动前校验目标仍存在，支持内置表。05 换源删加排序同一事务，注入失败原曲保留。14 慢排序后删除不能复活缓存项。15 调整位置、换源弹窗遇同步删除或跳转不得写其他歌单。16 右键 B 后删除 A 不误操作 C。35 本地导入 201 首和万首保持选择顺序且避免每 200 首重写整表。入口 dbService/modules/list、ListEvent、renderer/store/list 和 views/List。 |
| SY | LS | 已验收 | acf1d106 | 歌单同步 07 移动时间戳跨端一致，共同快照不可停滞，在线加 X、离线删 X、重连不复活。34 默认缓存下 11 个用户歌单重复快照不全表重读，保留并发校验。验证新旧端兼容、双实例回环。 |
| DS | 无 | 已验收 | 8893c882 | 同步服务 06 不喜欢规则重连覆盖前并发增删须保留，两端一致。08 模块写盘或同步失败不得报告整体成功，支持取消及恢复。入口 main/modules/sync 的 dislike 和 server/server/sync、DB 对应模块。 |
| BK | 无 | 已验收 | 58d27a56 | 备份 09 导出必须等到写盘成功，失败可见、保留原文件。10 无效备份或坏条目不可部分覆盖，旧格式仍可读，分文件导出避免同名覆盖及 CSV 错行。入口 SettingBackup、useShare、common/utils/nodejs、renderer/worker/main/list。 |
| PL | 无 | 已验收 | 4efc2986 | 普通播放 11 延迟临时列表写入回复超过 100ms，指定曲不被自动下一首抢走。12 暂停 B 删 A 后重启仍为 B，兼容旧进度。13 取源中切换自定义源恢复或明确失败。21 临时歌单随机模式不继承另一列表历史。38 冷启播放歌单未加载完时暂停协议有效。入口 core/player、useApp/usePlayer、useDataInit、useDeeplink 和 store/player。 |
| HM | PL | 已验收 | b7bf23d4 | 心动模式 18 迟到歌单不退出新会话。19 历史 A B C，快速两次上一首到 A，保留新候选失败回退。20 登录过期停补，扫码过程中不取消轮询。入口 heartMode、heartQueue 及账户。 |
| AU | 无 | 已验收 | a56c5da2 | 音频与缓存 17 蓝牙迟到后纠正 USB 失败需暂停提示，保留用户目标。23 无 AudioContext.setSinkId 环境恢复自选输出与音效组合，启动继续且不误外放。36 URL 写入序号随会话或缓存释放且旧写不能覆盖新写。入口 plugins/player、useMediaDevice、音效、dbService/modules/music_url。 |
| SE | 无 | 已验收 | 089b741d | 搜索 24 酷我、QQ 声称有结果却缺列表时失败且不缓存，合法空页保留。25 502/503/504 在统一预算内重试，尊重 Retry-After 和取消。C 慢源合组换代表后右键红心不可写旧目标。入口 musicSearch、platformCache、SongTable。 |
| ON | 无 | 已验收 | a8099bc9 | 在线内容 26 评论翻页及切歌隔离迟到成功/失败与游标。27 刷新中换平台目录失败不写回旧榜。28 QQ 刷新重新取期次。A QQ 歌单及排行截断响应不作为完整快照。B 酷狗分享 91、181 首固定分页，修复元数据缓存键混用与强刷。入口 MusicComment、Leaderboard、musicSdk 的歌单榜单及评论适配器。 |
| LY | 无 | 已验收 | 4e0d2172 | 歌词 30 禁用时改锁再启用可解锁。31 简繁转换保留原始歌词偏移。32 同路径替换文件或解析失败后可重新读取封面/歌词。37 鼠标离开、窗口关闭终止轮询。D 全屏时启用遵循自动隐藏。入口 winLyric、renderer/core/music/utils、renderer/utils/music。 |
| LC | 无 | 已验收 | 492f8d22 | 生命周期 22 渲染定时已发 A，主进程等待 rename 时切 B，退出应保存 B。40 Electron 退出握手拒绝 false、超时、窗口销毁。F 冷启重复激活合并初始化，旧窗口回调不清空新窗口。入口 main/app、main/index、winMain/main、player/playProgress 和 tests/heart-mode/electron。 |
| CT | 无 | 已验收 | 06ae782f、5a42bd8b | 33 全局快捷键注册返回 false 时保留旧键并提示，正确读取 Map。E Open API 启停交错、启动失败后最终监听和订阅符合选择。入口 SettingHotKey、main/modules/openApi、useOpenAPI。 |
| CI | 无 | 已验收 | 4f3894a0 | 39 typecheck 覆盖 Vue 单文件组件脚本及模板，加入错误验证。G 打包 SQLite 按目标平台架构选择，核对 Linux 构建 Windows 情形和缺失产物报错。入口 package、tsconfig、build-config。 |
| DX | DL、DR | 已验收 | be9e1c5b | 下载交叉复核。首次请求时目标不存在，失败重试前出现同名文件，关闭跳过同名也不能覆盖新文件。暂停时换掉普通 .part，继续与移除前核验已保存的文件身份，保留外来文件。 |
| PX | PL、HM、AU、LC | 已验收 | 39b47015 | 播放交叉复核。账号等待时暂停或新点播不得被心动恢复覆盖，A 取址取消重试不使正在交接的 B 失效，临时队列提交后应答前暂停，不应让后续播放和重启错误切换到未起播的队列。复现后已覆盖上述场景。 |
| QA | 全部 | 已验收 | 按 [QA] 定位 | 集成回归，单独复测耗时断言。检查遗漏、新旧协议与文档、提交及工作区。 |

## 执行记录

- 起点已核对。原审计 macOS 上 525 项单测、6 组 Electron、构建、类型检查和 lint 均通过，另行复现的失败不能用原套件通过代替。A–G 先核对实际触发再修复，实机和外部平台边界如实记录。

### 并行接续

以下为 10 个独立本地会话，前七个起点为 2cc40f3e，CT 从 a56c5da2、DX 从 25829d43、PX 从 b7bf23d4 接续，工作树目录在 `~/.codex/worktrees/<目录>/lx-music-desktop`。主仓处理 DS、BK、独立复核与集成验收。每个会话按表内依赖独立验证、提交，总表在主仓接入时更新。

| 分工 | 目录 | 会话 |
|---|---|---|
| DL DR | 6e54 | 01a2af99-55b0-7853-9c9f-905a69a2e364 |
| LS SY | 3886 | 01a2af99-7260-74a0-bdde-b6a7a9360769 |
| PL HM | 7e91 | 01a2af99-735a-7fb3-b5f0-6b36a7b2e8d3 |
| SE ON | 899e | 01a2af99-72af-7973-a895-36d700864ea1 |
| AU LY | 507c | 01a2af99-ad8f-7a11-8fef-f42e7cd2822d |
| CI | 6800 | 01a2af99-ae2d-7393-a014-0026807d0f8a |
| LC | f4e1 | 01a2af99-ada5-7db3-a606-94c92f4cf2e5 |
| CT | 91ea | 01a2afa4-33e4-7fa0-ac7d-ef63b706ba72 |
| DX | eba4 | 01a2afa7-c330-7f33-b466-798f9863f7a2 |
| PX | 10da | 01a2afab-0464-7462-9d08-df809377e39e |

### 批次验证记录

- [DS] 06、08 已落库条件校验、可重试冲突响应、三端广播和同步失败传播。两类快照索引串行原子替换，失败不推进共同基线。dislike-reconnect 和 source-list 两组测试合计 40 项、主进程 tsc、改动 ESLint、隔离构建与 source-list-device-sync.electron.cjs 17 个场景通过。旧端不支持条件写入时仅在调用前复核版本，旧端在收到覆盖请求后、落库前的并发编辑仍有风险。

- [SE] 24、25、C 已修复缺失列表、网关重试和菜单红心跟随。独立会话通过 108 项及隔离构建、搜索 Electron 用例、渲染端 tsc 和 ESLint。主仓串行复测 tests/search-request-cache.test.cjs tests/search-staged-display.test.cjs 共 39 项通过。

- [LS] 04、05、14–16、35 已修复移动、原子换源、迟到排序、菜单/弹窗和本地导入。独立会话 88 项、类型、ESLint、隔离构建及 Electron 歌单交互通过。主仓串行复测 tests/list-operations.test.cjs tests/p2-list-lru-cache.test.cjs tests/heart-mode/list-playback.test.cjs tests/source-list-sync-db.test.cjs 共 55 项通过。

- [PL] 11–13、21、38 已修复点播交接、续播 ID、取源取消、随机历史和启动暂停。独立会话通过 234 项、渲染端 tsc 和改动 ESLint。主仓串行复测 tests/player-list-intent.test.cjs tests/heart-mode/list-playback.test.cjs tests/heart-mode/playback.test.cjs 共 130 项通过。

- [AU] 17、23、36 已修复输出纠正、旧环境音效及 URL 缓存序号释放。独立会话 175 项、类型和改动 ESLint 通过。仅用模拟设备与临时 SQLite。主仓串行复测 tests/media-device-sound-effect.test.cjs tests/music-url-cache.test.cjs tests/user-api-lifecycle.test.cjs tests/heart-mode/audio.test.cjs 共 39 项通过。

- [LC] 22、40、F 已修复冷启激活、进度交接和退出握手。独立会话通过 28 项、类型、ESLint、隔离构建及心动 Electron 17 阶段，额外注入拒绝、销毁和超时。主仓串行复测 tests/app-lifecycle.test.cjs tests/heart-mode/quit-flush.test.cjs tests/play-progress-persistence.test.cjs 共 28 项通过。

- [CI] 39、G 已纳入两个渲染端 Vue 脚本及模板、按目标平台选择 SQLite 并复原构建依赖。主仓实际检出并修复 4 文件 8 条类型错误，同步修正用户歌单选中标记。使用 6800 的隔离 vue-tsc 执行 npm run typecheck、5 项构建测试、57 项搜索及歌单测试与改动 ESLint 通过。独立会话已查 7 组二进制和 macOS ARM64 目录包。主仓已用 npm install --ignore-scripts --offline --no-save 同步依赖，未改动现有原生库。

- [DL] 01–03 已隔离临时文件、校验续传与调度，独立会话类型和 ESLint 通过。追加文件替换场景由 DX 复核。主仓串行复测 tests/download-*.test.cjs 共 16 项通过。

- [DR] 29 兼容历史下载 JSON，保存续传路径、来源和顺序，按字节恢复进度。独立会话类型和 ESLint 通过。主仓串行复测 tests/download-*.test.cjs tests/db-v5-migration.test.cjs 共 33 项通过。

- [HM] 18–20 和心动恢复时的暂停、后到点播已保护。独立会话通过 337 项及隔离构建和心动 Electron 17 阶段，另查 PX。主仓串行复测 tests/player-list-intent.test.cjs tests/heart-mode/playback.test.cjs 共 120 项通过。

- [ON] 26–28、A、B 已修正评论游标和榜单过期写回，刷新 QQ 期次、核对整份快照、修正酷狗分页及元数据复用。独立会话 149 项、渲染端类型与 ESLint、隔离构建及模拟评论 Electron 通过。主仓串行复测 tests/online-comments.test.cjs tests/online-content.test.cjs tests/search-request-cache.test.cjs 共 38 项通过。

- [LY] 30–32、37、D 已修复锁定和全屏、轮询生命周期、简繁偏移及本地文件缓存。独立会话 43 项、类型与 ESLint、隔离构建及歌词 Electron 通过。全屏由模拟事件验证。主仓串行复测 tests/lyric*.test.cjs tests/p2-resources-import.test.cjs tests/music-url-cache.test.cjs tests/heart-mode/audio.test.cjs 共 43 项通过。

- [BK] 09、10 写盘完成后再返回，损坏备份在写入前整体拒绝，歌单与来源状态在单个事务内恢复，分文件不覆盖、CSV 正确引号。兼容原默认列表拼写、旧版百度来源、数字 ID、未知时长和无标题本地文件。通过类型、改动 ESLint、backup 等 59 项和隔离构建，额外通过 Electron 设置页导出、回读、拒绝损坏输入与保存失败提示。歌单 SQLite 和设置文件是不同存储，设置写盘失败时保留已导入歌单并单独说明。

- [SY] 07、34 同一移动时间在库、缓存及同步协议间传递，旧端校准，快照扫描不逐个挤出热缓存。11 个用户歌单三次快照读表由 33 次降为 3 次。另修复上传无来源歌单改名时缺少 SQL 参数、未移动歌单空来源不同及本地快照落盘失败。主仓 94 项单测、类型、改动 ESLint 和隔离构建通过。使用本仓 v0.0.10、v0.0.11 标签构建的 dist 互换客户端与服务端，63 个检查通过。旧服务端校准元数据没有独立的条件写入接口。

- [DX] 首次请求后出现或被替换的同名成品、暂停时被更换的临时文件均受保护，跨重启保留文件身份。只有路径、无法确认临时文件身份的旧任务会保留原文件，并在用户继续下载时从头下载。4 个新用例在旧实现复现，隔离工作树 tsc 与 ESLint 通过。主仓串行复测 tests/download-*.test.cjs tests/db-v5-migration.test.cjs 共 44 项通过。

- [CT] 33、E 全局快捷键注册失败保留原键并就地提示，串行处理 Open API 启停与订阅清理。独立会话 15 项在旧实现失败，修复后 16 项通过，另通过两端 tsc、ESLint、隔离构建与四语言模拟注册、Electron 回环 IPC。主仓串行复测 tests/open-api-lifecycle.test.cjs tests/setting-hot-key.test.cjs 共 16 项通过。

- [PX] 同曲重试不再取消新点播。暂停后恢复原队列和下载映射，退出等待写入并复核最新进度。独立会话通过内存 SQLite、模拟 IPC 与合成数据相关的 289 项测试、vue-tsc 和 ESLint，覆盖通知丢失、连续点播与恢复失败。主仓串行复测 tests/player-list-intent.test.cjs tests/heart-mode/list-playback.test.cjs tests/heart-mode/playback.test.cjs tests/play-progress-persistence.test.cjs 共 169 项通过。

- [CT] 集成时全仓 lint 发现初始化入口仍把同步函数当异步函数调用。已同步 useApp/index.ts，入口与实现 ESLint、open-api-lifecycle 测试通过。全仓复验以此后的提交为准。

- [QA] 最终验收代码为 `5a42bd8b`，在 macOS ARM64、Node 26.15.0、Electron 43.8.13 的干净本地副本按以下顺序执行。原审计条目及 DX、PX 的代码均已纳入。各批的测试集有交叉，不累计计算总数。

| 验证入口 | 最终结果 |
|---|---|
| `npm run typecheck`、`npm run lint` | 均通过，覆盖主进程、主窗口和歌词窗口，含 Vue/Pug 模板 |
| `npm test` | 692 项通过，失败、跳过、取消均为 0 |
| `npm run test:perf` | 完成。万首缓存搜索 P95 为 2.45 ms，60 个合成 WAV 全部导入，15 个各含 5000 首的歌单保留 12 个缓存。耗时只代表本次本机采样 |
| `npm run build`、`npm run test:electron` | 构建成功，心动与播放、搜索、导航、设备同步、歌词窗口、自定义源取消共 6/6 组通过 |
| `node tests/source-list-device-sync.electron.cjs <v0.0.10/dist> <v0.0.11/dist>` | 使用对应 Git 标签的隔离构建产物，新旧版互换角色合计 63 个检查通过，包含新版互连场景 |
| 设置页额外验证 | 复用 toolbar-navigation 的隔离 Electron 环境，以临时路径替代文件选择对话框。导出、导入、拒绝坏条目、保存失败提示 4 项通过。可重复执行的核心回归在 `tests/backup.test.cjs` |
| 工作区 | 10 个并行工作树均已确认无改动。主仓保留本地提交，未推送、合并分支或发布 |

**验证边界** 本次用临时数据、合成字节、模拟账号、设备和回环网络。Windows、Linux、真实硬件切换、系统快捷键冲突、外部音乐平台、真实局域网及安装升级未做实机验证。构建目标选择与跨平台预构建文件的检查不代表对应操作系统已运行。旧版协议的并发限制见 DS 和 SY，备份写入两个独立存储的失败行为见 BK。
