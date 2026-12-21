# LX Music 桌面版顶部栏 UI 改进：导航、刷新与搜索

> **文档性质**　设计与实施方案，尚未实现。本次是对主窗口顶部工具栏的一次 UI 改进：在现有搜索框左侧新增后退 / 前进 / 刷新按钮，并调整搜索框的尺寸与视觉，让顶部栏更完整、更易用。方案结合当前仓库（个人定制版 v0.0.9，Electron 43 + Vue 3 + vue-router hash + Less CSS Modules）的工具栏、搜索、路由与页面结构，给出交互规格、模块设计与分阶段实施计划。
>
> [项目现状](#一lx-music-desktop-现状) · [目标交互](#二目标交互规格) · [技术设计](#三技术设计) · [实施计划](#四实施计划) · [测试与验收](#五测试与验收) · [风险与边界](#六风险与边界)

## 一、lx-music-desktop 现状

| 方面     | 现状                                                                                                                                                                                      | 本次改进的关注点                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 窗口     | 主窗口 `frame: false`、透明圆角、固定尺寸预设（`windowSizeId`）；`common.controlBtnPosition` 在 macOS 默认 `left`（窗口按钮在侧栏），其他平台默认 `right`                                 | 工具栏本身是拖拽区，需继续保证按钮 / 输入框 `no-drag`                               |
| 工具栏   | `src/renderer/components/layout/Toolbar/index.vue`，高 54px（`@height-toolbar`），`SearchInput + NeteaseAccount + ControlBtns(right)`                                                     | 没有后退 / 前进 / 刷新入口                                                           |
| 搜索     | `material/SearchInput.vue` 已具备下拉、历史、热搜、联想、键盘导航、清空按钮、粘贴、`focusSearchInput` 快捷键；`Toolbar/SearchInput.vue` 处理与路由的同步、上次搜索与返回页                | 宽度固定 35%、高 28px、圆角 3px；无“空文本点图标只聚焦”以外的缺口，主要改尺寸与视觉 |
| 路由     | `src/renderer/router.ts`，hash 路由，页面：Search、SongList（list / detail）、Leaderboard、List、Download、Setting；`push` 与 `replace` 混用                                              | 没有前进栈，也没有统一的“刷新当前页”入口                                            |
| 返回逻辑 | `views/Search/index.vue` 自维护 `returnPath` 与 `handleBack`；`views/songList/Detail/index.vue` 自维护 `fromName` 返回分支；`PlayBar/*Progress.vue`、`PlayQueue.vue` 等直接 `router.push` | 各自为政，无法支撑全局前进 / 后退                                                   |
| 页内状态 | 切榜单、换源、切类型、翻页、切筛选都走 `router.replace`                                                                                                                                   | 新历史层必须区分“页内替换”与“页面级导航”                                            |
| 测试     | `tests/search-navigation.electron.cjs`（Electron 端到端，mock 网络）、`tests/heart-mode/*.test.cjs`（node:test + `tests/heart-mode/register.cjs` 加载 TS 源码）                           | 可复用同样的隔离方式新增导航与工具栏测试                                            |

## 二、目标交互规格

### 2.1 布局

```text
┌ Toolbar（高 54px）──────────────────────────────────────────────────────────────┐
│ [‹] [›] [⟳]   [ 🔍 搜索音乐、歌手、歌单…              ]                          │
└─────────────────────────────────────────────────────────────────────────────────┘
  导航组（左）        搜索框（弹性宽度）
```

- 导航组与搜索框从左到右相邻排列；搜索框为弹性宽度。工具栏中原有的账户入口与窗口控制按钮保持现状，不在本次改进范围内。
- 尺寸：

| 控件                           | 规格                                                                                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 导航按钮（后退 / 前进 / 刷新） | 30×30 命中区，图标 16px，按钮间距 2px；圆角 4px；导航组与搜索框间距 12px                                                                                                          |
| 搜索框                         | 高 30px，宽 `clamp(200px, 24vw, 300px)`，圆角 8px；保留现有下拉面板样式                                                                                                           |
| 颜色 / 状态                    | hover 背景 `var(--color-primary-alpha-900)`；active / 选中用 `var(--color-primary)`；disabled `opacity: .35`、`cursor: default`；`focus-visible` 2px `var(--color-primary)` 描边 |

### 2.2 控件行为

| 控件   | 显示条件                                            | 可用条件                           | 点击行为                                                 |
| ------ | --------------------------------------------------- | ---------------------------------- | -------------------------------------------------------- |
| 后退   | 始终                                                | `canGoBack`（栈内多于 1 条）       | 回到栈中上一页，精确恢复其 `fullPath`（含查询参数）      |
| 前进   | 始终                                                | `canGoForward`（前进栈非空）       | 回到后退前的页面                                         |
| 刷新   | 始终；设置项 `common.showRefreshBtn = false` 时隐藏 | 当前页已注册刷新处理器且不在刷新中 | 重新拉取当前页数据；按钮旋转 720°、1s；成功 / 失败轻提示 |
| 搜索框 | 始终                                                | —                                  | 保留现有全部行为；提交搜索走路由跳转，由历史层记录       |

### 2.3 导航语义

- **页面级导航**（`push`）：进入不同页面，或进入同一页面但“关键参数”变化（见 3.1 的 `key` 规则）。新页面入栈、清空前进栈。
- **页内替换**（`replace`）：换源、切榜单、切搜索类型、翻页、切筛选等只更新当前历史条目，不新增历史，也不清空前进栈。
- **后退 / 前进**：在双栈间移动当前页，不新增历史；目标页的完整 `fullPath` 被恢复，因此搜索关键词 / 来源 / 类型 / 页码、榜单来源与 ID、歌单来源与 ID 都能还原。
- **刷新**：不改变历史栈、不清空搜索框草稿、不打断播放；刷新期间保留旧数据，成功后整体替换，失败保留旧数据并提示。
- **重启**：历史不持久化。启动时由 `useApp` 的初始 `router.replace` 进入上次页面，栈内只有当前页，后退 / 前进均为禁用态。

### 2.4 搜索框交互（沿用现有实现，补齐规格）

- 非搜索页聚焦时全选已保留的上次关键词；离开搜索页且开启“自动清空搜索框”时清空（现有 `odc.isAutoClearSearchInput`）。
- 无文本时点击搜索图标只聚焦并展开；有文本时提交搜索。
- 清空按钮仅在文本非空时显示，点击清空并保持聚焦。
- 下拉面板：上 / 下键移动、Enter 提交、Esc 关闭、点击外部关闭、右键删除历史项（现有）。
- 快捷键 `focusSearchInput` 保持可用；新增导航快捷键见 2.5。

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
| `Search`                        | `text + source + type` | `page` 不进 `key`，翻页为页内替换             |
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
| 页内 `router.replace`（换源、切榜单、翻页、筛选）                                                 | 直接调用 router                                                                                        | 可保留原调用，由 `afterEach` 按“无 `pending` + 同 key”识别为替换；建议逐步改为 `nav.replace` 以显式表达意图                                                               |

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
| Search               | 用当前 `searchText / source / page` 重新执行搜索（音乐与歌单两个子列表按 `searchType` 选择） | `views/Search/MusicList/useList.ts`、`SongListList/useList.ts` 的 `search()`      |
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
  SearchInput.vue    现有搜索逻辑（微调）
  NeteaseAccount.vue 现有账户（不变）
  ControlBtns.vue    现有窗口按钮（不变）
```

- `Toolbar/index.vue`：保持现有 `display: flex; align-items: center; height: @height-toolbar; padding-left: 15px; -webkit-app-region: drag;`，在 `SearchInput` 之前插入 `NavButtons`。导航组与搜索框均 `no-drag`；全屏时整条工具栏 `no-drag`（保持现有逻辑）。`NeteaseAccount` 的 `margin-left: auto` 保留，账户与窗口按钮继续靠右，位置与行为不变。
- `material/SearchInput.vue`：`.container` 由 `width: 35%; height: @height-toolbar * 0.52` 改为 `width: clamp(200px, 24vw, 300px); height: 30px;`，`.form` 高度与输入框行高同步改为 30px 基准；`.search` 圆角改 8px；下拉列表、选中态、聚焦样式保持不动。
- 导航按钮共用一套 `.icon-btn` 样式：30×30、圆角 4px、透明背景、hover `var(--color-primary-alpha-900)`、active `var(--color-primary-alpha-800)`、disabled `opacity: .35`、`transition: background-color .2s`。
- 刷新旋转：给图标 `svg` 加 `refreshing` 类名，`animation: toolbar-spin 1s linear`（`to { transform: rotate(720deg) }`）。

### 3.4 可访问性与国际化

- 每个图标按钮提供 `aria-label` 与 `title`；禁用用原生 `disabled` 属性；`focus-visible` 2px 主题色描边。
- 新增多语言键：`back`（后退）、`forward`（前进）、`refresh`（刷新）、`refresh_success`（已更新当前内容）、`refresh_failed`（刷新失败，请检查网络情况）、`refresh_unavailable`（当前页面不支持刷新）。同步 `src/lang/zh-cn.json`、`zh-tw.json`、`en-us.json`、`ko-kr.json`。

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
| Phase 3 工具栏布局与搜索框 | 导航组与搜索框布局、搜索框尺寸与圆角、刷新旋转样式    | 修改 `Toolbar/index.vue`、`Toolbar/SearchInput.vue`、`material/SearchInput.vue`；新增 `Toolbar/NavButtons.vue`                                                                                                                   | 视觉与 2.1 规格一致；窄窗口下不溢出；工具栏原有元素位置与行为不变                                |
| Phase 4 增强（可选）     | 快捷键、`common.showRefreshBtn`                       | `common/hotKey.ts`、`utils/keyBind.ts`、`common/types/app_setting.d.ts`、`common/defaultSetting.ts`、`views/Setting/components/SettingBasic.vue`                                                                                 | 快捷键可用且不与输入框冲突；设置项持久化                                                          |

**完整文件清单**

- 新增：`src/renderer/core/navigation/history.ts`、`src/renderer/core/navigation/index.ts`、`src/renderer/utils/compositions/useRefresh.ts`、`src/renderer/components/layout/Toolbar/NavButtons.vue`、`tests/navigation-history.test.cjs`、`tests/toolbar-navigation.electron.cjs`
- 修改：`src/renderer/components/layout/Toolbar/index.vue`、`Toolbar/SearchInput.vue`、`src/renderer/components/material/SearchInput.vue`、`src/renderer/views/Search/index.vue`、`views/Search/MusicList/index.vue`、`views/Search/SongListList/index.vue`、`views/songList/Detail/index.vue`、`views/songList/List/index.vue`、`views/Leaderboard/index.vue`、`views/List/MyList/index.vue`、`views/Download/index.vue`、`store/leaderboard/action.ts`、`src/common/hotKey.ts`、`src/common/types/app_setting.d.ts`、`src/common/defaultSetting.ts`、`src/renderer/views/Setting/components/SettingBasic.vue`、`src/lang/{zh-cn,zh-tw,en-us,ko-kr}.json`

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

### 5.3 命令与验收清单

- `npm run lint`
- 渲染进程类型检查（按仓库现有方式执行）
- `node --require ./tests/heart-mode/register.cjs --test tests/navigation-history.test.cjs`
- `npm run build` 后运行 `node tests/toolbar-navigation.electron.cjs`（需要图形桌面）
- 回归 `tests/search-navigation.electron.cjs` 与 `tests/heart-mode/*.test.cjs`，确认原有搜索与播放行为不变

## 六、风险与边界

- **`replace` 与 `push` 的语义边界**：现有代码大量用 `replace` 做页内筛选，历史层必须按“`replace` 只更新当前条目”处理，不能简单按 `key` 变化就入栈，否则翻页、换源会污染历史。
- **路由守卫的二次导航**：Search、Leaderboard 的 `beforeRouteEnter` 会 `next` 到同一 path 补默认参数，history 层需识别为同 key 替换，避免多记一条。
- **`popstate` 与自定义栈双触发**：所有程序内导航走 `nav.*` 并带 `pending`；仅鼠标侧键 / 系统手势触发 `popstate`，按 `fullPath` 匹配栈顶归位，匹配失败时以当前页重建栈。
- **Search 页面状态恢复**：删除 `returnPath` 后，搜索结果页的恢复完全依赖栈中保存的 `fullPath`（`text`、`source`、`type`、`page`）以及现有 store 状态；需回归验证从详情页返回时列表与关键词不丢。
- **刷新竞态**：请求序号 / `AbortController` 丢弃过期响应；失败不清空旧数据；刷新期间禁用按钮。
- **无边框窗口拖拽**：工具栏是拖拽区，新增按钮、搜索框都要 `-webkit-app-region: no-drag`；全屏时工具栏取消拖拽。
- **平台差异**：macOS 窗口按钮在侧栏（`controlBtnPosition = left`），Windows / Linux 在工具栏最右；新增导航组后，工具栏原有账户与窗口按钮的顺序和靠右布局要保持两种模式都不错位。
- **改动范围**：本次只做导航组与搜索框的 UI 改进，不新增其他图标或入口，工具栏其余元素保持现状。
