<p align="center"><a href="https://github.com/yuhengqin/lx-music-desktop"><img width="200" src="https://github.com/lyswhut/lx-music-desktop/blob/master/doc/images/icon.png" alt="lx-music logo"></a></p>

<h1 align="center">LX Music 桌面版</h1>

<p align="center">
  <a href="https://github.com/yuhengqin/lx-music-desktop/releases"><img src="https://img.shields.io/github/release/yuhengqin/lx-music-desktop" alt="Release version"></a>
  <a href="https://github.com/yuhengqin/lx-music-desktop/actions/workflows/release.yml"><img src="https://github.com/yuhengqin/lx-music-desktop/workflows/Build/badge.svg" alt="Build status"></a>
  <a href="https://github.com/yuhengqin/lx-music-desktop/actions/workflows/beta-pack.yml"><img src="https://github.com/yuhengqin/lx-music-desktop/workflows/Build%20Beta/badge.svg" alt="Build status"></a>
  <a href="https://electronjs.org/releases/stable"><img src="https://img.shields.io/github/package-json/dependency-version/yuhengqin/lx-music-desktop/dev/electron/master" alt="Electron version"></a>
  <!-- <a href="https://github.com/lyswhut/lx-music-desktop/releases"><img src="https://img.shields.io/github/downloads/lyswhut/lx-music-desktop/latest/total" alt="Downloads"></a> -->
  <a href="https://github.com/lyswhut/lx-music-desktop/tree/dev"><img src="https://img.shields.io/github/package-json/v/lyswhut/lx-music-desktop/dev" alt="Dev branch version"></a>
  <!-- <a href="https://github.com/lyswhut/lx-music-desktop/blob/master/LICENSE"><img src="https://img.shields.io/github/license/lyswhut/lx-music-desktop" alt="License"></a> -->
</p>

<!-- [![GitHub release][1]][2]
[![Build status][3]][4]
[![GitHub Releases Download][5]][6]
[![dev branch][7]][8]
[![GitHub license][9]][10] -->

<!-- [1]: https://img.shields.io/github/release/lyswhut/lx-music-desktop
[2]: https://github.com/lyswhut/lx-music-desktop/releases
[3]: https://ci.appveyor.com/api/projects/status/flrsqd5ymp8fnte5?svg=true
[4]: https://ci.appveyor.com/project/lyswhut/lx-music-desktop
[5]: https://img.shields.io/github/downloads/lyswhut/lx-music-desktop/latest/total
[5]: https://img.shields.io/github/downloads/lyswhut/lx-music-desktop/total
[6]: https://github.com/lyswhut/lx-music-desktop/releases
[7]: https://img.shields.io/github/package-json/v/lyswhut/lx-music-desktop/dev
[8]: https://github.com/lyswhut/lx-music-desktop/tree/dev
[9]: https://img.shields.io/github/license/lyswhut/lx-music-desktop
[10]: https://github.com/lyswhut/lx-music-desktop/blob/master/LICENSE -->

<p align="center">一个基于 Electron & Vue 开发的音乐软件</p>

## 说明

所用技术栈：

- Electron 43（个人定制版）
- Vue 3

已支持的平台：

- Linux
- macOS
- Windows 10 及以上

*移动版项目地址：https://github.com/lyswhut/lx-music-mobile*

> [!NOTE]
> 目前新项目 [Any Listen](https://github.com/any-listen/any-listen) 的桌面版、Web 版已实现 LX Music 的大部分功能，并额外支持 WebDAV 歌曲播放、WebDAV 数据同步、独立播放列表等功能。
> 我们以后的开发精力将主要集中在新项目上，之前大家在 LX Music 提的功能我们也会考虑在新项目中添加。
> 对于日常使用 LX Music 的人可以试试迁移到 Any Listen，若遇到任何问题可以发 issue 反馈。
>
> 关于我们开发新项目的原因，可以参考：[LX Music 项目发展调整与新项目计划](https://github.com/lyswhut/lx-music-desktop/issues/1912)。

软件变化请查看[更新日志](https://github.com/yuhengqin/lx-music-desktop/blob/master/CHANGELOG.md)。

软件下载请查看 [GitHub Releases](https://github.com/yuhengqin/lx-music-desktop/releases)。

使用常见问题请参阅[桌面版常见问题](https://lyswhut.github.io/lx-music-doc/desktop/faq)。

本仓库是基于 [LX Music 桌面版](https://github.com/lyswhut/lx-music-desktop) 的个人定制版，使用独立的版本号和更新地址。原版请前往[上游发布页](https://github.com/lyswhut/lx-music-desktop/releases)下载。

为了提高使用门槛，本软件内的默认设置、UI 操作不以新手友好为目标，所以使用前建议先根据你的喜好浏览调整一遍软件设置，阅读一遍[音乐播放列表机制](https://lyswhut.github.io/lx-music-doc/desktop/faq/playlist)及[可用的鼠标、键盘快捷操作](https://lyswhut.github.io/lx-music-doc/desktop/faq/hotkey)。

### 启动与搜索（个人定制版）

首次启动接受许可协议后，默认打开「排行榜」。以后启动会恢复上次保存的页面和参数，包括搜索结果。歌单详情页不单独保存。没有页面记录时打开「排行榜」。

顶部栏左侧提供后退、前进与刷新，其中后退、前进沿用 Vue Router 的原生历史：侧栏切换、从其他页面发起站内搜索或打开歌单详情会进入新页面；在搜索页换词、换来源、切换类型、翻页或刷新只更新当前页面，工具栏后退可直接回到进入该页之前的位置。页面在本次运行内按历史条目恢复关键词、筛选、页码、标签与滚动位置。搜索页与歌单详情不再提供页内返回按钮，没有历史时工具栏后退禁用，歌单详情里的 Backspace 与它遵循同一顺序。

在任意页面使用顶部搜索框，按回车进入独立的搜索结果页。离开结果页后，搜索框显示占位提示，重新聚焦可从「上次搜索」回到本次运行中保留的关键词、来源、类型和页码。开启「离开搜索界面时清空搜索列表」后不保留这个入口。

首次安装默认开启「显示热门搜索」和「显示历史搜索记录」，默认关闭「启动时自动聚焦搜索框」。升级保留原设置，可在「设置 → 搜索设置」中分别开关。点击空搜索框即可查看搜索历史和热门搜索。关闭「显示历史搜索记录」后不再记录新的搜索词。

- 搜索历史默认显示两行，点「展开」查看其余记录。移到标签上点删除按钮，或右击标签即可移除单条。点「清空」并确认后删除全部历史，保留本次运行的「上次搜索」入口。
- 热门搜索最多显示 5 个词。点历史标签或热搜词直接搜索，按上下方向键和回车也能选择。没有可用候选时浮层自动收起。
- 输入时切换到搜索建议。按 Esc 或点击外部收起浮层，重新聚焦可以继续编辑。提交前不改变搜索结果，切换来源、类型或页码会保留草稿。只有提交新词才写入历史，翻页、筛选与刷新不会重复添加。搜索结果页的「歌曲」「歌单」标签可用左右键移动焦点，Enter 或空格确认切换。

搜索默认汇总五个平台的结果。想只查一个平台时，在结果标签右侧的来源选择框中选择平台，当前关键词会保留，结果从第一页显示。在搜索页内换关键词、切换「歌曲」「歌单」或来源会保留其余筛选。重新启动或从其他页面发起新搜索时，默认回到「聚合搜索」。切换筛选或来源时会把页码重置到第 1 页。

搜索结果页的分类标签上方显示已提交的关键词。标题保持单行，过长时在末尾省略，悬停可查看完整内容。

顶部刷新按钮会对当前在线内容重新请求，绕过同一查询的缓存，不改变路由、输入草稿、筛选、滚动位置和播放状态。它适用于排行榜（同时更新榜单目录与当前页，榜单失效时会提示）、搜索结果、在线歌单列表与详情、网易云红心（与页内「刷新红心」共用请求状态）。在「最近播放」中，刷新会重新读取本机记录。普通本地歌单、下载、设置、未同意协议、空白搜索页以及正在加载或刷新时不可用。刷新期间保留可见旧列表并阻止重复请求；部分平台失败时会展示成功来源的新结果并提示结果可能不完整，全部失败时保留同一查询的旧列表和页码并允许重试，原本没有数据的失败会显示加载失败。

在隔离环境中验收搜索、导航与刷新时，先运行 `npm run build`，再运行 `node tests/search-navigation.electron.cjs` 与 `node tests/toolbar-navigation.electron.cjs`。单独验收歌曲列表可运行 `node tests/search-navigation.electron.cjs songs`，设置 `LX_SEARCH_SHOTS` 为已有的截图目录即可保存画面。单元测试见 `tests/navigation-history.test.cjs`、`tests/search-candidates.test.cjs`、`tests/hot-search.test.cjs` 和 `tests/toolbar-refresh.test.cjs`。

聚合搜索只在当前页折叠同曲。歌名、完整歌手名单和版本要匹配。已知的原唱、词曲作者等署名有冲突时分开显示。现场录音还要核对节目期数或演出场次，「第十一期」和「第11期」按同一期处理。

专辑名用来辅助判断。同专辑的同一首歌可以合并显示，组内最长和最短的版本最多相差 10 秒。如果相邻结果时长接近，但整组相差超过 10 秒，或同一平台有多个相近候选，就按原来的 2 秒规则保留能明确匹配的小组。

跨专辑比对时，作为依据的两条记录必须时长一致，合并后整组的时长差也不能超过 2 秒。超出范围时保留原有的同专辑分组。同一实体专辑的不同写法、同一期节目省略赛制名时，还会比对两档音质显示的文件大小。其他按文件大小匹配的情况会核对 320k 和无损文件的原始字节数。

如果两张专辑有同一音质的音频文件哈希一致，聚合搜索可以把两组结果折叠成一行，包括同一平台的不同专辑。不同场次、版本标记冲突的歌曲仍分开显示。可比的无损文件哈希有冲突时，仅有有损文件相同不足以合并。搜索只读取平台返回的文件信息，无需下载音频。

单平台搜索和歌单搜索不折叠。网易云歌曲搜索返回空列表或提示「搜索结果空」时，会自动用云搜索补查当前页一次。

### 歌曲列表

[歌曲搜索结果](doc/search-results.md)、排行榜、在线歌单详情、网易云红心、最近播放和本地歌单共用相同的歌曲行。鼠标移入或用 Tab 聚焦该行时，左侧序号变为播放按钮，右侧显示「加入歌单」、可用的「下载」和「更多」。开启「始终显示列表快捷操作」后，右侧按钮常驻。

- 登录网易云或有可用的离线缓存时，右侧「喜欢」列始终显示，不受快捷操作设置影响。未登录且无缓存时隐藏整列。
- 点击序号处的播放按钮、双击歌曲行或右击选择「播放」，都会按当前页面的规则播放。在线歌单、排行榜、网易云红心可在列表设置中选择播放单曲时是否切换到当前列表。
- 「更多」省略行内已有的单曲操作。列表较窄时，「下载」移入「更多」。右击歌曲可查看完整菜单，右击选中的文字可复制文字。
- 用 Shift 连选，用 Ctrl（macOS 上用 Command）逐首选择。在选区内打开「更多」或右键菜单，批量操作会标明实际处理的曲数。选区外的菜单和行内快捷按钮只操作所在行。普通本地歌单还支持移动、调整位置、换源和移除。

搜索结果支持在歌曲行内选择音源和发行版本。

- 歌名旁标出整组最高可选音质。点「音源」列的「N 源」「音质」或「发行版本」可在原位比较。来源数按平台去重，同平台不同发行用专辑区分。点「仅浏览」仍可切换专辑和红心目标，播放和下载会跳过这类发行。点同一入口或按 Esc 收起。
- 「自动选择」优先使用当前音源支持、最高可选音质更高的平台，同档优先网易云。实际播放先尝试全局偏好的音质。点选某一档可为这首歌指定平台、发行和播放音质，收起后仍保留，切换结果集时清除。手选不会打断播放或更改设置。
- 展开区的播放和下载直接使用对应发行。主行播放、稍后播放、收藏和下载使用该行的当前选择，下载音质在下载时另选。聚合歌曲取源失败时只尝试同组的其他可用平台，每个平台最多一次。未聚合的歌曲沿用普通换源规则。

### 最近播放（个人定制版）

在「我的列表 → 最近播放」查看本机最近听过的 300 首歌和上次播放时间。记录不按天过期，超过上限时移除最早播放的歌曲。记录仅保存在本机，不参与歌单同步，也不累计听歌排行次数。

- 歌曲实际开始播放后才会记入。重播会更新播放时间并置顶，暂停后继续、缓冲恢复和换源重试不会重复记录。重启时仅恢复到暂停状态也不会写入记录。
- 按曲目 ID 去重。下载歌曲与对应的在线原曲共用一条记录，不同平台或不同版本的曲目 ID 分开保留。本地导入的文件按路径区分。
- 按 Ctrl + F（macOS 上用 Command + F）搜索歌名、歌手或专辑，按 Esc 清除搜索。点播或「播放全部」会按当时的筛选结果建立播放队列，后续置顶和移除记录都不会打乱队列。
- 从「更多」或右键菜单移除单首或多首记录。「清空记录」会要求确认，范围包括搜索未命中的记录。移除和清空都不会删除歌单、下载文件或当前播放队列。

### 播放详情（个人定制版）

点击底部播放栏的封面展开歌词和歌曲信息。点击左上角的向下箭头、左下角的收起按钮，或按 Esc，即可回到原来的页面，播放不受影响。打开菜单、评论或播放列表时，Esc 会先收起当前面板。全屏下收起详情后，再按 Esc 可退出全屏。

### 播放列表（个人定制版）

点击底部播放栏「下一首」右侧的列表图标，或播放详情页中播放模式旁的列表图标，可以查看当前歌曲和接下来的播放顺序。每次打开列表都会自动定位到当前歌曲。面板打开时仍可暂停、切歌和切换模式，再点一次列表图标可收起面板。按 Esc 会先关闭已显示的提示或菜单，再按一次可收起播放列表。

底部播放栏的红心和收藏位于歌曲信息右侧，与封面垂直居中。桌面歌词和音量在播放栏右端。首次使用默认显示全宽进度条，已有选择保持不变。在「设置 → 基本设置 → 播放栏进度条样式」中可切换全宽、中等或迷你样式。

- 单击歌名选中，双击或按 Enter 播放。鼠标移到歌曲行时，点左侧的播放按钮可立即播放，右侧可收藏到指定歌单或从播放列表移除。
- 拖动待播歌曲或用 Alt + 上下方向键调整顺序。点行末的「•••」可选「下一首播放」等操作，右击歌曲可查看完整菜单。
- 「稍后播放」会把歌曲插到当前歌曲后面。相同歌曲的多次插播可以分别移动和移除。随机模式会提前排好一轮，打开面板不会重新抽取。
- 「从播放列表移除」只影响本次播放。点击右上角的「清空」并确认，会立即停止播放，移除包括当前歌曲和插播在内的所有条目。两种操作都不会删除歌单、收藏或下载文件。「不喜欢」会单独更新不喜欢规则。
- 播放列表为空时，可以点击「发现音乐」浏览歌单。重新点播后会建立新的播放列表。
- 普通模式重启后沿用上次播放记录，不保存临时排序、单条移除和插播。主动清空后，重启也不会恢复已清空的歌曲。详见[播放列表说明](doc/play-queue.md)。

### 网易云心动模式（个人定制版）

点击主窗口右上角的「登录网易云」，用网易云音乐 App 扫码。登录后，点击头像或昵称可查看心动模式状态或退出登录。显示「心动模式已就绪」后，就能使用本人红心歌单获取推荐。系统无法安全保存登录凭据时，重启后需重新登录。播放仍需可用的 LX 自定义音源。

- 在「我的列表 → 网易云红心」查看和播放账号的「我喜欢的音乐」。登录时自动读取红心状态，打开歌单时重新同步。手机上改过红心后，也可以点击「刷新红心」。
- 断网时仍显示上次同步的红心和已加载的歌曲。连接恢复后自动同步，网络超时会自动重试。同步确认前只能查看红心，点亮或取消操作不会自动重发。已保存登录的账号重启后也能查看缓存，退出登录时会清除。
- 点击歌曲旁的空心爱心即可在网易云点红心，点击实心爱心取消。播放栏、播放详情、播放列表和歌单共用这个状态。带加号的收藏按钮仍只操作 LX 列表。
- 其他平台的歌曲也可以操作网易云红心。同组有多个网易云版本时，优先关联所选专辑的版本。即使播放时切换到另一张专辑，播放栏和搜索行的红心仍对应同一首歌。组外关联要求歌名、完整歌手名单、专辑和版本相符，时长相差不超过 5 秒，并且已知的原唱、词曲作者等署名没有冲突。关联不改变搜索分组、播放来源或本地收藏。
- 找不到唯一对应版本时，各处都显示灰色爱心。悬停、键盘聚焦或点击可查看原因，不会改变喜欢状态。查询或同步失败时，按提示点击重试。导入的本地音频不支持网易云红心，已完成的下载按原曲判断。
- 已同步的红心详情能唯一确认版本且时长一致时，可直接显示对应红心。联网搜索确认的跨平台歌曲对应关系可在本机复用 7 天，切换账号后仍按当前账号显示喜欢状态。
- 歌名中的主题曲说明或节目期数与另一平台的副标题一致时，时长相差不超过 2 秒也能匹配。网易云提示查询过于频繁时，会暂时停止补查，稍后可点击重试。已确认的红心仍可操作。
- 点红心不会打断播放或重排播放列表。要获取新推荐，可在心动列表点「换一批」。网易云决定推荐结果和偏好生效时间。
- 在播放栏或播放详情页的播放模式菜单中选择「心动模式」。当前歌曲会继续播放，暂停时保留进度，下一首接入推荐。其他平台的歌曲会先在网易云匹配同曲，找不到时从「网易云红心」随机选一首作为推荐依据。当前没有歌曲时，会从红心歌单随机选歌并播放。
- 右击网易云歌曲或已下载的网易云歌曲可以指定起始歌曲。在线网易云歌单详情页和「我的列表」右键菜单中的「心动播放」会从该歌单选歌。
- 点击播放模式旁的列表图标查看心动列表。换一批保留当前歌曲和插播，剩余曲数只计算新候选。LX「我的收藏」和「不喜欢」沿用原有设置，不回写网易云。
- 退出心动模式或选回普通模式后，当前歌曲和手动插播继续播放。下次正常切歌时按所选模式恢复原播放列表及位置。直接点播会立即切换。
- 心动模式下退出软件，重启并验证同一网易云账号后，会恢复当前歌曲、心动列表、插播和播放历史。即使从空播开启也能恢复。要从上次的时间点接着听，请在「播放设置」中勾选「记住播放进度」。若还希望启动后立即播放，再勾选「启动软件后自动播放音乐」。
- 主动退出心动模式、点播其他歌单、退出登录或换号会清除心动续播记录。仅在本次运行中有效的登录无法跨重启续播。
- 如果退出登录时提示未能清除本机登录凭据，请在重启前点击右上角的「网易云音乐」，选择「重试清除」。

在项目目录执行 `npm run test:heart` 运行模拟回归。执行 `npm run build && npm run test:heart:electron` 可在临时目录中多次启动 Electron，使用模拟登录与合成音频检查普通播放列表、心动模式和重启恢复。测试需要图形桌面，不使用日常音乐库。详见[隔离验证](doc/play-queue.md#隔离验证)。

### Scheme URL 支持

从 v1.17.0 起支持 Scheme URL，可以使用此功能在浏览器等场景下调用 LX Music，我们开发了一个[油猴脚本](https://github.com/lyswhut/lx-music-script#readme)配套使用。

脚本安装地址：[LX Music 辅助脚本](https://greasyfork.org/zh-CN/scripts/438148)。

若你想自己调用 LX Music，可以参考文档「[Scheme URL 支持](https://lyswhut.github.io/lx-music-doc/desktop/scheme-url)」部分。

### 数据同步服务

从 v2.2.0 起，我们发布了一个独立的[数据同步服务](https://github.com/lyswhut/lx-music-sync-server#readme)。如果你有服务器，可以将其部署到服务器上作为私人多端同步服务使用，详情看该项目说明。

### 开放 API 支持

从 v2.7.0 起支持开放 API 服务。启用该功能后，将会在本地启动一个 HTTP 服务，提供播放器相关的接口供第三方软件调用，详情看文档「[开放 API 服务](https://lyswhut.github.io/lx-music-doc/desktop/open-api)」部分。

### 数据存储目录

默认情况下，软件的数据存储在：

- Linux：`$XDG_CONFIG_HOME/lx-music-desktop` 或 `~/.config/lx-music-desktop`
- macOS：`~/Library/Application Support/lx-music-desktop`
- Windows：`%APPDATA%/lx-music-desktop`

在 Windows 平台上，若程序文件夹中存在 `portable` 文件夹，则自动使用此文件夹作为数据存储文件夹（适用于 v1.17.0 及以上版本）。

## 用户界面

<p><img width="100%" src="./doc/images/app.png" alt="lx-music desktop UI"></p>

## 贡献代码

本项目欢迎 PR，但为了 PR 能顺利合并，需要注意以下几点：

- 对于添加新功能的 PR，建议在提交 PR 前先创建 Issue 进行说明，以确认该功能是否确实需要。
- 对于修复 bug 的 PR，请提供修复前后的说明及重现方式。
- 对于其他类型的 PR，则适当附上说明。

贡献代码步骤：

1. 参照[源码使用方法](https://lyswhut.github.io/lx-music-doc/desktop/use-source-code)设置开发环境；
2. 克隆本仓库代码并切换至 `dev` 分支进行开发；
3. 提交 PR 至 `dev` 分支。

## 源码使用方法

请参阅：<https://lyswhut.github.io/lx-music-doc/desktop/use-source-code>

如果项目根目录存在 `.dev-data/`，`npm run dev` 会使用它作为 Electron 用户数据目录。音源与歌单存储在其中的 `LxDatas/` 目录，开发数据已通过 Git 忽略规则保护。

开发环境会按 Electron 内置 Chromium 的版本从 Chrome 网上应用店下载 Vue DevTools，并在主窗口和桌面歌词窗口加载页面之前装载扩展。下载完成后会缓存到用户数据目录的 `extensions/` 下，安装失败时仍可启动应用并使用原生 DevTools。可执行 `npm run test:devtools` 检查安装和缓存的回归行为。

## 项目协议

本项目基于 [Apache License 2.0](https://github.com/lyswhut/lx-music-desktop/blob/master/LICENSE) 许可证发行，以下协议是对于 Apache License 2.0 的补充，如有冲突，以以下协议为准。

---

*词语约定：本协议中的“本项目”指 LX Music（洛雪音乐助手）桌面版项目；“使用者”指签署本协议的使用者；“官方音乐平台”指对本项目内置的包括酷我、酷狗、咪咕等音乐源的官方平台统称；“版权数据”指包括但不限于图像、音频、名字等在内的他人拥有所属版权的数据。*

### 一、数据来源

1.1 本项目的各官方平台在线数据来源原理是从其公开服务器中拉取数据（与未登录状态在官方平台 APP 获取的数据相同），经过对数据简单地筛选与合并后进行展示，因此本项目不对数据的合法性、准确性负责。

1.2 本项目本身没有获取某个音频数据的能力，本项目使用的在线音频数据来源来自软件设置内“自定义源”设置所选择的“源”返回的在线链接。例如播放某首歌，本项目所做的只是将希望播放的歌曲名、艺术家等信息传递给“源”，若“源”返回了一个链接，则本项目将认为这就是该歌曲的音频数据而进行使用，至于这是不是正确的音频数据本项目无法校验其准确性，所以使用本项目的过程中可能会出现希望播放的音频与实际播放的音频不对应或者无法播放的问题。

1.3 本项目的非官方平台数据（例如“我的列表”内列表）来自使用者本地系统或者使用者连接的同步服务，本项目不对这些数据的合法性、准确性负责。

### 二、版权数据

2.1 使用本项目的过程中可能会产生版权数据。对于这些版权数据，本项目不拥有它们的所有权。为了避免侵权，使用者务必在 **24 小时内** 清除使用本项目的过程中所产生的版权数据。

### 三、音乐平台别名

3.1 本项目内的官方音乐平台别名为本项目内对官方音乐平台的一个称呼，不包含恶意。如果官方音乐平台觉得不妥，可联系本项目更改或移除。

### 四、资源使用

4.1 本项目内使用的部分包括但不限于字体、图片等资源来源于互联网。如果出现侵权可联系本项目移除。

### 五、免责声明

5.1 由于使用本项目产生的包括由于本协议或由于使用或无法使用本项目而引起的任何性质的任何直接、间接、特殊、偶然或结果性损害（包括但不限于因商誉损失、停工、计算机故障或故障引起的损害赔偿，或任何及所有其他商业损害或损失）由使用者负责。

### 六、使用限制

6.1 本项目完全免费，且开源发布于 GitHub 面向全世界人用作对技术的学习交流。本项目不对项目内的技术可能存在违反当地法律法规的行为作保证。

6.2 **禁止在违反当地法律法规的情况下使用本项目。** 对于使用者在明知或不知当地法律法规不允许的情况下使用本项目所造成的任何违法违规行为由使用者承担，本项目不承担由此造成的任何直接、间接、特殊、偶然或结果性责任。

### 七、版权保护

7.1 音乐平台不易，请尊重版权，支持正版。

### 八、非商业性质

8.1 本项目仅用于对技术可行性的探索及研究，不接受任何商业（包括但不限于广告等）合作及捐赠。

### 九、接受协议

9.1 若你使用了本项目，即代表你接受本协议。

---

若对此有疑问请 mail to: lyswhut+qq.com (请将 `+` 替换为 `@`)
