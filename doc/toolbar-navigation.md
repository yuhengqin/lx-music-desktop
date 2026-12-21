# LX Music 桌面版顶部栏 UI 改进：导航、刷新与搜索

> **设计与实施方案**　以个人定制版 v0.0.9（Electron 43、Vue 3、vue-router hash、Less CSS Modules）为基线。计划在搜索框左侧新增后退、前进和刷新按钮。搜索沿用单行输入框，把上次搜索、历史、热搜和联想统一到框下浮层。歌曲与歌单标签、来源选择器集中在结果列表左上方。第一节记录现状，后续各节描述目标行为和验收方式。
>
> [项目现状](#一lx-music-desktop-现状) · [目标交互](#二目标交互规格) · [技术设计](#三技术设计) · [实施计划](#四实施计划) · [测试与验收](#五测试与验收) · [风险与边界](#六风险与边界)

## 一、lx-music-desktop 现状

| 方面     | 现状                                                                                                                                                                                      | 本次改进的关注点                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 窗口     | 主窗口 `frame: false`、透明圆角、固定尺寸预设（`windowSizeId`）；`common.controlBtnPosition` 在 macOS 默认 `left`（窗口按钮在侧栏），其他平台默认 `right`                                 | 工具栏本身是拖拽区，需继续保证按钮 / 输入框 `no-drag`                               |
| 工具栏   | `src/renderer/components/layout/Toolbar/index.vue`，高 54px（`@height-toolbar`），`SearchInput + NeteaseAccount + ControlBtns(right)`                                                     | 没有后退 / 前进 / 刷新入口                                                           |
| 搜索框   | `material/SearchInput.vue` 已有单行输入、下拉候选、键盘导航、清空和粘贴。`Toolbar/SearchInput.vue` 在非搜索页提供上次搜索、历史和热搜，输入后请求联想 | 当前宽 35%、高约 28px。需分离输入框与浮层的外观，统一各页的候选展示 |
| 搜索页   | `views/Search/index.vue` 将返回、搜索来源放在左侧，歌曲和歌单标签靠右。`views/Search/components/BlankView.vue` 在无关键词时另列热搜和历史，并提供清空历史入口 | 将筛选控件靠左成组排列，移走空白页重复的列表，保留历史管理能力 |
| 路由     | `src/renderer/router.ts`，hash 路由，页面：Search、SongList（list / detail）、Leaderboard、List、Download、Setting；`push` 与 `replace` 混用                                              | 没有前进栈，也没有统一的“刷新当前页”入口                                            |
| 返回逻辑 | `views/Search/index.vue` 自维护 `returnPath` 与 `handleBack`；`views/songList/Detail/index.vue` 自维护 `fromName` 返回分支；`PlayBar/*Progress.vue`、`PlayQueue.vue` 等直接 `router.push` | 各自为政，无法支撑全局前进 / 后退                                                   |
| 页内状态 | 切榜单、换源、切类型、翻页、切筛选都走 `router.replace`                                                                                                                                   | 新历史层必须区分“页内替换”与“页面级导航”                                            |
| 测试     | `tests/search-navigation.electron.cjs`（Electron 端到端，mock 网络）、`tests/heart-mode/*.test.cjs`（node:test + `tests/heart-mode/register.cjs` 加载 TS 源码）                           | 可复用同样的隔离方式新增导航与工具栏测试                                            |

## 二、目标交互规格

### 2.1 布局

```text
顶部栏     [‹] [›] [⟳]   [ 毛不易              ×  搜索 ]            账户  窗口按钮

结果页     [返回]    歌曲    歌单    │  [聚合搜索 ⌄]
                    ━━━━
           #        歌曲名                 艺术家             专辑名        时长
```

顶部栏保持 54px 高。导航组紧邻单行搜索框，账户和窗口按钮沿用现有位置。结果工具栏只在搜索页出现。用户可以直接输入关键词搜索，看到结果后再切换类型或平台，无需重新聚焦输入框。

| 控件                           | 规格                                                                                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 导航按钮（后退 / 前进 / 刷新） | 30×30 命中区，图标 16px，按钮间距 2px；圆角 4px；导航组与搜索框间距 12px                                                                                                          |
| 搜索框                         | 高 30px，宽 `clamp(200px, 24vw, 300px)`，圆角 8px。复用现有占位提示、粘贴和搜索按钮。仅在文本非空时显示清空按钮 |
| 搜索浮层                       | 左边缘与输入框对齐，默认等宽，距框底 4px，独立的 8px 圆角、主题背景和阴影。最大高度取 50vh 与下方可用空间的较小值，列表内部滚动 |
| 结果工具栏                     | 返回、歌曲 / 歌单、来源选择器从左到右排列。选中标签带主题色下划线，来源选择器显示当前值和下拉箭头，省去可见的「搜索来源」前缀 |
| 颜色 / 状态                    | hover 背景 `var(--color-primary-alpha-900)`；active / 选中用 `var(--color-primary)`；disabled `opacity: .35`、`cursor: default`；`focus-visible` 2px `var(--color-primary)` 描边 |

### 2.2 控件行为

| 控件   | 显示条件                                            | 可用条件                           | 点击行为                                                 |
| ------ | --------------------------------------------------- | ---------------------------------- | -------------------------------------------------------- |
| 后退   | 始终                                                | `canGoBack`（栈内多于 1 条）       | 回到栈中上一页，精确恢复其 `fullPath`（含查询参数）      |
| 前进   | 始终                                                | `canGoForward`（前进栈非空）       | 回到后退前的页面                                         |
| 刷新   | 始终；设置项 `common.showRefreshBtn = false` 时隐藏 | 当前页已注册刷新处理器且不在刷新中 | 重新拉取当前页数据；按钮旋转 720°、1s；成功 / 失败轻提示 |
| 搜索框 | 始终 | — | 聚焦或输入时展示候选，提交后收起浮层并进入或更新结果页，详见 2.4 |

### 2.3 导航语义

- **页面级导航**（`push`）用于进入新页面，例如从排行榜发起搜索或从结果页打开歌单详情。新页面入栈并清空前进栈。3.1 的 `key` 用于去重。
- **页内替换**（`replace`）用于在搜索页换关键词、换源、切类型或翻页，也适用于切榜单和切筛选。只更新当前条目，保留前进栈。
- **后退 / 前进**：在双栈间移动当前页，不新增历史；目标页的完整 `fullPath` 被恢复，因此搜索关键词 / 来源 / 类型 / 页码、榜单来源与 ID、歌单来源与 ID 都能还原。
- **刷新**：不改变历史栈、不清空搜索框草稿、不打断播放；刷新期间保留旧数据，成功后整体替换，失败保留旧数据并提示。
- **重启**：历史不持久化。启动时由 `useApp` 的初始 `router.replace` 进入上次页面，栈内只有当前页，后退 / 前进均为禁用态。

### 2.4 搜索浮层与结果筛选

#### 聚焦和输入

浮层锚定在搜索框正下方，覆盖页面内容。展开、收起和候选数量变化时，工具栏高度、下方控件位置和页面滚动位置都保持不变。

```text
聚焦空输入框                       输入关键词
[ 搜索歌曲、歌手或歌单   搜索 ]    [ 毛不                ×  搜索 ]

┌─────────────────────────────┐    ┌─────────────────────────────┐
│ 上次搜索                    │    │ 毛不易                      │
│   林俊杰                    │    │ 毛不易 消愁                 │
│ 历史搜索                    │    │ 毛不易 平凡的一天           │
│   周杰伦                    │    └─────────────────────────────┘
│ 热门搜索                    │
│   平凡之路                  │
├─────────────────────────────┤
│              清空搜索历史   │
└─────────────────────────────┘
```

| 操作 | 浮层内容与行为 |
| --- | --- |
| 在非搜索页聚焦（含 `focusSearchInput`） | 全选保留的上次关键词，依次显示「上次搜索」「历史搜索」「热门搜索」。保留的关键词在用户编辑前不触发联想 |
| 在搜索页聚焦空输入框，或删空草稿 | 显示历史和当前来源的热搜。空白页只保留搜索提示，不再重复展示这两组内容 |
| 输入非空关键词，或在结果页聚焦已有关键词 | 用实时联想替换全部分组。编辑草稿期间不刷新结果，点击搜索按钮提交输入文本 |
| 点击清空按钮 | 清空文本、保持焦点并展开可用分组。在搜索页沿用清空结果的行为，保留类型和来源。清空输入不会删除搜索历史 |
| 按 Esc 或点击浮层和输入框以外的区域 | 收起浮层，保留草稿，不提交候选。再次点击输入框可重新展开 |

- 分组标题只显示一次。遵守 `search.isShowHistorySearch` 和 `search.isShowHotSearch`，隐藏没有内容的组。无候选时关闭浮层，联想失败仍可直接搜索。
- 「上次搜索」恢复本次运行中保留的完整查询。历史组跳过与它重复的关键词。离开搜索页时，`odc.isAutoClearSearchInput` 控制输入文本，`odc.isAutoClearSearchList` 独立控制是否保留「上次搜索」，进入歌单详情再返回仍需恢复原结果。
- 保留右键移除单条历史。原空白页的「清空搜索历史」移至浮层内、候选列表外，仅在启用历史且有记录的分组视图中显示。清空历史不删除「上次搜索」或热搜。
- 候选过长时单行省略，悬停可读全文。上下键只移动候选高亮，首次展开不预选。Enter 有高亮时选中该项，否则提交输入文本。输入为空且未选中候选时，按 Enter 或点击搜索按钮只聚焦并展示可用分组。中文输入法组词期间，方向键和回车交给输入法处理。

#### 提交和切换结果

- 从其他页面提交新关键词、历史、热搜或联想，默认使用「聚合搜索」。在搜索页继续搜索沿用当前来源和类型，新关键词从第一页显示。「上次搜索」按保存的页码恢复。
- 「歌曲」「歌单」始终在结果列表上方并排显示，右侧紧接独立的来源下拉框。两者都不进入联想列表。切换任一项，保留已提交的关键词和另一项选择，立即从第一页重新查询。
- 例如，搜索「毛不易」后从聚合搜索切到一个平台，再点「歌单」，应查询该平台的「毛不易」歌单。平台名称按现有设置显示原名或别名。聚合歌曲行内的播放来源和音质选择仍只影响该行，不改变搜索范围。

### 2.5 快捷键

| 动作       | 快捷键                                 | 说明                                                                                                                                                             |
| ---------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 后退       | macOS `Cmd+[`；Windows / Linux `Alt+←` | 输入框聚焦时仍生效（带修饰键，不冲突文本编辑）                                                                                                                   |
| 前进       | macOS `Cmd+]`；Windows / Linux `Alt+→` | 同上                                                                                                                                                             |
| 刷新当前页 | `F5`；macOS 兼容 `Cmd+R`               | 主进程用 `webContents.on('before-input-event')` 拦截（或移除默认菜单的 reload 角色），再派发给渲染进程执行 `refreshCurrentView()`，避免触发 Electron 整页 reload |
| 聚焦搜索框 | 现有 `focusSearchInput`                | 不改                                                                                                                                                             |

快捷键在工具栏导航组件挂载时注册、卸载时注销；同时加入 `src/common/hotKey.ts` 的本地快捷键配置，便于用户在设置中修改。带修饰键的后退 / 前进快捷键在输入框聚焦时仍可生效；`F5` 等无修饰键按键在输入框、文本域和可编辑区域中忽略。

## 三、技术设计

### 3.1 导航历史

新增 `src/renderer/core/navigation/history.ts`（纯逻辑，可单测）与 `src/renderer/core/navigation/index.ts`（与 vue-router 对接）。

```ts
export interface NavEntry {
  fullPath: string
  name: string
  key: string
  query: Record<string, string | string[] | null>
}

export interface NavHistoryState {
  back: NavEntry[]      // index 0 为当前页，1.. 为更早页面
  forward: NavEntry[]   // index 0 为下一个前进页
  limit: number         // 默认 30
}
```

纯函数核心 `createNavHistory(limit = 30)`：

| 方法                             | 行为                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `record(entry, 'push')`          | `entry.key` 与当前页相同：只更新当前条目（去重，不新增）；不同：插入 index 0、清空 `forward`、超过 `limit` 丢弃最旧 |
| `record(entry, 'replace')`       | 只更新当前条目（`back[0]`），栈长度与 `forward` 不变                                                                |
| `back()`                         | `canGoBack` 时把 `back[0]` 移到 `forward[0]` 之前，返回新的 `back[0]`；否则返回 `null`                              |
| `forward()`                      | 对称操作                                                                                                            |
| `canGoBack()` / `canGoForward()` | `back.length > 1` / `forward.length > 0`                                                                            |
| `clear()` / `snapshot()`         | 重置 / 导出只读状态                                                                                                 |

**`key` 定义**（用于去重与识别“同一页面”）：

| 路由 `name`                     | `key` 组成             | 说明                                          |
| ------------------------------- | ---------------------- | --------------------------------------------- |
| `Leaderboard`                   | `source + boardId`     | 切榜单 / 换源目前是 `replace`，只更新当前条目 |
| `Search` | `text + source + type` | `key` 用于 `push` 去重。页内换词、切来源、切类型和翻页显式使用 `replace`，即使 `key` 改变也不入栈 |
| `SongListDetail`                | `source + id`          | 从搜索或歌单列表进入时各记一条                |
| `SongList`                      | `route.name`           | 筛选、排序、翻页都是 `replace`                |
| `List` / `Download` / `Setting` | `route.name`           | 页面内状态不入历史                            |

**与 vue-router 对接**：

- 导出 `nav.push(location)`、`nav.replace(location)`、`nav.back()`、`nav.forward()`、`nav.canGoBack`、`nav.canGoForward`。`push` / `replace` 在调用 router 前写入 `pending = 'push' | 'replace'`；`back` / `forward` 在算出目标条目后以 `pending = 'history'` 调用 `router.push(target.fullPath)`。
- 在 `router.afterEach((to, from, failure) => ...)` 中消费 `pending`：
  - `pending = 'push'` → `record(toEntry, 'push')`；
  - `pending = 'replace'` → `record(toEntry, 'replace')`；
  - `pending = 'history'` → 不再改栈（`back()` / `forward()` 已改好）；
  - 无 `pending`（守卫重定向、启动恢复、`popstate`）：
    - 若 `to.name` 与当前页相同且 `key` 相同（如 Search / Leaderboard 的 `beforeRouteEnter` 用 `next()` 补默认 query）→ 按 `replace` 更新当前条目；
    - 若 `to.fullPath` 等于 `forward[0].fullPath` → 按前进归位；等于 `back[1].fullPath` → 按后退归位；
    - 否则视为外部跳转：以 `to` 重建栈（只保留当前页）。
- `window.addEventListener('popstate')` 仅作为鼠标侧键 / 系统手势的兜底，与 `afterEach` 的匹配规则一致，避免双触发（用 `pending` 标记 + `fullPath` 比对去重）。

**现有返回逻辑迁移**：

| 位置                                                                                              | 现状                                                                                                   | 改造                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `views/Search/index.vue` `handleBack`                                                             | 比较 `window.history.state.back` 与 `returnPath`，决定 `router.back()` 或 `router.replace(returnPath)` | 改为 `nav.back()`；`canGoBack` 为假时回退到 `router.replace(DEFAULT_SETTING.viewPrevState.url)`；删除 `returnPath` 变量及 `fromResultDetail` 相关分支中只为返回服务的部分 |
| `views/songList/Detail/index.vue` 返回                                                            | 按 `fromName` 与 `previous` 决定 `router.back()` / `router.replace({ name: fromName })`                | 改为 `nav.back()`；无历史时保留现有兜底                                                                                                                                   |
| `PlayBar/*Progress.vue`、`PlayQueue.vue`、`views/songList/List/components/*.vue` 等 `router.push` | 直接调用 router                                                                                        | 保留 `push` 语义，但统一改走 `nav.push`（或依赖 `afterEach` 兜底识别）                                                                                                    |
| 搜索提交与页内筛选 | `Toolbar/SearchInput.vue` 区分从其他页面进入和页内换词。搜索页的来源、类型、页码分别由结果页及两个列表更新 | 从其他页面进入用 `nav.push`。搜索页内换词、清空结果、换源、切类型、翻页用 `nav.replace`。仅聚焦、编辑、浏览或关闭候选不导航 |
| 其他页内 `router.replace` | 切榜单、筛选等 | 改变 `key` 的页内操作显式用 `nav.replace`，只有同页同 `key` 的替换可沿用 `afterEach` 的识别规则 |

### 3.2 刷新机制

新增 `src/renderer/utils/compositions/useRefresh.ts`：

```ts
type RefreshHandler = () => void | Promise<void>

const handlers = new Map<string, RefreshHandler>()
export const refreshing = ref(false)

export const useRefreshable = (name: string, handler: RefreshHandler) => {
  onMounted(() => { handlers.set(name, handler) })
  onBeforeUnmount(() => { if (handlers.get(name) === handler) handlers.delete(name) })
}

export const canRefresh = (name: string) => handlers.has(name)

export const refreshCurrentView = async(name: string) => {
  if (refreshing.value) return
  const handler = handlers.get(name)
  if (!handler) return
  refreshing.value = true
  try {
    await handler()
    // 成功轻提示
  } catch (error) {
    // 失败提示：刷新失败，请检查网络
  } finally {
    refreshing.value = false
  }
}
```

各页面处理器（只注册当前页，`View.vue` 每次只挂载一个路由组件）：

| 页面                 | 刷新动作                                                                                     | 复用接口                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Leaderboard          | 重新拉取榜单列表；用 `isRefresh = true` 跳过缓存重拉当前榜单当前页                           | `store/leaderboard/action.ts` 的 `getBoardsList`、`getListDetail(id, page, true)` |
| Search | 按已提交的 `text / source / type / page` 重新查询对应的歌曲或歌单，不提交草稿 | `views/Search/MusicList/useList.ts`、`SongListList/useList.ts` 的 `search()` |
| SongList 列表 / 详情 | 用 `isRefresh = true` 重新拉当前页；保留旧数据直到新数据返回                                 | `store/songList/action.ts`                                                        |
| List（我的列表）     | 重新读取当前本地列表 / 收藏数据                                                              | `store/list` 现有 action                                                          |
| Download             | 重新读取下载列表                                                                             | `store/download`                                                                  |
| Setting              | 不注册                                                                                       | 刷新按钮禁用，tooltip 说明当前页不可刷新                                          |

交互与并发：

- 点击刷新前做 800ms 频控；`refreshing` 期间按钮禁用并播放旋转动画（CSS `@keyframes` 旋转 720°，1s linear），避免重复请求。
- 请求带递增序号或 `AbortController`，过期响应丢弃；失败保留旧列表并 toast，不清空页面。
- 刷新不改路由、不清空搜索框草稿、不影响播放栏。

### 3.3 工具栏组件与样式

```text
src/renderer/components/layout/Toolbar/
  index.vue          导航组（NavButtons）+ 搜索框（SearchInput）；原有账户与窗口按钮保持不变
  NavButtons.vue     后退 / 前进 / 刷新（新增）
  SearchInput.vue    聚焦、草稿、候选分组、搜索提交与恢复
  NeteaseAccount.vue 现有账户（不变）
  ControlBtns.vue    现有窗口按钮（不变）
```

- `Toolbar/index.vue`：保持现有 `display: flex; align-items: center; height: @height-toolbar; padding-left: 15px; -webkit-app-region: drag;`，在 `SearchInput` 之前插入 `NavButtons`。导航组与搜索框均 `no-drag`；全屏时整条工具栏 `no-drag`（保持现有逻辑）。`NeteaseAccount` 的 `margin-left: auto` 保留，账户与窗口按钮继续靠右，位置与行为不变。
- `material/SearchInput.vue` 按 2.1 调整尺寸。以固定高度的输入区为定位参照，浮层绝对定位，使用 `top: calc(100% + 4px)` 和 `width: 100%`。浮层连同滚动区均为 `no-drag`，不受工具栏高度裁切。焦点在输入框与清空历史按钮之间移动时保持展开。
- `Toolbar/SearchInput.vue` 统一管理候选。沿用 `historyList`、`removeHistoryWord`、`clearHistoryList` 和 `getList(source)`，非搜索页热搜取 `all`。保留现有协议检查、联想防抖和请求取消。热搜响应须匹配当前来源，联想仍使用 `temp_source`，只接收最新输入的候选。关闭后迟到的结果不得重新打开浮层。
- `views/Search/components/BlankView.vue` 只渲染空白提示，移除重复的历史和热搜读取及相关操作。`views/Search/index.vue` 把 `base-tab` 移到来源选择器前，移除撑开两者的自动外边距，继续使用原生 `select`。
- 导航按钮共用一套 `.icon-btn` 样式：30×30、圆角 4px、透明背景、hover `var(--color-primary-alpha-900)`、active `var(--color-primary-alpha-800)`、disabled `opacity: .35`、`transition: background-color .2s`。
- 刷新旋转：给图标 `svg` 加 `refreshing` 类名，`animation: toolbar-spin 1s linear`（`to { transform: rotate(720deg) }`）。

### 3.4 可访问性与国际化

- 每个图标按钮提供 `aria-label` 与 `title`；禁用用原生 `disabled` 属性；`focus-visible` 2px 主题色描边。
- 沿用 `combobox`、`listbox` 和 `option`。`aria-expanded` 与浮层可见状态一致，`aria-controls` 指向候选列表，`aria-activedescendant` 只引用当前高亮项。分组使用带名称的 `group`，切换候选集时重置高亮，键盘移动时让高亮项保持可见。
- 「清空搜索历史」使用可通过 Tab 到达的独立按钮，不嵌入 `option`。删除后若按钮消失，将焦点还给输入框。来源选择器用 `search__source` 提供无障碍名称，结果标签保留选中状态和可见焦点。
- 复用 `back`、`search__previous`、`history_search`、`search__hot_search`、`history_clear` 等现有翻译。导航与刷新新增 `forward`（前进）、`refresh`（刷新）、`refresh_success`（已更新当前内容）、`refresh_failed`（刷新失败，请检查网络情况）、`refresh_unavailable`（当前页面不支持刷新），同步 `src/lang/zh-cn.json`、`zh-tw.json`、`en-us.json`、`ko-kr.json`。

### 3.5 可选设置项

| 设置键                  | 类型    | 默认   | 说明                                                               |
| ----------------------- | ------- | ------ | ------------------------------------------------------------------ |
| `common.showRefreshBtn` | boolean | `true` | 为 `false` 时隐藏刷新按钮，搜索框自动左移补位                      |

涉及 `src/common/types/app_setting.d.ts`、`src/common/defaultSetting.ts`、`src/renderer/views/Setting/components/SettingBasic.vue`。作为 Phase 4 可选项，不影响首版。

## 四、实施计划

| 阶段                     | 范围                                                  | 主要文件                                                                                                                                                                                                                         | 完成标准                                                                                          |
| ------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Phase 1 导航历史         | 双栈核心、路由对接、后退 / 前进按钮、现有返回逻辑迁移 | 新增 `core/navigation/history.ts`、`core/navigation/index.ts`、`Toolbar/NavButtons.vue`；修改 `Toolbar/index.vue`、`views/Search/index.vue`、`views/songList/Detail/index.vue`、`router.ts`                                      | 任意页面跳转后前进 / 后退可用且状态正确；换源 / 翻页 / 切榜单不产生历史；原 Search 返回行为不回归 |
| Phase 2 刷新             | 刷新注册表、各页处理器、旋转动画、频控与提示          | 新增 `utils/compositions/useRefresh.ts`；修改 `Toolbar/NavButtons.vue`、`views/Leaderboard/index.vue`、`views/Search/MusicList/*`、`views/Search/SongListList/*`、`views/songList/*`、`views/List/*`、`views/Download/index.vue` | 各主要页面刷新能拿到新数据；刷新中不可重复点击；失败保留旧数据并提示                              |
| Phase 3 工具栏与搜索 | 导航组布局、候选浮层、空白页和结果筛选 | 修改 `Toolbar/index.vue`、`Toolbar/SearchInput.vue`、`material/SearchInput.vue`、`views/Search/index.vue`、`views/Search/components/BlankView.vue`、`tests/search-navigation.electron.cjs` | 满足 2.1 和 2.4，浮层不挤压页面，历史管理可用，筛选后关键词和返回路径正确 |
| Phase 4 增强（可选）     | 快捷键、`common.showRefreshBtn`                       | `common/hotKey.ts`、`utils/keyBind.ts`、`common/types/app_setting.d.ts`、`common/defaultSetting.ts`、`views/Setting/components/SettingBasic.vue`                                                                                 | 快捷键可用且不与输入框冲突；设置项持久化                                                          |

**完整文件清单**

- 新增：`src/renderer/core/navigation/history.ts`、`src/renderer/core/navigation/index.ts`、`src/renderer/utils/compositions/useRefresh.ts`、`src/renderer/components/layout/Toolbar/NavButtons.vue`、`tests/navigation-history.test.cjs`、`tests/toolbar-navigation.electron.cjs`
- 修改：`src/renderer/components/layout/Toolbar/index.vue`、`Toolbar/SearchInput.vue`、`src/renderer/components/material/SearchInput.vue`、`src/renderer/views/Search/index.vue`、`views/Search/components/BlankView.vue`、`views/Search/MusicList/index.vue`、`views/Search/SongListList/index.vue`、`views/songList/Detail/index.vue`、`views/songList/List/index.vue`、`views/Leaderboard/index.vue`、`views/List/MyList/index.vue`、`views/Download/index.vue`、`store/leaderboard/action.ts`、`src/common/hotKey.ts`、`src/common/types/app_setting.d.ts`、`src/common/defaultSetting.ts`、`src/renderer/views/Setting/components/SettingBasic.vue`、`src/lang/{zh-cn,zh-tw,en-us,ko-kr}.json`、`tests/search-navigation.electron.cjs`

## 五、测试与验收

### 5.1 单元测试（`tests/navigation-history.test.cjs`）

沿用 `node --require ./tests/heart-mode/register.cjs --test tests/navigation-history.test.cjs` 的 TS 源码加载方式，覆盖：

1. 初始只有当前页：`canGoBack === false`、`canGoForward === false`；
2. `push` 新页面：入栈、清空前进栈；
3. `push` 相同 `key`：不新增条目，只更新 `fullPath`；
4. `replace` 不同 query：只更新当前条目，栈长度不变；
5. 连续 `back` 到最早页后 `canGoBack === false`，期间 `canGoForward === true`；
6. `forward` 恢复页面；此后新 `push` 会清空前进栈；
7. 超过上限（30）丢弃最旧条目；
8. 连续 `push` 相同 `fullPath` 去重；
9. 守卫补全 query（同 `name` 同 `key` 的重定向）不产生新条目；
10. 无 `pending` 的 `popstate` 目标匹配 `forward[0]` / `back[1]` 时正确归位，不匹配时重置栈。

### 5.2 Electron 端到端（`tests/toolbar-navigation.electron.cjs`）

仿照 `tests/search-navigation.electron.cjs` 的隔离方式（临时 `userData` 目录 + mock 网络）：

1. 首次启动进入排行榜：后退、前进禁用，刷新可用；
2. 提交搜索进入结果页：后退可用、前进禁用；
3. 切来源 / 翻页（`replace`）：历史栈长度不变，后退仍回到进入搜索前的页面；
4. 从搜索结果进入歌单详情 → 后退回搜索页（关键词、来源、类型、页码一致）→ 前进回歌单详情；
5. 刷新：让 mock 接口返回不同数据，点击刷新后列表更新，历史栈不变；刷新期间按钮禁用、不会重复请求；接口失败时旧列表保留并出现提示；
6. 布局：导航组与搜索框按 2.1 规格排列；`controlBtnPosition = right` 时窗口按钮位于最右；窄窗口下搜索框缩窄但不溢出；
7. 快捷键：`Cmd+[` / `Cmd+]` / `F5`（或 `Cmd+R`）行为正确，输入框内不误触发。

### 5.3 搜索交互回归（`tests/search-navigation.electron.cjs`）

在现有隔离测试中补充以下场景。

1. 在排行榜和搜索空白页分别聚焦。检查分组顺序、两个显示开关和「上次搜索」去重。热搜只在浮层出现，右键移除、键盘清空历史后重新打开，确认历史更新且其他组不受影响。
2. 输入、快速改词、清空、关闭浮层，模拟旧请求晚到和联想失败。检查没有过期候选，仍可提交关键词。覆盖方向键、Enter、Esc、点击外部、输入法确认和焦点恢复，核对 3.4 的 ARIA 状态。
3. 在窄窗口、深浅主题和长文本下对比展开前后的截图和控件位置。浮层与框等宽，下方列表不移动，滚动候选不带动页面，悬停可读全文。结果类型与来源在左侧相邻，账户和窗口按钮位置不变。
4. 从其他页搜索，切到单一来源并翻页，再换类型。确认关键词、来源保留，页码回到 1。再在页内换词，后退仍回到发起页。「上次搜索」恢复完整条件，另起搜索默认聚合。行内选源不改变搜索条件。

### 5.4 命令与验收清单

- `npm run lint`
- 渲染进程类型检查（按仓库现有方式执行）
- `node --require ./tests/heart-mode/register.cjs --test tests/navigation-history.test.cjs`
- `npm run build` 后运行 `node tests/toolbar-navigation.electron.cjs`（需要图形桌面）
- 运行 `node tests/search-navigation.electron.cjs` 验证 5.3，回归 `tests/heart-mode/*.test.cjs` 确认播放行为不变

## 六、风险与边界

- **`replace` 与 `push` 的语义边界**：现有代码大量用 `replace` 做页内筛选，历史层必须按“`replace` 只更新当前条目”处理，不能简单按 `key` 变化就入栈，否则翻页、换源会污染历史。
- **路由守卫的二次导航**：Search、Leaderboard 的 `beforeRouteEnter` 会 `next` 到同一 path 补默认参数，history 层需识别为同 key 替换，避免多记一条。
- **`popstate` 与自定义栈双触发**：所有程序内导航走 `nav.*` 并带 `pending`；仅鼠标侧键 / 系统手势触发 `popstate`，按 `fullPath` 匹配栈顶归位，匹配失败时以当前页重建栈。
- **Search 页面状态恢复**：删除 `returnPath` 后，搜索结果页的恢复完全依赖栈中保存的 `fullPath`（`text`、`source`、`type`、`page`）以及现有 store 状态；需回归验证从详情页返回时列表与关键词不丢。
- **刷新竞态**：请求序号 / `AbortController` 丢弃过期响应；失败不清空旧数据；刷新期间禁用按钮。
- **无边框窗口拖拽**：工具栏是拖拽区，新增按钮、搜索框都要 `-webkit-app-region: no-drag`；全屏时工具栏取消拖拽。
- **平台差异**：macOS 窗口按钮在侧栏（`controlBtnPosition = left`），Windows / Linux 在工具栏最右；新增导航组后，工具栏原有账户与窗口按钮的顺序和靠右布局要保持两种模式都不错位。
- **改动范围**　仅调整顶部导航、刷新、搜索浮层与结果工具栏。账户、窗口控制、搜索聚合规则和单曲播放来源的行为保持不变。
