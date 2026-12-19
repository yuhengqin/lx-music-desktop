# LX Music 桌面版心动模式设计与实施方案

> **实现与复审基准**　个人定制版基于 LX Music Desktop v2.12.7（`84b46381`），本文核对到 `8781110b`。账号、推荐和独立队列已接入。五种普通模式的常规恢复已通过，仍有切错歌、停播及输出设备异常等问题，见[已知问题与复验条件](#已知问题与复验条件)。运行时为 Electron 43.8.13，不发布 Win 7 / Electron 22 包。日常操作见[使用说明](../README.md#网易云心动模式个人定制版)。

用户可以在听歌、空播或浏览歌单时一键开启心动模式。网易云根据一首种子歌曲和当前账号的「我喜欢的音乐」生成推荐，LX 按返回顺序播放。当前歌曲可以继续听，用户随时可以退出并回到原列表。

[产品范围](#产品范围) · [交互设计](#交互设计) · [账号与接口](#账号与接口) · [推荐数据处理](#推荐数据处理) · [队列与播放](#队列与播放) · [续播与异常](#续播与异常) · [代码落点](#代码落点) · [实施与验收](#实施与验收) · [已知问题](#已知问题与复验条件) · [实测依据](#实测依据)

## 产品范围

| 决策 | 首版方案 |
| --- | --- |
| 定制目标 | 网易云专用个人版。仅支持网易云音乐（`wy`），不适配其他平台；基于 Electron 43 运行，不发 Win 7 兼容包 |
| 推荐来源 | 网易云心动模式接口。保留熟悉歌曲和新推荐的混排顺序 |
| 种子歌曲 | 当前播放的网易云歌曲（含下载列表中已下载的网易云歌曲解包）、单曲右键指定的网易云歌曲、歌单入口从目标歌单选出的网易云歌曲，或空播时从登录账号红心歌单随机抽取的歌曲 |
| 参考歌单 | 固定使用登录账号本人的网易云红心歌单（`specialType === 5`），自动识别。歌单入口只取目标歌单内的种子歌曲，不把目标歌单 ID 传给 `playlistId` |
| 播放能力 | 复用 LX 的自定义音源、音质选择、换源、歌词、封面、下载与系统媒体控制 |
| 队列 | 独立内存队列，支持历史回退、插播、查看队列、换一批和按需补充 |
| 收藏与不喜欢 | 沿用 LX 本地操作和已有同步设置。心动模式不向网易云回写这些操作 |
| 退出与重启 | 主动退出保留当前歌曲，待下次切歌恢复原列表。重启只读取 LX 原有播放记录 |

**首版边界。** 网易云专用的范围是账号、推荐和种子歌曲。播放地址、歌词和封面继续走 LX 现有自定义音源及自动换源逻辑。心动会话不写入普通播放模式设置，也不新增独立导航页、API 服务、推荐算法或红心双向同步。心动请求不上传本地歌单、播放历史和听歌时长。

**参考歌单。** 在[接口样本](#真实账号样本)中，两个本人自建歌单即使传入歌单内歌曲，也返回业务码 400 和「不支持该歌单类型」。使用本人红心歌单时，歌单外的种子也能获得推荐。因此「心动播放」只从目标歌单选歌，推荐请求始终使用登录账号的红心歌单 ID。

## 交互设计

### 开启与退出

| 入口或操作 | 预期行为 |
| --- | --- |
| 播放栏、播放详情页 → 播放模式 → 心动模式 | 正在播放有效网易云歌曲（含已下载网易云歌曲解包）时以其为种子，准备期间继续原播放，成功后不重播、不跳进度，暂停时保持暂停。当前无播放歌曲时，从已登录账号的红心歌单随机抽取一首有效种子开启，首批就绪后开始播放 |
| 在线网易云歌单详情页 → 心动播放 | 在 `wy` 非空歌单显示。当前歌曲在已加载页时直接选用，否则调用 [getListDetailAll](../src/renderer/store/songList/action.ts) 获取完整歌单，优先沿用其中仍有效的当前歌曲，没有时从有效歌曲中随机选择。失败或等待超过 15 秒时提示并退回已加载页 |
| 我的列表侧边栏 → 右键歌单 → 心动播放 | 试听列表、我的收藏和用户列表都支持。点击后用 `getListMusics(listId)` 读取完整列表，优先沿用当前有效歌曲，否则随机选歌。没有可用种子时给出提示 |
| 歌曲右键 → 以此歌曲开启心动模式 | 仅对有有效网易云 ID 的单首歌曲提供。若与当前歌曲不同，首批准备成功后先播放指定歌曲，再接推荐；准备失败保持原播放。覆盖搜索结果、在线歌单、排行榜、试听列表、我的收藏、用户列表及下载列表中的网易云歌曲 |
| 当前歌曲来源非网易云或无有效 ID | 播放模式菜单保留入口并说明原因。空播时改为触发上述红心歌单随机选种流程 |
| 首次开启且尚未登录 | 就地打开扫码弹窗。登录成功后仅继续仍然有效的启动操作 |
| 重新选种子 | 保留原播放和已有队列，等新批次准备好再切换。沿用首次进入前的原列表位置 |
| 选择「退出心动模式」 | 停止补充并取消未完成请求。当前曲目继续播放，下次正常切歌时回到原列表 |
| 选择五种普通播放模式之一 | 退出心动模式并使用用户选中的模式。即使选中的是进入前的模式，也要执行退出 |
| 直接点播其他列表或歌曲 | 仅显式调用 `playList()` / `playListById()` 的直接点播立即退出心动模式并执行新点播 |
| 换源试听与外部协议点播 | [换源弹窗](../src/renderer/views/List/MusicList/components/MusicToggleModal.vue) 和 [外部链接处理](../src/renderer/core/useApp/useDeeplink/useMusicAction.js) 均通过 `addTempPlayList(..., isTop: true)` 触发，在心动模式期间遵循「手动插播优先于心动队列」规则，不退出当前心动会话 |
| 关闭队列面板、切换页面、暂停 | 保持心动会话。关闭登录弹窗则取消扫码和本次待启动操作 |

播放栏的三种进度条样式和播放详情页共用 [播放模式按钮](../src/renderer/components/common/TogglePlayModeBtn.vue)。在现有五种播放方式下增加带文字的「心动模式」入口。激活后使用带心电波形的爱心图标和主题强调色，与收藏图标区分。按钮的可访问名称同步显示模式和剩余曲数。

在线、本地和下载列表的单曲菜单保存右键时的歌曲对象。启动操作使用该对象或目标歌单的 ID，避免异步登录后按旧行号选错歌曲。[代码落点](#代码落点)列出了各入口。

### 账号与扫码弹窗

「设置 → 播放设置 → 网易云音乐」显示登录状态、昵称、心动模式是否可用和退出入口。从设置单独登录不会自动播放。仅在内存保存的会话、退出时未清除的凭据都有对应提示。

| 阶段 | 文案与操作 |
| --- | --- |
| 创建二维码 | 正在生成二维码 |
| 等待扫码（801） | 请使用网易云音乐 App 扫码 |
| 已扫码（802） | 请在手机上确认登录 |
| 已过期（800） | 二维码已过期，提供「刷新二维码」 |
| 授权成功（803） | 校验登录态和账号，查找红心歌单。区分「已登录」和「心动模式已就绪」 |
| 网络异常或取码失败 | 就地说明原因，提供「重试」和「取消」 |

[账号状态](../src/renderer/store/heartMode/account.ts)在收到上一次结果后等待 1.8 秒再轮询。关闭弹窗或刷新时取消原定时器，过期请求的结果不得重启轮询。账号已登录但未找到红心歌单时提供「重新获取」。

### 心动队列面板

从已激活的模式菜单进入「查看心动队列」。复用 [弹窗](../src/renderer/components/material/Modal.vue) 和 [虚拟列表](../src/renderer/components/base/VirtualizedList.vue)，沿用现有主题、间距和曲目操作。以下为内容示意，曲数随队列变化。

```text
心动模式                                  关闭
根据《七里香》推荐
剩余 128 首                             换一批

正在播放
  晴天              周杰伦              04:29

接下来播放
  01  一路向北      周杰伦              04:55
  02  歌曲名称      歌手名称    推荐      03:48
  03  歌曲名称      歌手名称              04:00

                                 退出心动模式
```

- 双击待播歌曲或聚焦后按 Enter 可以直接播放。越过的歌曲记为已跳过，不虚构播放历史。保留添加到本地列表、下载、不喜欢和查看歌曲详情的入口。
- 只有 `recommended === true` 才显示「推荐」。其他条目不推断为「我喜欢」。`alg` 仅为算法标识，不展示为推荐理由。
- 面板先列出手动插播，再列出回退后可前进的历史和新候选。「剩余」只统计新候选中仍可播放的歌曲，不包含前进历史、当前曲目和插播。
- 区分正在准备、正在补充、没有新推荐和请求失败。需要用户处理的错误在面板内保留恢复入口。
- 支持键盘打开、Tab 切换、Esc 关闭和关闭后焦点恢复。所有图标按钮有明确名称，忙碌状态防止重复操作，不只靠颜色标记状态。

### 弹窗与键盘操作

- [HeartDialog.vue](../src/renderer/components/common/HeartDialog.vue) 复用 [Modal.vue](../src/renderer/components/material/Modal.vue)，为扫码和队列弹窗处理初始焦点、Tab 循环、Esc 关闭和焦点恢复。只处理最上层弹窗，避免在「添加到」等子弹窗中误关队列。
- [Popup.vue](../src/renderer/components/base/Popup.vue) 和 [Menu.vue](../src/renderer/components/base/Menu.vue) 通过 `inert` 让隐藏内容退出焦点顺序。弹层在 `nextTick` 后定位，并通过 `ResizeObserver` 跟踪尺寸变化。[PopupBtn.vue](../src/renderer/components/material/PopupBtn.vue) 区分键盘打开和鼠标移出。
- [播放模式按钮](../src/renderer/components/common/TogglePlayModeBtn.vue) 单独设置菜单宽度、焦点样式和心动激活色，避免[播放详情控制栏](../src/renderer/components/layout/PlayDetail/components/ControlBtns.vue)的后代按钮样式覆盖。

## 账号与接口

### 进程分工

```text
播放模式按钮 / 歌曲菜单 / 歌单入口 / 队列面板
                    │
                    ▼
渲染进程    心动会话管理 ── 转换、过滤、队列、历史、去重、补充
                    │                       │
               限定操作的 IPC                 ▼
                    │                 LX 现有播放器
                    ▼                       │
主进程      网易云账号、推荐与详情补全服务     ▼
                    │                 现有自定义音源
                    ▼
              网易云 HTTPS 接口
```

[主进程](../src/main/modules/netease/index.ts)负责扫码、账号校验、红心识别、取种、推荐及带登录态的详情补全。渲染进程负责歌曲转换、不喜欢过滤和播放调度。普通搜索、排行榜及在线歌单分页仍使用渲染进程的原有 SDK。心动模式不把网易云 Cookie 传给它们或自定义音源。

### 接口协议契约

下表列出使用的协议路径。主进程按[请求封装](../src/main/modules/netease/request.ts)选择 `eapi` 或 `weapi`，使用 `e_r: false`，接收原始响应。协议取自[首版参考资料](#参考实现)，客户端验证范围见[实施与验收](#实施与验收)。

| 用途 | 接口路径 | 加密 | 关键请求与响应约定 |
| --- | --- | --- | --- |
| 获取二维码 Key | `/api/login/qrcode/unikey` | `eapi` | `POST https://interface.music.163.com/eapi/login/qrcode/unikey`，参数 `{ type: 3 }`；拼装 `data.header` 与 `e_r` 响应处理。返回 `unikey` 后，本地将二维码内容固定拼装为 `https://music.163.com/login?codekey=${unikey}`，使用 [qrcode](https://github.com/soldair/node-qrcode/blob/master/package.json)（MIT）渲染 |
| 查询扫码状态 | `/api/login/qrcode/client/login` | `eapi` | 参数 `{ key, type: 3 }`；状态码 `800`（过期）、`801`（等待扫码）、`802`（待确认）、`803`（授权成功）。`803` 时从 HTTP 响应头 **`Set-Cookie`** 提取并保存 `MUSIC_U`、`__csrf` 等登录 Cookie（不在 JSON body 中） |
| 查询账号 | `/api/nuser/account/get` | `weapi` | `POST https://music.163.com/weapi/nuser/account/get`，带 `Referer: https://music.163.com`、`csrf_token`、`Cookie` |
| 分页获取用户歌单 | `/api/user/playlist` | `weapi` | 参数 `{ uid, limit, offset, includeVideo: true }`，按分页查找 `specialType === 5` 且 `creator.userId === currentUserId` 的红心歌单 |
| 红心歌单随机取种 | `/api/v6/playlist/detail` | `eapi` | 请求 `{ id, n: 100000, s: 8 }`，使用本人红心歌单的 `trackIds`，分批抽取不重复的候选并补全详情 |
| 心动推荐 | `/api/playmode/intelligence/list` | `eapi` | `POST https://interface.music.163.com/eapi/playmode/intelligence/list` |
| 缺失歌曲详情补全 | `/api/v3/song/detail` | `weapi` | 主进程带当前账号 `Cookie` 批量请求（单批不超过 1000 首），参数 `{ c: '[{"id":...},...]' }`，同时支持补全云盘歌曲（`item.pc`）和账号可见曲目 |

### 主进程网络层与代理规范

主进程使用 [LX 请求封装](../src/common/utils/request.ts)，继承 [setProxyByHost](../src/main/app.ts) 设置的代理。[网易云调用层](../src/main/modules/netease/request.ts)显式传入 `needRaw: true`、`retryNum: 0` 和 `maxRedirect: 0`。前者保留响应字节，后两项使请求使用禁用自动重试和重定向的 dispatcher。每个请求合并取消信号与 15 秒超时，先校验 HTTP 状态，再解析 JSON 或解密响应并检查业务码。

### 账号与凭据

1. 主进程每页查 100 个歌单，只接受 `specialType === 5` 且创建者 UID 为当前用户的有效歌单。红心歌单 ID 只在当前账号下缓存。歌单归属或类型不匹配、接口明确报告歌单失效时，核对原账号、重新识别并重试一次。普通业务码 400 不自动重试。
2. 种子使用解包后的网易云歌曲 ID（`source === 'wy'` 对应的 `meta.songId`）。LX 内部的 `wy_…` 歌曲 ID、`love` 列表 ID、导入链接和普通自建歌单 ID 均不直接传给 `playlistId` 或 `songId`。
3. [专用 IPC](../src/main/modules/winMain/rendererEvent/netease.ts)校验主窗口、主框架和页面来源。[命令类型](../src/common/types/heartMode.d.ts)限定 `status`、`refresh`、`create`、`poll`、`cancel`、`logout`、`seed`、`recommend`。服务校验 ID、游标及重试标志，不接受调用方指定 URL，不返回原始凭据或响应头。
4. [session.ts](../src/main/modules/netease/session.ts) 用 Electron 异步 `safeStorage` 加密用户数据目录下的 `netease.session`，与设置、备份和列表数据分开。读取 `decryptStringAsync()` 的 `result`，遇到 `shouldReEncrypt` 则重新加密。加密不可用或 Linux 后端为 `basic_text`、`unknown` 时，新登录只在内存保留。无法解密已有凭据时提示存储错误。
5. 登录凭据、二维码内容和原始账号响应不进入路由、日志、同步数据或自定义音源。新账号模块不复用原有歌单链接中的凭据拼接方式，也不将凭据交给现有的 [HTTP 批量请求入口](../src/renderer/utils/musicSdk/wy/utils/index.js)。
6. 登录自然过期时停止补充，保留当前队列。空播首次推荐遇到登录过期时，重新扫码后从新账号重新取种。主动退出登录会取消请求、结束会话并尝试删除密文。删除失败时以 `clearPending` 标记未清除状态，本进程拒绝恢复旧凭据，同时尝试写入 `netease.session.logout` 标记。如果连标记也无法写入，跨重启保护无法保证，须在重启前到播放设置点击「重试清除」。

安全实现参考 [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) 和 [Electron IPC 调用来源校验](https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages)。[当前主窗口](../src/main/modules/winMain/main.ts) 已启用 Node 集成，固定 IPC 可以缩小新增接口范围，不能据此假定渲染进程已经完全隔离。

### 推荐请求与响应

首次请求和常规补充使用以下参数。`count` 沿用已验证的值，按 `data` 的实际长度处理整批歌曲。`startMusicId` 不承担分页游标职责。

```js
{
  songId: seedSongId,
  playlistId: likedPlaylistId,
  startMusicId: seedSongId,
  type: 'fromPlayOne',
  count: 20,
}
```

```ts
interface HeartModeRawItem {
  id: number | string
  alg?: string
  recommended?: boolean
  songInfo?: NeteaseSongInfo
}

interface HeartModeResponse {
  code: number
  message?: string
  data?: HeartModeRawItem[]
}
```

上面的类型描述接口原始响应。仅当业务码为 200 且 `data` 为数组时才处理推荐。HTTP 200 也可能携带业务码 400。传给渲染进程的 [RawTrack](../src/common/types/heartMode.d.ts) 已有字符串 ID 和补全后的 `songInfo`。

## 推荐数据处理

1. [种子解包和校验](../src/renderer/utils/musicSdk/wy/heartMode.ts)通过 `unwrapMusicInfo` 从下载项读取 `metadata.musicInfo`，普通曲目直接使用原对象。`seedId` 只接受 `wy` 的 `meta.songId`，并调用 [heartId](../src/common/utils/heartId.ts) 统一为正安全整数的十进制字符串。
2. 空播时主进程对红心歌单的有效 ID 去重并无放回抽样，首批最多 50 首。渲染进程未选到可用歌曲时，通过一次性 `cursor` 继续，每批最多 1000 首。新操作使旧游标失效。不喜欢规则留在本机。
3. 按推荐响应外层 `id` 的首次出现顺序去重。保留 `recommended === false` 的条目，保留原有混排，不按标记分组。种子和本会话已见的 ID 在渲染进程过滤。
4. **主进程带 Cookie 批量补全。** 缺 `songInfo`、缺 `privilege` 或内外 ID 不一致的条目，由主进程按外层 ID 调用 `/api/v3/song/detail`（带当前账号 Cookie）批量补齐，通过 ID 映射写回原位置，不能依赖详情接口的返回顺序或数组下标。
5. [musicDetail.js](../src/renderer/utils/musicSdk/wy/musicDetail.js) 的 `filterList` 按 ID 匹配权限，缺项时跳过。校验歌手、歌名后用 [toNewMusicInfo](../src/common/utils/tools.ts) 转换，再通过 `markRaw` 避免添加弹窗把歌曲转成无法跨 IPC 克隆的代理对象。推荐标记留在队列条目上。
6. 云盘歌曲读取 `item.pc`，异常歌手或歌名只影响对应条目。`privilege.maxbr === 0` 不单独作为拒绝条件，保留可用元数据，由 LX 取源和换源。
7. 使用 [`hasDislike()`](../src/renderer/core/dislikeList.ts) 过滤不喜欢的歌曲和歌手。跳过确定无效的条目，临时补全失败的 ID 可在后续批次重试。部分失败时保留其他有效结果，全部失败时说明具体原因。
8. 推荐成功只表示获得了候选歌曲。实际播放地址仍由 [LX 现有取源链路](../src/renderer/core/music/online.ts) 在播放或预加载时获取，不为整批歌曲预取音频地址。

## 队列与播放

### 独立会话

[LX 的稍后播放队列](../src/renderer/store/player/action.ts) 会在切歌时消费条目，无法回退到已消费的插播歌曲。[临时列表](../src/renderer/store/list/action.ts) 会覆盖在线歌单共用的 `LIST_IDS.TEMP`，通过 [列表事件](../src/main/event/ListEvent.ts) 写入数据库。直接调用 [`playList()`](../src/renderer/core/player/action.ts) 还会清空稍后播放并沿用当前循环方式。

心动模式因此单独维护内存队列。`player.togglePlayMethod` 继续只保存五种普通播放方式。心动模式激活期间按推荐顺序播放，退出后复用原有普通模式逻辑。

实际状态以 [store/heartMode/state.ts](../src/renderer/store/heartMode/state.ts)、[heartQueue.ts](../src/renderer/core/player/heartQueue.ts) 和 [heartMode.ts](../src/renderer/core/player/heartMode.ts) 为准。准备、播放和退出收尾可以分别表示，重新选种时可保留旧会话。

| 设计阶段 | 代码中的判断 | 行为 |
| --- | --- | --- |
| 空闲 | `session.value` 和 `exiting.value` 为空，未在准备 | 普通播放逻辑生效 |
| 准备 | `preparing.value` | 保存启动意图 `intent` 和当前歌曲引用。首批可用且意图仍有效后才提交 |
| 活跃 | `session.value.status === 'active'` | 独立选曲。`loading` 表示正在补充，`replacing` 区分手动换批 |
| 补充暂停 | `status === 'exhausted'` | 继续播放已缓存内容。换批有新增时回到活跃，全部耗尽时转入恢复 |
| 退出收尾 | `exiting.value` 保存 `original` | 主动退出时保留原列表 ID、原歌曲 ID、位置和当时模式。实际恢复采用用户当前选择的普通模式 |

会话通过 `owner` 对应账号 `revision`，并用 `request` 识别补充请求。`queue` 保存新候选，`seen` 记录种子和已经入过队的 ID。成功入队后即使跳过、换批或取源失败，也不会在同一会话中再次自动推荐。`history` 和 `historyIndex` 只记录成功播放路径及游标。

- 当前歌曲已触发有效 `playerPlaying` 时，直接记为 `history[0]`，保留播放位置和暂停状态。
- 新种子或仍在加载的当前种子先记为 `pending`。播放成功才提交，不把失败或跳过的歌曲加入历史。
- 首次启动失败或取消，原播放保持不变。重新选种成功才替换队列并沿用首次进入前的 `original`。直接点播或注销会清空会话和退出收尾信息。曲尾已经结束时的例外见[已知问题与复验条件](#已知问题与复验条件)。

### 播放来源与原列表保护

[播放状态](../src/renderer/store/player/state.ts)用 `playMusicInfo.playSource` 区分普通列表 `list`、手动插播 `temp` 和心动歌曲 `heart`。[播放器类型](../src/renderer/types/player.d.ts)保留 `isTempPlay`。

```ts
export const isVirtualPlay = (info: Pick<LX.Player.PlayMusicInfo, 'isTempPlay' | 'playSource'>) =>
  info.isTempPlay || info.playSource === 'heart'
```

| 位置 | 已接入的保护 |
| --- | --- |
| [列表监听](../src/renderer/core/useApp/usePlayer/useWatchList.ts) | 虚拟播放不触发“当前歌曲被删”的误判。手动插播期间仍校正原列表位置 |
| [进度保存](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts) | 切歌、进度和时长变更只为有列表 ID 的普通歌曲保存 `playInfo` |
| [播放状态](../src/renderer/core/useApp/usePlayer/usePlayer.ts) | 切入随机模式时不将心动或插播歌曲写入 `playedList`。账号身份版本变化时退出旧心动会话 |
| [选曲](../src/renderer/core/player/action.ts) | 空播也可启用心动队列。退出按原列表和原歌曲 ID 定位，当前是插播歌曲时也使用原上下文 |
| [预加载](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts) | 监听普通模式、会话、退出收尾、队列引用和插播首项。用请求编号丢弃迟到结果。切回原模式即使设置值没有变化，也会清掉心动预览 |

### 选曲优先级与历史指针规则

空播时 `playInfo.playerListId` 可以为 `null`。[下一首、上一首与预览](../src/renderer/core/player/action.ts)先检查插播和心动状态，再检查普通列表。

1. **手动插播 `tempPlayList`**（仅 `getNextPlayMusicInfo()` 与 `playNext()`）。
2. **心动模式活跃会话。** `active` 和 `exhausted` 都能继续播放。上一首沿心动历史回退，下一首和预加载优先走回退后可前进的历史，再选仍可播放的新候选。
3. **退出收尾。** 判断 `exiting.value`，不要求当前来源为 `heart`。例如在 R3 之后插播 X 并退出，X 播完才恢复原列表。
   - 预览在历史副本上过滤失效项和计算随机下一轮。只允许缓存随机候选，不能清理实际历史、改变位置、结束会话或停播。
   - `playNext()` / `playPrev()` 在实际切歌时才提交恢复结果。没有原列表或原列表已删除时停止。
4. **普通播放列表 `playInfo.playerListId` 非空检查**。
5. **普通播放逻辑。** 手动前后切歌时，除随机模式外均按列表循环选择。自然结束按[退出与恢复](#退出与恢复)中的模式处理。

示例中，原列表为 `A → B → C → D`，用户在 B 开启心动模式。B 已在播放中，直接写入 `history[0]` 且不重播，接着播放 R1、R2、R3。在 R1 期间插播 X，顺序变为 `B → R1 → X → R2 → R3`。X 沿用 LX 的临时插播规则，不写入心动历史。在 R2 按上一首回到 R1，在 R1 再按上一首回到种子 B（`history[0]`），到达起点后不再跳回原歌单；在 R1 按下一首回到 R2。

### 播放事件与历史提交

- **按资源校验播放编号。** 方案中的 `playAttemptId` 对应 `attempts.current`。新播放尝试递增编号，并将当次值传给资源和回调。停止后资源失效。事件校验不能阻止异步设置输出设备后加载旧地址，见[已知问题与复验条件](#已知问题与复验条件)。
  - [播放器插件](../src/renderer/plugins/player/index.ts)为每次加载创建独立音频元素。[事件桥接](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)在分发成功、失败、结束及关联状态事件前校验资源和播放编号。
  - 取源、延迟切歌、加载超时与缓冲超时都捕获播放编号，回调时检查是否仍为当前尝试。`playerEnded` 按编号防重，下一次有效 `playing` 允许同一资源重播后再次结束。
  - `pending.attempt` 匹配且本次尚未提交时写入历史，`lastCommitted` 防止暂停恢复、缓冲恢复重复追加。历史前进或回退只移动游标，不发起新推荐。
  - 新歌失败不写入历史。此时按上一首，从上次成功播放的位置向前找。新种子尚未成功时，历史可为空。
  - `lastFailed` 按播放编号对最终失败去重，见[自动补充与错误熔断](#自动补充与错误熔断)。
- `peekNext()` 只预览，`consumeNext()` 才消费。心动前进和回退都重新检查不喜欢规则。手动插播不写入心动历史。
- 当前输出由 `playMusicInfo` 描述。原列表从 `playInfo.playerListId`、`playerPlayIndex` 及会话的 `original` 恢复。心动曲目不写入普通随机历史或持久化的播放位置。
- 暂停、媒体控制、全局快捷键、托盘、开放 API、定时停止和自动换源沿用原播放器。验证范围见[验收记录](#验收记录)。

### 退出与恢复

主动退出后，当前歌曲和待插播曲目继续播放。插播队列为空时，下次切歌按 `exiting.value` 恢复原列表。直接点播会立即按新目标播放，明确切换普通模式则以新选择为准。

| 原播放方式 | 退出后当前曲目自然结束时 |
| --- | --- |
| 列表循环 | 从原歌曲的下一首继续，原歌曲为末首时回到列表开头 |
| 随机播放 | 恢复原随机播放历史（以 `original.musicId` 定位），再由原随机逻辑选曲 |
| 顺序播放 | 从原歌曲的下一首继续，原歌曲为末首时停止 |
| 单曲循环 | 回到原歌曲并循环 |
| 禁用歌曲切换（`none`） | 停止 |

优先按原列表 ID 和歌曲 ID 重新定位。原歌曲已删除时以仍有效的原位置为后备，原位置无效、列表已删除或空播启动时停止。普通播放在顺序模式到达末尾或禁用歌曲切换时保留当前歌曲。心动退出后没有恢复候选时则清空当前播放。重启沿用[普通恢复逻辑](../src/renderer/core/useApp/useDataInit.ts)，不重建心动会话。

## 续播与异常

### 自动补充与错误熔断

下表记录当前代码的固定值。参数名用于说明规则，未增加对应设置项。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `count` | 20 | 沿用已验证的请求参数，接收完整结果 |
| 补充阈值 | 10 | 新候选队列中仍可播放的歌曲少于 10 首，不计插播和可前进的历史 |
| 每轮推荐请求上限 | 2 | 包含原种子首次请求及可能的重试，不包含详情补全 |
| 请求超时 | 15 秒 | 主进程单个心动请求的时限。在线完整歌单另有 15 秒等待上限 |
| 连续失败上限 | 3 | 心动会话开启自动跳过时，连续三次最终失败后暂停自动跳过 |

1. 实际消费新候选后检查有效剩余量。若过滤后已经没有候选，切歌时先等待或发起一轮补充。直接消费这轮结果后不立即再补，预加载和进度更新不触发补充。
2. 每轮首次请求沿用原始 `songId` 和 `startMusicId`。按会话去重后有新内容就追加至末尾。补充后仍不足 10 首时不立即递归请求。
3. 首轮结果为空、全被过滤或全部重复时，按历史游标向前找最近已成功播放、仍可用且不同于原种子的歌曲，同时替换两个歌曲参数再试一次。找不到则结束本轮。重新识别红心歌单并重试推荐也占一次额度。实测没有证明滚动种子一定更有效。
4. 再无新内容时进入 `exhausted`。网络异常、登录失效或业务拒绝时停止本轮自动请求，保留已缓存内容，提示对应的恢复操作。已有内容播放完且无有效补充时退出并恢复原列表。
5. 相同补充请求合并。手动换批可取代在途自动补充。曲尾等待时监听 `loading` 变化，按当前会话、请求、播放编号和定时停止状态复核。此时主动退出心动可恢复原列表，重新选种失败及退出账号的行为见[已知问题](#已知问题与复验条件)。

**错误跳过。** 三类错误入口调用 `playNext(true, { errorAttempt })`，与自然结束区分。

1. [取源](../src/renderer/core/player/action.ts)失败后延迟 5 秒跳过。获取 URL 另有 100 秒超时。此路径可只触发 `error`，不依赖音频元素的 `playerError`。
2. [音频加载](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts)超时 25 秒时先尝试刷新 URL。音频错误也可触发刷新，重试用尽后再判断是否自动跳过。
3. [缓冲检查](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)检测进度停滞，跳转后仍无法恢复时进入错误跳过。

同一个播放编号重复报告错误只算一次。有效 `playerPlaying` 清零连续失败计数。心动会话内连续三次最终失败后停止自动跳过并提示检查音源，仍允许手动重试或切歌。普通播放没有增加这个三次上限。

**手动换一批。** 当前歌曲、播放历史、去重记录和稍后播放队列均保留。新一批完成解析且存在有效新候选后，才替换未播放的心动队列。若失败或没有新增，保留原待播内容并允许重试。

### 异常与用户反馈

| 场景 | 设计要求与常规处理 |
| --- | --- |
| 未登录或授权已过期 | 首次开启时引导扫码。播放中失效时保留已准备内容，暂停补充并提示重新登录 |
| 红心歌单缺失、失效或类型不支持 | 核对当前账号并重新获取，仍失败时说明原因。不会自动改用任意自建歌单 |
| 空播或歌单入口找不到有效网易云种子 | 提示目标歌单无可用网易云歌曲，或红心歌单为空/获取失败 |
| 业务错误、返回结构异常 | 明确报告请求或解析失败，不能显示为「暂无推荐」 |
| 结果为空、全部被过滤或无新增 | 分别提示更换种子、检查不喜欢规则或稍后换一批 |
| 部分详情无法补全 | 仅跳过无法使用的条目，其他歌曲保持顺序。若整批补全失败则保留原队列 |
| 请求超时或断网 | 不打断当前播放。允许手动重试，旧请求不能覆盖新结果 |
| 获取推荐成功但没有可用音源 | 提示检查 LX 自定义音源，避免引导反复登录 |
| 单首播放失败 | 遵循现有刷新、换源和自动跳过设置。自动跳过关闭时不强制切歌 |
| 连续播放失败 | 3 处自动跳过入口统一计数，达到 3 次后停止自动跳过并提示检查音源。成功播放后重置计数 |
| 登录或准备期间用户点播其他歌曲 | 取消旧启动意图，新播放操作优先 |
| 定时停止、退出应用 | 不再启动自动播放，清理对应的异步任务 |

## 代码落点

以下链接指向实际实现。历史版本的接口样本单列在[实测依据](#实测依据)。

### 心动模块

| 路径 | 职责 |
| --- | --- |
| [heartMode.d.ts](../src/common/types/heartMode.d.ts)、[heartId.ts](../src/common/utils/heartId.ts) | IPC 命令、账号状态、推荐条目、业务错误和 ID 校验 |
| [wyCrypto.js](../src/common/utils/wyCrypto.js) | 提取已有网易云请求辅助逻辑，供主进程与原 SDK 共用 |
| [netease/index.ts](../src/main/modules/netease/index.ts) | 调度命令、取消旧请求、管理登录与注销、账号版本、红心缓存及取种游标 |
| [auth.ts](../src/main/modules/netease/auth.ts)、[session.ts](../src/main/modules/netease/session.ts) | 生成二维码、校验账号、分页查找红心歌单，提取并加密保存允许的 Cookie |
| [request.ts](../src/main/modules/netease/request.ts) | 复用 `@common/utils/request.ts`（含代理），封装 `eapi`/`weapi`、手动解析、`{ retryNum: 0, maxRedirect: 0 }`、超时和取消 |
| [netease/heartMode.ts](../src/main/modules/netease/heartMode.ts) | 红心歌单详情校验、空播随机取种、心动推荐和详情批量补全 |
| [rendererEvent/netease.ts](../src/main/modules/winMain/rendererEvent/netease.ts) | 注册 IPC，校验主窗口主框架及页面来源，窗口关闭时取消请求 |
| [wy/heartMode.ts](../src/renderer/utils/musicSdk/wy/heartMode.ts) | 解包下载项，转换歌曲、去重、过滤不喜欢并保留推荐标记 |
| [state.ts](../src/renderer/store/heartMode/state.ts)、[account.ts](../src/renderer/store/heartMode/account.ts) | 会话引用、退出上下文、准备和弹窗状态、账号操作与扫码轮询 |
| [heartQueue.ts](../src/renderer/core/player/heartQueue.ts) | 纯队列逻辑，含历史、待提交歌曲、失败计数、预览、消费、补充和换批 |
| [player/heartMode.ts](../src/renderer/core/player/heartMode.ts) | 选择种子、协调登录与启动、检查可播性、补充推荐和退出 |
| [HeartDialog.vue](../src/renderer/components/common/HeartDialog.vue)、[NeteaseLoginModal.vue](../src/renderer/components/common/NeteaseLoginModal.vue)、[HeartModeQueueModal.vue](../src/renderer/components/common/HeartModeQueueModal.vue) | 弹窗焦点和键盘处理、扫码、待播列表、单曲操作及换批 |
| [NeteaseAccount.vue](../src/renderer/views/Setting/components/NeteaseAccount.vue) | 展示账号、可用状态和登录管理入口 |

### 现有接入点

| 接入点 | 当前职责 |
| --- | --- |
| [请求辅助逻辑](../src/renderer/utils/musicSdk/wy/utils/crypto.js)、[歌曲详情](../src/renderer/utils/musicSdk/wy/musicDetail.js)、[网易云 SDK](../src/renderer/utils/musicSdk/wy/index.js) | 共享加密辅助函数，保留原 SDK 调用方式。权限缺项时按 ID 查找或跳过 |
| [主进程请求封装](../src/common/utils/request.ts) | 复用全局代理配置；网易云调用层显式传 `{ retryNum: 0, maxRedirect: 0 }` 并自行处理响应解析 |
| [IPC 名称](../src/common/ipcNames.ts)、[主窗口事件注册](../src/main/modules/winMain/rendererEvent/index.ts)、[渲染进程 IPC](../src/renderer/utils/ipc.ts) | 增加专用账号、红心随机取种及推荐（含补全）操作 |
| [播放器核心](../src/renderer/core/player/action.ts)、[选曲过滤](../src/renderer/core/player/utils.ts)、[状态](../src/renderer/store/player/state.ts)、[状态更新](../src/renderer/store/player/action.ts)、[类型](../src/renderer/types/player.d.ts) | 播放来源、预览与实际切歌、退出恢复、随机历史、取源和错误跳过 |
| [播放器插件](../src/renderer/plugins/player/index.ts)、[播放器事件桥接](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)、[应用事件](../src/renderer/event/appEvent.ts) | 为音频元素绑定播放编号，在分发事件前校验来源，防止过期事件触发切歌 |
| [预加载](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)、[播放事件](../src/renderer/core/useApp/usePlayer/usePlayer.ts)、[错误处理](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts)、[定时停止](../src/renderer/core/player/timeoutStop.ts) | 预览失效、普通历史保护、错误计数和停止时中止准备与补充 |
| [进度保存](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)、[列表监听](../src/renderer/core/useApp/usePlayer/useWatchList.ts) | 保护原播放进度，避免收藏误切歌，校验缓冲超时回调 |
| [音频设备](../src/renderer/core/useApp/usePlayer/useMediaDevice.ts)、[系统媒体信息](../src/renderer/core/useApp/usePlayer/useMediaSessionInfo.ts) | 避免过期设备选择覆盖新选择，清空播放时同步清理系统媒体信息 |
| [下载歌曲](../src/renderer/core/music/download.ts)、[本地歌曲](../src/renderer/core/music/local.ts)、[封面读取](../src/renderer/worker/main/music.ts) | 音频文件、超过 400,000 字节的内嵌封面临时文件及同名 JPG、PNG 使用文件 URL。小内嵌封面沿用数据 URL |
| [播放模式按钮](../src/renderer/components/common/TogglePlayModeBtn.vue)、[模式切换](../src/renderer/utils/compositions/useNextTogglePlay.ts)、[图标](../src/renderer/components/layout/Icons.vue) | 展示心动状态与空播入口，注意隔离 [PlayDetail 控制栏](../src/renderer/components/layout/PlayDetail/components/ControlBtns.vue) 的后代按钮样式，切换普通模式时先结束心动会话 |
| [在线歌单详情页](../src/renderer/views/songList/Detail/index.vue)、[歌单详情操作](../src/renderer/views/songList/Detail/action.ts)、[歌单数据操作](../src/renderer/store/songList/action.ts) | 对 `source === 'wy'` 且非空的歌单头部增加「心动播放」按钮；随机抽种复用定义在 `store/songList/action.ts` 的 `getListDetailAll(id, 'wy')` 覆盖完整歌单 |
| [我的列表菜单](../src/renderer/views/List/MyList/useMenu.js) | 保留列表级右键「心动播放」入口；点击后通过异步 `getListMusics(listId)` 读取完整列表再选种校验 |
| [在线歌曲菜单](../src/renderer/components/material/OnlineList/useMenu.js)、[本地歌曲菜单](../src/renderer/views/List/MusicList/useMenu.js)、[下载列表菜单](../src/renderer/views/Download/useMenu.js) | 提供有效网易云单曲入口（含 `LX.Download.ListItem` 解包），保存右键目标的稳定身份 |
| [Modal.vue](../src/renderer/components/material/Modal.vue)、[Popup.vue](../src/renderer/components/base/Popup.vue)、[PopupBtn.vue](../src/renderer/components/material/PopupBtn.vue)、[Menu.vue](../src/renderer/components/base/Menu.vue) | 标记弹窗层级，处理键盘打开、隐藏内容焦点与动态定位 |
| [播放设置](../src/renderer/views/Setting/components/SettingPlay.vue)、[应用入口](../src/renderer/App.vue) | 接入账号管理，统一挂载弹窗，避免不同播放栏重复创建轮询 |
| [语言文件](../src/lang/) | 简体中文、繁体中文、英语、韩语使用一致的心动模式文案键 |
| [依赖与脚本](../package.json)、[锁文件](../package-lock.json) | `qrcode`、Electron 43、Node 和 Electron 测试入口 |

## 实施与验收

以下按原六个阶段列出已核对的功能。勾选仅适用于列出的场景。详见[验收记录](#验收记录)和[已知问题与复验条件](#已知问题与复验条件)。

### 阶段一　账号与请求

- [x] 共享网易云请求辅助逻辑。用合成响应回归原搜索、歌单与歌词入口。
- [x] 主进程使用 LX 全局代理、独立超时和取消信号，通过固定 IPC 提供账号和推荐操作。
- [x] 扫码、账号校验、红心分页识别、注销和本机密文读写均已接入。测试覆盖扫码过期、取消、迟到结果、重加密及清除失败后重试。
- [x] macOS 实际恢复加密登录态。Linux 的 `basic_text` 仅通过模拟后端验证。

### 阶段二　推荐数据与详情补全

- [x] 用合成数据覆盖云盘、缺失详情或权限、重复 ID、无效响应、空数组、业务拒绝和乱序补全。
- [x] 主进程按登录账号取种、请求推荐和补全详情。红心失效后重新核对账号，重试受额度限制。
- [x] 下载项解包、歌曲格式转换、去重和本地不喜欢过滤已接入。
- [x] 合成样本含 149 个唯一 ID 和 99 份完整详情，可补齐余下 50 项，并保持顺序及推荐标记。另测部分失败和歌单外种子。

### 阶段三　队列与会话

- [x] 队列、历史、待提交歌曲、失败计数和去重集合由纯逻辑模块管理，准备和退出收尾由渲染进程另行管理。
- [x] 有效候选从 10 降到 9 时触发补充。测试覆盖并发合并、单轮最多两次、失败保留旧队列和旧请求失效。
- [x] 覆盖种子入历史、连续预览、跳过、回退、手动插播、曲尾等待期间主动退出心动或换批。

### 阶段四　播放器集成

- [x] 播放来源、原列表位置和进度保护已接入。覆盖空播、当前曲目、下载项、指定单曲和两种歌单入口。
- [x] 播放事件分发前校验编号，覆盖旧资源成功、失败、结束和超时回调。退出预览不清理历史或提交恢复，包含随机历史存在失效项、轮次耗尽和原列表删除。
- [x] 取源、音频加载及缓冲跳过共用失败计数。拦截真实歌曲的音频加载，连续三首失败后停止自动跳过，手动切歌成功后恢复。
- [x] 在五种普通模式中验证进入、退出和恢复。覆盖插播 X 后退出、X 播完再恢复、切回同一模式使预加载失效、收藏不打断歌曲、不覆盖原播放记录。

### 阶段五　交互与文案

- [x] 播放栏、详情页、在线歌单、本地列表、下载列表、队列及换批入口已接入。验证取消扫码不继续启动、关闭队列不结束会话。
- [x] 验证键盘打开、Tab、Esc 和焦点恢复。检查窄窗口、长歌名、三种播放栏布局、深浅主题和自定义主色。
- [x] `zh-cn`、`zh-tw`、`en-us`、`ko-kr` 各有 48 个 `heart_` 键，键名集合一致。

### 阶段六　回归与交付

- [x] 在 macOS 运行 Node 测试、主进程和渲染进程类型检查、项目 Lint、生产构建及隔离 Electron 测试。
- [x] 用独立数据目录验证真实登录态恢复、自定义音源、心动与普通播放、下载和重启。隔离测试结束后清理临时数据。
- [x] 复核请求边界、凭据处理及二维码依赖。`qrcode` 1.5.4 使用 MIT 许可。验收记录不含个人歌单、登录凭据或实际取源地址。

### 自动化回归清单

[Node 测试](../tests/heart-mode/)使用 `node:test` 和 [register.cjs](../tests/heart-mode/register.cjs) 加载项目 TypeScript 源码。队列测试可独立运行，播放器集成测试还会加载 Vue 状态、列表过滤器和模拟音频。Electron 测试使用临时用户目录、模拟账号、合成音频和本地响应。

| 测试文件 | 主要覆盖范围 |
| --- | --- |
| [auth.test.cjs](../tests/heart-mode/auth.test.cjs) | 二维码、响应 Cookie、轮询取消与迟到、歌单归属、凭据保存与重加密、退出失败和重试 |
| [recommendation.test.cjs](../tests/heart-mode/recommendation.test.cjs) | 取种游标、请求参数、补全乱序与部分失败、歌单外种子、失效重试和账号隔离 |
| [normalization.test.cjs](../tests/heart-mode/normalization.test.cjs) | 下载项解包、云盘、权限缺项、重复与不喜欢过滤，原搜索、歌单和歌词 SDK |
| [queue.test.cjs](../tests/heart-mode/queue.test.cjs) | 两类种子、历史游标、待提交歌曲、重复事件、跳过和预览 |
| [refill.test.cjs](../tests/heart-mode/refill.test.cjs) | 有效余量、并发合并、两次上限、重复结果、换批失败及取消 |
| [playback.test.cjs](../tests/heart-mode/playback.test.cjs) | 五种模式、直接点播与插播、随机恢复、迟到事件、退出预览、换批与曲尾等待、扫码换号、三类错误及定时停止 |
| [audio.test.cjs](../tests/heart-mode/audio.test.cjs) | 输出设备切换与迟到请求、下载文件 URL 和换源 |
| [cover.test.cjs](../tests/heart-mode/cover.test.cjs) | 400,000 和 400,001 字节边界、特殊文件名、同名 JPG 与 PNG、无封面 |
| [electron.cjs](../tests/heart-mode/electron.cjs) | 窗口交互与重启、队列添加后持久化、开放 API、账号恢复路径、曲尾退出与换批、两种播放来源的下载大封面 |

### 验收记录

复审对象为 `8781110b`，对照版本为引入心动模式前的 `84b46381`。下表区分仓库内可直接重跑的测试、额外对照和此前的真实歌曲验收。

| 验证 | 结果与边界 |
| --- | --- |
| 本次自动化检查 | `npm run test:heart` 通过 74 项，0 项跳过。主进程和渲染进程 TypeScript 检查、`npm run lint`、macOS 生产构建、隔离 Electron 启动和重启均通过。额外对照和故障注入未计入 74 项 |
| 普通播放对照 | 两版加载相同的播放测试环境，固定随机函数取首项。五种模式各含三个起点、十六种切歌与列表场景，共 240 组，另有随机历史删除 72 组。312 组的选曲和位置一致，其中 3 组当前版本多清理了已删除的历史。改为固定取末项后，240 组中有 3 组插播回退的选曲不同 |
| 此前的账号与推荐实测 | 在隔离客户端恢复已有的加密登录态，使用真实账号和自定义音源。空播首批取种 50 项，收到 149 条推荐。一次换批保留 53 首新歌，和会话已见项无重复。一次自动补充保留原有 9 首，追加到 50 首。在线歌单从 200 首中选出歌单内种子 |
| 此前的普通与心动实播 | 用真实歌曲拖到曲尾，等待实际结束事件。五种模式的常规播放与退出恢复、暂停进入、快速连切、手动插播、收藏和不喜欢、历史前进与回退均按预期。五个平台的样本均起播，其中一首 `tx` 歌曲在取源失败后由 `kw` 换源成功 |
| 此前的异常与控制实测 | 隔离窗口中让推荐请求断网，旧队列保留，重试可恢复。拦截音频加载产生 9 次错误，对应 3 首最终失败，停止自动跳过，手动成功后计数归零。验证了托盘菜单、Media Session 注册回调、回环开放 API 和定时停止。重启恢复原列表第 2 首，未重建心动队列 |
| 下载与封面 | 在同一份真实下载的 MP3 上，修复前 652,891 字节的内嵌封面在开发页面被解析成 HTTP 地址。修复后普通播放和心动模式都从本地音频起播，三种播放栏、播放详情和系统媒体信息均加载 500×500 封面。切到在线推荐再回退，封面恢复。生产构建另用合成音频检查图片解码及字节一致性 |

真实歌曲验收使用隔离目录和静音窗口，按媒体事件、进度、返回结果和界面状态判断。未验证物理扬声器、硬件媒体键、真实设备热插拔或 Windows、Linux 图形环境。扫码过期、换号、凭据异常及部分网络故障通过受控测试覆盖。开发服务和日常音乐库不属于自动化测试前置条件。

### 已知问题与复验条件

本次复审复现了下列 12 个场景。相关问题仍待修复，现有回归测试尚未覆盖这些触发条件。优先处理会导致误播、停播或切换输出设备的问题。表中的复验条件是修复后的预期。

#### 普通播放与共用播放器

| 范围 | 复现与当前结果 | 复验条件 |
| --- | --- | --- |
| [切换普通模式](../src/renderer/core/player/action.ts) | 随机播放 B，在异步过滤列表期间改为「禁用歌曲切换」。固定随机函数取末项，原版停留在 B，当前版仍按旧模式切到 D，并将刚清空的 B 写回随机历史。预加载有模式检查，实际切歌缺少同样的检查 | 按最终模式处理自然结束，不提交旧模式的候选或历史 |
| [旧资源延迟加载](../src/renderer/plugins/player/index.ts) | 模拟非默认输出设备切换尚未完成时再次点击播放。新播放编号已生效，新地址尚未返回，旧元素仍被写入 `src` 且开启了自动播放。旧事件会被丢弃，仍有误播风险，未做听感验证 | 输出设备就绪后再次核对当前播放编号。已失效的元素不应加载或播放旧地址 |
| [音频输出设备](../src/renderer/plugins/player/index.ts) | 模拟已选非默认设备，切歌时仅让新音频元素的 `setSinkId()` 失败一次。当前歌曲仍加载，模拟输出回到默认设备，[设置](../src/renderer/core/useApp/usePlayer/useMediaDevice.ts)保留原选择，下一首也不再重试。原版复用同一元素，未发生这次切换 | 设备选择、实际输出与提示一致。临时故障恢复后不应无提示地持续使用默认设备。普通和心动播放都需覆盖 |
| [系统停止](../src/renderer/core/useApp/usePlayer/usePlayStatus.ts) | 隔离 Electron 中正常播放后调用 [Media Session](../src/renderer/core/useApp/usePlayer/useMediaSessionInfo.ts) 的停止回调。窗口已停止，媒体状态为 `none`，主进程供托盘和开放 API 使用的状态仍是 `playing` | 停止后即使保留当前歌曲，外部状态也应同步。再次播放时能正确恢复 |
| [普通随机播放](../src/renderer/core/player/action.ts) | 列表 A、B、C、D，随机历史只有 A。插播 X 后按上一首，没有更早的历史可退。固定随机函数取末项，原版选 B，当前选 D。起点换成 B、D 也有差异 | 无可回退历史时保留原插播回退规则。测试应覆盖非首项的随机结果 |

#### 心动会话与原列表恢复

| 范围 | 复现与当前结果 | 复验条件 |
| --- | --- | --- |
| [曲尾重新选种](../src/renderer/core/player/heartMode.ts) | 隔离 Electron 中让最后一首自然结束并等待补充，再右键换种子，使新请求断网。关闭提示后仍停在已播完的歌曲，队列剩 0 首，手动下一首才能继续。取消新准备时也可在逻辑测试复现 | 失败或取消后，旧会话继续有效。已触发的曲尾切歌应继续补充或按原规则恢复一次，不接受迟到结果 |
| [曲尾退出账号](../src/renderer/core/player/action.ts) | 最后一首自然结束并等待补充时退出登录，界面切回列表循环，但仍停在已结束的心动歌曲。手动下一首才播放原列表下一首。普通「退出心动模式」在同一时点可自动恢复 | 明确注销时的恢复规则。已无账号会话时不继续旧推荐，原列表可用时不应丢掉已触发的切歌 |
| [重新选种时换号](../src/renderer/core/useApp/usePlayer/usePlayer.ts) | 隔离 Electron 中已有 A 账号的心动会话，右键指定新种子。模拟推荐要求重新登录，扫码返回 B 账号登录成功。旧会话退出时连同新请求一起取消，未用 B 账号重新请求指定种子。空播启动时换号正常 | 隔离旧账号队列，保留用户明确指定的种子并在新账号下重新请求一次 |
| [准备期间重排](../src/renderer/core/player/heartMode.ts) | 播放 B 时启动心动模式，在推荐返回前把 A、B、C 改排为 B、A、C。在[列表监听](../src/renderer/core/useApp/usePlayer/useWatchList.ts)的 100 毫秒节流期内完成准备，按旧下标记成了 A。按顺序播放模式退出时下一首为 C，跳过了 A | 快照记录实际原曲 B，退出按新顺序恢复到 A。插播时仍记录原列表曲目 |
| [原列表末曲删除](../src/renderer/core/player/action.ts) | 原列表 A、B、C、D，随机历史 A、D、B。从 D 进入心动后删除 D。旧下标越界时，退出预览为空，实际切歌停止，未检查仍可用的历史后继 B | 恢复时先检查可用的随机历史。预览与实际结果一致，预览保持只读 |
| [歌单选种](../src/renderer/core/player/heartMode.ts) | 同一歌单含 A 和 B，当前 A 已命中不喜欢规则。A 在已加载页时在线入口直接选 A，A 不在当前页、需要读完整歌单时选 B，本地列表也选 B | 当前页与完整歌单统一判断种子资格，明确当前曲目是否豁免不喜欢规则 |
| [队列显示](../src/renderer/components/common/HeartModeQueueModal.vue) | 按面板的计算逻辑模拟等量替换不喜欢规则，将歌曲 10 改为 11。规则总数不变，界面计算结果仍以 11 开头，实际下一首变为 10 | 等量替换规则也要刷新待播顺序、剩余数量和预览。实播跳过新命中的歌曲 |

#### 另有一处基线已存在的封面冲突

[读取大封面](../src/renderer/worker/main/music.ts)时，临时文件名只包含音频文件名和图片格式。在两个目录下创建同名 MP3，各自内嵌一张不同的 JPEG，大小均超过 400,000 字节。首次读取各自的字节均正确，但两次返回同一文件 URL，第二次读取后，第一个 URL 指向第二张图片。此命名规则在 `84b46381` 已存在。此前的文件 URL 修复解决了开发页面无法显示大封面的问题，同名冲突仍需单独覆盖。复验时应在切歌和回退后分别校验两首歌的图片内容。

#### 测试本身的限制

`npm run lint` 覆盖 `src`。单独检查 `*.test.cjs` 和 `electron.cjs` 也通过。扩大到 [register.cjs](../tests/heart-mode/register.cjs) 时，`require.extensions` 在第 11、12 行共触发 3 处 `n/no-deprecated-api`。这是测试加载器的兼容性问题。

仓库的 Electron 启动与重启测试通过。额外脚本有一次等待「添加到」弹窗关闭超时，等弹窗完成过渡后再操作可以通过。该现象尚未定位到播放逻辑。

### 复验命令

在项目根目录运行。生产构建会写入 `dist`，开发服务仍在使用该目录时应在独立副本中构建。Electron 交互测试需要图形桌面和匹配的原生依赖。

```sh
npm run test:heart
npx tsc -p src/main/tsconfig.json --noEmit
npx tsc -p src/renderer/tsconfig.json --noEmit
npm run lint
npm run build && npm run test:heart:electron
```

## 实测依据

### 参考实现

| 本地参考 | 采用的结论 |
| --- | --- |
| `NeteaseCloudMusicApiBackup` 4.25.0 | `module/playmode_intelligence_list.js` 提供从单曲启动的请求参数映射 |
| `netease-api-4.32.0` | `package/module/playmode_intelligence_list.js` 与上一个版本的心动模块相同。参考其账号、扫码、用户歌单、歌单详情与歌曲详情接口（`eapi`/`weapi` 区分） |
| `qiaomu-music-player-ncm` | `SKILL.md` 的心动流程使用当前歌曲与红心歌单，一次生成后批量播放 |
| `yunniang-music` | `src/pages/HeartMode.tsx` 与 `src/api/ncm.ts` 展示种子选择、归一化、结果展示和重新生成。使用 4.32.0，未实现可靠分页 |

以上目录来自本地 `reference/`，不作为项目的构建依赖。当前方案按实测结果收紧参考歌单参数为本人红心歌单，同时保留歌单入口用于选种，并增加独立队列管理和有限续播。

### 真实账号样本

此前使用一个扫码登录的真实账号，按 4.32.0 的参数映射复用 LX 请求逻辑，直连 HTTPS 推荐接口，未经过本地第三方 HTTP 缓存。短时间内调用推荐接口 27 次，23 次业务码 200、4 次业务码 400。实验结束后清理了临时二维码与内存会话。下表按实验目的列出部分结果，各表样本可能重叠。

**种子与歌单。** 固定本人红心歌单和 `count=20`，以下四种组合均成功。歌单成员按详情返回的 `trackIds` 判断，标称数量与实际集合长度存在差异。另用歌曲详情确认一首歌单外歌曲有效，两个种子参数均使用该歌曲也能成功。

| `songId` | `startMusicId` | 业务码 | 返回条数 |
| --- | --- | ---: | ---: |
| 歌单内 | 歌单内 | 200 | 149 |
| 歌单内 | 歌单外 | 200 | 149 |
| 歌单外 | 歌单内 | 200 | 149 |
| 歌单外 | 歌单外 | 200 | 148 |

另测两个普通本人自建歌单，分别有 3 首和 274 首。即使使用歌单内歌曲，也收到 HTTP 200、业务码 400 和「不支持该歌单类型」。因此首版固定使用已验证的本人红心歌单作为 `playlistId`；歌单入口仅从目标歌单抽取种子歌曲 `songId`。其他账号或歌单类型的支持范围仍待验证。

**数量与标记。** 固定红心歌单、歌单内种子和起始歌曲，仅改变 `count`。

| `count` | 返回条数 | `recommended=true` | `recommended=false` |
| ---: | ---: | ---: | ---: |
| 1 | 149 | 100 | 49 |
| 5 | 147 | 99 | 48 |
| 20 | 149 | 106 | 43 |
| 50 | 147 | 99 | 48 |
| 100 | 149 | 99 | 50 |
| 200 | 149 | 106 | 43 |
| 500 | 147 | 100 | 47 |
| 1000 | 149 | 99 | 50 |

另一个歌单外种子使用 `count=1/20/1000` 均返回 148 首。成功批次共观察到 147～149 首，不能据此认定服务端硬上限。推荐标记与歌单内外的数量在样本中相符，尚未证实逐项等价。某批 149 个唯一 ID 中仅 99 项包含完整详情与权限，因此以外层 ID 为准并由主进程带 Cookie 补全缺项。

**连续请求。** 固定同一歌单外种子、起始歌曲和 `count=20`。新增按相对之前所有同参批次的唯一 ID 统计。

| 批次 | 返回条数 | 推荐标记数 | 新增唯一歌曲 | 新增推荐标记歌曲 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 148 | 99 | 148 | 99 |
| 2 | 147 | 104 | 58 | 29 |
| 3 | 148 | 100 | 48 | 17 |
| 4 | 149 | 99 | 22 | 2 |

四批合计 276 首不同歌曲，其中 147 首有推荐标记。相对前四批，仅替换起始歌曲新增 25 首，同时更换两个参数新增 22 首。继续滚动种子相对前六批新增 14 首。响应没有分页字段，不能保证更换种子会增加新歌，也不能承诺无限不重复续播。

### LX 基线与验证边界

在 `84b46381` 的未改动代码上，主进程和渲染进程 TypeScript 检查均通过。基线中，稍后播放消费后无法逐首回退，`playList('temp', 0)` 会清空待插播歌曲，临时列表在单曲循环下会自动重播当前曲目。这些行为是选择独立队列的依据。

上面的接口实验与[客户端验收](#验收记录)使用不同的会话。客户端可以恢复仍有效的加密登录态。无有效登录态时由账号本人扫码，音频播放另需可用的 LX 自定义音源。
