# F03 排行榜、在线歌单与评论

本阶段交付 `LXNetwork` 的服务和会话、独立平台宿主中的纯函数、曲库适配契约与离线验收。调用者注入 `PlatformHTTPTransport` 和 `PlatformJSBridge`。应用整合沿用 F01 的 XPC 桥。离线联调使用独立的 `LXPlatformJS` 目标、`LXNetwork` 服务和 `SQLiteSourceListStore`，数据写入隔离的真实 SQLite 库。

## 平台能力

五平台目录沿用旧版 `getBoards()` 实际返回的内置数据。目录主键为 `平台__榜单编号`，详情同时接受同源主键和单独的 `bangid`。旧目录未给出更新频率，`updateFrequency` 保持缺省。字符串入口在联网前拒绝 `xm` 和 `bd`。

| 来源 | 榜单 | 在线歌单 | 评论 |
| --- | --- | --- | --- |
| 酷我 kw | 43 项，WBD 签名、解码和按页加载 | 最新、最热，普通及专题标签，普通单、节点、专辑与波点分享 | 热评、最新按起始位置，递归读取子评论 |
| 酷狗 kg | 51 项，按页加载 | 推荐、最热、最新、热藏、飙升，卡片、分享和酷狗码，按哈希分批取曲 | 按页签名，恢复被回复者和提及文本 |
| QQ 音乐 tx | 25 项，每次取得期次后读取同一期整榜，按需切页 | 推荐、最热、最新，分类和推荐流，整单及备用详情 | 热评与最新使用不同接口，最新楼层倒序还原 |
| 网易云 wy | 42 项，先取 ID 序列再按需分批查详情 | 最热，按分类名称查询。权限与歌曲按 ID 对齐 | 最新按游标计算方向及偏移，热评按页，保留引用楼层 |
| 咪咕 mg | 10 项，整榜切页 | 推荐和标签模板，详情按页加载并单独读取元数据 | 热评按偏移，最新按上一页末条评论 ID，旧版权编号先查真实歌曲编号 |

`getSongListSorts` 的 `id`、`tid` 使用旧排序编号的字符串形式。分类保留父类名称与平台提供的父类编号，热门标签独立返回。酷狗列表使用接口返回的页宽，咪咕浏览模板没有提供实际总数时沿用旧版 99999 的翻页上界，仅用于浏览。歌单详情与收藏从独立接口确认歌曲数量。

`LeaderboardSession`、`SongListSession`、`CommentSession` 各自管理请求代次。切换目标、重新加载或关闭时取消前一任务，提交结果或报告失败前再检查代次。榜单翻页在途时刷新会重取当前请求的目标页。调用方取消会传给传输和桥接操作。评论单页失败保留已显示页，`retry()` 重试失败页，`refresh()` 重新取第一页。咪咕最新在同一首歌、页签和页宽内从最近有效游标连续补取至多 10 页，失败可复用已成功的中间游标。刷新或更换页宽失败时保留原有效位置。`CommentSession` 按平台、歌曲和页宽记录最新页签的有效游标。网易云和咪咕若仍有下一页却返回前序游标，拒绝当前页并保留原展示页。咪咕补页遇到循环立即停止，重试仍从最近有效游标开始。回退、同页重访和成功刷新可重新取得相同游标。QQ 的并发热评和最新评论共享同一首歌的在途编号查询。QQ 补查歌曲编号、咪咕按旧版权编号查歌曲时都先核对 [F01 单曲身份](F01-five-platforms.md#能力矩阵)。冲突时不发送后续评论请求，不提交该页，重试会重新查号。评论和楼层保留平台返回的图片和属地，旧数据缺省时分别解码为无图片和无属地。显示时间随本机时间变化，黄金对照使用时间原值。

## 外部入口

`ExternalSongListLink.parse(source:input:)` 返回原文 `input`、可交给详情服务的 `id` 和类型。解析本身无网络操作。只允许匹配平台的 HTTP 或 HTTPS 地址，显式拒绝登录信息、非默认端口、跨源地址及无效格式。短链通过注入的传输层解析一次，检查重定向目标后才访问服务。没有开启自动重定向。

- 酷我、QQ 音乐、网易云、咪咕支持数字编号和常见网页、移动分享页。路径、查询和片段路由中声明的歌单编号必须一致。片段查询键按 URL 规则解码一次，短链落地后使用同一校验。QQ 音乐个人歌单需要公开个人主页。网易云私人雷达需要登录令牌，当前匿名入口拒绝夹带令牌的链接，不读取账号或发送 Cookie。
- 酷狗支持普通版 `special/single`、`songlist`、`share`、`chain`、全局集合编号链接和明确标注的酷狗码，例如 `酷狗码：012345`。旧 SDK 将裸数字直接送入命令接口，无法仅凭数字区分分享码与歌单 ID。新输入拒绝裸数字，概念版按域名、路径和应用参数判定。仅更新已存的历史裸数字来源时按酷狗码读取，保留前导零与原始来源键。普通分享页遵循同一跳转限制，`share/zlist.html` 优先走固定 90 首的分页接口。内部卡片使用 `id_42`，与外部纯 ID 分开处理。短链只有在跳转后出现可识别的概念版标记时才能判定版本。
- QQ 与酷狗分享主接口的 500、502、503、504 可触发指定备用查询。带等待提示、限流、取消、后续页失败或缺少必要数据均直接停止。QQ 主接口明确返回非零 `subcode` 时可请求备用详情。成功响应中空缺或损坏的 `cdlist` 直接报错，备用详情必须提供有效的 `total_song_num`。

## 完整性与 D02 联调

全量入口为 `getAllLeaderboardTracks` 和 `getAllSongListDetail`。构造服务时可用 `fullFetchTimeout` 配置全量读取的总时限，默认 10 秒。重定向、分页、补查和备用请求共享截止时间，超时终止本次读取。独立分页接口锁定首页总数及有效页宽，核对每页条数、总数和歌曲键。整榜或整单只读一份原始序列再切页，核对声明的总数、歌曲详情和权限。网易云拒收 ID 序列与内嵌歌曲、权限集合互相矛盾的响应，空单须明确声明 `trackCount` 为零。QQ 的多处总数、酷狗的 HTML 声明、分享分页与转接总数都要一致。无总数的空备用结果、重复歌曲键、漏页、未到末尾的空页和失败页不会写入收藏。返回可浏览页面不代表可以提交整单。

若响应声明了列表编号，单页浏览和整单读取都按请求实际指向的目标逐页核对。编号可为数字或对应的字符串。旧响应可省略编号，显式空值、类型错误或别名冲突均拒收。列表编号只与对应列表核对。酷我专辑曲目另核对发行编号，波点个人收藏另核对所请求的公开用户，不把这两类编号当作歌单号。

- 酷我核对转接后的 `pid`、专辑的 `albumid` 和波点歌单的 `playlistId`。网易歌单与榜单共用 `playlist.id` 校验。QQ 主接口和备用接口同时核对已声明的 `dissid` 和 `disstid`。咪咕分别核对歌曲页和详情的 `playlistId`。
- 五平台榜单分别核对酷我的 `id`、酷狗的 `rankid`、QQ 的 `topId`、网易的 `playlist.id` 和咪咕的 `columnId`。省略编号时仍核对分页、总量与曲目，无法单凭内容证明响应归属。

酷狗整榜和歌单按以下条件判断响应能否写入。

- 平台数据请求拒绝 HTTP 206 和带 `Content-Range` 的部分响应。列表响应中出现的 `error_code`、`errcode`、`err_code` 均须为零，`status` 若出现则须为 `1`。普通页的 `global` 对象和独立的 `global.status` 赋值都受此检查。媒体分段下载和用户脚本的 Range 请求走独立传输层。
- 落地页从唯一目标逐层向外核对包含它的对象，跨数组保留状态、页码、数量和歌单编号，忽略旁支。外层失败或数量矛盾时，内层零首不能触发写入。`kgLandingEnvelope` 对 7 组异常分别执行首次收藏、合并、覆盖和自动更新，再关库重开检查歌曲、快照与更新时间。`kgLandingEnvelopeControls` 覆盖明确空单、无关对象、函数体和失败后停止转接。
- `KGListValidation` 核对各层声明的页码、歌曲总数和目标标识。酷狗码、分享转接、落地页、批量解码和全局接口降级均沿用已知总数与 `global_collection_id`、`listid`、`specialid`。酷狗码允许缺省类型，显式类型须为正整数。`2`、`"2"`、`2.0` 与 `2e0` 都指向歌单。无论转到普通页还是全局接口，先核对已有的 `info.id` 和 `specialid`，后续响应继续沿用该编号。其他类型的 `id` 不参与这项比较。批量解码只取目标歌单的数量，忽略描述解码任务数的外层数量。酷狗码同时提供内嵌列表和转接结果时，两份歌曲哈希序列须一致。
- 外部分享链接保留原始收藏键。片段路由与外层查询及外层路径中的 `specialid`、`chain`、`gcid` 共同约束实际请求。支持斜杠路由与 `#?...` / `#global_...=` 身份片段，路径 `chain` 与查询 `chain` 不一致或两层提供的同一身份/别名冲突时停止更新。
- `zlist` 和全局元信息的候选筛选与字段校验共用 `global_collection_id`、`global_specialid` 两个别名。数值编号统一按 `normalizedNumericID` 归一化比对（`75` 与 `75.0`、`42` 与 `42.0` 等价）。`zlist` 候选与按 `listid` 寻址的候选均把 `id` 视作 `listid` 别名。先按请求编号选中目标，再使用该行补充的全部编号复查所有候选，结果与行序无关。同一目标出现多次、同一字段的别名互相冲突或次级编号命中但主编号不符时均拒收。无关歌单的数量不参与汇总。
- 普通页、分享页、PC 备用页和落地页只提取静态数据，不执行页面脚本。使用有状态词法器区分注释、字符串、正则字面量（如 `/^https?:\/\//` 与 `/[}]/`）和嵌套模板插值 `${...}`。识别带括号的路径、引号下标和静态计算属性，合并核对 `global`、`window.global` 等写法。仅在能识别未引用声明或未使用常量对象的场景跳过局部样例。构造函数、隐式方法调用、可选链（含 `pcHTML` 的 `push?.`）、模板插值、全局根传参、逻辑/三元/数组别名、解构赋值或跨脚本计算属性中的冲突不能被当成空单。支持长度、固定下标、哈希投影、常量下标（含换行 ASI）、方法内只读 `this[k]` 与含负数 JSON 列表读取。遇到条件写入、重复列表、不能确定的目标写入或数量与状态冲突时拒收。静态解析只覆盖受支持的页面结构，无法证明任意脚本执行后的最终状态。明确且一致的零首声明可用于收藏，缺少独立总数的非空结果仅可浏览。

`SourceListMerge.merge(base:local:remote:)` 以旧版歌曲键合并。酷狗使用 `songmid_hash`，其余使用 `平台_songmid`。远端输入 `SourceListRemote` 必须带已确认的总数，数量不符、混源、重复键或缺失必要发行标识均拒绝。QQ 缺少 `file.media_mid` 时可单页浏览，不能写入来源快照。基线保留上次远端顺序、实际应用顺序、手动加入和排除集合、排序意图及重置标识。

- 同键保留本地歌曲元数据。未手动排序时跟随远端顺序，本地独有项按配置置顶或置底。手动重排后保留本地相对顺序，远端新增项按配置加入。手动删除的歌曲在远端删除又恢复时仍被排除，本地主动加入的歌曲不随远端退出而消失。
- 无基线或 `hasRemoteSnapshot == false` 的历史单首次合并保留本地歌曲与顺序。曲库应在本地编辑时调用 `accountEdits`，以记录两次更新之间删除再加入的操作。显式覆盖清除本地意图，协调器为这次重置生成独立的 `resetId`。
- D02 实现 `SourceListStore`。按平台及 [D02 来源编号](../Library/D02-library-crud-and-paging.md#来源歌单) 查找。优先选原文相同的记录，旧数值绑定的 `42.0` 在没有精确同步记录时按 `42` 查重和更新。酷我普通单再匹配 `digest-8__` 别名。榜单来源键为 `board__平台__编号`。创建事务要再次按来源查重，原本地 ID 被已保留歌单占用时分配新 ID。首批写曲前持久化 `isIncomplete`，失败或取消后可原地重试。重复点击不会自动覆盖已收藏单。
- 读取返回 `SourceListRecord`。成员变化、来源变化和删除重建都会更改内容版本。仅改名时更新目录版本，手动同步与取消收藏另行核对名称。写入时在同一事务内比较预期记录、复核取消状态，冲突抛出 `SourceListError.changed`。合并只提供新增曲目，覆盖提供全部曲目，按 `snapshot.appliedIds` 写入顺序。将快照和 `source`、`sourceListId`、毫秒 `updatedAt` 组合为旧端状态，连同曲目、完成标志和更新时间原子提交。`applySourceListSync` 在写事务内读回触发器执行后的目录、快照与有序成员，核对实际曲目和排序，再检查取消并提交。成功后仅发布版本，返回记录可直接用于下一次手动更新。没有发生写入的合并保留原版本。
- 手动更新必须将确认前的记录传给 `update(_:mode:)`，发起请求前和提交事务时均复核记录。`update(listId:mode:)` 用于无需跨越确认窗口的即时更新。更新与取消收藏按本地 ID 和版本互斥，旧请求结束只释放自己所在版本的占用。批量入口接收上层已选中的本地歌单 ID，依次合并，返回含本地 ID 和错误的失败项。单项取消记录后继续，批次任务自身取消才终止。取消收藏传入确认前读取的记录，`keep` 保留歌曲并清除来源和快照，更新设置持久化待 D04 验收。`remove(expectedMusicIds:)` 还须在删除事务中再次核对有序歌曲键。

## 明文 HTTP 请求范围

`18a98c25` 中的榜单、歌单和评论代码显式构造了 17 个 HTTP 请求域名。其中 `search.kuwo.cn`、`gateway.kugou.com`、`interface.music.163.com` 也在 [F01 的 10 个域名](F01-five-platforms.md#ats-风险与未测范围)中。两个范围合计 24 个不同域名。下表列出 F03 额外的 14 个。

| 平台 | 额外域名 | 请求位置 |
|---|---|---|
| 酷我 | `mobileinterfaces.kuwo.cn`、`wapi.kuwo.cn`、`nplserver.kuwo.cn`、`qukudata.kuwo.cn`、`ncomment.kuwo.cn` | [分类和目录](../../../Packages/LXNetwork/Sources/PlatformSongListService.swift)、[歌单详情](../../../Packages/LXNetwork/Sources/SongListDetails.swift)、[评论](../../../Packages/LXNetwork/Sources/PlatformCommentService.swift) |
| 酷狗 | `everydayrec.service.kugou.com`、`mobilecdnbj.kugou.com`、`www2.kugou.kugou.com`、`t.kugou.com`、`m.kugou.com`、`www.kugou.com`、`pubsongscdn.tx.kugou.com`、`m.comment.service.kugou.com` | [榜单](../../../Packages/LXNetwork/Sources/PlatformLeaderboardService.swift)、[歌单与转接](../../../Packages/LXNetwork/Sources/KGSongListDetail.swift)、分类和评论 |
| QQ 音乐 | `c.y.qq.com` | [评论](../../../Packages/LXNetwork/Sources/PlatformCommentService.swift) |

只统计服务内部直接构造的请求。来源详情展示链接、Referer、返回的图片地址和用户提供的链接另计。离线回放未验证这些域名的线上可用性、ATS 行为、HTTPS 替代地址或代理隧道。本轮没有新增 ATS 例外。

## 复验与范围

在仓库根目录执行以下离线验收。Node 脚本读取旧 SDK 和 `src/common/utils/listSync.ts`，通过固定队列执行旧函数，逐项比较 `f03-golden-fixtures.json`。Swift 测试使用同一文件，补充失败、重入、取消、迟到及重试路径。

```sh
node native-macos/Tests/Compatibility/PlatformSDK/verify_f01_fixtures.mjs
node native-macos/Tests/Compatibility/PlatformSDK/verify_f03_fixtures.mjs
cd native-macos
swift test --scratch-path .build --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter 'LXNetworkTests|SourceListSyncIntegrationTests|SourceListRejectionTests|libraryStaleSourceWrite|librarySourceCommitCancellation|libraryPersistedSnapshotRollback'
```

平台脚本沿用每次独占的上下文，WebAssembly 锁定为 undefined，默认桥接输入和输出各限 1 MiB，解压限 4 MiB。服务测试使用固定响应，`LXInterfaceTests` 另用真实 `SQLiteSourceListStore` 和隔离数据库验证事务。`OnlineListIdentityTests` 验证五平台合法空单、错榜、换页、转接与备用接口。`SourceListRejectionTests` 对酷狗失败状态和其余四平台错单等异常独立执行首次收藏、合并、覆盖和自动更新，检查未建单或版本未变，冷重开后核对原曲、本地新增曲、快照和更新时间。离线测试不覆盖账号访问、在线接口、TLS、代理或真实限流。酷我、酷狗、QQ 评论和网易云部分接口仍使用明文 HTTP，可能受 ATS 阻止。

### 落地页、旧单与评论复验

- `666a6ed3` 的 7 组异常覆盖外层失败、嵌套对象或数组中的错误码、页码、总数及编号冲突。每组走四种操作，共 28 次拒收。首次收藏不建单，更新前后的两首来源曲和一首本地曲、快照、更新时间及版本均保持不变，关库重开后核对持久状态。
- `44a2e28a` 的独立 Release 回放使用临时重签的真实 XPC。直接失败、外层失败、外层数量冲突共 12 次均在第一次响应后停止。合法零首的四种操作均完成，合并和自动更新保留本地新增曲，覆盖清空成员。与上述测试有重合，不累计。
- `5e1fccc1` 已核对旧数值单的首次查重、别名查找、更新和重开，详见 [D02 双端对照](../Library/D02-library-crud-and-paging.md#旧端来源编号与五万首逐页对照)。`44a2e28a` 在两种 QQ 页签和咪咕最新页分别验证补查冲突后只发送一次详情请求，重试取回正确评论，详见 [F01 单曲身份](F01-five-platforms.md#单曲身份与真实-xpc-复验)。

### 转接、页面赋值和评论翻页复验

`kgCodeIdentity` 与 `kgShareIdentity` 覆盖 6 组身份冲突，`kgWindowConflict` 覆盖 7 组静态赋值冲突。每组独立运行首次收藏、合并、覆盖和自动更新。52 次均拒收，冷重开保持原状。`kgCodeEmptyMatch`、`kgWindowDetail` 验证明确的零首和合法两首，后者还检查曲目键及顺序。仅 URL 解析失败、HTTP 替身耗尽或请求走错路径不计作响应校验通过。

`9951525c` 对应代码在此前 13 组的基础上补充 34 组输入。每组通过 `PlatformJSEngine`、平台服务、同步协调器和真实文件 SQLite，分别验证首次收藏、合并、自动更新和覆盖。

| 测试 | 异常输入 | 验证重点 |
|---|---:|---|
| `kgAliasConflicts` | 8 | 全局别名、多候选冲突、分享链接与转接 |
| `kgCodeGlobalSpecialIdentity` | 2 | 酷狗码歌单编号与同页或后续响应不一致 |
| `kgStaticConflicts` | 15 | 括号、计算属性、转义、重复列表与不确定写入 |
| `kgAmbiguousScope` | 7 | 跨脚本调用、条件、立即执行、箭头函数换行 |
| `kgShareScopeConflicts` | 2 | 分享页及 PC 备用页重复写入 |

这 34 组共 136 次均拒收。首次收藏未建单，三种更新保留两首来源曲与本地新增曲，版本未变，关库重开后快照和更新时间一致。`kgLocalScopes`、`kgReadOnlyReferences`、`kgShareLocalScopes` 和 `kgStaticTarget` 另验合法页面。独立回放 20 组输入的 80 次冷重开与上述用例有重合，未累计计数。

### 片段链接、候选补充编号和隐式写入复验

`eee53b38`、`486a19b5` 和 `3ffa5917` 新增以下异常输入。每组使用同一套文件库断言验证首次收藏、合并、自动更新和覆盖。首次收藏无新建记录，更新保留两首来源曲、本地新增曲、快照、更新时间和原版本，关库重开后复核持久状态。

| 测试 | 异常输入 | 验证重点 |
|---|---:|---|
| `kgFragmentIdentity` | 4 | 片段内两种全局编号及与外层参数的冲突 |
| `kgDerivedIdentity` | 7 | 同一候选提供多个编号、正反顺序和从列表编号补充全局编号 |
| `kgNumericIdentity` | 8 | 等值数字或字符串类型、非整数、空值及损坏类型 |
| `kgImplicitWrites` | 8 | 构造、序列化、字符串转换、插值、动态调用和跨脚本调用 |
| `kgComputedWrites` | 7 | 跨脚本转义及拼接属性、可选调用和复合写入 |
| `kgIndirectWrites` | 9 | 可选链、下标、列表变更及 PC 备用页 |
| `kgTaggedAndAliasedWrites` | 4 | 标签模板调用与跨脚本全局对象别名写入 |

以上 47 组的 188 次操作均拒收。`28b2fa13` 在分词前区分普通变量赋值与全局对象别名，避免无关脚本中的正则字面量影响合法歌单。`kgPureReads` 的 14 组合法读取均返回 `1_h1, 2_h2`，`kgFragmentRoute` 和 `kgNumericTypeRoute` 同时核对合法路由与明确零首。`kgLargeScriptReference` 在约 420 KB 的无关脚本末尾有无一次调用时分别拒收和接受。

独立回放 `2bc29955` 复审的 43 组混合输入，使用固定传输、实际 JSC、同步协调器与隔离的 WAL 文件库。28 组拒收（27 组校验冲突、1 组显式空编号）、15 组成功，四种操作共 172 次，逐次关库重开核对成员、快照与更新时间，并用分页入口比对歌曲键。样本与上述回归有重合，不叠加计数。

### 路径/片段冲突、词法重构与触发器复验

针对 `67f8f0f6` 独立复审暴露的新反例，`18b8cf16`、`5802b90b` 和 `2797c28b` 新增以下异常回归。每组使用同一套文件库断言验证首次收藏、合并、自动更新和覆盖，全部 38 组共 152 次操作均拒收，关库重开后保持原状。

| 测试 | 异常输入 | 验证重点 |
|---|---:|---|
| `kgRoutePathConflicts` | 8 | 外层路径与片段路径、路径/查询 `chain`、`gcid`、非斜杠身份片段冲突 |
| `kgDerivedNumericAndIDAliasConflicts` | 5 | 候选数值等价（`75`/`75.0`、`42`/`42.0`）及 `zlist` 派生 `listid` 后的 `id` 别名冲突 |
| `kgLexicalAndEscapeWrites` | 25 | 正则吞行、跨块逗号/注释/分步/链式别名、IIFE 与函数传参、逻辑/三元/数组别名、解构、`for-of`、模板内转义/拼接/常量键、`(first.hash)=`、`shareHTML`/`pcHTML` 逃逸 |

`kgPureReads` 扩至 21 组合法读取（新增无关脚本 `this[k]` 方法/函数、`var self=this` 与正则、同块 URL 正则、换行省略分号 `const`、含 `global` 静态词的模板、`first.hash + "!"`），`kgNegativeJSONNumber` 覆盖负数字段 JSON 列表，`kgFragmentRoute` 补齐合法外层路径+片段与 `zlist` 同行 `id/listid` 对照，`kgLargeScriptReference` 同时覆盖 420 KB 无关脚本带 `var self=this;` 的正反对照。

### 静态解析耗时

通过 Swift Debug 构建的 `libLXPlatformJS.a` 在独立进程交替调用 `PlatformJSEngine.evaluate` 的 `specialHTML`，每组各预热 2 次并计时 20 次。比较输出字节长度并核对列表内容。静态页以两首为基础，额外脚本重复 `sum+=1;`，大单每行仅含唯一哈希。下表单位为毫秒，计时包括独立 JS 上下文的创建和回收，未计网络及界面。

| 桥接载荷 | `2bc29955` 中位数 | `28b2fa13` 中位数 | `5802b90b` 中位数 | `5802b90b` P95 |
|---|---:|---:|---:|---:|
| 两首，121 B | 0.926 | 1.026 | 1.923 | 2.577 |
| 无关脚本，140,149 B | 15.052 | 2.404 | 3.256 | 3.636 |
| 无关脚本，420,149 B | 52.382 | 5.089 | 7.278 | 7.496 |
| 含 `var self=this` 无关脚本，420,163 B | — | 179.548（独立 7 次探针） | 14.064 | 16.844 |
| 未调用函数和无关脚本，420,176 B | 52.578 | 5.336 | 7.467 | 7.735 |
| 9,999 首，208,957 B | 34.077 | 19.842 | 22.274 | 22.738 |

此前 `28b2fa13` 因 `this` 预筛导致 420 KB 含 `var self=this` 的无关脚本中位耗时升至 179.548 ms；`5802b90b` 降至 14.064 ms，较 `2bc29955` 无 `self=this` 的 52.382 ms 仍低约 73%。9,999 首中位数为 22.274 ms（低于 `2bc29955` 的 34.077 ms）。以上为本机 Debug 库离线测量（`2bc29955`/`28b2fa13` 前四行引自前轮同口径记录），未覆盖任意网页结构和线上服务耗时。

### 评论游标复验

`cursorCycle` 在咪咕和网易云重放 `A → B → A`，拒绝第三页后重试，再回退、重访和刷新。`mgFillCycle` 从第一页跳至第五页，第四次请求遇到 `A → B → C → A` 即停止，重试仍使用 `C`，六次请求内取得第五页。

### 分层响应与写入复验

`95c8ab12`、`3d2d5578` 增加 [链接与响应测试](../../../Packages/LXNetwork/Tests/OnlineListIdentityTests.swift) 和 [SQLite 写入回归](../../../Packages/LXInterface/Tests/SourceListRejectionTests.swift)。

- 酷我转接和专辑检查业务结果、目标编号及从零开始的 `pn`，专辑曲目的显式发行须与该专辑一致。波点曲目页从 1 开始，个人收藏分别核对歌单及公开用户编号。
- QQ 主接口和备用接口均核对各层歌单编号及完整曲数。网易核对外层歌单号、内层歌单号、声明的曲数和成员 ID。咪咕核对列表页、元数据及外层的编号和总数。酷狗和咪咕的状态别名冲突时，榜单或评论页不得作为有效空页返回。
- 首次收藏、合并、覆盖和自动更新各自开库，操作后重新打开文件核对歌曲、本地新增项、来源快照和更新时间。新增 14 组异常，修复前 56 次异常操作均被接受，修复后均拒绝。明确匹配的空单和同值别名仍按业务语义处理。

独立探针链接 Release 静态库，通过真实沙盒 XPC 回放固定 HTTP 响应。原 13 组和追加的 8 组各执行四种操作，共 84 次。56 次异常请求均拒收，28 次合法对照按预期写入。另用旧端 `updateSourceList` 核对合并顺序，新远端 `kw_17` 位于本地新增 `local_x` 之前。这里的回放与上面的回归有交集，不能相加计算独立样本数。

### 酷狗普通页复合表达式和哈希写入

`2543c095` 要求 `global = {...}` 的对象闭合后紧跟分号或到达输入末尾。附加逻辑与、三元表达式或属性读取时不能只使用左侧的零首数据。[kgCompoundMetadata](../../../Packages/LXInterface/Tests/SourceListRejectionTests.swift) 对这三种输入分别执行首次收藏、合并、覆盖和自动更新。修复前 12 次均被误收。修复后均拒收，冷重开未出现新单或原单数据变化。这组测试与上面的 84 次独立 XPC 回放分开记录。

`2543c095`、`2cf4bdf3` 的 [kgChangedAlias 和 kgPureReads](../../../Packages/LXNetwork/Tests/ExternalSongListTests.swift) 区分多层括号、解构、循环目标、另一段脚本中的改写和纯读取。15 组写入均在后续请求前拒绝，29 组读取均保留两首的原顺序。复核中发现的 6 组误拒包括 `first.hash in seen` 和 `cache[first.hash]=1`。页面脚本始终只作为输入文本处理。

独立探针另以 `18a98c25` 的真实 XPC 平台会话回放 10 组固定响应。3 组复合表达式和 4 组哈希改写共 28 次均只发出一次请求，冷读成员、快照和更新时间未变。1 组合法空单与 2 组只读访问共 12 次符合预期。每组均执行上述四种操作，不与包测试重复计数。

以上验证只覆盖固定响应、会话和隔离的 v7 库。收藏按钮、手动更新确认弹窗、评论界面和真实线上平台均未验收。

### 首次交付时的环境记录

以下保留原环境的执行结果。当前宿主机复验见[重构计划的 F03 记录](../../../../doc/macos-native-rewrite-plan.md)。

- 两条 Node 核验命令均成功。Node 对 `stripTypeScriptTypes` 给出实验性 API 提示。F03 对照覆盖 171 个目录条目、五平台内容和评论以及 10 组合并快照。另用 Node 单独检查了内嵌平台纯函数与同一套预期字段。
- 在运行 SwiftPM 前，使用 Swift 6.4.4 的 `swiftc`、`-swift-version 6 -warnings-as-errors -strict-concurrency=complete` 分别生成 LXDomain、LXNetwork、LXPlatformJS 模块，并对 LXNetworkTests 全部测试源码做类型检查，均通过。源码扫描确认 JavaScriptCore 的导入只出现在独立宿主目录。
- 指定的 `swift test` 命令退出码为 1。模块缓存位于工程的 `.build/clang-module-cache`，SwiftPM 在包清单阶段被嵌套沙盒阻断，报错为 `sandbox-exec: sandbox_apply: Operation not permitted`。未关闭或绕过沙盒。既有 42 项和 F03 的 46 项测试声明（含本轮新增 17 项）均未运行，严格类型检查不能证明运行结果。需在允许 SwiftPM 正常创建沙盒的 macOS 环境复验，既有 TCP 回环项另需本地 `LX_HTTP_FIXTURE_URL`。
