# LX Music macOS 原生重构功能矩阵

P0-01 冻结 Electron v0.0.13（`262f1c35`）行为，核对工作树基点 `306104e3` 的 `src/`、`tests/`、`README.md` 与参照提交无差异。面向 Apple Silicon。最初只做静态核对，后续运行用例的验收状态及范围见各行末两列。

- 以「类别、标识」为稳定主键。编号以英文逗号分隔，首项主责，后项协验。状态从待验改为通过、差异或未测时，在末列附证据或原因。离线服务或仓储通过时，涉及未验线上接口或界面交互的整项记为部分通过。「—」表示未另列差异。P0-01 负责冻结矩阵，后续工作引用其余 52 个任务。用例是要核对的行为，安全门槛及原生目标不代表旧版已有保证。
- 旧实现路径相对 `src/`。缩写 `M/` 指 `main/modules/`，`R/` 指 `renderer/`，`V/` 指 `renderer/views/`，`S/` 指 `renderer/views/Setting/components/`，`C/` 指 `renderer/components/`，`U/` 指 `renderer/core/useApp/`，`L/` 指 `renderer-lyric/`。测试文件相对仓库 `tests/`。同一目录的后续文件可省略前缀。
- P0-03 用隔离副本、固定响应和合成音频构造用例。P0-05 保留缺省、空值、原始 ID 类型、发行、请求代次、播放意图、分页锚点及事件次序。Z01 按行记录双端结果。开发期隔离应用标识、锁、数据、协议、端口、快捷键与更新渠道，不接管日用实例。
- 从仓库根运行 `python3 native-macos/Tests/Compatibility/check_features_matrix.py`。校验以表格列为准，比对配置与新年赋值、快捷键动作、语言字段、协议、接口、音效预设标识和测试映射。手工拆分的功能、菜单与额外对照项冻结唯一行数，改动时同步复核脚本中的 MANUAL_COUNTS。已通过行的末列若仍标明未测、未验证、待外网验证或待联调，校验会报错。正文、注释和跨类别同名项不能补足缺行。功能用例需人工逐行对照，脚本不推断交互等价性。

## 启动、窗口与导航

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `app.launch` | 首次运行与协议 | 未同意 | `C/layout/PactModal.vue` | 首次倒计时 20 秒，拒绝退出，同意后检查免费提示、更新检查与排行榜，再开核对协议状态 | G01,P0-02 | 待验 | — |
| 功能 | `app.instance` | 重复启动和隐藏启动 | 单实例 | `main/app.ts、main/utils/index.ts` | 二次启动激活已有窗口，-hidden 启动不抢焦点并启用托盘，带链接交分发 | G01,H04 | 待验 | — |
| 功能 | `app.dock` | 点击 Dock 图标 | 应用仍运行 | `main/app.ts activate` | 隐藏时显示，无主窗则重建，最小化后恢复，不重复创建播放会话 | H03,G01 | 待验 | Mac 最后一个窗口关闭后进程可存活 |
| 功能 | `app.close` | 窗口关闭按钮及 Command+W | 托盘默认关 | `M/winMain/main.ts` | 开托盘时拦截关闭并隐藏，关托盘时先保存状态再关闭，分别重开验证播放 | G01,H03,E05 | 待验 | 旧版关窗可销毁渲染器，计划要求原生关窗保留播放会话 |
| 功能 | `app.quit` | 显式退出与安装前退出 | 绕过托盘 | `main/app.ts quitApp` | 重复退出只保存一次，进度与心动会话落盘，安装失败可继续运行 | H03,E05,Z02 | 待验 | — |
| 功能 | `app.frame` | 左右窗控、拖动和最小化 | 左侧 | `C/layout/Aside、C/layout/Toolbar` | 左右切换后关闭和最小化均可用，全屏隐藏自绘窗控，退出恢复 | G01 | 待验 | — |
| 功能 | `app.fullscreen` | 全屏切换 | F11 | `U/useEventListener.ts、M/winMain/macTitlebar.ts` | 按住不连触发，顶部避让系统标题栏，退出还原尺寸和字号 | G01 | 待验 | — |
| 功能 | `app.escape` | 逐层关闭 | Esc | `U/useEventListener.ts` | 先弹窗、菜单或队列，再评论、详情、全屏，输入法合成和编辑快捷键不误触 | G01,G03 | 待验 | — |
| 功能 | `app.debug` | 开发工具与启动参数 | Command+F12 或连点版本 | `U/useEventListener.ts、S/SettingUpdate.vue` | 分测 -odt 调试、-dha 禁硬件加速、-dhmkh 禁媒体键处理、-dt 非透明启动 | G05,H03,Z02 | 待验 | Chromium 调试器与硬件开关无直接原生对应，差异待评审 |
| 功能 | `nav.sidebar` | 侧栏路由 | 下载按配置显示 | `C/layout/Aside/NavBar.vue` | 逐项核对 /songList/list、/leaderboard、/list、/download、/setting，重按当前栏目不加历史，详情可回列表 | G01 | 待验 | — |
| 功能 | `nav.restore` | 侧栏与启动恢复 | /leaderboard | `common/constants.ts、R/main.ts` | 切换侧栏栏目或顶部发起搜索，重启恢复页面参数，歌单详情不单存 | G01,D04 | 待验 | — |
| 功能 | `nav.history` | 后退与前进 | 无历史禁用 | `C/layout/Toolbar/NavButtons.vue` | 跨页和详情入栈，搜索换词、翻页、筛选替换当前项，返回还原滚动和草稿，详情 Backspace 同序 | G01 | 待验 | — |
| 功能 | `nav.refresh` | 刷新与失败重试 | 可刷新页空闲时可用 | `C/layout/Toolbar/NavButtons.vue` | 榜单、在线歌单及详情、搜索、红心绕缓存，最近播放重读本机，刷新中禁止重复，取消不打断播放 | G01,F02,F03 | 待验 | 协议前、空搜索、普通本地单、下载与设置禁用 |
| 功能 | `nav.failure` | 刷新时保留可见结果 | 已加载同一查询 | `R/views/Search、V/Leaderboard` | 部分成功保留成功源并提示，全败保留旧页或显示首次失败，迟到响应不覆盖新页 | F02,F03,G01 | 待验 | — |
| 功能 | `nav.access` | 键盘、缩放与动态效果 | 各入口 | `C/layout、C/material/SongTable` | 逐页检查 Tab、焦点返回、长文本、窄窗、Retina、VoiceOver、减少动态效果及 60/120 Hz | G01,G02,Z01 | 待验 | 设备不足分列未测 |

## 应用菜单、窗口菜单与编辑菜单

旧版应用菜单标题由主进程直接定义，托盘另有四套译文。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 菜单 | `about` | 应用 · 关于洛雪音乐 | about | `M/appMenu.ts` | 打开本应用信息并核对版本 | H03 | 待验 | — |
| 菜单 | `hide` | 应用 · 隐藏 | hide | `M/appMenu.ts` | 隐藏后播放继续，Dock 可恢复 | H03 | 待验 | — |
| 菜单 | `quit` | 应用 · 退出 | Command+Q | `M/appMenu.ts` | 启用托盘也退出并完成保存 | H03,E05 | 待验 | — |
| 菜单 | `minimize` | 窗口 · 最小化 | minimize | `M/appMenu.ts` | 最小化当前窗口再恢复 | H03 | 待验 | — |
| 菜单 | `close` | 窗口 · 关闭 | Command+W | `M/appMenu.ts` | 按托盘开关分别复验 app.close | H03,G01 | 待验 | — |
| 菜单 | `undo` | 编辑 · 撤销 | Command+Z | `M/appMenu.ts` | 编辑搜索词后撤销 | H03 | 待验 | — |
| 菜单 | `redo` | 编辑 · 恢复 | Shift+Command+Z | `M/appMenu.ts` | 恢复上次撤销 | H03 | 待验 | — |
| 菜单 | `cut` | 编辑 · 剪切 | Command+X | `M/appMenu.ts` | 仅移除选中文字 | H03 | 待验 | — |
| 菜单 | `copy` | 编辑 · 复制 | Command+C | `M/appMenu.ts` | 复制可选歌词和输入框选区 | H03,G04 | 待验 | — |
| 菜单 | `paste` | 编辑 · 粘贴 | Command+V | `M/appMenu.ts` | 粘贴多语言草稿，未提交不搜索 | H03,F02 | 待验 | — |
| 菜单 | `selectAll` | 编辑 · 选择全部 | Command+A | `M/appMenu.ts` | 区分文本、歌词与列表焦点，避免全页选中 | H03,G02 | 待验 | — |

## 托盘、状态栏、系统播放控制

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `tray.icon` | 菜单栏图标与悬停信息 | 托盘关闭 | `M/tray.ts` | 启用后显示曲名和歌手，各超 20 个字符截断，无曲显示 LX Music，切换语言刷新菜单 | H03,G05 | 待验 | 非 Mac 单击显示窗口分支不套用 |
| 功能 | `tray.play` | 播放或暂停 | 空播禁用 | `M/tray.ts` | 状态切换同步菜单文字和播放栏 | H03,E01 | 待验 | — |
| 功能 | `tray.prev` | 上一曲 | 空播禁用 | `M/tray.ts` | 回到历史曲目 | H03,E02 | 待验 | — |
| 功能 | `tray.next` | 下一曲 | 空播禁用 | `M/tray.ts` | 有插播时优先消费队首 | H03,E03 | 待验 | — |
| 功能 | `tray.collect` | 收藏或取消收藏 | 空播禁用 | `M/tray.ts` | 本地收藏状态双向更新，网易云红心不变 | H03,G02 | 待验 | — |
| 功能 | `tray.lyric` | 开启或关闭桌面歌词 | 关 | `M/tray.ts` | 反复切换只保留一窗 | H03,G04 | 待验 | — |
| 功能 | `tray.lock` | 锁定或解锁歌词 | 关 | `M/tray.ts` | 锁定后可从菜单解除穿透 | H03,G04 | 待验 | — |
| 功能 | `tray.top` | 置顶或取消置顶 | 关 | `M/tray.ts` | 菜单、面板和设置状态一致 | H03,G04 | 待验 | — |
| 功能 | `tray.status` | 状态栏歌词 | Mac，默认关 | `M/tray.ts、U/useStatusbarLyric.ts` | 显示当前行，隐藏主窗仍更新，关闭清空标题，禁用托盘后检查资源释放 | H03,E05 | 待验 | 显示依赖托盘 |
| 功能 | `tray.main` | 隐藏或显示主界面 | 主窗存在 | `M/tray.ts` | 主窗失焦与隐藏分别验证切换 | H03,G01 | 待验 | — |
| 功能 | `tray.exit` | 退出 | 托盘开启 | `M/tray.ts` | 关闭服务并退出，不再隐藏驻留 | H03 | 待验 | — |
| 功能 | `system.progress` | Dock 播放进度 | 开启 | `M/winMain/index.ts` | 播放、暂停、停止、关闭选项后核对进度清理 | H03 | 待验 | 进度调用无 Windows 专属门槛 |
| 功能 | `system.thumbnail` | 任务栏缩略图按钮 | Windows | `M/winMain/main.ts setThumbarButtons` | 核对播放、上下曲及收藏在 Mac 托盘的对应操作 | H03,D04 | 待验 | 仅 Windows 创建，保留相关设置导入 |
| 功能 | `system.media` | 媒体键和控制中心 | 有媒体会话 | `U/usePlayer/useMediaSessionInfo.ts` | 核对封面、曲名、进度、播放、暂停、停止、上下一首、快退、快进和定位，退出清理 | H03,E01 | 待验 | 旧版静音占位，原生使用系统媒体中心 |
| 功能 | `system.sleep` | 播放防休眠与睡眠唤醒 | 播放时开启 | `main/utils/index.ts` | 播放时请求，暂停、停止和退出释放，唤醒重核设备及播放意图 | H03,B03 | 待验 | 旧版 Mac 使用 prevent-display-sleep，其他系统使用 prevent-app-suspension |
| 功能 | `system.platform` | 其他平台窗口及目录差异 | 旧版跨平台 | `M/winLyric/main.ts、README.md` | 导入旧坐标、尺寸和路径，重定位不可达窗口，保留原值供回退 | G04,D04 | 待验 | Windows 原生缩放和越界修正、portable 目录、Linux Wayland 建窗分支不直接移植 |

## 设置中的快捷键动作

以 `common/hotKey.ts` 的组名和属性名为标识，旧实现列为拼接后的 action。任务说明合计写作 18，源码为 19（common 5、player 11、desktop_lyric 3）。前两组路由到 win_main，歌词组到 win_lyric。按 `R/utils/ipc.ts` 的 allHotKeys 区分可配置范围。局部默认开、全局默认关，双绑定先局部后全局，见 `common/defaultHotKey.ts`。Mac 上 mod 为 Command，alt 为 Option。分发见 `M/hotKey/`、`M/winMain/index.ts`、`M/winLyric/index.ts`、`R/event/keyEvent.ts` 和 `U/usePlayer/`。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 快捷键 | `common.min` | 局部 · 最小化 | 未绑定 | `common_min` | 开托盘时局部动作改为显隐，关闭时最小化 | H03,G05 | 待验 | — |
| 快捷键 | `common.min_toggle` | 全局 · 最小化切换 | 未绑定 | `common_toggle_min` | 连续两次最小化再恢复 | H03,G05 | 待验 | — |
| 快捷键 | `common.hide_toggle` | 全局 · 隐藏切换 | 未绑定 | `common_toggle_hide` | 后台唤回后可再次隐藏 | H03,G05 | 待验 | — |
| 快捷键 | `common.close` | 两者 · 退出应用 | 未绑定 | `common_toggle_close` | 开托盘时也显式退出 | H03,G05 | 待验 | — |
| 快捷键 | `common.focusSearchInput` | 局部 · 聚焦搜索 | f1 | `common_focus_search_input` | 从其他页聚焦顶部输入框 | H03,G05 | 待验 | — |
| 快捷键 | `player.toggle_play` | 两者 · 播放暂停 | mod+f5 / mod+alt+f5 | `player_toggle_play` | 每次触发只切换一次 | H03,G05 | 待验 | — |
| 快捷键 | `player.next` | 两者 · 下一首 | mod+arrowright / mod+alt+arrowright | `player_next` | 与队列预览一致 | H03,G05 | 待验 | — |
| 快捷键 | `player.prev` | 两者 · 上一首 | mod+arrowleft / mod+alt+arrowleft | `player_prev` | 插播后回退历史 | H03,G05 | 待验 | — |
| 快捷键 | `player.seekbackward` | 两者 · 快退 | 未绑定 | `player_seekbackward` | 退 5 秒，下限为零 | H03,G05 | 待验 | — |
| 快捷键 | `player.seekforward` | 两者 · 快进 | 未绑定 | `player_seekforward` | 进 5 秒，不越过时长 | H03,G05 | 待验 | — |
| 快捷键 | `player.volume_up` | 全局 · 增大音量 | mod+alt+arrowup | `player_volume_up` | 每次加 0.04，上限 1 | H03,G05 | 待验 | — |
| 快捷键 | `player.volume_down` | 全局 · 降低音量 | mod+alt+arrowdown | `player_volume_down` | 每次减 0.04，下限 0 | H03,G05 | 待验 | — |
| 快捷键 | `player.volume_mute` | 全局 · 静音 | 未绑定 | `player_volume_mute` | 切换后保留音量 | H03,G05 | 待验 | — |
| 快捷键 | `player.music_love` | 全局 · 收藏 | 未绑定 | `player_music_love` | 加入本地收藏 | H03,G05 | 待验 | — |
| 快捷键 | `player.music_unlove` | 全局 · 取消收藏 | 未绑定 | `player_music_unlove` | 从本地收藏移除 | H03,G05 | 待验 | — |
| 快捷键 | `player.music_dislike` | 两者 · 不喜欢 | 未绑定 | `player_music_dislike` | 加入规则，检查下一曲过滤 | H03,G05 | 待验 | — |
| 快捷键 | `desktop_lyric.toggle_visible` | 全局 · 桌面歌词显隐 | mod+alt+0 | `desktop_lyric_toggle_visible` | 关闭再开启不重复建窗 | H03,G05 | 待验 | — |
| 快捷键 | `desktop_lyric.toggle_lock` | 全局 · 锁定切换 | mod+alt+- | `desktop_lyric_toggle_lock` | 穿透时仍能解锁 | H03,G05 | 待验 | — |
| 快捷键 | `desktop_lyric.toggle_always_top` | 全局 · 置顶切换 | mod+alt+= | `desktop_lyric_toggle_always_top` | 复验跨应用置顶和取消 | H03,G05 | 待验 | — |

## 语言清单

清单与生效路径有差异。`lang/index.ts` 注释了两个 alternate 和列表赋值。`R/main.ts` 在语言未设或无效时按系统语言小写精确匹配，当前别名匹配不到则用 en-us。`lang/i18n.ts` 的缺词回退为 zh-cn，`M/tray.ts` 未知语言回退为 en-us。别名是否启用须单列差异。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 语言 | `en-us` | English | country=us, alternate=缺省, fallback=缺省 | `lang/languages.json` | 系统未知语言时核对主窗和托盘英文 | G05,H03 | 待验 | — |
| 语言 | `ko-kr` | 한국어 | country=kr, alternate=缺省, fallback=缺省 | `lang/languages.json` | 切换韩文后检查字体、托盘与桌面歌词 | G05,H03 | 待验 | — |
| 语言 | `zh-cn` | 简体中文 | country=cn, alternate=zh-hans, fallback=true | `lang/languages.json` | 缺译文回落简中，再缺显示键名 | G05 | 待验 | zh-hans 仅清单声明 |
| 语言 | `zh-tw` | 繁體中文 | country=cn, alternate=zh-hk, fallback=缺省 | `lang/languages.json` | 切换繁中后重启保留，另测香港区域 | G05 | 待验 | zh-hk 仅清单声明，country 原值为 cn |

## 基本、播放和更新配置

以下配置主键取自 `common/defaultSetting.ts`，含 version 共 135 项。默认列为 macOS 常规月份的源码字面量或路径表达式，字符串保留引号，null 表示未指定。每行均需按 D04、G05 对照首次值、修改生效时机、重启和导入往返。平台差异保留原始键值。注释掉的 tray.isToTray、desktopLyric.style.fontWeight 和旧 theme.id 示例不计。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 配置 | `version` | 配置格式版本 | `'2.1.0'` | `main/utils/index.ts、common/utils/migrateSetting.ts` | 旧结构迁移后写当前配置版本，备份导入跳过版本字段 | D04 | 待验 | — |
| 配置 | `common.windowSizeId` | 窗口尺寸 | `3` | `S/SettingBasic.vue` | 切档后重启核对工作区约束，全屏禁改 | G01,G05 | 待验 | — |
| 配置 | `common.fontSize` | 界面字号 | `16` | `S/SettingBasic.vue` | 14 至 19 逐档切换，全屏禁改且退出后恢复 | G05 | 待验 | — |
| 配置 | `common.startInFullscreen` | 启动全屏 | `false` | `S/SettingBasic.vue` | 开关各冷启一次 | G01,G05 | 待验 | — |
| 配置 | `common.langId` | 界面语言 | `null` | `R/main.ts` | 未设时核对系统语言，手选优先 | G05 | 待验 | — |
| 配置 | `common.apiSource` | 自定义源选择 | `'temp'` | `S/SettingBasic.vue` | 核对名称、描述、状态和禁选项，切换后只采用新源结果 | A06,G05 | 待验 | temp 不保证有可用在线地址 |
| 配置 | `common.sourceNameType` | 来源名称 | `'alias'` | `S/SettingBasic.vue` | 别名与真名切换不变更平台 ID | G05 | 待验 | — |
| 配置 | `common.font` | 界面字体 | `''` | `S/SettingBasic.vue` | 主副字体、缺失字体与默认值切换 | G05 | 待验 | — |
| 配置 | `common.isShowAnimation` | 界面动画 | `true` | `S/SettingBasic.vue` | 关闭后过渡停用 | G05 | 待验 | — |
| 配置 | `common.randomAnimate` | 随机动画 | `true` | `S/SettingBasic.vue` | 总开关关闭时禁用选择 | G05 | 待验 | — |
| 配置 | `common.isAgreePact` | 许可确认 | `false` | `C/layout/PactModal.vue` | 保存后重开不再首次拦截 | G01,D04 | 待验 | — |
| 配置 | `common.controlBtnPosition` | 窗控位置 | `'left'` | `S/SettingBasic.vue` | 左右切换后最小化和关闭位置互换 | G01,G05 | 待验 | 非 Mac 默认 right，保留导入 |
| 配置 | `common.playBarProgressStyle` | 播放栏进度样式 | `'full'` | `S/SettingBasic.vue` | 全宽、中等、迷你均可定位 | G03,G05 | 待验 | — |
| 配置 | `common.transparentWindow` | 窗口圆角阴影 | `false` | `S/SettingOther.vue` | 切换后重启核对系统与内置外观 | G01,G05 | 待验 | 非 Mac 默认 true，保留导入 |
| 配置 | `common.tryAutoUpdate` | 自动更新 | `true` | `S/SettingUpdate.vue` | 关闭自动尝试后核对手动入口 | Z02,G05 | 待验 | — |
| 配置 | `common.showChangeLog` | 更新日志 | `true` | `S/SettingUpdate.vue` | 版本变化与同版重启分别验证 | Z02,G05 | 待验 | — |
| 配置 | `player.startupAutoPlay` | 启动自动播放 | `false` | `S/SettingPlay.vue` | 开关与记住进度交叉测试 | E05,G05 | 待验 | — |
| 配置 | `player.togglePlayMethod` | 普通播放模式 | `'listLoop'` | `C/common/TogglePlayModeBtn.vue` | 切换五种模式后读取选择 | E02,G03 | 待验 | — |
| 配置 | `player.playQuality` | 首选播放音质 | `'128k'` | `S/SettingPlay.vue` | 128k、320k、flac、flac24bit 逐档选择，缺档时检查降档 | E04,G05 | 待验 | — |
| 配置 | `player.isShowTaskProgess` | 播放进度 | `true` | `S/SettingPlay.vue` | 禁用时清除 Dock 进度 | H03,G05 | 待验 | 保留 Progess 原拼写 |
| 配置 | `player.isShowStatusBarLyric` | 菜单栏歌词 | `false` | `S/SettingPlay.vue` | 托盘开启后切换并清空标题 | H03,G05 | 待验 | 仅 Mac 显示该设置 |
| 配置 | `player.volume` | 音量 | `1` | `U/usePlayer/useVolume.ts` | 验证 0、1 与中间值的保存 | G03,B05 | 待验 | — |
| 配置 | `player.powerSaveBlocker` | 播放防休眠 | `true` | `S/SettingPlay.vue` | 暂停和退出释放断言 | H03,G05 | 待验 | — |
| 配置 | `player.isMute` | 静音 | `false` | `U/usePlayer/useVolume.ts` | 静音后恢复原音量 | G03,B05 | 待验 | — |
| 配置 | `player.playbackRate` | 播放倍速 | `1` | `U/usePlayer/usePlaybackRate.ts` | 0.5 至 2 倍，滑杆步长 0.01、快捷档相隔 0.25，复位到 1 | G03,B05 | 待验 | — |
| 配置 | `player.preservesPitch` | 变速保调 | `true` | `U/usePlayer/usePlaybackRate.ts` | 同速切换比对音高和时长 | B05,G03 | 待验 | — |
| 配置 | `player.isMaxOutputChannelCount` | 最大输出声道 | `false` | `S/SettingPlay.vue` | 立体声及多声道设备分别核对 | B03,G05 | 待验 | — |
| 配置 | `player.mediaDeviceId` | 输出设备 | `'default'` | `S/SettingPlay.vue` | 选择后拔出、重连、重启验证 | B03,D04,G05 | 待验 | 非 default 旧哈希不能直转 DeviceUID，保留导入记录并阻止自动外放，提示重选 |
| 配置 | `player.isMediaDeviceRemovedStopPlay` | 移除设备暂停 | `false` | `S/SettingPlay.vue` | 开关各测拔出与恢复，检查误播 | B03,G05 | 待验 | — |
| 配置 | `player.isShowLyricTranslation` | 歌词翻译 | `false` | `S/SettingPlay.vue` | 有无译文各测双窗口 | G04,G05 | 待验 | — |
| 配置 | `player.isShowLyricRoma` | 歌词罗马音 | `false` | `S/SettingPlay.vue` | 有无注音各测双窗口 | G04,G05 | 待验 | — |
| 配置 | `player.isSwapLyricTranslationAndRoma` | 交换翻译与罗马音 | `false` | `S/SettingPlay.vue` | 两项同时开启后换序 | G04,G05 | 待验 | — |
| 配置 | `player.isS2t` | 简转繁 | `false` | `S/SettingPlay.vue` | 原词与转换结果对照 | G04,G05 | 待验 | — |
| 配置 | `player.isPlayLxlrc` | 逐字歌词 | `false` | `S/SettingPlay.vue` | 开时优先 lxlyric，缺失回落逐行 | G04,G05 | 待验 | 非 Mac 默认 true，保留导入 |
| 配置 | `player.isSavePlayTime` | 记住播放进度 | `false` | `S/SettingPlay.vue` | 普通与心动分别重启续播 | E05,F05,G05 | 待验 | — |
| 配置 | `player.audioVisualization` | 播放详情频谱 | `false` | `C/layout/PlayDetail/components/MoreTools.vue` | 切换显示并检查不可见时绘制 | B05,G03 | 待验 | — |
| 配置 | `player.waitPlayEndStop` | 定时等曲终 | `true` | `S/PlayTimeoutModal.vue` | 到点区分正在播放和取址缓冲 | E05,G05 | 待验 | — |
| 配置 | `player.waitPlayEndStopTime` | 定时分钟数 | `''` | `S/PlayTimeoutModal.vue` | 记录上次输入，超过 1440 截至上限 | E05,G05 | 待验 | — |
| 配置 | `player.autoSkipOnError` | 播放错误跳过 | `true` | `S/SettingPlay.vue` | 失败时核对停留和切歌 | E01,G05 | 部分通过 | E01 验证故障终态、取址及起播超时、有限重试。暂停时的本地加载超时与旧游标故障不建议跳歌。队列和 G05 设置界面联动未测。 |
| 配置 | `player.isAutoCleanPlayedList` | 同列表点播清空历史 | `false` | `S/SettingPlay.vue` | 随机模式检查已播歌曲重新参与 | E02,G05 | 待验 | — |

## 播放详情与音效配置

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 配置 | `player.soundEffect.convolution.fileName` | 卷积文件 | `''` | `U/usePlayer/useSoundEffect.ts` | 选择 IR 后反选，空值停用 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.convolution.mainGain` | 干声增益 | `10` | `U/usePlayer/useSoundEffect.ts` | 0 至 50，核对百分比与输出 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.convolution.sendGain` | 湿声增益 | `0` | `U/usePlayer/useSoundEffect.ts` | 0 至 50，核对混响尾音 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz31` | 均衡器 31 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 31 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz62` | 均衡器 62 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 62 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz125` | 均衡器 125 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 125 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz250` | 均衡器 250 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 250 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz500` | 均衡器 500 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 500 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz1000` | 均衡器 1000 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 1000 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz2000` | 均衡器 2000 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 2000 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz4000` | 均衡器 4000 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 4000 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz8000` | 均衡器 8000 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 8000 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.biquadFilter.hz16000` | 均衡器 16000 Hz | `0` | `U/usePlayer/useSoundEffect.ts` | 单独调至 ±15 并归零，核对 16000 Hz 响应 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.panner.enable` | 空间环绕 | `false` | `U/usePlayer/useSoundEffect.ts` | 开关后核对声像移动与停止 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.panner.soundR` | 环绕半径 | `5` | `U/usePlayer/useSoundEffect.ts` | 1 至 30 对比定位 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.panner.speed` | 环绕速度 | `25` | `U/usePlayer/useSoundEffect.ts` | 1 至 50 核对移动周期 | B05,G05 | 待验 | — |
| 配置 | `player.soundEffect.pitchShifter.playbackRate` | 独立变调 | `1` | `U/usePlayer/useSoundEffect.ts` | 0.5 至 1.5 倍，复位后音高恢复 | B05,G05 | 待验 | — |
| 配置 | `playDetail.isZoomActiveLrc` | 详情当前行放大 | `false` | `S/SettingPlayDetail.vue` | 切行后上一行还原 | G04,G05 | 待验 | — |
| 配置 | `playDetail.isShowLyricProgressSetting` | 拖词定位 | `false` | `S/SettingPlayDetail.vue` | 滚动后核对跳转按钮显隐 | G04,G05 | 待验 | — |
| 配置 | `playDetail.style.fontSize` | 详情歌词缩放 | `140` | `C/layout/PlayDetail/components/LyricMenu.vue` | 左键步长 5、右键 1，重置为 100 | G04,G05 | 待验 | 默认 140 与重置值不同 |
| 配置 | `playDetail.style.align` | 详情歌词对齐 | `'center'` | `S/SettingPlayDetail.vue、C/layout/PlayDetail/components/LyricMenu.vue` | 设置中左、中、右切换，右键菜单核对左和中 | G04,G05 | 待验 | — |
| 配置 | `playDetail.isDelayScroll` | 详情延迟滚动 | `true` | `S/SettingPlayDetail.vue` | 切行时对照滚动时机 | G04,G05 | 待验 | — |

## 桌面歌词配置

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 配置 | `desktopLyric.enable` | 桌面歌词 | `false` | `S/SettingDesktopLyric.vue` | 开关后无残留孤窗 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.isLock` | 锁定穿透 | `false` | `S/SettingDesktopLyric.vue` | 锁定后点击下层，再从托盘解锁 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.isAlwaysOnTop` | 窗口置顶 | `false` | `S/SettingDesktopLyric.vue` | 切换前台应用检查层级 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.isAlwaysOnTopLoop` | 循环刷新置顶 | `false` | `S/SettingDesktopLyric.vue` | 仅在置顶开启时循环，撤销后停止 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.isShowTaskbar` | 任务栏显示歌词进程 | `false` | `M/winLyric/config.ts` | 往返导入 true 与 false，检查录屏捕获与窗口可达性 | D04,G05,G04 | 待验 | Windows/Linux 任务栏捕获变通，Mac 无对应独立任务栏，保留导入值 |
| 配置 | `desktopLyric.audioVisualization` | 桌面频谱 | `false` | `S/SettingDesktopLyric.vue` | 独立于详情开关，隐藏后检查绘制 | G04,B05 | 待验 | — |
| 配置 | `desktopLyric.fullscreenHide` | 全屏隐藏 | `true` | `S/SettingDesktopLyric.vue` | 主窗进出全屏验证歌词重现 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.pauseHide` | 暂停隐藏 | `true` | `S/SettingDesktopLyric.vue` | 暂停再恢复不丢位置 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.width` | 窗口宽 | `450` | `M/winLyric/utils.ts` | 调整后重开，核对最小 38 | G04,D04 | 待验 | — |
| 配置 | `desktopLyric.height` | 窗口高 | `300` | `M/winLyric/utils.ts` | 调整后重开，核对最小 38 | G04,D04 | 待验 | — |
| 配置 | `desktopLyric.x` | 水平坐标 | `null` | `M/winLyric/main.ts` | 跨屏移动后恢复，移除副屏仍可见 | G04,D04 | 待验 | — |
| 配置 | `desktopLyric.y` | 垂直坐标 | `null` | `M/winLyric/main.ts` | 拖出工作区后可找回 | G04,D04 | 待验 | — |
| 配置 | `desktopLyric.isLockScreen` | 限制拖出主屏 | `false` | `M/winLyric/utils.ts` | 开时夹紧主屏工作区，关时允许跨屏 | D04,G05,G04 | 待验 | 仅 Windows 默认 true 且有额外 move 修正，Mac 也走公共边界计算，保留导入；与鼠标锁定不同 |
| 配置 | `desktopLyric.isDelayScroll` | 延迟滚动 | `true` | `S/SettingDesktopLyric.vue` | 横排竖排核对切行时机 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.scrollAlign` | 滚动位置 | `'center'` | `S/SettingDesktopLyric.vue` | 顶部与中心分别验证 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.isHoverHide` | 悬停隐藏 | `false` | `S/SettingDesktopLyric.vue` | 锁定后移入移出检查隐藏恢复 | G04,G05 | 待验 | Linux 隐藏该控件，Mac 适用 |
| 配置 | `desktopLyric.direction` | 文字方向 | `'horizontal'` | `S/SettingDesktopLyric.vue` | 横排竖排互换并恢复 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.align` | 文字对齐 | `'center'` | `S/SettingDesktopLyric.vue` | 左、中、右切换核对长短行 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.font` | 歌词字体 | `''` | `S/SettingDesktopLyric.vue` | 选择系统字体，缺失时可恢复 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.fontSize` | 歌词字号 | `20` | `S/SettingDesktopLyric.vue` | 面板增减 1，边界 10 至 80 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.lineGap` | 歌词行距 | `15` | `S/SettingDesktopLyric.vue` | 按 1 增减，调节后翻译不遮挡 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.lyricUnplayColor` | 未唱颜色 | `'rgba(255, 255, 255, 1)'` | `S/SettingDesktopLyric.vue` | 换色后只影响未唱部分 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.lyricPlayedColor` | 已唱颜色 | `'rgba(7, 197, 86, 1)'` | `S/SettingDesktopLyric.vue` | 逐字推进核对填色，另验新年覆盖 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.lyricShadowColor` | 文字阴影 | `'rgba(0, 0, 0, 0.18)'` | `S/SettingDesktopLyric.vue` | 切换颜色与透明度 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.opacity` | 不透明度 | `95` | `S/SettingDesktopLyric.vue` | 面板左右键步长 10 和 2，范围 6 至 100 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.ellipsis` | 禁止换行 | `false` | `S/SettingDesktopLyric.vue` | 超长行截断与换行对照 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.isZoomActiveLrc` | 当前行放大 | `false` | `S/SettingDesktopLyric.vue` | 面板与设置同步 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.isFontWeightFont` | 逐字歌词加粗 | `true` | `S/SettingDesktopLyric.vue` | 逐字开启时切换 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.isFontWeightLine` | 逐行歌词加粗 | `true` | `S/SettingDesktopLyric.vue` | 逐行显示时切换 | G04,G05 | 待验 | — |
| 配置 | `desktopLyric.style.isFontWeightExtended` | 扩展行加粗 | `true` | `S/SettingDesktopLyric.vue` | 译文与罗马音独立于主行 | G04,G05 | 待验 | — |

## 列表、下载与搜索配置

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 配置 | `list.isClickPlayList` | 点歌切换播放列表 | `false` | `S/SettingList.vue` | 榜单、在线歌单、红心分别点播 | G02,E02,G05 | 待验 | — |
| 配置 | `list.isShowSource` | 显示来源 | `true` | `S/SettingList.vue` | 我的列表中核对来源列变化 | G02,G05 | 待验 | — |
| 配置 | `list.isSaveScrollLocation` | 记住滚动位置 | `true` | `S/SettingList.vue` | 我的列表切单再返回，核对定位 | G02,D04 | 待验 | — |
| 配置 | `list.addMusicLocationType` | 添加歌曲位置 | `'top'` | `S/SettingList.vue` | 批量添加至顶部和底部，批内顺序不变 | G02,D02 | 部分通过 | D02 单内添加与跨单移动均验证置顶、置底、批内顺序和目标重复项。待 G02 入口。 |
| 配置 | `list.actionButtonsVisible` | 快捷操作常驻 | `false` | `S/SettingList.vue` | 开关后比较悬停和 Tab 聚焦 | G02,G05 | 待验 | — |
| 配置 | `download.enable` | 启用下载 | `false` | `S/SettingDownload.vue` | 开关核对侧栏和歌曲行下载入口 | H01,G05 | 待验 | — |
| 配置 | `download.isSavePathGroupByListName` | 按列表分目录 | `false` | `S/SettingDownload.vue` | 不同列表同名文件隔离 | H01,G05 | 待验 | — |
| 配置 | `download.savePath` | 下载路径 | `path.join(os.homedir(), 'Desktop')` | `S/SettingDownload.vue` | 默认用户桌面，打开、改选和取消 | H01,G05 | 待验 | — |
| 配置 | `download.fileName` | 下载命名 | `'歌名 - 歌手'` | `S/SettingDownload.vue` | 歌名在前、歌手在前及仅歌名 | H01,G05 | 待验 | — |
| 配置 | `download.maxDownloadNum` | 并发数量 | `3` | `S/SettingDownload.vue` | 1 至 6，超过 3 取消确认不变更 | H01,G05 | 待验 | — |
| 配置 | `download.skipExistFile` | 跳过已存在文件 | `true` | `S/SettingDownload.vue` | 遇同名成品按策略处理 | H01,G05 | 待验 | — |
| 配置 | `download.isDownloadLrc` | 独立歌词文件 | `false` | `S/SettingDownload.vue` | 开启才启用子选项 | H01,G05 | 待验 | — |
| 配置 | `download.isDownloadLxLrc` | 外置逐字歌词 | `true` | `S/SettingDownload.vue` | 外置开时核对复合词 | H01,G05 | 待验 | — |
| 配置 | `download.isDownloadTLrc` | 外置翻译 | `false` | `S/SettingDownload.vue` | 外置开时检查译文 | H01,G05 | 待验 | — |
| 配置 | `download.isDownloadRLrc` | 外置罗马音 | `false` | `S/SettingDownload.vue` | 外置开时检查注音 | H01,G05 | 待验 | — |
| 配置 | `download.lrcFormat` | 外置歌词编码 | `'utf8'` | `S/SettingDownload.vue` | UTF-8 与 GBK 回读 | H01,G05 | 待验 | — |
| 配置 | `download.isEmbedPic` | 嵌入封面 | `true` | `S/SettingDownload.vue` | 有图与无图文件分别回读 | H01,G05 | 待验 | — |
| 配置 | `download.isEmbedLyric` | 嵌入歌词 | `false` | `S/SettingDownload.vue` | 开启才启用嵌入子选项 | H01,G05 | 待验 | — |
| 配置 | `download.isEmbedLyricLx` | 嵌入逐字歌词 | `true` | `S/SettingDownload.vue` | 嵌入开时复核复合词 | H01,G05 | 待验 | — |
| 配置 | `download.isEmbedLyricT` | 嵌入翻译 | `false` | `S/SettingDownload.vue` | 嵌入开时复核译文 | H01,G05 | 待验 | — |
| 配置 | `download.isEmbedLyricR` | 嵌入罗马音 | `false` | `S/SettingDownload.vue` | 嵌入开时复核注音 | H01,G05 | 待验 | — |
| 配置 | `download.isUseOtherSource` | 允许下载换源 | `false` | `S/SettingDownload.vue` | 首源失败比较开关下的候选 | H01,E04,G05 | 待验 | — |
| 配置 | `search.isShowHotSearch` | 显示热门搜索 | `true` | `S/SettingSearch.vue` | 关闭后空框不显示热搜 | F02,G05 | 待验 | — |
| 配置 | `search.isShowHistorySearch` | 显示并记录历史 | `true` | `S/SettingSearch.vue` | 关闭后提交不再新增 | F02,G05 | 待验 | — |
| 配置 | `search.isFocusSearchBox` | 启动聚焦搜索 | `false` | `S/SettingSearch.vue` | 开关各冷启核对焦点 | F02,G05 | 待验 | — |

## 网络、托盘、同步、开放接口、主题与清理配置

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 配置 | `network.proxy.enable` | 代理开关 | `false` | `S/SettingNetwork.vue` | 分别核对平台、音源及媒体请求 | G05,A05,B02,F01 | 待验 | — |
| 配置 | `network.proxy.host` | 代理主机 | `''` | `S/SettingNetwork.vue` | 有效地址与空主机对照 | G05,A05 | 待验 | — |
| 配置 | `network.proxy.port` | 代理端口 | `''` | `S/SettingNetwork.vue` | 检查空值、非法值及重配 | G05,A05 | 待验 | — |
| 配置 | `tray.enable` | 关闭时最小化到托盘 | `false` | `S/SettingBasic.vue` | 关窗后比较隐藏与关闭 | H03,G01,G05 | 待验 | hidden 启动额外开启 |
| 配置 | `tray.themeId` | 托盘图标主题 | `0` | `S/SettingOther.vue` | 0 模板、1 原色、2 黑色、-1 自动随深浅切换 | H03,G05 | 待验 | — |
| 配置 | `sync.mode` | 同步角色 | `'server'` | `S/SettingSync/index.vue` | 停止服务后切换 server 与 client | H02,G05 | 待验 | — |
| 配置 | `sync.enable` | 启用同步 | `false` | `S/SettingSync/index.vue` | 启停、重连后检查状态 | H02,G05 | 待验 | — |
| 配置 | `sync.server.port` | 服务端口 | `'23332'` | `S/SettingSync/SyncServer.vue` | 占用、改端口、启用时禁改 | H02,G05 | 待验 | — |
| 配置 | `sync.server.maxSsnapshotNum` | 服务端快照数 | `5` | `M/sync/server/user/data.ts` | 正整数导入，超限核对淘汰 | H02,D04 | 待验 | 保留 maxSsnapshotNum 原拼写，内部配置 |
| 配置 | `sync.client.host` | 客户端主机 | `''` | `S/SettingSync/SyncClient.vue` | 有效地址、空地址、失联 | H02,G05 | 待验 | — |
| 配置 | `openAPI.enable` | 启用 OpenAPI | `false` | `S/SettingOpenAPI.vue` | 启停与状态提示 | H04,G05 | 待验 | — |
| 配置 | `openAPI.port` | 开放端口 | `'23330'` | `S/SettingOpenAPI.vue` | 端口冲突后重配恢复 | H04,G05 | 待验 | — |
| 配置 | `openAPI.bindLan` | 局域网绑定 | `false` | `S/SettingOpenAPI.vue` | 仅回环与全部 IPv4 接口对照 | H04,G05 | 待验 | — |
| 配置 | `theme.id` | 当前主题 | `'green'` | `S/SettingBasic.vue` | 指定、自动及节日默认值对照 | G05,D04 | 待验 | — |
| 配置 | `theme.lightId` | 自动浅色主题 | `'green'` | `S/SettingBasic.vue` | 系统转浅时应用 | G05 | 待验 | — |
| 配置 | `theme.darkId` | 自动深色主题 | `'black'` | `S/SettingBasic.vue` | 系统转深时应用 | G05 | 待验 | — |
| 配置 | `odc.isAutoClearSearchInput` | 自动清空搜索框 | `false` | `S/SettingOdc.vue` | 离开搜索页检查文本和草稿 | F02,G05 | 待验 | — |
| 配置 | `odc.isAutoClearSearchList` | 自动清空搜索列表 | `false` | `S/SettingOdc.vue` | 离开后检查上次搜索入口消失 | F02,G05 | 待验 | — |

## 新年默认值覆盖

模块初始化条件为 `new Date().getMonth() < 2`（本地月份从 0 开始）。两次赋值单独计数，不增加配置键数。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 新年 | `theme.id` | 一、二月默认主题 | `'happy_new_year'` | `common/defaultSetting.ts` | 12 月末、元旦、2 月末和 3 月初新配置对照，保留用户选择 | G05,D04 | 待验 | — |
| 新年 | `desktopLyric.style.lyricPlayedColor` | 一、二月默认已唱颜色 | `'rgba(255, 57, 71, 1)'` | `common/defaultSetting.ts` | 同一边界检查红色与常规绿色，已有颜色不丢 | G05,D04 | 待验 | — |

## 设置操作与维护

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `settings.tabs` | 设置目录与返回 | 基本设置 | `V/Setting/index.vue` | 依次打开 16 个分区，核对指定分区、无效参数回落及搜索返回后标签和滚动位置 | G05,G01 | 待验 | — |
| 功能 | `settings.keys` | 快捷键录制、清除、启停 | 局部开、全局关 | `S/SettingHotKey.vue、M/hotKey` | 核对 Delete 或 Backspace 清除、失焦提交、同键跨组冲突、禁用与注销，注册失败提示并保留旧绑定 | H03,G05,D04 | 待验 | — |
| 功能 | `settings.theme` | 展开、切换与自动配色 | 常规 green | `common/theme/createThemes.js、S/SettingBasic.vue` | 逐选 green、blue、blue_plus、orange、red、pink、purple、grey、ming、blue2、black、mid_autumn、naruto、china_ink、happy_new_year，右击自动项指定浅深主题 | G05 | 待验 | — |
| 功能 | `settings.custom` | 新增与右击编辑主题 | 自定义主题 | `S/ThemeEditModal` | 改名、主色、文字、背景图增删、侧栏、徽标和窗控配色，保存、另存、取消、删除后重开 | G05,D04 | 待验 | — |
| 功能 | `settings.proxy` | 网络代理 | 默认关 | `S/SettingNetwork.vue、main/utils/index.ts、M/winMain/main.ts` | 手动主机优先，端口空按 80，另验 -proxy-server 和 -proxy-bypass-list，分测平台、脚本、媒体与禁用重配 | G05,A05,F01 | 待验 | — |
| 功能 | `settings.cache` | 清理资源缓存 | 按大小显示 | `S/SettingOther.vue` | 清理后刷新大小，保留曲库和下载 | G05,D04 | 待验 | — |
| 功能 | `settings.sourceCache` | 清理换源记录与歌曲地址 | 分别计数 | `S/SettingOther.vue` | 分别清理，核对另一个缓存不变及后续重新取址 | G05,E04 | 待验 | — |
| 功能 | `settings.lyricCache` | 清理原词及已调整歌词 | 分别计数 | `S/SettingOther.vue` | 清原词不丢编辑，清偏移前取消无变化，确认后重读 | G05,G04,D04 | 待验 | — |
| 功能 | `settings.erase` | 清空列表数据 | 需确认 | `S/SettingOther.vue` | 合成库验证取消不变，确认清默认、收藏、自建与临时列表 | G05,D02 | 待验 | — |
| 功能 | `settings.about` | 关于与许可 | 设置页 | `S/SettingAbout.vue` | 重看协议，检查仓库、发布、FAQ、问题入口与外链处理 | G05 | 待验 | — |
| 功能 | `settings.update` | 检查版本和下载更新 | 独立定制版渠道 | `M/winMain/autoUpdate.ts、C/layout/UpdateModal.vue` | 检查、重试、下载进度、忽略及取消忽略、失败一周免提示、重启安装、更新日志和降级提示 | Z02,G05 | 待验 | 原生包和 XPC 签名、离线启动、覆盖升级及恢复需另验，渠道隔离 |

## 自定义音源管理和调用

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `source.import` | 本地导入 | .js 文件 | `S/UserApiModal.vue、M/userApi` | 核对元信息、原文、旧压缩记录、重复版本替换、坏文件与保存失败保留旧源 | A06,D04 | 待验 | — |
| 功能 | `source.online` | 在线导入 | 输入地址 | `S/UserApiOnlineImportModal.vue` | 固定响应对照成功、无效内容、超时和取消，失败不改变选择 | A06,G05 | 待验 | — |
| 功能 | `source.manage` | 选择、切源及删除 | 按需加载 | `U/useInitUserApi.ts、R/utils/musicSdk/api-source.js` | A→B→A、同标识同版本替换、删除当前源与删除失败，缓存按代次失效 | A06,E04 | 待验 | — |
| 功能 | `source.update` | 每源更新提醒 | 允许开关 | `S/UserApiModal.vue、M/userApi/renderer/preload.js` | updateAlert 只准一次，必填 log，超 1024 截断，无效更新地址剔除 | A01,A06 | 待验 | — |
| 功能 | `source.host` | 启用音源和异常恢复 | 隔离窗口 | `M/userApi/main.ts` | 加载、卸载、异常、无响应、崩溃和重连，失败不影响本地播放，隔离曲库和凭据 | A02,A07 | 部分通过 | 实际 XPC 验证拒绝无权限副本、隔离读取、异常恢复和强杀重连。客户端两份静态库不含脚本引擎。完整音源管理界面与正式签名未测。 |
| 功能 | `source.env` | 脚本运行环境 | 隔离上下文 | `M/userApi/renderer/user-api.html、preload.js` | 分测 DOM 存在探测与实际依赖、定时器清理、编码、URL、取消、随机数和异步异常 | A03,A07 | 待验 | 旧页有浏览器对象但 CSP 限网，裸 JSContext 缺浏览器对象，禁止直连 |
| 功能 | `source.contract` | 初始化与请求事件 | lx.version 2.0.0，env desktop | `M/userApi/renderer/preload.js` | 核对 currentScriptInfo 原文、EVENT_NAMES、on(request)、send(inited) 单次初始化及非法事件 | A01,P0-05 | 待验 | — |
| 功能 | `source.capabilities` | 动作与音质协商 | 按声明求交集 | `M/userApi/renderer/preload.js` | 五平台 musicUrl 核对 128k、320k、flac、flac24bit，local 另有 lyric 和 pic，检查无效结果及 URL 长度 2048 边界 | A01,A07 | 待验 | local 音质白名单为空，xm 不在 allSources |
| 功能 | `source.lyric` | 本地源歌词返回 | 声明 lyric | `M/userApi/renderer/preload.js verifyLyricInfo` | 原词必须是字符串且不超过 51200，翻译和罗马音各小于 5120，逐字小于 8192，扩展字段无效置 null | A01,G04 | 待验 | — |
| 功能 | `source.tools` | 脚本工具 | lx.utils | `M/userApi/renderer/preload.js` | 对照 crypto 的 aesEncrypt、rsaEncrypt、randomBytes、md5，buffer 的 from 和 bufToString，zlib 的 inflate 和 deflate，核对二进制、错误及往返 | A04 | 待验 | — |
| 功能 | `source.http` | 脚本请求桥和代理 | 单次 HTTP 上限 60 秒 | `M/userApi/renderer/requestGuard.js、preload.js` | 核对方法、头、body、form、formData、回调，拒绝非 HTTP(S)、本地及受限地址，禁自动重定向，整包与分块超过 5 MiB 失败 | A05 | 待验 | — |
| 功能 | `source.cancel` | 取消和超时 | 单次取源 20 秒 | `M/userApi/rendererEvent/rendererEvent.ts、M/userApi/renderer/preload.js` | 并发跨 await 取消只影响目标，回调不重复，迟到结果无效 | A03,A05,A06 | 部分通过 | 真实 XPC 验证音源跨 await 取消。取消或超时的内置平台计算不终止共享宿主，音源继续完成，后续平台调用成功。真实外网及多音源界面联动未测。 |
| 功能 | `source.accept` | 逐脚本验收 | 固定响应优先 | `R/utils/musicSdk/api-source.js` | 逐源、发行、音质、代理及网络错误登记，通过后再用获准样本，外部服务故障单列 | A07,C06 | 待验 | — |

## 五平台与聚合搜索

五平台各自对照歌曲搜索、热搜、榜单、歌单、评论、封面、歌词、来源链接与已声明的取址能力。分别重放取消、代理、限流、缺字段及空响应。平台搜索成功不能证明音源可播放。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `sdk.kw` | 酷我音乐 | kw | `R/utils/musicSdk/kw/index.js` | 核对输入建议 tipSearch、歌曲和专辑字段、歌词、封面、来源详情 | F01 | 部分通过 | 真实 XPC 固定响应验证搜索。单曲核对 rid 与专辑，专辑核对编号别名，保留单引号响应和超大编号。缺字段和桥接超限后可继续查询。线上接口、ATS 与代理未测。 |
| 功能 | `sdk.kg` | 酷狗音乐 | kg | `R/utils/musicSdk/kg/index.js` | 核对 hash 与专辑身份、封面、KRC 和来源详情 | F01,A08 | 部分通过 | 真实 XPC 固定响应覆盖搜索、专辑和单曲。核对哈希、歌曲、专辑及音轨编号，保留旧哈希形式，拒收并存的失败码。线上接口、ATS 与代理未测。 |
| 功能 | `sdk.tx` | QQ 音乐 | tx | `R/utils/musicSdk/tx/index.js` | 核对歌曲与专辑标识、封面、QRC 固定样本和来源详情 | F01,A08 | 部分通过 | 真实 XPC 回放搜索。固定样本核对曲目、媒体、专辑与 QRC，封面跳过空专辑 mid，歌词补查空歌曲编号。A08 三路线各 9/9。线上接口、TLS、代理与限流未测。 |
| 功能 | `sdk.wy` | 网易云音乐 | wy | `R/utils/musicSdk/wy/index.js` | 核对 songmid、专辑封面、歌词，搜索为空时云搜索补查当前页一次 | F01,F02 | 部分通过 | 真实 XPC 回放搜索。离线覆盖歌词、HTTP 400 补查及歌曲、权限和专辑编号冲突，权限为 null 时查同编号记录。线上接口、ATS、账号和 F02 换源未测。 |
| 功能 | `sdk.mg` | 咪咕音乐 | mg | `R/utils/musicSdk/mg/index.js` | 核对 copyrightId、封面、歌词变体及来源详情 | F01 | 部分通过 | 真实 XPC 固定响应覆盖搜索和专辑。核对版权号、歌曲及专辑编号，保留旧版权补查和短歌词。并存的 code 与 returnCode 须一致成功。线上接口、TLS、代理与限流未测。 |
| 功能 | `sdk.legacy` | 历史平台标识 | xm、bd | `R/utils/musicSdk/index.js、xm.js` | 旧曲可识别，缺失能力不误作当前搜索或播放源 | F01,D04 | 部分通过 | xm/bd 可识别，在线动作拒绝。D02 通过 103 首混排分页、定位和未知来源拒收测试。待 D04 迁移兼容复核。 |
| 功能 | `search.history` | 历史搜索 | 默认两行 | `C/layout/Toolbar/SearchInput.vue、C/material/SearchCandidates.vue` | 展开、单条删除或右击删除、确认清空，保留本次运行的「上次搜索」，翻页刷新不记历史 | F02 | 待验 | — |
| 功能 | `search.paste` | 搜索框右击粘贴 | 有选区或光标 | `C/material/SearchInput.vue、V/List/MusicList/components/SearchList.vue` | 剪贴板多行文本压缩空白并替换选区，顶部清除后恢复焦点，输入法合成期间回车不误提交 | F02,G02 | 待验 | — |
| 功能 | `search.hot` | 热门搜索及建议 | 热词最多 5 个 | `C/material/SearchInput.vue` | 空框展示候选，输入替换为建议，上下键循环、Home/End 首尾，回车或点击提交，空结果收起 | F02 | 待验 | — |
| 功能 | `search.draft` | 草稿与上次搜索 | 未提交不换结果 | `C/material/SearchInput.vue、C/layout/Toolbar/SearchInput.vue、R/main.ts` | Esc 或点外部收起，重聚焦继续，翻页保留草稿，跨页返回恢复已提交条件 | F02,G01 | 待验 | — |
| 功能 | `search.scope` | 歌曲与歌单筛选 | all、music，temp_source 为 kw | `V/Search/index.vue、common/constants.ts` | 左右键移动，回车或空格确认，换词保留页内筛选，切来源或类型回首页，跨页新搜与重启核对聚合默认 | F02,G01 | 待验 | — |
| 功能 | `search.page` | 搜索结果标题和分页 | 仅当前页 | `V/Search/MusicList、V/Search/SongListList` | 长关键词省略并可查看全文，单平台与歌单搜索不折叠，翻页后迟到包无效 | F02 | 待验 | — |
| 功能 | `search.stage` | 动态首批与补齐 | 五源聚合 | `V/Search/MusicList/useList.ts` | 四快一慢时先操作已到歌曲，补齐保留选择，刷新绕缓存，部分失败提示，换词取消旧请求 | F02 | 待验 | — |
| 功能 | `search.group` | 同曲分组 | 同页聚合 | `R/store/search/music/groups.ts` | 核对完整歌手、版本、署名和现场期数，同专辑组差不超过 10 秒，多候选或链式歧义复核 2 秒规则 | F02 | 待验 | — |
| 功能 | `search.release` | 跨专辑匹配 | 保留发行身份 | `R/store/search/music/groups.ts` | 等长桥接及整组 2 秒边界，核对双档字节数、同质哈希和无损冲突，不下载音频 | F02,P0-05 | 待验 | — |
| 功能 | `search.expand` | 展开音源、音质与发行 | 按平台去重计数 | `C/material/SongTable` | 核对最高音质、同平台多专辑，仅浏览可选红心但不可播或下载，重复点击或 Esc 收起 | F02,G02 | 待验 | — |
| 功能 | `search.pick` | 自动及手选来源 | 可用最高档，同档优先 wy | `V/Search/MusicList、C/material/SongTable` | 手选不改设置和当前播放，收起保留、换结果清空，主行操作随选，展开行直用该发行，下载另选音质 | F02,E04 | 待验 | — |
| 功能 | `search.retry` | 失败换源 | 聚合组内优先 | `R/utils/musicSdk/index.js findMusic、R/core/music/utils.ts` | 聚合只尝试同组其他可用平台各一次，普通曲按跨源匹配，验证缓存隔离与真实联调 | F02,F01,E04 | 待验 | — |

## 在线内容、来源收藏与评论

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `online.board` | 排行榜目录和歌曲 | kw / kw__16 | `V/Leaderboard` | 切平台、榜单、翻页，刷新目录和当前页，失效提示，右击播放全部、收藏、更新及取消 | F03,G02 | 部分通过 | 离线验证五平台目录、分页、整榜和刷新，核对分层编号、总数、页码及状态别名。线上接口、G02 界面与右键交互未测。 |
| 功能 | `online.browse` | 歌单分类与标签 | kw / new / 空标签 | `V/songList/List` | 切来源、排序、标签与分页，打开卡片再返回恢复滚动 | F03,G01 | 部分通过 | 固定响应验证五平台分类、标签、排序及分页，酷我检查返回页码。线上接口与 G01 页面返回滚动恢复未测。 |
| 功能 | `online.open` | 打开外部歌单 | 来源与链接或 ID | `V/songList/List/components/OpenListModal.vue` | 检查来源匹配、错误链接、输入保留，酷狗普通链接和酷狗码分别测 | F03 | 部分通过 | 拒绝跨平台、路径与片段编号冲突、百分号编码键冲突及歧义重定向。保留同值别名、酷狗码和 zlist。线上重定向和界面输入保留未测。 |
| 功能 | `online.detail` | 歌单详情 | 在线单或搜索结果 | `V/songList/Detail` | 查看信息、分批加载、播放全部及网易心动，连续打开两单时旧页不覆盖 | F03,G02 | 部分通过 | 五平台固定响应验证分页、转接、共享超时和迟到响应。核对分层数量、页码和身份，酷狗复合表达式及哈希改写均拒收，合法空单可读。线上平台、G02 播放及界面联动未测。 |
| 功能 | `online.collect` | 收藏榜单和歌单 | 未收藏 | `C/common/ListCollectionButton.vue` | 保存来源与顺序，重复点击不重复建单，未完整加载不可当成空单 | F03,D02 | 部分通过 | SQLite 文件库验证发行、建单回滚、旧数字编号查重及独立总数。分层异常 14 组和酷狗复合表达式 3 组均未建单，冷重开核对。线上平台及收藏按钮交互未测。 |
| 功能 | `online.update` | 手动更新 | 有来源 | `R/store/list/syncSourceList.ts` | 合并保留本地编辑，覆盖以远端为准，旧无基线、取消与分页失败分测 | F03,D02 | 部分通过 | 离线覆盖合并、覆盖、锁竞争、触发器、提交前后取消与旧来源更新。17 组异常在两种更新后均保留原曲、本地新增项、快照和更新时间。线上平台和确认弹窗未测。 |
| 功能 | `online.auto` | 批量管理来源更新 | 按单选择 | `V/List/MyList/components/ListUpdateModal.vue、U/listAutoUpdate.ts` | 核对上次时间和开关，启动串行合并，单项失败继续其余项 | F03,D04 | 部分通过 | 串行合并时单项失败不阻塞后续项。17 组异常均返回失败歌单 ID，重开后原记录不变。线上平台、D04 开关持久化及界面未测。 |
| 功能 | `online.detach` | 取消来源收藏 | 已收藏 | `R/store/list/syncSourceList.ts` | 保留本地并停止更新、移除整单和取消分测，确认间内容改变不得误删 | F03,D02,H02 | 部分通过 | 适配器与仓储均核对确认前版本，保留和移除覆盖双连接锁竞争，同名同曲删除重建后旧确认失效。确认弹窗、线上平台和 H02 设备同步未测。 |
| 功能 | `online.comments` | 播放详情评论 | 热门或最新 | `C/layout/PlayDetail/components/MusicComment` | 切页签、查看楼层回复、滚动游标加载、刷新、失败重试、关闭与切曲，旧响应不混入 | F03,G03 | 部分通过 | 离线覆盖楼层、图片、属地、游标和共享查询。QQ、咪咕错歌不发评论请求，酷狗和咪咕冲突状态不返回成功空页。线上平台和 G03 界面未测。 |

## 歌曲行、我的列表与本地音频

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `row.primary` | 序号、双击、右键播放 | 悬停或 Tab 聚焦 | `C/material/SongTable` | 三种点播入口核对发行和队列，依次复验搜索、榜单、在线单、红心、最近与本地单 | G02,E02 | 待验 | — |
| 功能 | `row.select` | 单选、多选与全选 | Command、Shift、Command+A | `C/material/SongTable/useSelection.ts` | 正反连选、逐首增减和跨页全选，改列表版本后禁用失效选区 | G02,D02 | 部分通过 | SQLite 表格单选、跨页补载、跳页和换单定位通过。连续筛选复用在用控件，零命中后清空筛选恢复原选中项。Command、Shift、全选和多选区失效待 G02。 |
| 功能 | `row.menu` | 更多与完整右键菜单 | 选区内批量 | `C/material/SongTable/useSongMenu.ts` | 比较播放、稍后播放、心动、红心、加入、下载、不喜欢，核对曲数，选区外及行内按钮仅当前曲，窄窗下载移入更多 | G02,E03 | 待验 | — |
| 功能 | `row.keyboard` | 菜单键盘操作 | 键盘模式 | `C/base/Menu.vue` | 上下键循环聚焦，回车或空格执行，长按不重复，Esc 或 Tab 关闭，隐藏后不可聚焦 | G02 | 待验 | — |
| 功能 | `row.info` | 搜索、复制与来源详情 | 按来源能力 | `C/material/SongTable/useSongMenu.ts` | 复制歌名、右击已选文字复制、发起站内搜索、打开平台原页，缺来源链接时不误开 | G02,F02 | 待验 | — |
| 功能 | `row.add` | 加入指定歌单或新建歌单 | 单曲或批量 | `C/common/ListAddModal.vue` | 查已有项，Command 连续添加保持弹窗，移动时关闭，核对顶底顺序 | G02,D02 | 部分通过 | D02 重复添加零写，首尾批量添加和移动保留请求顺序。弹窗、连续添加和键盘操作待 G02。 |
| 功能 | `row.local` | 移动、调整位置与移除 | 可管理列表 | `V/List/MusicList/index.vue` | 跨列表移动、批量指定位置、取消移除与确认，核对其余顺序和正在播放曲 | G02,D02 | 部分通过 | D02 跨单移动原子更新两端及来源意图，目标同键保留原发行。六处故障回滚、503 首及旧端冷读通过。待 G02 移除确认与播放联动。 |
| 功能 | `row.replace` | 本地歌单手动换源 | 单首 | `V/List/MusicList/components/MusicToggleModal.vue` | 核对搜索候选、换源与取消，保存后冷读，排除同曲不同发行污染 | G02,E04,D02 | 待验 | — |
| 功能 | `list.manage` | 默认、我的收藏及自建列表 | default、love | `V/List/MyList/useMenu.js、useEditList.ts` | 新建、改名、回车或失焦保存、移除与取消，区分内置单权限，检查来源详情及导入导出 | G02,D02 | 部分通过 | D02 核对新建、改名、内置单限制、来源快照与删除过期版本。界面确认、焦点及导入导出待后续任务。 |
| 功能 | `list.sort` | 歌单排序 | 用户列表 | `V/List/MyList/useDarg.ts` | Command 拖动重排歌单，内置单不动，输入时不触发拖动 | G02,D02 | 部分通过 | D02 目录重排保留被动移位项的原时间。Command 拖动及输入抑制待 G02。 |
| 功能 | `list.order` | 右键排序歌曲 | 当前列表 | `V/List/MyList/components/ListSortModal.vue` | 按歌名、歌手、专辑、时长、来源升降排序或随机乱序，取消不写入，重开核对顺序 | G02,D02 | 待验 | — |
| 功能 | `list.duplicate` | 检查重复歌曲 | 当前列表 | `V/List/MyList/components/DuplicateMusicModal.vue` | 预听、逐项移除、失败重试与无重复状态，保留不同版本 | G02,D02 | 待验 | — |
| 功能 | `list.search` | 歌单内搜索和跳转 | Command+F | `V/List/MusicList/components/SearchList.vue、V/List/MusicList/useSearch.js` | 输入法、粘贴、精确及模糊结果，上下键和回车定位，Command 选中播放，Esc 退出，失效页不跳错 | D03,G02 | 待验 | — |
| 功能 | `list.index` | 大单索引与滚动 | 空、千、万、五万首 | `V/List/MusicList/playlistPages.ts、V/List/scrollIndex.ts` | 命中位置与同分顺序对照全量重建，改名、换封面、置顶、预热、后台回收和切单取消 | D03,C02,G02 | 部分通过 | SQLite 实窗验证版本、精确匹配、坏行隔离、定位、换单取消及索引失效。60 Hz 超时 6/1,201。本轮无 75 Hz、120 Hz 屏幕。D03 模糊匹配、排序、预热与回收待验。 |
| 功能 | `list.import` | 选择本地文件 | 支持多选 | `V/List/MyList/actions.ts` | 分别选择 mp3、flac、ogg、oga、wav、m4a，特殊路径、取消、损坏、混合失败核对读入数和失败数 | G02,B01 | 待验 | — |
| 功能 | `local.tags` | 本地元数据和封面 | local，路径身份 | `R/utils/music.ts` | 核对曲名、歌手、专辑、时长、内嵌封面及同名 .jpg 和 .png，缺失文件可诊断 | B01,G02 | 待验 | — |
| 功能 | `local.decode` | 播放与定位 | 各容器和系统版本 | `R/plugins/player/index.ts` | 以合成样本分测 44.1、48、96 kHz，OGG/OGA 下 Vorbis、Opus、FLAC 对照解码帧、时长、Seek 与正常 EOF | B01,B07 | 待验 | 长度为零不能单独判坏，分别记 AVPlayer、AVAudioFile、AVAssetReader |
| 功能 | `recent.history` | 最近播放 | 本机最多 300 首 | `V/List/RecentPlays.vue` | 按 ID 去重重播置顶，下载与原曲合并，本地按路径，超限淘汰最早，不按天失效或跨机同步 | E05,D02 | 待验 | — |
| 功能 | `recent.record` | 记录时机 | 实际起播 | `R/core/useApp/usePlayer` | 预载、暂停恢复、换源重试、断流恢复和启动仅暂停不重复记 | E05 | 待验 | — |
| 功能 | `recent.filter` | 最近播放筛选与删除 | Command+F | `V/List/RecentPlays.vue` | 按歌名、歌手、专辑过滤，Esc 清筛选，点播和全部冻结快照，批量移除或确认清空含未命中，不动队列和文件 | E05,G02 | 待验 | — |

## 网易云账号、红心与心动模式

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `account.login` | 工具栏扫码登录 | 未登录 | `C/common/NeteaseLoginModal.vue、M/netease/auth.ts` | 等待扫码、确认、过期重试、关闭取消，头像昵称、就绪及错误刷新，不能安全保存时提示仅本次 | F04 | 待验 | 原生 Keychain 或重新认证，不明文迁移 |
| 功能 | `account.logout` | 退出、清理和换号 | 已登录 | `C/layout/Toolbar/NeteaseAccount.vue、M/netease/session.ts` | 退出清缓存及续播，清除失败提示重试，.logout 标记与迟到响应不可复活旧号 | F04,F05 | 待验 | — |
| 功能 | `likes.read` | 我的列表 · 网易云红心 | 有会话或离线缓存 | `V/List/NeteaseLikes.vue` | 登录、进页、工具栏与页内刷新共用状态，断网看已加载项，重连同步和超时重试，未确认时只读 | F04 | 待验 | — |
| 功能 | `likes.write` | 点亮与取消红心 | 无账号及缓存时隐藏列 | `C/common/NeteaseLikeBtn.vue` | 列表、播放栏、详情、队列同步，失败或结果不明不自动重发，不改变本地收藏和顺序 | F04,G02 | 待验 | — |
| 功能 | `likes.target` | 跨平台关联 | 优先所选发行 | `R/store/heartMode/likeMatch.ts` | 组内多专辑跟随选择，换源保持目标，组外完整歌手、版本、专辑、署名和 5 秒边界，主题曲或期数例外 2 秒 | F04,F02 | 待验 | — |
| 功能 | `likes.cache` | 歧义、缓存和限流 | 联网匹配缓存 7 天 | `R/store/heartMode/likeMatchCache.ts、likes.ts` | 已同步唯一且等长可直认，换号重取喜欢状态，灰心提示与重试，限流暂停补查，本地不支持、下载按原曲 | F04 | 待验 | — |
| 功能 | `heart.start` | 播放模式菜单开启或取消 | 账号就绪且有可用源 | `C/common/TogglePlayModeBtn.vue、R/core/player/heartMode.ts` | 当前曲继续，暂停保进度，跨源先匹配否则随机红心，无当前曲直接起播，准备中可取消 | F05 | 待验 | — |
| 功能 | `heart.seed` | 指定推荐种子 | 网易曲或歌单 | `C/material/SongTable、V/List/MyList/useMenu.js` | 右击网易曲或其下载、网易歌单详情及本地菜单选种，红心空或登录失效提示 | F05,F04 | 待验 | — |
| 功能 | `heart.refill` | 心动队列和换一批 | 按需补充 | `R/core/player/heartQueue.ts、C/common/PlayQueue.vue` | 新候选计数，保留当前与插播，历史回退，补充失败及停止，旧批次不覆盖新批次 | F05,E03 | 待验 | — |
| 功能 | `heart.exit` | 退出心动 | 切回普通模式 | `R/core/player/heartMode.ts` | 保留当前与插播，下次常规切歌恢复原列表位置，直接点歌立即切换，清心动续播 | F05,E02 | 待验 | — |
| 功能 | `heart.resume` | 重启续播 | 同一持久登录账号 | `R/core/player/heartResume.ts` | 从空播和有曲启动分别恢复当前、候选、插播和历史，进度及自动播放独立，换号或临时会话不恢复 | F05,E05,D04 | 待验 | — |

## 播放、取址与队列

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `play.intent` | 点播和播放全部 | 最新意图生效 | `R/core/player/listPlayback.ts、action.ts` | 选曲、取址、缓冲、就绪、起播、暂停、停止、结束和失败分记，快速切 A→B→C、暂停或停止后迟到结果不抢播 | E01,P0-05 | 部分通过 | E01 按实际生效的游标结算。取址、准备、起播单独限时，驱动收到确认的起播位置。异步暂停与停止先于后续媒体操作。当前最小播放器未接入 E01，E02、E04、E05 联调待验。 |
| 功能 | `play.network` | 在线播放和断流 | 受控媒体地址 | `R/plugins/player/index.ts、U/usePlayer/usePlayEvent.ts` | 首字节、Range 拖动、重定向、代理、过期、超时、断流和有限重试（MAX_FAULT_REFRESHES 为 2），分开统计脚本与媒体请求 | B02,E01 | 部分通过 | 回环 HTTP 和实际流 actor 验证两次 429 后成功、Range 定位及快速暂停恢复。时长修正不重置重试预算，迟到故障和旧断流计时无效。真实代理、线上取址与设备联调未测。 |
| 功能 | `play.cache` | 取址、降档与缓存 | 首选 128k | `R/core/music、R/utils/musicSdk/api-source.js` | 内存和 SQLite 跨启动命中，过期、刷新、手动换源、清缓存、脚本变更和迟到写入，检查 music_info_other_source | E04,A06 | 待验 | 常量 QUALITYS 还列 wav、ape、192k，不等于脚本开放档位 |
| 功能 | `play.preload` | 预载和双实例交接 | 曲尾 10 秒 | `U/usePlayer/usePreloadNextMusic.ts` | 取址中、缓冲、已就绪、失败及过期分别手切与自然结束，回拖、插播、切源、切设备后复核目标和有效期 | B04,E04 | 待验 | — |
| 功能 | `play.devices` | 指定或跟随系统设备 | default | `U/usePlayer/useMediaDevice.ts` | 耳机、蓝牙、USB 和多声道切换、拔出和唤醒，绑定失败不误外放，旧回调不夺回设备 | B03,G03 | 待验 | 旧音频上下文不支持选输出时高级音效有切换限制 |
| 功能 | `play.modes` | 播放模式 | listLoop | `R/store/player/sequence.ts、C/common/TogglePlayModeBtn.vue` | 顺序 list、列表循环 listLoop、单曲循环 singleLoop、随机 random、禁止自动切歌 none 分测手切及曲尾 | E02 | 待验 | — |
| 功能 | `play.history` | 回退和顺序预览 | 当前歌单 | `R/core/player/queueWindow.ts、playQueue.ts` | 随机整轮与跨轮、回退后前进、删除当前曲后首尾增补，预览、预载和下一曲相符，大单按需取相邻页 | E02,D02 | 待验 | — |
| 功能 | `play.dislike` | 不喜欢与规则管理 | 每行一条 | `S/DislikeListModal.vue、R/store/dislikeList/action.ts` | 从歌曲或队列添加，编辑保存或取消，按歌名、@歌手、歌名@歌手过滤，名称内 @ 换 #，全屏蔽不死循环 | E02,G05,H02 | 待验 | — |
| 功能 | `play.timer` | 基本设置 · 定时停止 | 未计时 | `S/PlayTimeoutModal.vue、R/core/player/timeoutStop.ts` | 开启、更新、取消、倒计时，等待曲终与立即暂停分测，取址中到点撤销待播和心动补充 | E05 | 待验 | — |
| 功能 | `play.resume` | 退出与恢复 | 自动播放及进度记忆均关 | `U/usePlayer/usePlayProgress.ts、main/app.ts` | 正常与异常退出，四种开关组合核对当前曲、时间、暂停及实际起播次数 | E05,D04 | 待验 | — |
| 功能 | `queue.open` | 播放栏及详情打开队列 | 自动定位当前 | `C/common/PlayQueue.vue` | 查看来源、继续控制播放、再次点击收起，Esc 依次关闭提示、菜单和队列，失败重试 | G03,E03 | 待验 | — |
| 功能 | `queue.jump` | 选中和跳播 | 当前项与待播项 | `C/common/PlayQueue.vue` | 单击选中、方向键与 Home/End 导航，左侧播放、双击、回车和右击播放跳到目标 | E03,G03 | 待验 | — |
| 功能 | `queue.insert` | 稍后播放和下一首播放 | playLater 身份为 null | `R/core/player/playQueue.ts、C/common/PlayQueue.vue` | 插入同曲多次，下一首播放移到队首，按实例单独拖动或 Alt 加上下键移动 | E03 | 待验 | — |
| 功能 | `queue.actions` | 队列行和更多菜单 | 右键完整菜单 | `C/common/PlayQueue.vue` | 核对收藏、下载、来源详情、红心和不喜欢，移除仅待播项，不改原歌单和文件 | E03,G03 | 待验 | — |
| 功能 | `queue.clear` | 清空、取消确认及空态 | 非空队列 | `C/common/PlayQueue.vue` | 取消或 Esc 保留，确认立即停止并清插播，重启仍空，发现音乐可重建队列 | E03,E05 | 待验 | 旧入口提供确认前取消，未见清空后撤销入口 |
| 功能 | `queue.restart` | 普通队列重启 | 未主动清空 | `R/core/player/playQueue.ts` | 还原普通播放记录，不恢复临时排序、移除及插播，心动会话另测 | E03,E05,F05 | 待验 | — |

## 播放栏、详情与声音处理

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `bar.controls` | 封面、曲名和控制区 | 底部播放栏 | `C/layout/PlayBar/index.vue` | 点击封面展开详情、标题复制、上一曲、播放暂停、下一曲、红心、收藏、模式和队列，桌面歌词左键显隐右键锁定 | G03,E01 | 待验 | — |
| 功能 | `bar.progress` | 进度预览与定位 | 全宽 | `C/common/ProgressBar.vue、C/layout/PlayBar/PlayProgress.vue` | 全宽、中等、迷你分别悬停和拖动，迷你回车或空格展开，Esc、失焦、拖出、未知时长、切歌取消 | G03,E01 | 待验 | — |
| 功能 | `bar.volume` | 音量面板 | 音量 100% | `C/common/VolumeBtn.vue` | 滚轮、滑杆、方向键步长 1%、Home/End、静音、Esc 关闭与焦点返回 | G03 | 待验 | — |
| 功能 | `detail.open` | 封面、歌曲信息和详情工具 | 详情收起 | `C/layout/PlayDetail` | 展开后查看歌词评论、倍速快捷档与重置、频谱、音效，左上、左下或 Esc 收起后播放继续且停不可见动画 | G03 | 待验 | — |
| 功能 | `detail.mouse` | 详情快捷收起和隐藏指针 | 详情展开 | `C/layout/PlayDetail/index.vue、autoHideMounse.js` | 非歌词菜单区域 400 毫秒内两次右击收起，核对焦点返回，全屏闲置 3 秒隐藏指针，移动恢复，控件上或按下时不隐藏 | G03 | 待验 | — |
| 功能 | `fx.eq` | 十段均衡器 | Q = 1.4 | `R/plugins/player/index.ts` | 合成扫频核对各段、叠加、预设及复位后响应 | B05 | 待验 | — |
| 功能 | `fx.ir` | 卷积混响 | 默认无 IR | `C/common/SoundEffectBtn/AudioConvolution.vue、U/usePlayer/useSoundEffect.ts` | 加载、解码、缓存和切换 IR，核对干湿增益与动态压缩，缺文件可诊断 | B05,B06 | 待验 | 旧界面选内置 IR 并自存参数，未见任意 WAV 导入控件 |
| 功能 | `fx.save` | 自定义 EQ 和混响预设 | 各自列表 | `R/store/soundEffect.ts、M/winMain/rendererEvent/soundEffect.ts` | 保存命名、应用、右键删除、重启回读，分别检查 31 项时新增入口隐藏 | G05,D04,B05 | 待验 | — |
| 功能 | `fx.pitch` | 变速保调和独立变调 | 均为 1 倍 | `C/common/SoundEffectBtn/PitchShifter.vue、U/usePlayer/usePlaybackRate.ts` | 合成音核对速率、基频和时长，关闭保调再切独立变调，复位 | B05,G03 | 待验 | 变调预设 UI 已注释 |
| 功能 | `fx.spatial` | 空间定位、增益和频谱 | 默认关闭空间和频谱 | `R/plugins/player/index.ts、C/common/AudioVisualizer.vue` | 检查环绕速度、半径、左右声道和峰值，详情与桌面独立显隐，静音、关效、换设备后复核 | B05,G03,G04 | 待验 | — |
| 功能 | `fx.stream` | 在线音效组合与输出质量 | 相同信号及输出链路 | `R/plugins/player/index.ts` | 下载、解码、缓冲、定位、切歌、取消时记录间隙、突变、削波、重叠、欠载和延迟 | B06,B07 | 待验 | 应用事件、时钟、数字回环和物理输出分列 |

## 内置均衡器预设

频带依次为 31、62、125、250、500、1000、2000、4000、8000、16000 Hz。默认列为各段预设增益。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 均衡器 | `pop` | 均衡器预设 | 6, 5, -3, -2, 5, 4, -4, -3, 6, 4 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `dance` | 均衡器预设 | 4, 3, -4, -6, 0, 0, 3, 4, 4, 5 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `rock` | 均衡器预设 | 7, 6, 2, 1, -3, -4, 2, 1, 4, 5 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `classical` | 均衡器预设 | 6, 7, 1, 2, -1, 1, -4, -6, -7, -8 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `vocal` | 均衡器预设 | -5, -6, -4, -3, 3, 4, 5, 4, -3, -3 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `slow` | 均衡器预设 | 5, 4, 2, 0, -2, 0, 3, 6, 7, 8 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `electronic` | 均衡器预设 | 6, 5, 0, -5, -4, 0, 6, 8, 8, 7 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `subwoofer` | 均衡器预设 | 8, 7, 5, 4, 0, 0, 0, 0, 0, 0 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |
| 均衡器 | `soft` | 均衡器预设 | -5, -5, -4, -4, 3, 2, 4, 4, 0, 0 | `R/plugins/player/index.ts` | 应用后逐段对照，切到自定义后复位 | B05,G05 | 待验 | — |

## 卷积脉冲响应

默认列为 mainGain / sendGain，写设置时各乘 10。`renderer/assets/medias/filters/` 有 14 个 WAV，其中 13 个注册在 convolutions，`medium-room1.wav` 未注册。计划中的 13 指可选项，额外文件不算新预设。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 混响 | `filter-telephone.wav` | telephone | 0.0 / 3.0 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `s2_r4_bd.wav` | s2_r4_bd | 1.8 / 0.9 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `bright-hall.wav` | bright_hall | 0.8 / 2.4 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `cinema-diningroom.wav` | cinema_diningroom | 0.6 / 2.3 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `dining-living-true-stereo.wav` | dining_living_true_stereo | 0.6 / 1.8 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `living-bedroom-leveled.wav` | living_bedroom_leveled | 0.6 / 2.1 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `spreader50-65ms.wav` | spreader50_65ms | 1 / 2.5 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `s3_r1_bd.wav` | s3_r1_bd | 1.8 / 0.8 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `matrix-reverb1.wav` | matrix_1 | 1.5 / 0.9 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `matrix-reverb2.wav` | matrix_2 | 1.3 / 1 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `cardiod-35-10-spread.wav` | cardiod_35_10_spread | 1.8 / 0.6 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `tim-omni-35-10-magnetic.wav` | tim_omni_35_10_magnetic | 1 / 0.2 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |
| 混响 | `feedback-spring.wav` | feedback_spring | 1.8 / 0.8 | `R/plugins/player/index.ts` | 选择后核对干湿增益、尾音和切换复位 | B05,B06 | 待验 | — |

## 歌词时间轴与独立面板

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `lyric.local` | 本地歌词 | 同名文件及内嵌标签 | `R/utils/music.ts` | 核对 .lrc 编码检测、.krc、内嵌普通及 [awlrc:...] 复合歌词，缺失损坏分别处理 | B01,G04 | 待验 | — |
| 功能 | `lyric.timeline` | 当前行与逐字进度 | LRC、KRC、QRC | `R/core/lyric.ts、L/core/lyric.ts` | 起播、暂停、定位、倍速、切歌、停止时核对详情、桌面、状态栏与 OpenAPI 同步及清空 | E05,G04,H03,H04 | 待验 | 原生目标为共用无头时间轴 |
| 功能 | `lyric.display` | 歌词显示与选择 | 逐行 | `C/layout/PlayDetail/LyricPlayer.vue、useSelectAllLrc.js` | 滚轮或拖动浏览后跳转或恢复跟随，开启选择后 Command+A 全选，右击复制选区，核对翻译、罗马音、简繁和无歌词 | G04 | 待验 | — |
| 功能 | `lyric.edit` | 右击歌词编辑时间偏移 | 原词偏移 | `C/layout/PlayDetail/components/LyricMenu.vue、M/winMain/rendererEvent/music.ts` | ±10 和 ±100 毫秒逐项调整，重开核对 SQLite 原始及编辑词，重置移除编辑，下载曲按原曲映射 | G04,D04 | 待验 | 编辑入口为偏移调整 |
| 功能 | `lyric.panel` | 独立窗口控制条 | 未锁定 | `L/components/layout/ControlBar.vue` | 拖动、关闭、锁定、置顶、当前行放大、字号增减、左键粗调右键细调透明度，穿透后由外部解锁 | G04 | 待验 | — |
| 功能 | `lyric.layout` | 横排与竖排 | 横排 | `L/components/layout/LyricHorizontal、LyricVertical` | 逐字、逐行、长行、扩展行、间距、对齐和滚动位置组合验证，分别重置颜色和窗口设置 | G04,G05 | 待验 | — |
| 功能 | `lyric.visibility` | 隐藏与恢复 | 暂停及全屏隐藏 | `L/useApp、M/winLyric` | 悬停、暂停、全屏重叠时核对显隐，置顶刷新，多屏、Spaces、拔屏、睡眠后找回窗口 | G04 | 待验 | — |
| 功能 | `lyric.channel` | 重开与状态隔离 | 独立歌词窗口 | `L/core/mainWindowChannel.ts、M/winLyric/preload.ts` | 反复启停，核对配置、歌词、频谱和主窗通信，旧通道断开，禁读无关数据 | G04,H03 | 待验 | — |

## 下载和文件管理

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `download.choose` | 单曲与批量下载 | 需启用 | `C/common/DownloadModal.vue、DownloadMultipleModal.vue` | 单首按可用档位，批量选 128k、320k、flac、flac24bit，核对指定发行、不可用档和重复任务 | H01,E04 | 待验 | — |
| 功能 | `download.view` | 下载页筛选和快捷操作 | 全部 | `V/Download/index.vue、useTab.js` | 核对全部、进行中、暂停、错误、已完成，进度、速度、状态、音质，Shift、Command、Command+A 和选区内外菜单 | H01,G02 | 待验 | — |
| 功能 | `download.manage` | 开始、暂停、恢复及移除 | 单项或批量 | `V/Download/useTaskActions.js、R/store/download/action.ts` | 切换 waiting、run、pause、error、completed，验证并发名额、迟到取址、重试与退出重开 | H01 | 待验 | — |
| 功能 | `download.inline` | 下载行内按钮 | 按任务状态显示 | `V/Download/index.vue、C/material/ListButtons.vue` | 执行和等待可暂停，暂停或失败可开始，失败显示搜索，其余显示文件，完成可播，各状态可移除 | H01,G02 | 待验 | — |
| 功能 | `download.use` | 已下载歌曲右键操作 | 完成文件 | `V/Download/useMenu.js、R/utils/music.ts` | 播放、心动、稍后播放、定位文件、收藏、来源详情、搜索及移除，路径失效检查保存目录 | H01,E01,F05 | 待验 | 旧本地下载播放检查排除 .ape |
| 功能 | `download.path` | 保存路径和成品归属 | 桌面 | `R/store/download/utils.ts、action.ts` | 按歌单分组，非法文件名、同名、磁盘满、临时文件替换、Range 与版本变化，核对归属和大小再提交，取消不误删 | H01 | 待验 | — |
| 功能 | `download.tags` | 封面与歌词写入 | 嵌入封面 | `R/store/download/action.ts` | 逐格式回读标签和外置歌词，写标签时成品被替换、封面失败和拒写均保护原件 | H01 | 待验 | — |
| 功能 | `download.recovery` | 恢复完成状态 | 数据库写入失败 | `R/store/download/completion.ts、action.ts` | 先查 download_list 未完成且带 tempPath 项，无则跳过，有则在旧隔离副本进入下载列表，等 saveCompletion 并退出后重读 isComplate=1 且无 tempPath | D04,H01,D05 | 待验 | persist:win-main 中 lx.download.completed.* 为兜底，不能确认则标未决、不重下，不解析 LevelDB，原生另用原子文件 |

## 持久化、备份与恢复

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `data.snapshot` | 迁移前一致性副本 | SQLite v7 | `main/worker/dbService/tables.ts` | 离线副本核对已提交 WAL、db_info、my_list、my_list_source_sync、my_list_music_info、my_list_music_info_order，损坏、未知版本或空间不足不写原库 | D01,D05 | 部分通过 | 同时保护账户与进程主目录及数据卷映射。两种隔离 v7 备份只含已提交事务，主库、WAL、SHM 摘要不变，产物可写且可冷读。D05 真实迁移与回退未测。 |
| 功能 | `data.tables` | 核对曲库附属数据 | 同一快照 | `main/worker/dbService/tables.ts` | 比对 dislike_list、music_info_other_source、music_url、music_url_cache、lyric、download_list、recent_play，缺失与空值分开 | D01 | 已通过 | 两种备份均核对 12 张非空表、7 个索引和文件头 (1,1)。保留 isComplate、原始与编辑歌词、来源编号及开头的 U+FEFF。嵌套下载路径为 null 或空串时使用有效的旧顶层路径。 |
| 功能 | `data.pages` | 五万首歌单读写 | 分页摘要与稀疏排序 | `main/worker/dbService/modules/list` | 核对游标、版本、按 ID 定位、首尾增量、批量移动与去重、并发回滚和冷读，重复添加无冗余排序写 | D02,P0-05 | 已通过 | LXLibrary 77 项通过。`Scripts/test.sh D02` 对照两份副本各 500 页、定位 43,210 和冷重开末页。重复添加三表零写，六处跨单故障均回滚。筛选隔离坏行，保留原位置和 UTF-8 键。 |
| 功能 | `data.json` | 迁移设置和会话状态 | 7 个活跃 JSON 存储 | `common/constants.ts、main/utils/migrate.ts` | 核对 config_v2、data、heart_queue、hot_key、user_api、theme、sound_effect，复核页面、播放、心动进度、历史、滚动、选中、更新与忽略版本 | D04 | 待验 | lyrics、lyrics_edited 和 sync.json 仅历史兼容，歌词现存 SQLite |
| 功能 | `data.layers` | 导入与回退演练 | 两层数据分别复制 | `M/netease/session.ts、M/sync、M/winMain/main.ts` | 核对 LxDatas 库和 sync/client、sync/server，以及上层 netease.session、.likes、.logout 和下载兜底，写后回旧版冷读、离线编辑和重连 | D05,D04,F04 | 待验 | 凭据安全迁移或重登，冲突保留两份，禁双写 |
| 功能 | `backup.all` | 设置 · 全部导入导出 | allData、allData_v2 | `S/SettingBackup.vue、common/utils/backup.ts` | .lxmc 往返设置和歌单，兼容早期 defaultList，列表成功但设置失败须提示 | D04 | 待验 | 全部备份仅含设置与歌单，不覆盖完整运行数据 |
| 功能 | `backup.lists` | 设置 · 列表备份 | playList、playList_v2、defautlList | `S/SettingBackup.vue、main/worker/dbService/modules/list` | 按 ID 合并目录，同 ID 覆盖歌曲前确认，保留未涉及列表和来源状态，旧拼写只还原默认单 | D04,D02 | 待验 | — |
| 功能 | `backup.part` | 我的列表 · 单张导入导出 | playListPart、playListPart_v2 | `V/List/MyList/useShare.ts` | 同 ID 可覆盖或改新 ID 共存，校验名称、插入位置、来源快照与导入时并发改名 | D04,D02 | 待验 | — |
| 功能 | `backup.settings` | 设置 · 配置备份 | setting、setting_v2 | `common/utils/backup.ts parseSettings` | 旧结构转换，分钟数兼容数字，枚举、范围和类型异常拒绝，保留其他平台值 | D04,G05 | 待验 | 备份导入跳过 version 并将 common.isAgreePact 置 false |
| 功能 | `backup.export` | 歌单导出为文本和 CSV | 选择合并或在目录逐单输出 | `S/SettingBackup.vue` | 分别验多单、列头、特殊字符、覆盖提示、取消及拒写 | D04 | 待验 | 此入口不支持从文本或 CSV 恢复 |
| 功能 | `backup.invalid` | 导入与写入失败 | .json 或 .lxmc | `R/utils/backup.ts、common/utils/backup.ts` | 旧压缩及双重序列化、类型错配、同 ID 不同酷狗 hash、残缺来源、损坏及替换失败时核对原件 | D04,D05 | 待验 | — |

## 设备同步

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `sync.server` | 开启服务端 | server，关闭 | `S/SettingSync/SyncServer.vue、M/sync/server` | 端口、地址、连接码刷新、在线设备及上次连接时间，移除设备后要求重新认证，端口占用可恢复 | H02 | 待验 | — |
| 功能 | `sync.client` | 连接服务端 | client，主机未填 | `S/SettingSync/SyncClient.vue、C/layout/SyncAuthCodeModal.vue` | 输入主机和连接码，核对本机地址、成功、认证失败、IP 被阻止、取消和断线重连 | H02 | 待验 | — |
| 功能 | `sync.direction` | 初次对齐与冲突选择 | 分别确认歌单及不喜欢 | `C/layout/SyncModeModal.vue` | 分测本地优先合并、远端优先合并、本地覆盖远端、远端覆盖本地及取消，核对方向与顺序 | H02 | 待验 | — |
| 功能 | `sync.wire` | 认证和消息传输 | HTTP 认证、WebSocket | `M/sync/client/auth.ts、M/sync/server/server/auth.ts、M/sync/utils.ts` | 固定对端验证 AES-128-ECB、RSA-OAEP 互通，字符串长度 1024 时不压缩，1025 时核对 cg_ 前缀与 gzip，错误连接不污染配对 | H02,P0-05 | 待验 | — |
| 功能 | `sync.lists` | 普通和来源歌单双向同步 | 共同快照 | `M/sync/client/modules/list、M/sync/server/modules/list` | 增删、改名、换源、重排、离线并发、来源删后重加，核对本地编辑、远端基线及重连 | H02,D05 | 待验 | — |
| 功能 | `sync.dislike` | 同步不喜欢规则 | dislike_list | `M/sync/client/modules/dislike、M/sync/server/modules/dislike` | 共同基线为空或并发增删，重试时保留各端变更 | H02 | 待验 | — |
| 功能 | `sync.snapshot` | 快照、备份与恢复 | 按设备确认 | `M/sync/server/modules/snapshotIndex.ts、M/sync/migrate.ts` | 单张变化复用其余快照，回执中断、多端确认、重启淘汰、损坏、导入备份和重新配对不回退基线 | H02,D05 | 待验 | — |
| 功能 | `sync.current` | 当前双端 | 原生与 v0.0.13 | `source-list-device-sync.electron.cjs` | 交换服务端和客户端，核对双向身份、次序、快照与离线重连 | H02 | 待验 | — |
| 功能 | `sync.legacy` | 历史双端 | v0.0.10、v0.0.11、v0.0.12 | `M/sync/legacyListFormat.ts` | 每版分别作客户端与服务端，核对数字、字符串、.0 文本键、缺省与字段顺序、旧端冷读、重加及无法判定的删除保留策略 | H02,D05 | 待验 | 按版本分别提供旧 dist 才能跑对应场景 |
| 功能 | `sync.remote` | 跨设备同步 | 移动端及独立同步服务端 | `M/sync` | 分别验证配对、弱网、中断与恢复，同机双实例单列 | H02,Z01 | 待验 | 缺少真实对端须标未测 |

## 搜索排序、启动参数与外部唤起

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 功能 | `search.rank` | 聚合歌单排序 | 仅歌单搜索 | `R/store/search/songlist/ranking.ts` | 关键词相关性 65%、热度 35%，核对无播放数、同源连续扣分及同分顺序 | F02 | 待验 | — |
| 功能 | `search.cache` | 候选与平台结果缓存 | 建议 120 秒、热搜 1800 秒 | `R/store/search/platformCache.ts` | 并发请求复用，单个取消不影响其余，异常不缓存，超时、过期与强制刷新分别验证 | F02 | 待验 | — |
| 功能 | `cli.search` | 命令行搜索 | -search=关键词 | `U/useHandleEnvParams.ts` | 冷启后替换搜索页，保留中文和空格 | H04,F02 | 待验 | — |
| 功能 | `cli.play` | 命令行播放歌单 | -play，type=songList | `U/useHandleEnvParams.ts` | myList 按 name、从 1 起 index 定位，五平台按 source、link、index，缺单不误播 | H04,E02 | 待验 | — |
| 功能 | `link.dispatch` | 协议启动与已运行分发 | lxmusic:// | `main/app.ts、U/useDeeplink/index.ts` | open-url、二次实例、启动前排队，启动参数与待处理同链去重，暂停不等待网络，坏编码、非法 JSON 或未知动作提示并聚焦 | H04 | 待验 | 旧版只对启动参数与待处理重复项去重 |
| 功能 | `api.server` | 设置 · 开放 API | 关闭，127.0.0.1:23330 | `M/openApi/index.ts、S/SettingOpenAPI.vue` | 显示地址、状态与帮助，开启局域网绑定 0.0.0.0，端口占用和重配失败可见，退出断订阅和连接 | H04 | 待验 | 旧版按末段分发，允许跨域，未知路由返回 401 |

## URL Scheme

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 协议 | `lxmusic://music/search` | 搜索 | 路径或 data.keywords | `U/useDeeplink/useMusicAction.js` | 单词、来源加词与 128 长度边界，收起详情并聚焦 | H04,F02 | 待验 | — |
| 协议 | `lxmusic://music/play` | 直接播放 | data 歌曲对象 | `U/useDeeplink/useMusicAction.js` | 五平台逐项校验必填字段、音质及 kg 哈希，转换后置顶插播 | H04,E03 | 待验 | — |
| 协议 | `lxmusic://music/searchPlay` | 查找后播放 | 歌名-歌手或 data | `U/useDeeplink/useMusicAction.js` | 校验 name、singer、albumName、interval、playLater，有曲时可追加，空播起播，迟到不抢播 | H04,E03,F02 | 待验 | — |
| 协议 | `lxmusic://songlist/open` | 打开在线单 | source 和 url 或 id | `U/useDeeplink/useSonglistAction.js` | 核对来源、ID、链接和详情内替换，缺参数提示 | H04,F03 | 待验 | — |
| 协议 | `lxmusic://songlist/play` | 播放在线单 | 另可传 index | `U/useDeeplink/useSonglistAction.js` | 指定位置播放，分测空单和越界 | H04,F03 | 待验 | — |
| 协议 | `lxmusic://player/play` | 播放 | 已有曲目 | `U/useDeeplink/usePlayerAction.ts` | 暂停后恢复 | H04,E01 | 待验 | — |
| 协议 | `lxmusic://player/pause` | 暂停 | 播放或等待中 | `U/useDeeplink/usePlayerAction.ts` | 迟到取址不恢复 | H04,E01 | 待验 | — |
| 协议 | `lxmusic://player/skipNext` | 下一首 | 有队列 | `U/useDeeplink/usePlayerAction.ts` | 按预览前进 | H04,E02 | 待验 | — |
| 协议 | `lxmusic://player/skipPrev` | 上一首 | 有历史 | `U/useDeeplink/usePlayerAction.ts` | 按历史回退 | H04,E02 | 待验 | — |
| 协议 | `lxmusic://player/togglePlay` | 切换播放 | 有曲目 | `U/useDeeplink/usePlayerAction.ts` | 连续两次核对状态 | H04,E01 | 待验 | — |
| 协议 | `lxmusic://player/collect` | 收藏 | 当前曲 | `U/useDeeplink/usePlayerAction.ts` | 写入本地收藏 | H04,G02 | 待验 | — |
| 协议 | `lxmusic://player/uncollect` | 取消收藏 | 已收藏 | `U/useDeeplink/usePlayerAction.ts` | 仅移除本地收藏 | H04,G02 | 待验 | — |
| 协议 | `lxmusic://player/dislike` | 不喜欢 | 当前曲 | `U/useDeeplink/usePlayerAction.ts` | 更新规则并核对后续过滤 | H04,E02 | 待验 | — |

## OpenAPI 路由

状态与订阅的 filter 用英文逗号分隔。默认 status、name、singer、albumName、lyricLineText、duration、progress、playbackRate。`main/app.ts` 另初始化 picUrl、lyricLineAllText、lyric、tlyric、rlyric、lxlyric、collect、volume、mute。控制请求的 OK 仅表示已分发，需另核对播放事件。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 接口 | `/status` | 状态查询 | filter 可选 | `M/openApi/index.ts` | 核对 JSON 默认字段、定向筛选、无效筛选回落及初始 stoped 拼写 | H04 | 待验 | — |
| 接口 | `/lyric` | 原词 | 文本 | `M/openApi/index.ts` | 无词及切曲输出与当前状态一致 | H04,E05 | 待验 | — |
| 接口 | `/lyric-all` | 完整歌词 | JSON | `M/openApi/index.ts` | 核对 lyric、tlyric、rlyric、lxlyric | H04,E05 | 待验 | — |
| 接口 | `/play` | 播放 | 当前曲 | `M/openApi/index.ts` | 恢复播放并核对状态事件 | H04 | 待验 | — |
| 接口 | `/pause` | 暂停 | 当前曲 | `M/openApi/index.ts` | 暂停后进度停止推进 | H04 | 待验 | — |
| 接口 | `/skip-next` | 下一首 | 当前队列 | `M/openApi/index.ts` | 插播优先 | H04 | 待验 | — |
| 接口 | `/skip-prev` | 上一首 | 有历史 | `M/openApi/index.ts` | 回到历史项 | H04 | 待验 | — |
| 接口 | `/seek` | 定位 | offset 秒 | `M/openApi/index.ts` | 含 0 和时长，parseFloat 后取三位小数，越界或 NaN 返回 400 | H04 | 待验 | — |
| 接口 | `/collect` | 本地收藏 | 当前曲 | `M/openApi/index.ts` | 核对 collect 变更 | H04 | 待验 | — |
| 接口 | `/uncollect` | 取消本地收藏 | 已收藏 | `M/openApi/index.ts` | 不改红心 | H04 | 待验 | — |
| 接口 | `/volume` | 调音量 | volume | `M/openApi/index.ts` | parseInt 后 0 至 100 映射到 0 至 1，越界或 NaN 返回 400 | H04 | 待验 | — |
| 接口 | `/mute` | 静音开关 | mute | `M/openApi/index.ts` | true 和 false 分别生效，非法值返回 400 | H04 | 待验 | — |
| 接口 | `/subscribe-player-status` | 订阅状态 | SSE，filter 可选 | `M/openApi/index.ts` | 首发筛选快照，随后逐键 event 和 JSON data，多连接互不干扰，断开清理 | H04,E05 | 待验 | — |

## Electron 对照入口

`npm run test:electron` 调用 `tests/run-electron-tests.cjs` 串行运行下列 7 套，任一失败总退出码非零。仅在隔离副本先完成构建。下表为套件名和去除 `tests/` 后的命令参数。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 套件 | `heart-mode` | 登录、心动、普通队列和恢复 | 模拟账号与音频 | `heart-mode/electron.cjs` | 含 recent-plays.electron.cjs、play-progress.cjs、song-table.cjs、heart-mode/quit-flush.cjs，对照重启前后状态 | F04,F05,E03,E05,G03 | 待验 | — |
| 套件 | `library-view` | 五万首歌单 | 隔离建库 | `library-view.electron.cjs` | 核对分页、菜单、跨页批量、定位及失败恢复 | D02,D03,G02 | 部分通过 | SQLite 驱动 NSTableView，20 轮首开、20 轮冷粘贴和 400 次预热换词均无失败。另用三条坏元数据核对 21 次搜索和选择恢复。多选菜单、模糊搜索及完整编辑界面待 D03/G02。 |
| 套件 | `search-songs` | 歌曲搜索 | 仅 songs | `search-navigation.electron.cjs songs` | 联用 search-results.cjs、song-table.cjs 验分组、发行及行操作 | F02,G02 | 待验 | — |
| 套件 | `toolbar-navigation` | 工具栏导航 | 隔离历史 | `toolbar-navigation.electron.cjs` | 比较前进后退、刷新、滚动恢复与来源更新 | G01,F03 | 待验 | — |
| 套件 | `source-list-device-sync` | 双实例同步 | 默认未传旧版目录 | `source-list-device-sync.electron.cjs` | 对照多端来源状态与快照，旧版矩阵需依次另传三个 dist | H02,D05 | 待验 | — |
| 套件 | `lyric-window-isolation` | 歌词窗口隔离 | 独立窗口 | `lyric-window-isolation.electron.cjs` | 验证受限接口和通信 | G04 | 待验 | — |
| 套件 | `user-api-cancel` | 脚本取消 | 并发请求 | `user-api-cancel.electron.cjs` | 对照跨 await 取消隔离 | A03,A05 | 待验 | — |

## 额外回归和验收路径

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 对照 | `search.all` | 完整搜索导航 | 不传参数 | `search-navigation.electron.cjs` | 覆盖首次、浏览、重启、弹层、交互、歌单和歌曲，另传 cold-search 测冷搜 | F02,G01 | 待验 | 串行入口只传 songs |
| 对照 | `fullscreen` | 原生全屏 | 可切换全屏的桌面 | `fullscreen.electron.cjs` | 全屏、退出、顶部避让与恢复 | G01,G03 | 待验 | 不在七套之内 |
| 对照 | `package` | Mac 安装包 | 隔离构建 | `mac-package.cjs` | 核对包结构及启动，原生补验应用与 XPC 签名、升级及安全回退 | Z02 | 待验 | — |
| 对照 | `fixtures` | 曲库与运行样本 | 固定种子 | `library-perf-fixture.cjs、runtime-perf.cjs` | 两次生成业务值及事件相同，含旧 ID、重复插播、混合语言、缺字段和失败响应 | P0-03,P0-05 | 待验 | — |
| 对照 | `bench.library` | 数据库和列表性能 | 隔离串行 | `run-perf-benchmarks.cjs、library-perf.cjs、library-perf-worker.cjs、perf-b0-scenarios.cjs` | 空库与五万首首屏、分页、切单、缓存和深跳，区分原型与正式库 | P0-04,C02,D02 | 部分通过 | Release SQLite 五万首，开库后首次读取 100 行 P50 7.56 ms，深跳 0.75 ms。实窗切单至首行 16.57 ms，首帧回调 31.64 ms，冷粘贴 286.45 ms，预热换词 4.97 ms。未与 Electron 同机配对重测。 |
| 对照 | `bench.runtime` | 启动、隐藏和播放测量 | 同设备同负载 | `runtime-perf.cjs、runtime-memory.cjs、library-view.electron.cjs` | 按共享场景记录所有进程、冷启动、120 Hz 滚动、换词、交接、隐藏 5/60/150 秒、音效和频谱，单列事件和实声 | P0-05,P0-04,P0-06,C01,C04,C05 | 待验 | 旧入口 --mute-audio，--memory 未加载音源窗口，--handoff 不代表持续有声功耗 |
| 对照 | `bench.prototype` | 最小播放器联调 | 隔离 Release | `library-view.electron.cjs、user-api-cancel.electron.cjs` | 选择音源、查歌、播放、切歌、设备、隐藏恢复和退出，单次起播，宿主失败仍可本地播 | C03,C06 | 部分通过 | 临时签名的 Release 包分别用窗口和无窗口验证真实 XPC、回环 TCP 流、隐藏恢复和宿主中断。每轮四个意图各起播一次。离线 PCM 输出，真机切换未在本轮复测。 |
| 对照 | `bench.stability` | 功能开启后的长测 | 同一组进程 | `runtime-perf.cjs` | 连续播放 8 小时及至少 30 分钟交互循环，核对异常、内存与功耗，含候选兼容进程 | C06,C04,C05,Z02 | 待验 | — |
| 对照 | `audit.flows` | 功能逐行验收 | 完整原生构建 | `README.md、run-electron-tests.cjs` | 搜索选发行至红心下载本地播，导入编辑至同步离线重连，隐藏唤醒退出至续播，追踪未测与差异 | Z01,Z02 | 待验 | — |

## 单元与集成对照

`npm test` 通过 `heart-mode/register.cjs` 加载 `tests/*.test.cjs` 和 `tests/heart-mode/*.test.cjs`。同一行按主题归组，列出实际文件，`npm run test:heart` 仅运行心动目录。测试名说明对照范围，不代表本任务已运行。

| 类别 | 标识 | 入口与功能 | 默认值或前提 | 旧实现 | 对照用例 | 迁移任务 | 状态 | 已知差异 |
|---|---|---|---|---|---|---|---|---|
| 回归 | `app-lifecycle` | 启动与隐藏 | npm test | `app-lifecycle.test.cjs` | 核对首次隐藏、激活、关窗和退出 | G01,H03 | 待验 | — |
| 回归 | `background-idle` | 后台回收 | npm test | `background-idle.test.cjs、p2-list-lru-cache.test.cjs、lazy-worker.test.cjs` | 区分短暂和持续隐藏，验证恢复中断回收 | C04,G01 | 待验 | — |
| 回归 | `backup` | 备份与来源 | npm test | `backup.test.cjs、backup-source.test.cjs` | 验证替换失败、历史格式、来源快照和下一轮合并 | D04,D05 | 待验 | — |
| 回归 | `base-controls` | 基础控件与页面参数 | npm test | `base-controls.test.cjs、vue-view-contracts.test.cjs` | 检查可见区、菜单焦点、路由参数及恢复位置 | G02,G01 | 待验 | — |
| 回归 | `build-sqlite` | 构建约束 | npm test | `build-sqlite.test.cjs、build-typecheck.test.cjs、devtools.test.cjs` | 对照打包依赖、类型检查和开发工具缓存，单列平台差异 | Z02,P0-02 | 待验 | — |
| 回归 | `common-playback-controls` | 共用播放控件 | npm test | `common-playback-controls.test.cjs` | 核对红心绑定和切曲状态 | G03,F04 | 待验 | — |
| 回归 | `db-statement-cache` | 数据库版本及迁移 | npm test | `db-statement-cache.test.cjs、db-v5-migration.test.cjs、library-migration.test.cjs、library-migration-plans.test.cjs` | 核对连接隔离、旧库升级、查询计划和旧端重读 | D01,D05 | 部分通过 | 旧端 npm 测试通过。D01 已验 v7 的 WAL 一致性，D02 写入后旧端读回来源编号及同步状态。D05 旧库迁移与回退待验。 |
| 回归 | `dislike-reconnect` | 不喜欢规则 | npm test | `dislike-reconnect.test.cjs` | 并发更改与断线后再合并 | H02,E02 | 待验 | — |
| 回归 | `download-files` | 下载 | npm test | `download-files.test.cjs、download-metadata.test.cjs、download-persistence.test.cjs、download-scheduler.test.cjs、download-view.test.cjs` | 对照文件归属、标签、重启恢复、调度及页面选择 | H01 | 待验 | — |
| 回归 | `dual-instance-handoff` | 预载与接管 | npm test | `dual-instance-handoff.test.cjs、preload-cancel.test.cjs` | 核对回拖、切歌和取消释放 | B04,E04 | 待验 | — |
| 回归 | `heart-mode/audio` | 设备和处理链 | npm test | `heart-mode/audio.test.cjs、media-device-sound-effect.test.cjs` | 对照选定设备继承与切换失败 | B03,B05 | 待验 | — |
| 回归 | `heart-mode/auth` | 登录和红心 | npm test | `heart-mode/auth.test.cjs、heart-mode/likeMatch.test.cjs、heart-mode/likes.test.cjs` | 对照凭据降级、跨平台歧义、写入确认及离线状态 | F04 | 待验 | — |
| 回归 | `heart-mode/cover` | 本地封面 | npm test | `heart-mode/cover.test.cjs` | 核对内嵌与同名图片 | B01 | 待验 | — |
| 回归 | `heart-mode/list-playback` | 列表播放 | npm test | `heart-mode/list-playback.test.cjs、player-list-intent.test.cjs、library-playback.test.cjs` | 核对写入次序、迟到选曲、重启定位 | E01,E02 | 部分通过 | 旧端回归及 E01 定位、取消、重入、断流和恢复顺序通过。独立驱动按确认位置起播，每个意图只记一次 started。E02 队列与 E05 重启定位未测。 |
| 回归 | `heart-mode/normalization` | 心动模式 | npm test | `heart-mode/normalization.test.cjs、heart-mode/playback.test.cjs、heart-mode/queue.test.cjs、heart-mode/recommendation.test.cjs、heart-mode/refill.test.cjs` | 核对种子、归一化、实际起播、队列、换批和补充 | F05,E05 | 待验 | — |
| 回归 | `heart-mode/quit-flush` | 退出和进度 | npm test | `heart-mode/quit-flush.test.cjs、play-progress-persistence.test.cjs` | 核对目标窗口确认、超时与进度持久化 | E05,H03 | 待验 | — |
| 回归 | `heart-mode/search` | 聚合与发行 | npm test | `heart-mode/search.test.cjs、hot-search.test.cjs、search-candidates.test.cjs、search-request-cache.test.cjs、search-staged-display.test.cjs` | 核对来源选择、回退、候选、分批、缓存和热搜 | F02,E04 | 待验 | — |
| 回归 | `library-ipc` | 歌单读写与分页 | npm test | `library-ipc.test.cjs、library-noop.test.cjs、library-order.test.cjs、library-queries.test.cjs、library-snapshot.test.cjs、library-view.test.cjs、list-operations.test.cjs` | 核对版本、空操作、排序、查询、快照、分页和批量移动 | D02,G02 | 部分通过 | 旧端回归通过。`Scripts/test.sh D02` 用种子 2126907 对照 176 次移动，四张单共 704 组内容、顺序和来源意图，含 16 次冷重开与旧端回读。另验版本冲突、回滚与空操作。G02 完整编辑界面未测。 |
| 回归 | `library-v8` | 候选布局实验 | npm test | `library-v8.test.cjs、library-v8-benchmark.test.cjs` | 对照 library-v8-fixture.cjs 的候选布局，正式基线仍为 v7 | D01,P0-04 | 待验 | — |
| 回归 | `list-search` | 列表内搜索 | npm test | `list-search.test.cjs` | 核对精确与模糊排序、重名和同分 | D03,G02 | 待验 | — |
| 回归 | `lyric-db` | 歌词持久化及显示 | npm test | `lyric-db.test.cjs、lyric-playback.test.cjs` | 核对原词、编辑、转换与本地文件替换 | G04,E05 | 待验 | — |
| 回归 | `lyric-window-isolation` | 歌词独立窗口 | npm test | `lyric-window-isolation.test.cjs、lyric-window-lifecycle.test.cjs` | 验证隔离接口与生命周期 | G04 | 待验 | — |
| 回归 | `music-url-cache` | 取址与缓存 | npm test | `music-url-cache.test.cjs、player-music-requests.test.cjs` | 检查旧请求、切源、缓存晚写和有限重试 | E04,E01 | 待验 | — |
| 回归 | `navigation-history` | 历史和刷新 | npm test | `navigation-history.test.cjs、toolbar-refresh.test.cjs` | 核对历史边界、刷新结果和失败保留 | G01,F02 | 待验 | — |
| 回归 | `needle-url` | 请求 URL | npm test | `needle-url.test.cjs` | 验证脚本和渲染请求路径 | A05,F01 | 待验 | — |
| 回归 | `online-comments` | 在线内容 | npm test | `online-comments.test.cjs、online-content.test.cjs、playlist-collection.test.cjs` | 核对游标、残缺列表、重复收藏与更新 | F03,F01 | 部分通过 | 旧端回归及固定响应验证评论游标补页、失败重试和错歌拦截。真实 XPC 回放 84 次收藏操作，56 次拒收、28 次符合写入预期。另验酷狗 40 次，28 次拒收后冷读未变、12 次合法对照一致。线上平台及完整界面未测。 |
| 回归 | `open-api-lifecycle` | 外部服务 | npm test | `open-api-lifecycle.test.cjs` | 交错启动、停止与重配，检查监听释放 | H04 | 待验 | — |
| 回归 | `p2-resources-import` | 频谱与资源 | npm test | `p2-resources-import.test.cjs` | 可见性改变后检查动画循环和资源导入 | B05,G04 | 待验 | — |
| 回归 | `player-buffering-recovery` | 播放中断 | npm test | `player-buffering-recovery.test.cjs` | 缓冲恢复位置和 Range 重复字节 | B02,E01 | 部分通过 | 慢流在内存与 TCP 中分测暂停与恢复的两种顺序。Release 临时驱动回放两组各 20 次暂停恢复，从头和从 1.25 秒起播的 PCM 分别核对 320,000、300,000 字节。真实播放器与硬件交接未测。 |
| 回归 | `recent-plays` | 本机最近播放 | npm test | `recent-plays.test.cjs` | 对照记录、筛选和清空 | E05 | 待验 | — |
| 回归 | `setting-hot-key` | 快捷键设置 | npm test | `setting-hot-key.test.cjs` | 核对全局注册失败状态 | H03,G05 | 待验 | — |
| 回归 | `source-list-merge` | 来源歌单 | npm test | `source-list-merge.test.cjs、source-list-sync-db.test.cjs` | 检查三方增删及来源状态冷读 | F03,H02 | 部分通过 | 旧端回归通过。两种 v7 副本均保留 42 与 42.0 的区分，旧端可读回原生跨单移动的增删意图。覆盖五万首合并、残缺响应回滚和冷重开。待 H02 同步联调。 |
| 回归 | `sync-auth-data` | 配对与快照 | npm test | `sync-auth-data.test.cjs、sync-snapshots.test.cjs` | 验证重启复用、损坏和写盘失败 | H02,D05 | 待验 | — |
| 回归 | `user-api-lifecycle` | 用户脚本 | npm test | `user-api-lifecycle.test.cjs、user-api-removal.test.cjs、user-api-security.test.cjs、user-api-storage.test.cjs` | 对照生命周期、删除、请求边界和存储失败 | A06,A05 | 待验 | — |
