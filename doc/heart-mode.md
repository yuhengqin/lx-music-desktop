# LX Music 桌面版心动模式设计与实施方案

> **首版已实现。** 本方案面向**网易云专用个人定制版**（基于 LX Music Desktop v2.12.7，`84b46381`），仅支持网易云音乐（`source === 'wy'`），目标运行时为当前 Electron `43.8.13`，不发布 Win 7 / Electron 22 兼容包。本文保留首版设计与实施计划，实际操作见 [心动模式使用说明](../README.md#网易云心动模式个人定制版)。接口实测仅代表文末列出的样本。

用户可以在听歌、空播或浏览歌单时一键开启心动模式。网易云根据一首种子歌曲和当前账号的「我喜欢的音乐」生成推荐，LX 按返回顺序播放。当前歌曲可以继续听，用户随时可以退出并回到原列表。

[产品范围](#产品范围) · [交互设计](#交互设计) · [账号与接口](#账号与接口) · [推荐数据处理](#推荐数据处理) · [队列与播放](#队列与播放) · [续播与异常](#续播与异常) · [代码落点](#代码落点) · [实施与验收](#实施与验收) · [实测依据](#实测依据)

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
| 退出与重启 | 退出时恢复原播放上下文。重启时沿用 LX 原有恢复逻辑，不恢复心动会话 |

**首版边界。** 不新增独立导航页面，不引入完整的网易云 API 服务，不自建推荐算法，不同步心动队列，不上传本地歌单、播放历史或听歌时长。网易云红心双向同步暂不纳入。这里的「网易云专用」仅限定**账号体系、推荐来源和种子来源**（不做非网易云歌曲的种子入口与跨源种子匹配），音频播放层继续沿用 LX 现有的自定义音源与自动换源链路（包括现有取源失败时的跨平台兜底）。不保留 Win 7 / Electron 22 兼容构建分支。

**为何歌单入口固定以红心歌单作为参考。** 实测表明，两个普通本人自建歌单即使种子在歌单内也会返回业务码 400（「不支持该歌单类型」），而歌单外种子配合本人红心歌单可以正常返回约 150 首混合推荐。因此，保留在线网易云歌单详情页和本地「我的列表」右键的歌单入口，但在实现上统一用「目标歌单选种 + 本人红心歌单作为 `playlistId`」，既保留入口体验，又避开接口限制。

## 交互设计

### 开启与退出

| 入口或操作 | 预期行为 |
| --- | --- |
| 播放栏、播放详情页 → 播放模式 → 心动模式 | 正在播放有效网易云歌曲（含已下载网易云歌曲解包）时以其为种子，准备期间继续原播放，成功后不重播、不跳进度，暂停时保持暂停。当前无播放歌曲时，从已登录账号的红心歌单随机抽取一首有效种子开启，首批就绪后开始播放 |
| 在线网易云歌单详情页 → 心动播放 | `source === 'wy'` 且列表非空时显示。若当前正在播放该歌单内的有效网易云歌曲，直接以其为种子不中断；否则调用定义在 [store/songList/action.ts](../src/renderer/store/songList/action.ts) 中的 `getListDetailAll(id, 'wy')`（[歌单详情操作](../src/renderer/views/songList/Detail/action.ts) 亦复用该入口）从完整歌单的有效网易云歌曲中随机抽取一首为种子（避免局限于当前页；拉取超时或失败时退回已加载页并提示），首批准备成功后播放该种子并接续推荐 |
| 我的列表侧边栏 → 右键歌单 → 心动播放 | 覆盖试听列表、我的收藏和用户自建列表；对未加载缓存的列表不因缓存为空直接禁用菜单项。点击后调用异步 `getListMusics(listId)` 读取完整列表再选种，若读取后确实无有效网易云歌曲再给出明确提示；选种、启动与原播放上下文记录规则同在线歌单入口 |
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

歌单入口方面，[在线歌单详情页](../src/renderer/views/songList/Detail/index.vue) 在头部操作区为 `source === 'wy'` 且列表非空时增加「心动播放」按钮；[我的列表菜单](../src/renderer/views/List/MyList/useMenu.js) 保留列表级「心动播放」右键项（点击后经 `getListMusics(listId)` 读取完整列表校验有效网易云歌曲，避免未点开的本地列表因缓存为空被误禁用）。异步登录期间保存目标歌单或歌曲的稳定身份，避免列表排序或翻页后按旧行号取错目标。

### 账号与扫码弹窗

在「设置 → 播放设置」增加「网易云音乐」小节。未登录时说明推荐会使用网易云音乐偏好，提供「扫码登录」。已登录时显示昵称、心动模式可用状态及「退出登录」。从设置单独登录不会自动开始播放。

| 阶段 | 文案与操作 |
| --- | --- |
| 创建二维码 | 正在生成二维码 |
| 等待扫码（801） | 请使用网易云音乐 App 扫码 |
| 已扫码（802） | 请在手机上确认登录 |
| 已过期（800） | 二维码已过期，提供「刷新二维码」 |
| 授权成功（803） | 校验登录态和账号，查找红心歌单。区分「已登录」和「心动模式已就绪」 |
| 网络异常或取码失败 | 就地说明原因，提供「重试」和「取消」 |

同一时间只运行一次轮询。刷新、取消、弹窗销毁或登录完成时停止旧轮询，丢弃旧二维码的迟到结果。账号可用但未找到红心歌单时提供「重新获取」，无需重复扫码。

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

- 双击待播歌曲可以直接播放。越过的歌曲记为已跳过，不虚构播放历史。保留添加到本地列表、下载、不喜欢和查看歌曲详情的入口。
- 只有 `recommended === true` 才显示「推荐」。其他条目不推断为「我喜欢」。`alg` 仅为算法标识，不展示为推荐理由。
- 手动插播优先于推荐。面板要让用户看清实际下一首，剩余推荐数不计入插播和当前曲目。
- 区分正在准备、正在补充、没有新推荐和请求失败。需要用户处理的错误在面板内保留恢复入口。
- 支持键盘打开、Tab 切换、Esc 关闭和关闭后焦点恢复。所有图标按钮有明确名称，忙碌状态防止重复操作，不只靠颜色标记状态。

### 现有 UI 组件约束与改造边界

对照现有组件实现，以下行为需要在阶段五明确处理，不能默认开箱即用：

- [Modal.vue](../src/renderer/components/material/Modal.vue) 当前**没有** Esc 关闭、焦点陷阱和关闭后焦点恢复；计划在新增弹窗中局部封装键盘处理与焦点恢复（或为 `Modal.vue` 增加默认关闭的可选 `escClose` 属性，避免影响既有弹窗）。
- [PopupBtn.vue](../src/renderer/components/material/PopupBtn.vue) 与 [Popup.vue](../src/renderer/components/base/Popup.vue) 隐藏时仅设置 `opacity: 0; pointer-events: none`，内部按钮仍留在 Tab 顺序中；且弹出定位在 `watch(visible)` 中同步读取 `clientWidth`，动态内容变化时需在 `nextTick` 后重算。改造时对隐藏浮层内容增加 `inert` 或条件禁用焦点。
- [播放详情控制栏](../src/renderer/components/layout/PlayDetail/components/ControlBtns.vue) 对所有后代 `button` 设置了 `width: 20px; color: var(--color-font);`，改造 [TogglePlayModeBtn.vue](../src/renderer/components/common/TogglePlayModeBtn.vue) 时须注意按钮宽度与主题强调色的样式隔离。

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

**主进程统一承接心动模式新增的网易云账号、推荐与详情补全请求**，包括扫码、账号校验、红心歌单识别、红心歌单随机取种、心动推荐请求，以及**带登录态的缺失歌曲详情批量补全（`/api/v3/song/detail`）**。主进程返回已完成详情补齐的原始条目，渲染进程只负责 `filterList` → `toNewMusicInfo`、`hasDislike` 过滤与播放调度，不再由渲染进程无 Cookie 二次发起 `needle` 请求。这样可以避免心动模式内部双 HTTP 栈导致的代理、超时和取消策略割裂，并解决红心歌单中网易云云盘歌曲（`item.pc`）在无 Cookie 情况下补全失败的问题。既有的在线搜索、排行榜和完整歌单分页拉取（`getListDetailAll()`）继续沿用渲染进程现有网易云 SDK。

### 接口协议契约

加密与参数约定核对自本地 `reference/netease-api-4.32.0`，实施时需在 LX 内联调完整登录与推荐流程。

| 用途 | 接口路径 | 加密 | 关键请求与响应约定 |
| --- | --- | --- | --- |
| 获取二维码 Key | `/api/login/qrcode/unikey` | `eapi` | `POST https://interface.music.163.com/eapi/login/qrcode/unikey`，参数 `{ type: 3 }`；需拼装 `data.header` 与 `e_r` 响应处理。返回 `unikey` 后，本地将二维码内容固定拼装为 `https://music.163.com/login?codekey=${unikey}`，拟使用 [qrcode](https://github.com/soldair/node-qrcode/blob/master/package.json)（MIT）渲染 |
| 查询扫码状态 | `/api/login/qrcode/client/login` | `eapi` | 参数 `{ key, type: 3 }`；状态码 `800`（过期）、`801`（等待扫码）、`802`（待确认）、`803`（授权成功）。`803` 时从 HTTP 响应头 **`Set-Cookie`** 提取并保存 `MUSIC_U`、`__csrf` 等登录 Cookie（不在 JSON body 中） |
| 查询账号 | `/api/nuser/account/get` | `weapi` | `POST https://music.163.com/weapi/nuser/account/get`，带 `Referer: https://music.163.com`、`csrf_token`、`Cookie` |
| 分页获取用户歌单 | `/api/user/playlist` | `weapi` | 参数 `{ uid, limit, offset, includeVideo: true }`，按分页查找 `specialType === 5` 且 `creator.userId === currentUserId` 的红心歌单 |
| 红心歌单随机取种 | `/api/v6/playlist/detail` | `eapi` | 空播时按 `playlistId` 拉取 `trackIds`（`{ id, n: 100000, s: 8 }`），随机抽取一首有效 ID 并结合详情补全生成种子歌曲 |
| 心动推荐 | `/api/playmode/intelligence/list` | `eapi` | `POST https://interface.music.163.com/eapi/playmode/intelligence/list` |
| 缺失歌曲详情补全 | `/api/v3/song/detail` | `weapi` | 主进程带当前账号 `Cookie` 批量请求（单批不超过 1000 首），参数 `{ c: '[{"id":...},...]' }`，同时支持补全云盘歌曲（`item.pc`）和账号可见曲目 |

### 主进程网络层与代理规范

主进程统一复用 [src/common/utils/request.ts](../src/common/utils/request.ts)，自动继承 [src/main/app.ts](../src/main/app.ts) 注入的 LX 全局代理配置（`setProxyByHost`）。使用该封装时必须显式规避两处现有行为：

1. [request.ts](../src/common/utils/request.ts) 第 263 行检查的是**请求头**而非响应头的 `Content-Type`，导致 `options.form` POST 返回的是未解析的原始字符串；网易云调用层须自行做 JSON 解析或 `eapiDecrypt` 解密。
2. [request.ts](../src/common/utils/request.ts) 第 208–221 行的 `buildRequestDispatcher` 仅在 `options.maxRedirect` 显式传入且不同于默认值 `5` 时才会构建自定义 dispatcher 并应用 `options.retryNum`；单独传 `retryNum: 0` 实际上仍沿用全局 `maxRetries: 3`。因此网易云请求层必须统一显式传 **`{ retryNum: 0, maxRedirect: 0 }`**，既确保禁用自动重试，也避免带 Cookie 的认证与推荐请求在重定向时泄漏凭据。

### 账号与凭据

1. 登录后读取当前用户 UID，分页查找 `specialType === 5` 且创建者 UID 等于当前用户的歌单。只缓存与该账号绑定的歌单 ID。缓存失效时重新获取，账号切换后清空旧缓存。
2. 种子使用解包后的网易云歌曲 ID（`source === 'wy'` 对应的 `meta.songId`）。LX 内部的 `wy_…` 歌曲 ID、`love` 列表 ID、导入链接和普通自建歌单 ID 均不直接传给 `playlistId` 或 `songId`。
3. 主进程只向可信主窗口的主框架开放登录、取消、查询状态、退出、红心随机取种和请求推荐（含自动补全）等固定操作。校验调用来源与参数，不接收渲染进程指定的任意 URL，不返回原始凭据或响应头。
4. 直接使用 Electron `43.8.13` 异步 `safeStorage`（`isAsyncEncryptionAvailable` / `encryptStringAsync` / `decryptStringAsync`），将密文与普通设置、备份和列表数据分开保存。`decryptStringAsync()` 返回 `{ result, shouldReEncrypt }`：读取凭据取 `result`，当 `shouldReEncrypt === true` 时用 `encryptStringAsync(result)` 重新加密落盘。若无法确认有可靠的系统密钥服务（包括 Linux 仅有 `basic_text` 的情形），仅在当前进程保留内存会话并说明重启后需重新登录。
5. 登录凭据、二维码内容和原始账号响应不进入路由、日志、同步数据或自定义音源。新账号模块不复用原有歌单链接中的凭据拼接方式，也不将凭据交给现有的 [HTTP 批量请求入口](../src/renderer/utils/musicSdk/wy/utils/index.js)。
6. 退出登录时取消请求、清除内存和本地凭据、清空账号关联缓存并结束心动会话。登录自然过期时停止补充，保留已准备好的歌曲，允许重新登录。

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

类型仅描述用到的字段。先校验 HTTP 状态，再判断业务码。只有 `code === 200` 且 `data` 为数组才进入解析。业务失败、响应缺失或结构错误、成功但结果为空分别处理。实测 HTTP 200 也可能携带业务码 400 和「不支持该歌单类型」。

## 推荐数据处理

1. **统一种子解包。** 新增 `unwrapMusicInfo(musicInfo)` 工具，兼容播放列表中的 `LX.Music.MusicInfo` 与下载列表中的 `LX.Download.ListItem`（`'progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo`），避免已下载的网易云歌曲被误判为不支持。
2. 按返回顺序读取外层 `id`，将有效数字 ID 统一为十进制字符串作为去重键。记录顺序和 `recommended` 标记。首个有效条目决定位置，不因 `songInfo` 缺失丢弃外层 ID。
3. 排除种子、批内重复和会话内已见的歌曲。保留 `recommended === false` 的条目，不按标记重新分组、随机洗牌或强制配比。
4. **主进程带 Cookie 批量补全。** 缺 `songInfo`、缺 `privilege` 或内外 ID 不一致的条目，由主进程按外层 ID 调用 `/api/v3/song/detail`（带当前账号 Cookie）批量补齐，通过 ID 映射写回原位置，不能依赖详情接口的返回顺序或数组下标。
5. **渲染进程格式转换。** 复用 [musicDetail.js](../src/renderer/utils/musicSdk/wy/musicDetail.js) 的 `filterList` 逻辑，**并修复第 22 行 `privileges[index]` 为 `undefined` 时 `privilege.id` 直接抛 `TypeError` 的既有缺陷**。再用 [`toNewMusicInfo()`](../src/common/utils/tools.ts) 生成 `LX.Music.MusicInfoOnline`。原始推荐对象不能直接传给这个函数。推荐标记保留在队列条目上，不写进用户歌单。
6. **保留云盘与无版权元数据。** 网易云云盘歌曲（`item.pc`）和无版权/低音质条目（`privilege.maxbr === 0` 时 `_qualitys` 为空）保留元数据进入队列，由 LX 现有播放和自动换源链路处理。
7. 使用 [`hasDislike()`](../src/renderer/core/dislikeList.ts) 过滤不喜欢的歌曲和歌手。跳过确定无效的条目，临时补全失败的 ID 可在后续批次重试。部分失败时保留其他有效结果，全部失败时说明具体原因。
8. 推荐成功只表示获得了候选歌曲。实际播放地址仍由 [LX 现有取源链路](../src/renderer/core/music/online.ts) 在播放或预加载时获取，不为整批歌曲预取音频地址。

## 队列与播放

### 独立会话

[LX 的稍后播放队列](../src/renderer/store/player/action.ts) 会在切歌时消费条目，无法回退到已消费的插播歌曲。[临时列表](../src/renderer/store/list/action.ts) 会覆盖在线歌单共用的 `LIST_IDS.TEMP`，通过 [列表事件](../src/main/event/ListEvent.ts) 写入数据库。直接调用 [`playList()`](../src/renderer/core/player/action.ts) 还会清空稍后播放并沿用当前循环方式。

心动模式因此单独维护内存队列。`player.togglePlayMethod` 继续只保存五种普通播放方式。心动模式激活期间按推荐顺序播放，退出后复用原有普通模式逻辑。

```ts
type PlaySource = 'list' | 'temp' | 'heart'

interface HeartModeTrack {
  musicInfo: LX.Music.MusicInfoOnline
  recommended?: boolean
  alg?: string
}

interface OriginalPlayContext {
  listId: string | null
  musicId: string | null
  index: number
  playMethod: LX.AppSetting['player.togglePlayMethod']
}

interface PendingHeartModeTrack {
  track: HeartModeTrack
  playAttemptId: number
  isSeed: boolean
}

interface HeartModeExitingState {
  status: 'exiting'
  sessionId: number
  originalContext: OriginalPlayContext
}

type HeartModeState =
  | { status: 'idle' }
  | { status: 'preparing', sessionId: number, seedSong: LX.Music.MusicInfoOnline | null }
  | HeartModeExitingState
  | HeartModeSession

interface HeartModeSession {
  sessionId: number
  status: 'active' | 'exhausted'
  seedSong: LX.Music.MusicInfoOnline
  queue: HeartModeTrack[]
  history: HeartModeTrack[]
  historyIndex: number
  pendingTrack: PendingHeartModeTrack | null
  lastCommittedAttemptId: number | null
  lastFailedAttemptId: number | null
  seenIds: Set<string>
  isFetching: boolean
  lastError: string | null
  originalContext: OriginalPlayContext
}
```

`queue` 只存待播条目，`history` 与 `historyIndex` 记录已成功播放的实际路径。**种子入历史区分两类情况：**

- **当前正在播放且已成功出声的歌曲**开启心动模式时，直接写入 `history[0]` 且不重播；
- **新选择的种子**（右键指定、歌单随机抽种、空播红心随机抽种）先存入 `pendingTrack`（`isSeed: true`），待实际播放成功后再提交为 `history[0]`；若该种子加载或播放失败，不写入历史，避免与「失败曲目不进入历史」冲突。

`pendingTrack` 表示已取出并正在加载、尚未触发 `playerPlaying` 的曲目。每次加载歌曲分配单调递增的 `playAttemptId`，绑定到 `pendingTrack` 与错误计数器。`seenIds` 包含种子、已入队、已播、已跳过和已确认不可播的 ID。用户主动回退或点播不受自动推荐去重限制。

| 状态 | 进入条件 | 后续行为 |
| --- | --- | --- |
| `idle` | 尚未开启或已完成恢复 | 使用原播放器 |
| `preparing` | 用户选择种子或触发空播/歌单启动 | 登录、选种并准备第一批（`seedSong` 可为 `null`）。原播放保持有效 |
| `active` | 首批至少有一首有效候选且启动意图仍有效 | 保存原列表位置，当前在播种子直接写入 `history[0]`（新选种子进入 `pendingTrack`），接管后续选曲。后台补充期间保持可播 |
| `exhausted` | 有限尝试后仍无新内容，或补充已暂停 | 继续播放已有内容。换一批成功后回到 `active`，耗尽后进入 `exiting` |
| `exiting` | 在 `active` / `exhausted` 状态下用户选择退出，或待播已耗尽 | 停止补充并取消未完成请求，保留 `originalContext` 等待当前心动曲目结束；结束后执行恢复并回到 `idle` |

状态流转为 `idle → preparing → active → (exhausted →) exiting → idle`（`active` 也可直接进入 `exiting`；直接点播其他列表或退出登录时直接清空归 `idle`）。首次启动失败或取消回到 `idle`。已有会话重新选种子时单独准备候选，成功后才替换旧会话。账号、种子或播放目标变化后，过期响应不得重新激活之前的会话。

### `playSource` 标记与 5 处源码状态联动保护

在 [播放状态](../src/renderer/store/player/state.ts) 与 [播放器类型](../src/renderer/types/player.d.ts) 中为 `playMusicInfo` 新增 `playSource: 'list' | 'temp' | 'heart'`（默认 `'list'`，兼容现有 `isTempPlay`），并导出统一判定函数：

```ts
export const isVirtualPlay = (info: { isTempPlay: boolean, playSource: PlaySource }) =>
  info.isTempPlay || info.playSource === 'heart'
```

以下 5 处现有源码必须接入 `playSource` / `isVirtualPlay`，否则会在运行期触发明确 Bug：

1. **[useWatchList.ts](../src/renderer/core/useApp/usePlayer/useWatchList.ts)**：第 12 行 `isSkip` 在 `playMusicInfo.listId === null` 时恒为 falsy；收藏心动歌曲触发 `myListUpdate` 后会因 `playIndex < 0` 误判「当前歌曲已删除」并立即 `playNext(true)` 跳歌。须在 `isVirtualPlay(playMusicInfo)` 为真时跳过移除判定。
2. **[usePlayProgress.ts](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)**：`handleSetPlayInfo` 以及 `nowPlayTime` / `maxPlayTime` 的 `watch` 仅检查了 `!playMusicInfo.isTempPlay`，未检查 `listId` 是否为空。须统一改为 `!isVirtualPlay(playMusicInfo) && !!playMusicInfo.listId`，防止把 `{ listId: null, index: -1 }` 写入持久化 `playInfo`。
3. **[usePlayer.ts](../src/renderer/core/useApp/usePlayer/usePlayer.ts)**：`watch(() => appSetting['player.togglePlayMethod'])` 切到 `random` 时，若 `isVirtualPlay(playMusicInfo)` 为真则禁止将当前心动曲目写进 `playedList`。
4. **[action.ts](../src/renderer/core/player/action.ts)**：退出心动模式后，会话进入 `exiting` 状态。只要当前处于 `status === 'exiting'`（无论当前正在播心动曲目 R3 还是手动插播 X），在插播队列为空后的下一次切歌时须走「退出收尾」路径并基于 `exiting.originalContext` 恢复原列表；尤其在 `random` 模式下，必须用 `originalContext.musicId` 定位 `playedList`，避免拿 R3 的 ID 查找返回 `-1` 后跳回 `playedList[0]`。同时在 `getNextPlayMusicInfo()`、`playNext()`、`playPrev()` 中把心动模式判定放到 `playInfo.playerListId` 非空检查之前，确保空播启动（`playerListId === null`）可以完全独立运行。
5. **[usePreloadNextMusic.ts](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)**：不能仅依赖 `watch(() => appSetting['player.togglePlayMethod'])`。当用户切回**进入心动前的同一种普通模式**时，该设置值没有变化，旧的心动预加载候选不会被清除。必须同时监听心动会话变更、退出及队列替换事件来使旧候选失效。

### 选曲优先级与历史指针规则

空播启动时 `playInfo.playerListId` 为 `null`，而现有 [getNextPlayMusicInfo()](../src/renderer/core/player/action.ts)、[playNext()](../src/renderer/core/player/action.ts) 与 [playPrev()](../src/renderer/core/player/action.ts) 都会先校验 `if (!playInfo.playerListId)` 并直接停止/返回。因此三处方法必须把心动模式判断前置，统一按以下顺序分流：

1. **手动插播 `tempPlayList`**（仅 `getNextPlayMusicInfo()` 与 `playNext()`）。
2. **心动模式活跃会话**（`active` / `exhausted`，不依赖 `playerListId`）：上一首沿心动历史回退；下一首/预加载优先走回退后可前进的历史项，其次取心动待播队列中仍然可用的歌曲。
3. **心动模式退出收尾恢复**（仅判断 `status === 'exiting'`，不限定 `playMusicInfo.playSource === 'heart'`，从而兼容「播放 R3 时插播 X 再退出，R3 → X → 恢复原列表」场景）。此处须区分只读预览与实际切歌：
   - **`getNextPlayMusicInfo()`（供预加载调用）保持纯只读**：只按 `exiting.originalContext` 计算并返回恢复后的下一首候选歌曲，**不得**提前将状态从 `exiting` 切回 `idle`、不得修改 `playedList` / `playInfo`、也不得调用停止播放；
   - **`playNext()` / `playPrev()`（实际切歌）** 才提交恢复并归 `idle`；若 `originalContext.listId == null` 或原列表已不存在，则停止播放并回到 `idle`。
4. **普通播放列表 `playInfo.playerListId` 非空检查**。
5. **原有普通播放逻辑**。

示例中，原列表为 `A → B → C → D`，用户在 B 开启心动模式。B 已在播放中，直接写入 `history[0]` 且不重播，接着播放 R1、R2、R3。在 R1 期间插播 X，顺序变为 `B → R1 → X → R2 → R3`。X 沿用 LX 的临时插播规则，不写入心动历史。在 R2 按上一首回到 R1，在 R1 再按上一首回到种子 B（`history[0]`），到达起点后不再跳回原歌单；在 R1 按下一首回到 R2。

- **`playAttemptId` 全链路绑定与异步事件幂等。** 现有 [usePlayerEvent.ts](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts) 的 `playerPlaying` / `playerError` 事件**不携带歌曲 ID 或播放编号**，暂停恢复与缓冲恢复也会再次触发 `playerPlaying`，`onError` 则会同时派发 `error` 与 `playerError`。因此仅在消费端对比 `lastCommittedAttemptId` 仍可能把旧歌曲 A 的迟到事件误提交给新歌曲 B。必须将单调递增的 `playAttemptId` 绑定到实际音频资源加载生命周期：
  - 在 [播放器插件](../src/renderer/plugins/player/index.ts) 的 `setResource(src, attemptId)` 中记录 `activeResourceAttemptId`，在 `setStop()` 中清零为 `null`；将 `activeResourceAttemptId` 作为可选尾参透传到 [usePlayerEvent.ts](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts) 与 [appEvent.ts](../src/renderer/event/appEvent.ts) 的 `playerPlaying(attemptId)` / `playerError(errCode, attemptId)`。
  - 所有异步回调——包括 [action.ts](../src/renderer/core/player/action.ts) 的 URL 获取与延迟切歌、[usePlayEvent.ts](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts) 的加载超时与错误重试、[usePlayProgress.ts](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts) 的缓冲卡死跳过——在发起时捕获本次 `playAttemptId`，触发时严格校验 `eventAttemptId === currentPlayAttemptId`；旧播放尝试产生的迟到成功、错误或超时回调一律直接失效丢弃。
  - 历史提交同时满足 `eventAttemptId === pendingTrack.playAttemptId && eventAttemptId !== lastCommittedAttemptId`（新选种子提交为 `history[0]`），随后记录 `lastCommittedAttemptId`。暂停恢复、缓冲恢复、历史回退与历史前进均不会重复追加历史。
  - 若 `pendingTrack` 加载或播放失败，不写入 `history`；在暂停或未开启自动跳过时点击「上一首」，直接回到 `history[historyIndex]`（即上一首成功播过的 R1，而非跳过 R1 回到 B）。若 `isSeed === true` 的新选种子本身失败，历史保持为空，等待用户重试或自动切至推荐队列。
  - 同一个 `playAttemptId` 触发多次错误事件时（校验 `eventAttemptId === currentPlayAttemptId` 且对比 `lastFailedAttemptId`），只计为 **1 次** 最终播放失败。
- 前进、回退不重新请求推荐。
- `peekNext()` 只查看下一首候选，`consumeNext()` 在实际切歌时消费一次。预加载与切歌使用同一套优先级。切歌前复查用户插播、会话有效性和最新不喜欢规则。
- 插播、退出、切换种子或换一批后使旧预加载候选失效。连续切歌、自然结束与错误跳过同时触发时，避免同一播放事件重复消费队列。
- `playMusicInfo` 描述当前输出（含 `playSource`），`playInfo.playerListId` 和 `playerPlayIndex` 仍能定位原列表。心动歌曲不使用虚构的持久化列表 ID。
- 心动推荐不写入普通随机历史 `playedList`，不覆盖原列表进度、封面或时长。
- 保留暂停、恢复、系统媒体键、全局快捷键、托盘、开放 API、定时停止和现有换源行为。定时停止优先，迟到的网络响应不能自行恢复播放。

### 退出与恢复

在 R3 播放时选择退出，会话进入 `exiting` 状态，R3（以及其后已排入 `tempPlayList` 的手动插播 X）继续按优先级播完；待插播队列为空后下次切歌（无论当时 `playSource` 是 `'heart'` 还是 `'temp'`）按 `originalContext` 恢复原列表并归 `idle`。预加载调用 `getNextPlayMusicInfo()` 仅做只读候选预览，不提前执行退出恢复或停止播放。如果原列表为顺序播放且未改变，下一首为 C。用户直接点播另一首时立即回到 `idle` 并按新点播执行。用户明确选择普通模式时，以新选择为准。

| 原播放方式 | 退出后当前曲目自然结束时 |
| --- | --- |
| 列表循环 | 从原歌曲的下一首继续，原歌曲为末首时回到列表开头 |
| 随机播放 | 恢复原随机播放历史（以 `originalContext.musicId` 定位），再由原随机逻辑选曲 |
| 顺序播放 | 从原歌曲的下一首继续，原歌曲为末首时停止 |
| 单曲循环 | 回到原歌曲并循环 |
| 单曲播放 | 停止 |

优先按原列表 ID 和歌曲 ID 重新定位，处理用户在心动播放期间的排序或删除。原歌曲已删除时根据仍有效的位置恢复，无法可靠确定、原列表已删除或本来没有原列表时停止。应用退出时丢弃心动会话，下次启动沿用 [原有恢复逻辑](../src/renderer/core/useApp/useDataInit.ts)。

## 续播与异常

### 自动补充与错误熔断

以下均为首版客户端建议值，暂不增加用户设置项。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `count` | 20 | 沿用已验证的请求参数，接收完整结果 |
| `refillThreshold` | 10 | 剩余未播候选少于 10 首时触发后台补充 |
| `maxRefillAttempts` | 2 | 每轮至多发起两次推荐请求，包含首次 |
| `requestTimeout` | 15 秒 | 单次请求超时 |
| `maxConsecutivePlayErrors` | 3 | 开启自动跳过后，连续三首播放失败时暂停自动跳过 |

1. 在实际消费队列时检查剩余量。低于阈值时只启动一轮补充，不在每次播放进度更新或预加载时发请求。
2. 每轮首次请求沿用原始 `songId` 和 `startMusicId`。按会话去重后有新内容就追加至末尾。补充后仍不足 10 首时不立即递归请求。
3. 请求成功但无新增时，若存在最近实际播放过的有效推荐歌曲，允许用它同时替换两个歌曲参数再试一次。此策略只是一项有限尝试，实测没有证明滚动种子更有效。
4. 再无新内容时进入 `exhausted`。网络异常、登录失效或业务拒绝时停止本轮自动请求，保留已缓存内容，提示对应的恢复操作。已有内容播放完且无有效补充时退出并恢复原列表。
5. 每个会话同时最多一个推荐请求。同一操作合并在途请求。更换种子、换一批、退出、注销或切换账号时取消旧请求，并在写入队列前复核会话和请求身份。预加载只查看候选，不启动额外推荐请求。

**统一 3 处错误自动跳过熔断链路。** LX 中触发错误自动跳过 `playNext(true)` 的入口共有 3 处；须在 `playNext(isAutoToggle, options)` 上显式区分自然结束与错误跳过（如 `{ isErrorSkip?: boolean }`），全部接入同一套连续失败计数器：

1. [action.ts](../src/renderer/core/player/action.ts)：取播放 URL 失败后的 5 秒延迟切歌与 100 秒加载超时（该路径只派发 `window.app_event.error()`，**不会触发 `<audio>` 的 `playerError`**，`usePlayEvent.ts` 收不到）；
2. [usePlayEvent.ts](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts)：25 秒加载超时与音频 `playerError`；
3. [usePlayProgress.ts](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)：缓冲卡死超时跳过。

任一首成功触发 `playerPlaying` 后清零计数。同一 `playAttemptId` 触发多次错误事件（如 `error` 与 `playerError` 同发）只计为 1 次最终失败。连续错误跳过达到 3 次时暂停自动跳过并提示「请检查自定义音源」，避免未配置音源或音源宕机时每 5 秒刷完整个心动队列。

**手动换一批。** 当前歌曲、播放历史、去重记录和稍后播放队列均保留。新一批完成解析且存在有效新候选后，才替换未播放的心动队列。若失败或没有新增，保留原待播内容并允许重试。

### 异常与用户反馈

| 场景 | 处理方式 |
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

下列新增路径是拟议结构。现有文件使用仓库相对链接，方便从方案跳转到实现位置。

### 拟新增模块

| 路径 | 职责 |
| --- | --- |
| `src/common/types/heartMode.d.ts` | 定义账号展示、推荐数据、业务错误和 IPC 类型 |
| `src/common/utils/wyCrypto.js` | 提取已有网易云请求辅助逻辑，供主进程与原 SDK 共用 |
| `src/main/modules/netease/index.ts` | 组织账号与推荐服务，管理生命周期 |
| `src/main/modules/netease/auth.ts` | 获取二维码、轮询、`Set-Cookie` 提取、校验账号、退出登录 |
| `src/main/modules/netease/session.ts` | 基于 Electron 43 异步 `safeStorage` 读写和清理登录态，隔离账号缓存 |
| `src/main/modules/netease/request.ts` | 复用 `@common/utils/request.ts`（含代理），封装 `eapi`/`weapi`、手动解析、`{ retryNum: 0, maxRedirect: 0 }`、超时和取消 |
| `src/main/modules/netease/heartMode.ts` | 识别当前账号红心歌单、空播随机取种、发起心动推荐请求、带 Cookie 批量补全缺失详情 |
| `src/main/modules/winMain/rendererEvent/netease.ts` | 注册专用 IPC，校验主窗口调用方和输入 |
| `src/renderer/utils/musicSdk/wy/heartMode.ts` | 复用 `musicDetail.js` 转换逻辑生成 `LX.Music.MusicInfoOnline`、按外层 ID 还原顺序、接入 `hasDislike` 与 `unwrapMusicInfo`（不发详情网络请求） |
| `src/renderer/store/heartMode/state.ts`、`action.ts` | 心动会话的响应式状态和更新操作 |
| `src/renderer/core/player/heartQueue.ts` | 管理候选、两类种子入历史、`pendingTrack`、`playAttemptId` 幂等提交与错误去重、去重集合、预览和消费（纯逻辑，无路径别名依赖） |
| `src/renderer/core/player/heartMode.ts` | 协调启动（含歌单入口与空播随机取种）、切换种子、补充、换一批、退出和恢复 |
| `src/renderer/components/common/NeteaseLoginModal.vue` | 扫码弹窗、状态反馈、刷新、取消与局部键盘焦点管理 |
| `src/renderer/components/common/HeartModeQueueModal.vue` | 查看心动队列、曲目操作与局部键盘焦点管理 |
| `src/renderer/views/Setting/components/NeteaseAccount.vue` | 展示账号、可用状态和登录管理入口 |

### 现有接入点

| 接入点 | 计划调整 |
| --- | --- |
| [请求辅助逻辑](../src/renderer/utils/musicSdk/wy/utils/crypto.js)、[歌曲详情](../src/renderer/utils/musicSdk/wy/musicDetail.js)、[网易云 SDK](../src/renderer/utils/musicSdk/wy/index.js) | 复用加密与 `filterList` 逻辑，保留原有接口兼容性；修复 `musicDetail.js` 第 22 行 `privilege` 缺项抛错 |
| [主进程请求封装](../src/common/utils/request.ts) | 复用全局代理配置；网易云调用层显式传 `{ retryNum: 0, maxRedirect: 0 }` 并自行处理响应解析 |
| [IPC 名称](../src/common/ipcNames.ts)、[主窗口事件注册](../src/main/modules/winMain/rendererEvent/index.ts)、[渲染进程 IPC](../src/renderer/utils/ipc.ts) | 增加专用账号、红心随机取种及推荐（含补全）操作 |
| [播放器核心](../src/renderer/core/player/action.ts)、[状态](../src/renderer/store/player/state.ts)、[状态更新](../src/renderer/store/player/action.ts)、[类型](../src/renderer/types/player.d.ts) | 增加 `playSource` 与 `isVirtualPlay()`；接入上一首、下一首、`exiting` 退出收尾恢复（兼容插播收尾与预加载只读）、直接点播退出和 `playAttemptId` 绑定/URL 失败熔断 |
| [播放器插件](../src/renderer/plugins/player/index.ts)、[播放器事件桥接](../src/renderer/core/useApp/usePlayer/usePlayerEvent.ts)、[应用事件](../src/renderer/event/appEvent.ts) | 在 `setResource(src, attemptId)` 记录 `activeResourceAttemptId`、`setStop()` 清零，作为可选尾参透传至 `playerPlaying` / `playerError` |
| [预加载](../src/renderer/core/useApp/usePlayer/usePreloadNextMusic.ts)、[播放事件](../src/renderer/core/useApp/usePlayer/usePlayer.ts)、[错误处理](../src/renderer/core/useApp/usePlayer/usePlayEvent.ts) | 复用候选，监听心动会话变更失效预加载，禁止 `random` 切换污染 `playedList`，统一校验 `playAttemptId` 并接入错误跳过熔断 |
| [进度保存](../src/renderer/core/useApp/usePlayer/usePlayProgress.ts)、[列表监听](../src/renderer/core/useApp/usePlayer/useWatchList.ts) | 接入 `isVirtualPlay()` 保护原播放进度与避免收藏误切歌；将缓冲卡死跳过校验 `playAttemptId` 并接入熔断 |
| [播放模式按钮](../src/renderer/components/common/TogglePlayModeBtn.vue)、[模式切换](../src/renderer/utils/compositions/useNextTogglePlay.ts)、[图标](../src/renderer/components/layout/Icons.vue) | 展示心动状态与空播入口，注意隔离 [PlayDetail 控制栏](../src/renderer/components/layout/PlayDetail/components/ControlBtns.vue) 的后代按钮样式，切换普通模式时先结束心动会话 |
| [在线歌单详情页](../src/renderer/views/songList/Detail/index.vue)、[歌单详情操作](../src/renderer/views/songList/Detail/action.ts)、[歌单数据操作](../src/renderer/store/songList/action.ts) | 对 `source === 'wy'` 且非空的歌单头部增加「心动播放」按钮；随机抽种复用定义在 `store/songList/action.ts` 的 `getListDetailAll(id, 'wy')` 覆盖完整歌单 |
| [我的列表菜单](../src/renderer/views/List/MyList/useMenu.js) | 保留列表级右键「心动播放」入口；点击后通过异步 `getListMusics(listId)` 读取完整列表再选种校验 |
| [在线歌曲菜单](../src/renderer/components/material/OnlineList/useMenu.js)、[本地歌曲菜单](../src/renderer/views/List/MusicList/useMenu.js)、[下载列表菜单](../src/renderer/views/Download/useMenu.js) | 提供有效网易云单曲入口（含 `LX.Download.ListItem` 解包），保存右键目标的稳定身份 |
| [Modal.vue](../src/renderer/components/material/Modal.vue)、[Popup.vue](../src/renderer/components/base/Popup.vue)、[PopupBtn.vue](../src/renderer/components/material/PopupBtn.vue) | 明确 Esc/焦点恢复在新增弹窗局部实现（或可选 `escClose`），隐藏浮层内容禁用 Tab 焦点并处理动态定位重算 |
| [播放设置](../src/renderer/views/Setting/components/SettingPlay.vue)、[应用入口](../src/renderer/App.vue) | 接入账号管理，统一挂载弹窗，避免不同播放栏重复创建轮询 |
| [语言文件](../src/lang/) | 优先完整维护 `zh-cn.json`，其余语言文件（`zh-tw`、`en-us`、`ko-kr`）同步补齐同 key 避免缺失告警 |
| [依赖与脚本](../package.json)、[锁文件](../package-lock.json) | 同步二维码依赖、测试入口和锁文件 |

## 实施与验收

以下六个阶段的清单保留设计时的验收条件，供后续回归时逐项复查。运行 `npm run test:heart` 检查账号、推荐、队列与播放逻辑。在图形桌面运行 `npm run build && npm run test:heart:electron` 可用隔离的用户目录检查交互与重启。

### 阶段一　账号与请求

- [ ] 提取请求辅助逻辑并回归网易云搜索、歌单和歌词。
- [ ] 基于 [src/common/utils/request.ts](../src/common/utils/request.ts) 实现主进程 `eapi` / `weapi` 请求层（继承 LX 代理、`{ retryNum: 0, maxRedirect: 0 }`、手动 JSON/解密响应解析）与专用 IPC。
- [ ] 实现扫码（含 `https://music.163.com/login?codekey=${unikey}` 拼装与 `803` `Set-Cookie` 提取）、账号验证、红心歌单分页查找、Electron 43 异步 `safeStorage`（`isAsyncEncryptionAvailable` / `encryptStringAsync` / `decryptStringAsync` 及 `shouldReEncrypt` 重加密）存储和退出。接入设置页与登录弹窗。
- [ ] 验证扫码过期、取消、刷新和旧结果迟到。分别验证重启后安全恢复和 Linux `basic_text` 下仅保留内存会话。注销后凭据与账号缓存均清空。

### 阶段二　推荐数据与详情补全

- [ ] 按实测结构建立去标识化样本（含云盘歌曲 `item.pc`、缺失 `songInfo`/`privilege`、业务码 400、空数组、无效响应、重复条目和详情乱序）。
- [ ] 在主进程实现红心歌单随机取种、推荐请求和**带 Cookie 的 `/api/v3/song/detail` 批量补全**。
- [ ] 修复 [musicDetail.js](../src/renderer/utils/musicSdk/wy/musicDetail.js) `privilege` 缺项抛错，在渲染进程完成 `filterList`、`toNewMusicInfo`、`unwrapMusicInfo` 和 `hasDislike` 过滤。
- [ ] 用 149 个唯一 ID、99 份完整详情的样本验证其余 50 项可补全，完整补全时顺序与推荐标记不变。验证部分失败及歌单外种子。

### 阶段三　队列与会话

- [ ] 实现纯逻辑队列模块（无 `@common/*` / `@renderer/*` 路径别名依赖，便于 `node:test` 直接执行）：队列、两类种子入历史、`pendingTrack`、`playAttemptId` 幂等提交与错误去重、历史指针、会话去重、`exiting` 状态和 `peekNext()`、`consumeNext()`。
- [ ] 实现按剩余曲数自动补充、手动换一批、请求合并和取消。为新请求分配独立标识，防止旧结果覆盖当前队列。
- [ ] 验证连续三次预览不消费歌曲，已播种子回退停在 `history[0]`，新选种子与待播 `pendingTrack` 失败均不污染历史，同一 `playAttemptId` 重复 `playerPlaying` / 多重错误事件幂等。验证重复结果、网络失败、切换种子、退出后旧请求迟到。

### 阶段四　播放器集成

- [ ] 增加 `playMusicInfo.playSource` 与 `isVirtualPlay()`，接入 `useWatchList`、`usePlayProgress`、`usePlayer`、`action.ts`、`usePreloadNextMusic`；在 `plugins/player/index.ts`、`usePlayerEvent.ts`、`appEvent.ts` 绑定并透传 `playAttemptId`。
- [ ] 接入当前歌曲、已下载网易云歌曲解包、指定单曲、歌单入口（当前在播不中断 / 随机选种）和空播红心随机选种启动；确保 `getNextPlayMusicInfo()` 在 `exiting` 下保持纯只读，切歌时按 `status === 'exiting'` 恢复（兼容插播收尾）。
- [ ] 将 `action.ts`、`usePlayEvent.ts`、`usePlayProgress.ts` 三处错误自动跳过统一校验 `playAttemptId` 并接入 `maxConsecutivePlayErrors = 3` 熔断器。
- [ ] 逐一验证五种普通模式的进入、退出收尾和恢复（含 R3 期间插播 X 后退出、X 播完恢复原列表、`exiting` 预加载不提前退出或停止、退出后恢复 `random` 不重播 `playedList[0]`、切回原同模式使预加载失效）。检查收藏不误切歌、不覆盖持久化 `playInfo`、媒体键、托盘、开放 API、歌词、封面、下载和定时停止。

### 阶段五　交互与文案

- [ ] 完成模式图标、播放栏及详情页菜单（隔离 `PlayDetail` 后代按钮样式）、**在线网易云歌单详情页「心动播放」按钮**、**我的列表右键「心动播放」**、在线/本地/下载单曲右键入口、队列面板、换一批和错误恢复。
- [ ] 实现新增弹窗的 Esc 关闭与焦点恢复，处理隐藏浮层内容焦点禁用与定位重算。
- [ ] 优先完善 `zh-cn.json` 并补齐其余语言文件同 key。验证全宽、中宽、迷你三种播放栏，浅色、深色及自定义主题。
- [ ] 实际检查长文案和窄窗口下的裁切、键盘操作、焦点恢复及状态变化。确认关闭面板不结束会话、取消扫码不继续启动。

### 阶段六　回归与交付

- [ ] 使用 Node.js 内置 `node:test` 运行 `tests/heart-mode/`（无别名纯逻辑模块直跑，或经轻量编译执行）。运行自动化测试、类型检查、Lint 和当前平台生产构建。
- [ ] 在当前本机环境用隔离的 Electron 用户数据目录验证真实入口，覆盖空播开启、歌单入口开启、断网、登录失效、快速连续切歌、切源失败触发 3 次熔断、收藏心动歌曲、定时停止、退出和重启。真实账号联调需要重新扫码，不能复用此前实验会话。
- [ ] 检查最终差异、凭据泄漏风险、依赖许可和验证结果。只提交相关内容，推送、合并和发布另行授权。

### 自动化回归清单

实际测试位于 [tests/heart-mode/](../tests/heart-mode/)，使用 Node.js 内置测试运行器和仓库已有的 TypeScript 编译器。表中计划的 `.test.ts` 文件对应同名 `.test.cjs` 文件。被测纯逻辑模块避免依赖 tsconfig 路径别名与 Electron/Vue 运行时，使用合成数据、可控制完成顺序的请求和模拟播放事件，不把真实账号信息或登录凭据写入测试文件。

| 测试文件 | 必须验证的行为 |
| --- | --- |
| `auth.test.ts` | 二维码 URL 拼装、`Set-Cookie` 提取、轮询取消与 `{ retryNum: 0, maxRedirect: 0 }`、过期、旧扫码结果、红心歌单分页、账号归属、注销、`isAsyncEncryptionAvailable` / `shouldReEncrypt` 与 `basic_text` 降级 |
| `recommendation.test.ts` | 红心歌单与歌单外种子、参数映射、HTTP 与业务码分别校验、空数据与错误区分、主进程带 Cookie 补全与云盘歌曲 `item.pc` |
| `normalization.test.ts` | 外层 ID、缺失详情与 `privilege` 缺项不抛错、批量补全乱序、推荐标记为 `false`、重复 ID、`unwrapMusicInfo` 解包、不喜欢过滤 |
| `queue.test.ts` | 多次预览不消费、已播种子与新选种子入历史差异、回退不越界、`pendingTrack` 失败不污染历史、`playAttemptId` 绑定与幂等提交（暂停/缓冲恢复不重复追加，旧曲目迟到事件不误提交新曲目）、跳过、双击指定歌曲、手动插播优先 |
| `refill.test.ts` | 剩余 10 首与 9 首的边界、并发合并、单轮最多两次、整批重复、换一批失败保留旧队列 |
| `playback.test.ts` | 首批失败不打断原播放、五种模式恢复（含 `exiting` 收尾播完 R3 恢复 `random` 不重播 `playedList[0]`）、R3 期间插播 X 后退出且 X 播完正常恢复、`exiting` 预加载纯只读不提前退出或停止、空播 `playerListId === null` 连续切歌/上一首/预加载、收藏心动歌曲触发 `myListUpdate` 不误切歌、不覆盖持久化 `playInfo`、切回原同模式使预加载失效、切歌 A→B 后 A 的迟到 `playerPlaying`/`error`/超时回调被丢弃、同一 `playAttemptId` 多次错误只计 1 次、URL 获取失败 3 次触发熔断、完整歌单与未缓存本地列表选种、空播随机取种、旧请求失效、定时停止和重启 |

`npm run test:heart` 为拟新增入口。其余检查沿用项目现有类型配置和构建脚本。

```sh
npm run test:heart
npx tsc -p src/main/tsconfig.json --noEmit
npx tsc -p src/renderer/tsconfig.json --noEmit
npm run lint
npm run build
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

在 `84b46381` 的未改动代码上，主进程和渲染进程 TypeScript 检查均通过。离线模拟确认，稍后播放消费后无法逐首回退，`playList('temp', 0)` 会清空待插播歌曲，临时列表在单曲循环下会自动重播当前曲目。上述结果用于选择独立队列方案。自动化验收使用模拟账号与合成音频。验证真实推荐需要本人扫码，验证实际歌曲播放还需要可用的 LX 自定义音源。
