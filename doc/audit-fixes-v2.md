# 第二轮复审修复清单

主仓 `/Users/laoq/Project/lx-music-desktop`，分支 `master`，复审基线 `2075518a`，第一版 `doc/audit-fixes.md` 仅作历史。**R01–R49 已全部完成本地验收，无待接入的修复。** 19 个独立会话均已结束。最终受测提交为 `e382a5eb`，后续 [V2-QA] 只更新本清单。未推送、合并或发布。

## 接续操作

1. 新会话先执行 `git status -sb`、`git log --oneline 2075518a..HEAD`，再看文末 QA 记录。用 `git diff --stat e382a5eb..HEAD -- ':!doc/audit-fixes-v2.md'` 判断验收后是否另有改动。按问题编号搜索下方场景，用进度表中的主仓哈希配合 `git show` 查看修复、测试和当批记录。QA 提交用 `git log -1 --oneline --fixed-strings --grep='[V2-QA]'` 定位。历史工作树路径和原提交仅供追溯，不需要再次接入。
2. 仅在依赖已接入后开工。各批负责人仅修改指定范围和测试，先运行失败用例确认是目标问题，再改生产代码并复跑。测试用 Node 26 及已有依赖，例 `node -r ./tests/heart-mode/register.cjs --test tests/backup.test.cjs`。按实际变更执行 `node_modules/.bin/eslint <文件>`、`node_modules/.bin/tsc -p src/main/tsconfig.json --noEmit` 或对应的 `vue-tsc -p src/renderer/tsconfig.json --noEmit`。隔离临时数据、内存 SQLite、设备与网络替身，不使用真实账户、个人资料或真实下载。
3. 主会话核对归属、实际差异、失败与通过证据，按依赖顺序逐批将独立工作树提交用 `git cherry-pick -n <提交>` 接入，复验实际内容，更新本表及记录后独立提交。若有冲突先保护已有工作并核实版本。清单由主会话单独维护。状态为待办、进行中、已接入、阻塞或已验收，已接入表示批次验证通过且待最终集成。
4. 集成时按 QA 行运行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run test:perf`。在临时副本运行 `npm run build` 和 `npm run test:electron`，构建会清空 dist 和 build，不能污染原目录或改变共享原生依赖。检查 `tests/source-list-device-sync.electron.cjs` 等关联入口。最后核实 `git diff --check 2075518a..HEAD`、工作区、全部编号及未验证范围。

## 进度

| 批号 | 模块 | 前置 | 状态 | 主仓定位 |
|---|---|---|---|---|
| SO | 来源歌单与榜单 | — | 已验收 | `3a1b73cf` [V2-SO] |
| CM | 评论与红心菜单 | — | 已验收 | `34a7fe60` [V2-CM] |
| BA | 备份格式和写盘 | — | 已验收 | `c82d703e` [V2-BA] |
| LS | 歌单操作 | — | 已验收 | `0d492389` [V2-LS] |
| LI | 侧栏导入反馈 | LS | 已验收 | `075473f5` [V2-LI] |
| SN | 快照存储 | — | 已验收 | `11b8da10` [V2-SN] |
| SD | 不喜欢连续编辑及双实例重连 | SN | 已验收 | `08faf062` [V2-SD] |
| SY | 旧版移动与改名 | SN | 已验收 | `827644bf` [V2-SY] |
| SX | 跨版本移动时序回归 | SY | 已验收 | `8c5b5a00` [V2-SX] |
| BI | 备份导入范围 | BA、LS | 已验收 | `a9e4f4a1` [V2-BI] |
| DL | 下载文件及续传 | — | 已验收 | `75989aed` [V2-DL] |
| DR | 下载调度和持久化 | DL | 已验收 | `bcc1c104` [V2-DR] |
| DM | 下载选区与封面 | — | 已验收 | `6fddc293` [V2-DM] |
| DF | 下载后写标签的完整等待期 | DM、DR | 已验收 | `f700e7f8` [V2-DF] |
| PL | 播放意图与心动选种 | — | 已验收 | `88564029` [V2-PL] |
| AU | 音频设备与地址缓存 | — | 已验收 | `fff2555c` [V2-AU] |
| CT | 窗口和系统控制 | — | 已验收 | `976ae135` [V2-CT] |
| PQ | 退出保存与临时队列 | PL、CT | 已验收 | `8b982ce7` [V2-PQ] |
| MU | 取址与歌词封面 | PL、AU | 已验收 | `526672cc` [V2-MU] |
| PK | Windows 打包 | — | 已验收 | `239708a1` [V2-PK] |
| TC | 基础控件与弹窗类型 | PK | 已验收 | `eb7389de` [V2-TC] |
| TH | 通用播放控件类型 | PK | 已验收 | `e66dcac2` [V2-TH] |
| TV | 本地列表组件类型 | PK | 已验收 | `c345cf50` [V2-TV] |
| TG | 布局与桌面歌词类型 | PK | 已验收 | `ecfca7af` [V2-TG] |
| TP | 搜索、榜单与标签浮层 | PK | 已验收 | `3d0ea517` [V2-TP] |
| TU | 设置页和主题 | PK | 已验收 | `3b13e691` [V2-TU] |
| TM | 评论与快捷键组件 | CM、CT | 已验收 | `05ecb59d` [V2-TM] |
| TX | 定时、播放和排序参数 | BA、PL、LS | 已验收 | `6ef01982` [V2-TX] |
| TS | Vue 类型检查 | TC、TH、TV、TG、TP、TU、TM、TX | 已验收 | `3bc5b3bf` [V2-TS] |
| QC | 全量测试的并发数 | TS、其余关联测试 | 已验收 | `e382a5eb` [V2-QC] |
| QA | 集成验证 | 全部 | 已验收 | [V2-QA] |

## 范围、复现和验收

### SO 来源歌单与榜单

主要入口为 musicSdk/kg、tx，store/leaderboard、loadCompleteSourceList，online-content。

- R01 分享总数 2、主查询失败、备用缺总数且返回空数组，拒绝写空，保留确实为空的歌单。
- R02 QQ 歌单及榜单两条明细缺 mid 或重复，拒绝伪完整快照，保留原歌。
- R39 主接口 500 或持续 502 无限流时可访问备用，遵守预算、Retry-After 和取消。
- R40 QQ 同榜刷新期次 2 晚于收藏期次 3，页面与普通缓存不能回退。

### CM 评论与红心菜单

主要入口为 SongTable、MusicComment、musicSdk/mg，online-comments、search-staged-display。

- R38 最近播放浅引用歌曲经虚拟列表变成代理，右键仍可红心，搜索重组不能写错对象。
- R41 咪咕第 2 页在途跳第 3 页可恢复缺失游标，切歌要隔离。
- R42 旧咪咕 songmid 等于 copyrightId，真实转换后评论可读，不重复包装 Promise。

### BA 备份格式和写盘

主要入口为 common/utils/backup、nodejs、SettingBackup、PlayTimeoutModal、备份导出调用方，backup。

- R04 定时停止 30 分钟后导出设置、全量可回读，兼容历史数字。
- R05 写前拒绝非法语言、零并发、越界音量、缺少来源必要字段等坏备份，防止旧酷狗缺 hash 去重丢歌和咪咕缺 copyrightId。
- R34 旧虾米 xm 歌曲可从两代格式导入。
- R37 补后缀后遇已有 lxmc、合并 TXT、CSV 要保护已有文件且保留明确确认覆盖。

### LS 歌单操作

主要入口为 views/List/MyList 排序查重弹窗和导入，dbService/modules/list，list-operations。

- R10 排序或查重 B 关闭切 C 后旧结果不得改 C、误删或关闭新弹窗。
- R36 导入 201 首解析中删除目标，提交时拒绝且无孤立记录、通知或错误成功，保留万首顺序及内置列表。

### SN 快照存储

主要入口为 sync/server/modules 下 snapshotIndex、list 和 dislike 的存储及加载，快照回归测试。

- R07 保留上限 2，K 被设备引用时依次创建 A B C，设备改指 C 的索引提交等待期间本地回到 K，保证引用的快照可读，覆盖歌单和不喜欢。
- R08 有共同歌单快照却读取失败或损坏，不能按首次合并复活已删歌曲并确认成功，保留真正首次同步和重试。

### SD、SY 连续编辑与旧版兼容

主要入口为 sync 的 dislike、listEvent 及对应内存测试。

- R06 空基线连续加 X 再清空，首个操作确认时本地已清空，排队和重连后两端必须为空，仍保护其他设备并发更改。
- R09 新客户端移动歌单等待旧服务端返回时对端改名，不能用旧元数据覆盖新名，尽量保留原位置时间一致性，验证新旧方向。

SX 在 `tests/source-list-device-sync.electron.cjs` 仅延迟服务端发回的消息。隔离构建修复前的 `075473f5` 已复现 R06 清空未送达、R09 对端新名被覆盖。接入 SY 后在隔离构建中运行 `node tests/source-list-device-sync.electron.cjs <v0.0.10 的 dist> <v0.0.11 的 dist>`，两个旧版目录可用 git archive 从相应标签解出，在各自独立依赖副本上运行 npm run build。核对双向移动、改名、重连后的规则和歌曲。只将通过验证的场景提交。

### BI 备份导入范围

主要入口为 backup、ListEvent、dbService/modules/list，备份导入及同步回放测试。

- R03 旧 defautlList 或 allData.defaultList 只更新默认列表，事件回放保留对端新增收藏，其他部分导入也不扩大覆盖。
- R35 普通无来源歌单恢复后通过 JSON 到另一端，立即重命名不缺 SQL 参数，含新建和覆盖。

### DL 下载文件及续传

主要入口为 common/utils/download、worker/download、相关类型，download-files。

- R12 运行中退出后原地改写 .part，重启移除或续传不得伤及外来内容，未改写可正常处理。
- R27 60/100 在刷新 URL 后变 120 且尾部相同，不能拼接。
- R28 拒绝带部分 Content-Range 的异常 200，正常忽略 Range 可重下。
- R30 成品提交后 unlink 失败不误报失败，保留安全清理能力。
- R31 416 截断后等待新响应时暂停，界面和持久化应是实际 0 字节。

### DR 下载调度和持久化

主要入口为 store/download、worker/download、dbService/modules/download，download-scheduler、persistence。

- R29 已提交成品但旧暂停未返回就继续，成功不变失败。
- R32 冷启先新增 B 再看下载页仍有 A，混入已有任务不回滚新任务。
- R33 完成写库失败时可诊断、可恢复，重启不出现假暂停及继续同名冲突。

### DM 下载选区与封面

主要入口为 views/Download、common/utils/musicMeta，独立下载界面及元数据测试。

- R11 选中下载中 A 后切已完成右键删 B，只删 B，保护隐藏项及索引变化。
- R13 MP3、FLAC 内嵌封面成功或失败不覆盖或删除已有同名图，异步等待时目标被替换不写新文件。

DF 在两个批次接入后，沿 store/download/action 到 worker/download/common 和 musicMeta 核查从成品提交到取回歌词及封面地址之间的等待期，补 R13 的端到端版本保护回归。

### PL 播放意图与心动选种

主要入口为 core/player、store/heartMode、useDeeplink、NeteaseLikes、player-list-intent、heart-mode。

- R16 心动自动下一首已等待推荐或旧曲在新歌单首页加载时结束，不能抢走点播。
- R17 主动心动选种等待时暂停或点播 90，旧种子不抢播。
- R18 等在线种子时账号失效再扫码，旧推荐不得取消轮询。
- R19 歌单首页 A 后 searchPlay 插播 B，完整 A C D 返回后下一首仍为 C。
- R21 空播时 playLater 搜索未完先暂停不能起播。
- R22 切账号后红心列表不继承随机历史。

### AU 音频设备与地址缓存

主要入口为 usePlayer/useMediaDevice、useMediaSessionInfo、plugins/player、music_url、urlCache 与相关 IPC，media-device、music-url-cache。

- R23 USB 切蓝牙再选 USB 时 devicechange 抢先枚举，最终输出要正确或暂停提示，含音效路径。
- R24 输出重试时系统媒体暂停有效。
- R26 同曲序号 2 写入再清理，两个回复均未消费时序号 1 到达不得回写，防止旧地址再现并保留回收。

### CT 窗口和系统控制

主要入口为 useOpenAPI、main/app、main/index、SettingHotKey 及快捷键存储，app-lifecycle、open-api、setting-hot-key。

- R45 macOS 关窗重开，初始化前关闭开放 API，旧监听和订阅应结束。
- R46 F2 改 F3 成功，30ms 后改 F4 失败，界面、配置、实际均为 F3。
- R47 隐藏启动初始化期间正常激活或第二次启动，合并初始化并显示一次，纯隐藏仍隐藏。

### PQ 退出保存与临时队列

主要入口为 store/list/action、store/player/playProgress、useEventListener、heartResume、main/app、退出测试。

- R14 覆盖已落库但无通知，或暂停后恢复写入失败且已结束，退出不能假成功，重启仍为原曲及原队列。
- R15 丢通知立即暂停退出，恢复在主进程 2 秒预算内完成，不能靠推进 10 秒测试。
- R25 心动提交阻塞切普通 B 或临时队列失败时仍保存最新普通进度，验证跨模式退出。

### MU 取址与歌词封面

主要入口为 core/player/action、core/music、歌词与播放测试。

- R20 关闭自动跳过且新音源无初始化回复时应有限失败，旧源已解析但缓存未写完时切源不能加载旧地址。
- R43 同路径替换后本地歌词优先于在线旧缓存，保留真正的用户编辑。
- R44 A→B→A 旧请求后到不覆盖新歌词、封面或错误状态。

### PK Windows 打包

主要入口为 package、build-config、build-sqlite。

- R49 预构建仅有 x64、arm64 时 Windows 安装和便携聚合命令不再因 ia32 中断，目标与依赖匹配，缺失架构不能打错包。

### TS Vue 类型检查

主要入口为 tsconfig、类型检查入口、build-typecheck、Vue 组件。

- R48 普通未标注 @ts-check 的 JS 单文件组件脚本及 HTML、Pug 模板错误必须在两个渲染项目报告，保留既有 TypeScript 严格检查。涉及其他批次的组件在其接入后处理。

注错夹具初始仅报告 TS、不报告 JS。独立检查器 `node build-config/check-vue-js.cjs` 对两端 JS 组件启用 checkJs，处理脚本和模板，保留原有严格 TS 检查。无注解 JS 参数、以 null 初始化的引用使用 JS 推断。最初 208 条诊断已按下列子批和主仓的 TP、TU、TM、TX 清零。最终用 `node --test tests/build-typecheck.test.cjs` 检查合成错误能否被发现，以及修正后能否通过。

- TC 负责 src/renderer/components/base、components/material、plugins 下的 .vue（排除 SongTable，OnlineList 无需改）。
- TH 负责 src/renderer/components/common/**/*.vue，含 PlayQueue、ListAddModal、心动及音效控件。
- TV 负责 src/renderer/views/List/index.vue，views/List/MusicList 下的 .vue，views/List/MyList/components/MusicSortModal.vue。不要改 NeteaseLikes、ListSortModal、DuplicateMusicModal 或其他文件。
- TG 负责 src/renderer/components/layout 下的 .vue 及 src/renderer-lyric/types 下必要的 Vue 属性声明，排除 MusicComment 目录，其他目录不可改。

### QC、QA 集成验证

使用主仓最终快照。QC 限定并行测试文件数，保留全部用例、样本和性能断言。QA 核对编号、类型、Lint、单测、性能、构建、Electron 和跨版本兼容。各批验证范围有重叠，数量以文末全量结果为准。

## 会话和接入记录

起点的主仓工作区干净。主会话负责 PK、TS 检查器与部分组件、DF、LI、SX、QC、各批接入及最终验收。以下按操作先后保留当时的状态，当前状态以进度表为准。

- PL 会话 `01a2b03f-b26f-7493-a6d1-72d7e59a4932`，工作树 `/Users/laoq/.codex/worktrees/2c74/lx-music-desktop`。
- DL 会话 `01a2b03f-d206-72b0-9682-99fa393b8ff2`，工作树 `/Users/laoq/.codex/worktrees/7cb1/lx-music-desktop`。
- SN 会话 `01a2b03f-d22d-7b40-9f9b-b1d9222d7856`，工作树 `/Users/laoq/.codex/worktrees/e0fe/lx-music-desktop`。
- BA 会话 `01a2b03f-d2e4-7b80-8dc0-704fd508c080`，工作树 `/Users/laoq/.codex/worktrees/e424/lx-music-desktop`。
- SO 会话 `01a2b03f-d375-7dc0-af96-d79283ae2bab`，工作树 `/Users/laoq/.codex/worktrees/cba4/lx-music-desktop`。
- AU 会话 `01a2b03f-d4ed-7882-b4d1-99deffa444f5`，工作树 `/Users/laoq/.codex/worktrees/2915/lx-music-desktop`。
- CT 会话 `01a2b03f-d5b9-71b0-9c71-e8d7670f2c65`，工作树 `/Users/laoq/.codex/worktrees/bd6a/lx-music-desktop`。
- DM 会话 `01a2b03f-d683-7e20-b2af-06d8d892b01d`，工作树 `/Users/laoq/.codex/worktrees/fb46/lx-music-desktop`。
- LS 会话 `01a2b03f-d736-7731-9909-0d8182fd9709`，工作树 `/Users/laoq/.codex/worktrees/c6e9/lx-music-desktop`。
- CM 会话 `01a2b03f-d83a-7c80-b713-004c8648238b`，工作树 `/Users/laoq/.codex/worktrees/f3e0/lx-music-desktop`。

- [V2-PK] R49 新用例执行聚合命令，先在 win32-ia32 缺失处失败。安装、便携和 7z 均按 x64 与 arm64 生成，保留显式 x86 入口的缺库报错。node --test tests/build-sqlite.test.cjs 全部 5 项通过，使用模拟 builder，未生成真实安装包。

- TC 会话 `01a2b043-e373-70b0-ae19-485efa4603ae`，工作树 `/Users/laoq/.codex/worktrees/d77e/lx-music-desktop`。
- TH 会话 `01a2b043-e37d-7842-996d-093087cbef2d`，工作树 `/Users/laoq/.codex/worktrees/afa9/lx-music-desktop`。
- TV 会话 `01a2b043-e48e-7103-9140-6b5c74bc304a`，工作树 `/Users/laoq/.codex/worktrees/e864/lx-music-desktop`。
- TG 会话 `01a2b043-e4f2-7d50-8ea7-5c6b48db90a9`，工作树 `/Users/laoq/.codex/worktrees/295a/lx-music-desktop`。

- [V2-TP] R48 的搜索、歌单、榜单视图诊断已清零。JS 中误写的泛型实际执行为数值比较，新增真实组件测试先复现内部点击被误判为外部，再验证触发按钮与外部点击。vue-view-contracts、online-content、search-staged-display 共 21 项、渲染严格类型及改动 ESLint 通过。

- [V2-TU] R48 设置页第一组在 JS 组件检查器下从 12 个错误转绿，补齐动态文案校验、音源属性和输入框焦点边界，确认两种明暗模式的 232 个主题颜色。渲染端严格类型、改动 ESLint、user-api-lifecycle 与 setting-hot-key 共 14 项通过。

- [V2-CM] R38 代理行原本缺红心，R41 跳页无游标重试失败，R42 旧歌曲 ID 查询抛错。改为绑定当前目标并补齐可见页间至多四个游标，修正旧格式转换。主仓重跑 online-comments 与 search-staged-display 27 项通过。 工作树 3ad9c92d。

- [V2-DL] R12 原地改写误删、R27 异长资源拼接、R28 局部 200 假完成、R30 清理失败误报、R31 截断后旧进度均先复现。主仓下载文件、调度和持久化 46 项通过。异常退出时版本不一致保留原文件并拒绝续写，提交后清理最多再试一次。 工作树 d85df130。

- DR 会话 `01a2b048-b742-7fa3-b992-02f28fba28a1`，工作树 `/Users/laoq/.codex/worktrees/7221/lx-music-desktop`。

- [V2-SN] R07 重开后 K 读空，R08 基线读取失败仍复活已删歌曲，均已在临时文件和内存数据复现。修复后保留首次同步和恢复重试。主仓重跑 sync-snapshots、dislike-reconnect、source-list-sync-db、p2-list-lru-cache 共 49 项通过。 工作树 84bd77f1、565d68e2。

- SY 会话 `01a2b049-1431-7b03-b4c4-811765b08a30`，工作树 `/Users/laoq/.codex/worktrees/193d/lx-music-desktop`。

- [V2-CT] R45 停用后仍有监听，R46 换键失败后实际注册回退，R47 隐藏启动期间正常唤起不显示。修复后主仓 app-lifecycle、open-api-lifecycle、setting-hot-key 共 27 项通过，使用回环和模拟系统接口。 工作树 4005eb50、369d5568、4992dae7。

- [V2-TM] R48 评论及快捷键的 JS 组件诊断已清零，补齐图片模块和楼中楼字段类型、卸载后引用检查和动态翻译键校验。setting-hot-key 和 online-comments 共 20 项、渲染端严格类型和变更 ESLint 通过。

- [V2-LS] R10 复现查重误删及旧排序关闭新弹窗，R36 在解析期间删目标曾留下 201 行孤立记录。按弹窗请求隔离、提交事务内核对目标。主仓 list-operations、source-list-sync-db、backup 共 58 项通过。 工作树 341d22aa、8977a6bb。

- [V2-BA] R04、R05、R34、R37 复现定时值拒绝、坏设置先写歌单、旧歌曲去重或被拒与补后缀误覆盖。兼容旧格式，写入前校验并在路径冲突时明确提示。主仓 backup 和 list-operations 62 项通过。 工作树 e90fabd2、87928482。

- BI 会话 `01a2b04b-6082-72c3-bcb5-a929996243ce`，工作树 `/Users/laoq/.codex/worktrees/585d/lx-music-desktop`。

- [V2-AU] R23 蓝牙覆盖 USB、R24 暂停后重试出声、R26 清缓存后旧地址回写均已先复现。修复后主仓 media-device-sound-effect、music-url-cache、user-api-lifecycle、heart-mode/audio 共 48 项通过，音频为模拟设备。 工作树 4563969c、243d8863。

- [V2-DM] R11 切页误删或行号变化误删、R13 MP3 和 FLAC 同名封面丢失均已复现。菜单跟随任务，封面只在内存暂存，标签更新核验成品版本。主仓 download-view、download-metadata、heart-mode/cover 共 30 项通过。 工作树 711e9903、3dbb26f4。

- [V2-TH] R48 通用播放控件 21 条诊断清零，原新增歌单和音效命名的 3 项焦点失败已修复，主仓 common-playback-controls、search-staged-display、heart-mode/playback 共 130 项通过。 工作树 b9ea59b7。

- [V2-PL] R16–R19、R21、R22 先复现抢播、扫码中断、分页丢失和跨账号历史，新增 15 个回归。主仓 player-list-intent、heart-mode 的 playback 和 list-playback、play-progress-persistence 共 184 项通过。 工作树 db1ca49d。

- PQ 会话 `01a2b04c-7f4f-7463-b617-f0f3104f13a3`，工作树 `/Users/laoq/.codex/worktrees/5fba/lx-music-desktop`。

- MU 会话 `01a2b04c-819e-73e2-b2e6-092d848b0cae`，工作树 `/Users/laoq/.codex/worktrees/9a41/lx-music-desktop`。

- [V2-SO] R01、R02 空或无效快照实测曾覆盖原歌单，R39 普通服务器错误无法切备用，R40 旧刷新把新榜单及缓存回退。保护写入和限流，按请求顺序接收整榜。主仓 online-content、search-request-cache、online-comments、search-staged-display 共 82 项通过。 工作树 095595ad、073c3aa9、05f183b5。

- [V2-TG] R48 清除布局组件和桌面歌词的属性、输入及翻译键诊断。主仓复测 hot-search、search-candidates、lyric-playback、lyric-window-lifecycle、lyric-db、lyric-window-isolation 共 24 项通过。 工作树 cc33b0c0。

- [V2-TX] R48 业务批接入后组件检查还报告五处契约问题，已清零。仅随机排序可缺字段的新测试由失败转为通过，download-view、backup、list-operations、player-list-intent 共 99 项，渲染端严格类型及改动 ESLint 通过。

- [V2-TC] R48 的 60 条控件诊断已清零，补测列表空白、下拉定位和提前卸载弹窗的层级残留。主仓 base-controls、common-playback-controls、search-candidates、setting-hot-key 共 28 项通过。 工作树 4e297137。

- [V2-TV] R48 列表页相关 51 条诊断清零。主仓再复现多值 id 被接受、定位下标类型错误并保留两项回归，vue-view-contracts、list-operations、list-search 共 36 项通过，两个渲染项目的 JS 组件检查无错误。 工作树 2a2254cd。

- [V2-TS] R48 去掉样例专用 @ts-check 后两个 JS 样例漏报，现分别对普通脚本与 setup、Pug 与 HTML 注入错误并还原。npm run typecheck 及 node --test tests/build-typecheck.test.cjs 通过。新检查只对 JS 单文件组件执行，两个直接工具依赖沿用锁中版本，原三项严格检查保留。

- [V2-BI] R03 旧备份覆盖对端收藏、R35 JSON 省略来源参数导致改名失败，红灯复现后仅广播实际写入的歌单并补齐 SQL 参数。主仓 backup、source-list-sync-db、list-operations、sync-snapshots 共 105 项通过。 工作树 5a044d93、573aaed1。

- [V2-LI] R36 集成构建复现 no-misused-promises，补测失败导入未反馈。保留菜单错误传播，在侧栏处理异步拒绝，四语言反馈已同步。列表、备份和路由 76 项，变更 ESLint、JS 组件检查通过。

- [V2-DR] R29 旧暂停结果覆盖完成、R32 首次添加漏历史和重复冲突、R33 写库失败后假暂停已复现并修复。完成状态独立重试，持续失败时提示并以本机存储中的临时文件标识恢复。主仓 5 组下载测试 83 项通过。 工作树 0aa44ef2。

- [V2-DF] R13 先用回环下载复现等待封面地址时替换成品仍写入，及暂停与完成重叠时丢失版本。两个入口均传递文件版本，写入前再次校验。主仓 85 项下载回归、渲染端严格类型和变更 ESLint 通过。

- [V2-MU] R20 复现无响应与切源缓存竞态，取址每次等初始化至多 20 秒。R43 原地替换后使用文件原词并保留独立编辑。R44 往返选曲后保护显示、错误及缓存。主仓取址、歌词、列表及心动相关 8 个测试文件 191 项通过。 工作树 4153a564、0bbc73b5、bfcd2280。

- [V2-SD] R06 修复前两个真实实例连续新增、清空后服务端仍保留新增项。先按设备串行确认每一步，保留另一端并发新增。主仓同步相关 50 项、主进程类型和变更 ESLint 通过，隔离重建主进程后双实例清空和重连均通过。SY 工作树的该项已接入，后续仅接入新提交。 工作树 f682a562。

- [V2-PQ] R14、R15 先复现丢回执或恢复已失败时误报成功，第 1999 毫秒仍有错队列。R25 复现心动、普通和临时队列在写盘时切换导致错存。主仓 6 个文件 206 项、变更 ESLint 通过，保持 2 秒退出期限，重启续播 A 的第 37 秒，切换后保存 B 的第 48 秒。 工作树 5a839084。

- [V2-SY] R09 先复现新名、已解除的来源和移动时间被覆盖，另补校时期间再移动与缺少条件版本的回归。仅对具备条件合并的旧服务端主动校时。v0.0.10 作服务端时在线核对位置和名称，正常重连后核对精确时间。主仓同步、列表等 96 项通过。 工作树 83cf18db。

- [V2-SX] R09 新增单向延迟回归，修复前 v0.0.10 服务端名称回退。独立构建预验证 66 个检查通过。与预验收的测试脚本逐字节一致，最终构建还需包含 SY 后续保护，重新跑两版双向组合。

- [V2-QC] 全量入口两次有 2 项万首搜索 P95 超过 20 毫秒，单跑 8 项通过，四文件并发全量 919 项通过。npm test 固定四文件并发后复跑仍为 919 项通过，无失败、跳过或取消。保持样本、用例和阈值不变。

## 最终验收

- [V2-QA] macOS arm64、Node 26.15.0、Electron 43.8.13。以 `e382a5eb` 为最终验收点。R01–R49 共 49 项，每项在范围表中恰有一个编号。进度表的 30 个修复、配套和回归批次均已独立提交，每次提交同步维护本文件。

| 验证入口 | 结果 |
|---|---|
| `npm run typecheck` 和 `npm run lint` | 均通过。另对 `SettingHotKey.vue` 和桌面歌词 `App.vue` 各注入一处脚本、一处模板错误，4 处全部检出。未把故障样例写入产品。 |
| `npm test` | 919 项通过，失败、跳过、取消均为 0。QC 复验的同分和混合万首查询含建索引 P95 为 3.57 和 2.64 毫秒，原门槛均为 20 毫秒。 |
| `npm run test:perf` | 完成。万首缓存搜索 P95 为 4.75 毫秒。60 个合成 WAV 全部导入，15 个各含 5000 首的歌单保留 12 个缓存。均为本机单次采样。 |
| `npm run build` 和 `npm run test:electron` | 隔离工作树 4 个编译目标成功，播放与心动、搜索、导航、设备同步、歌词窗口、自定义音源取消共 6/6 组通过。 |
| `node tests/source-list-device-sync.electron.cjs <v0.0.10/dist> <v0.0.11/dist>` | 从本地标签分别构建旧版，双实例互换角色，含新版互连共 66 个检查通过。覆盖回执前改名、规则清空、断线重连、离线删除、旧数据升级。 |
| Git 与接续 | `git diff --check 2075518a..HEAD` 通过。19 个独立会话均已结束，尚存的 15 个会话工作树无改动。PL、DL、SN、BA 原工作树路径已不存在，修复与测试均在进度表所列主仓提交中。 |

### 兼容性及未验证范围

- v0.0.10 作服务端时不支持条件合并，在线保留名称和位置，精确时间在正常重连后对齐。其余实测组合在线即可对齐。旧协议本身没有原子条件更新能力。
- 取址初始化单次等待上限为 20 秒。下载完成记录写库失败时会重试并通过本机存储恢复。若数据库和本机存储同时不可写，或退出期间持续写盘失败，未落盘的数据仍可能无法恢复。
- Windows 聚合打包按现有 SQLite 预构建库选择 x64 和 arm64，单独指定 x86 且缺库时明确失败。验证使用模拟打包器。未在 Windows、Linux 真机安装或运行，未测试真实音频设备切换、第三方账户和线上音源。
