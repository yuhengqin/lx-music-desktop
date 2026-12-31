# C03 最小播放器验收

从 `native-macos/` 执行。运行时只需应用包。构建使用仓库里的 P0-03 生成器，需要 Node.js 和该生成器指定的 `/opt/homebrew/bin/ffmpeg`。包内只带合成歌单、`valid.js`、20 秒和 180 秒的 PCM16 WAV。没有 Electron 运行时或旧版数据依赖。

## 构建和复验

```sh
set -eu
mkdir -p .build
work=$(mktemp -d "$PWD/.build/c03.XXXXXXXX")
export TMPDIR="$work/"
export CLANG_MODULE_CACHE_PATH="$PWD/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
export LX_FIXTURES_DIR="$work/fixtures"
node Tests/Fixtures/generate_fixtures.mjs --seed 20261226 --full --out "$LX_FIXTURES_DIR"
swift test --filter 'LXPlaybackTests|LXInterfaceTests' \
  -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete \
  --cache-path .swiftpm-cache --config-path .swiftpm-config --security-path .swiftpm-security
xcodebuild -project LXMusic.xcodeproj -scheme LXMusicNative -configuration Release -arch arm64 \
  -derivedDataPath .derived-data -clonedSourcePackagesDirPath .source-packages \
  -packageCachePath .swiftpm-cache CACHE_ROOT="$PWD/.derived-data/Caches" \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual build
app=$(Scripts/package_player.sh)
exe="$app/Contents/MacOS/LXMusicNative"
codesign --verify --deep --strict "$app"
plutil -p "$app/Contents/Info.plist"
host="$app/Contents/XPCServices/LXSourceHost.xpc"
codesign --verify --strict "$host"
codesign -d --entitlements - --xml "$host"
plutil -extract CFBundleIdentifier raw "$host/Contents/Info.plist"
lipo -archs "$exe"
lipo -archs "$host/Contents/MacOS/LXSourceHost"
otool -L "$exe"
otool -L "$host/Contents/MacOS/LXSourceHost"
node Scripts/verify_player.mjs --headless
Scripts/verify_scripts.sh
```

仅在 SwiftPM 无法建立嵌套构建沙盒时，给 `swift test` 增加 `--disable-sandbox`，给 `xcodebuild` 增加 `SWIFTPM_SANDBOX_OPTION=--disable-sandbox`。XPC 仍需保留 App Sandbox。测试用 `LX_FIXTURES_DIR` 启用五万首对照及完整会话测试。构建脚本按仓内清单核验缓存和随包样本的 SHA-256，失败时清理生成临时目录。保留原工程产物 `LXMusicNative.app` 供 C01、C02 使用。在同一 Release 目录暂存独立的 `LXMusic.app` 副本，内部可执行文件名保持不变。打包脚本先核对输入签名，再为副本内的 XPC 和外层应用依次做 ad-hoc 重签。全部校验通过后才原子替换旧包。

XPC 必须为 arm64，Bundle ID 为 `com.lxmusic.native.validation.source-host`。验收以打包副本为准，签名权限只能有布尔值 `com.apple.security.app-sandbox=true`。原始 Xcode 产物可能附带的 `com.apple.security.get-task-allow` 不得出现在交付副本中。仅交付副本的 ATS 在 `NSExceptionDomains` 下允许 `media.example.invalid` 的明文 HTTP，未启用 `NSAllowsArbitraryLoads`，不扩展到子域名。

主程序仅含 arm64，Bundle ID 为 `com.lxmusic.native.validation`。主程序直接使用音频框架，禁止直接链接 JavaScriptCore。只有嵌入的 LXSourceHost.xpc 执行脚本。普通启动使用独立的 `LXMusicNativeValidation` 应用支持目录。所有探针显式使用 `LX_NATIVE_DATA_DIR` 绝对路径。测量和手动检查分别指定新目录，不要同时运行同一验证包的多个实例。

## 在已登录的 macOS 桌面检查

```sh
LX_NATIVE_DATA_DIR="$work/ui" "$exe"
LX_NATIVE_DATA_DIR="$work/lifecycle" "$exe" --lifecycle-check
LX_NATIVE_DATA_DIR="$work/startup" "$exe" --startup-probe --hide-seconds 6
LX_NATIVE_DATA_DIR="$work/list" "$exe" --list-probe --fixtures "$LX_FIXTURES_DIR" --scenario search20
node Scripts/verify_player.mjs --xpc
node Scripts/verify_player.mjs --stream
node Scripts/verify_player.mjs --xpc --stream
node Scripts/verify_player.mjs --xpc --stream --headless
```

1. 默认窗口从包内 `Fixtures/Paged` 按需加载五万首。原始 JSON、独立的播放探针和显式指定的样本目录保持可用。打开音源菜单前只读取脚本索引，不恢复上次启用的脚本。没有播放或切换设备时不创建播放器。选“本地合成音频”可直接点选任意样本，样本路径不会用作本机文件路径。
2. 点“导入音源”，选择 `$LX_FIXTURES_DIR/scripts/valid.js`，再在音源菜单选择“LX 合成测试 valid”。导入使用 A06 语法检查，只有选择后才初始化脚本。切源时先停止依赖旧脚本的在线队列。导入、选源等待期间仍可播放、暂停、继续、停止和重选本地曲目。切源成功时停止未变动的旧队列，等待期间的新播放操作优先，迟到的启用会被撤销。自定义脚本的媒体结果只接受 P0-03 固定地址和对应 songId，其余地址报告失败。
3. 输入 `Track`，点击 Track 2。拖动进度、暂停恢复、上一首和下一首，检查播放标题及进度。用 Track 4 定位到剩余 5 秒，等待自然进入本地 Track 5。B04 在剩余不足 10 秒且上次定位后已经走满 3 秒时预载。已校验的本地 PCM16 WAV 由分块引擎播放。预载时只绑定设备和启动空引擎，接管并确认播放意图后才向节点排程音频。列表筛选不会改变已选播放队列。
4. 从输出菜单选择可用设备。切换先暂停，确认后点“继续”。拔掉选定设备或使用失效 UID 时禁止外放。使用旧 MediaDevice 哈希构造的偏好须重选。合盖时若 HAL 采样时间和媒体时间没有同时推进，设备起播失败，不计入成功。
5. 隐藏或按 Command-W 关窗。通过 Dock 或 Command-0 重开，确认进度继续推进。Command-Q 退出时等待播放准备、流取消和脚本卸载。核对应用 PID 以及对应 XPC 已退出。旧三个探针没有图形会话时仍返回 77。

## 自动化参数和事件

```sh
LX_NATIVE_DATA_DIR="$work/memory" "$exe" --player-probe --headless > "$work/events.json"
LX_NATIVE_DATA_DIR="$work/source" "$exe" --player-probe --source-mode xpc --hold-seconds 150
```

| 参数 | 行为 |
| --- | --- |
| `--player-probe` | 与生命周期、启动、列表、音源自检互斥。有桌面时装入同一 AppKit 控件和列表，实际隐藏窗口。无图形会话时自动走无头模型，报告 `window=false` |
| `--headless` | 强制无头。隐藏只切换会话状态，不能作为真实窗口测量 |
| `--fixtures 目录` | 替换随包样本根目录。仅使用受控的 P0-03 样本。根、子目录、文件和导入脚本均拒绝符号链接和旧版 lx-music-desktop 路径分量，允许 macOS 的 /tmp 和 /var 系统别名 |
| `--source-mode memory` | 探针默认。校验固定脚本摘要，内存协议替身提供同一取址结果，不执行 JS。故障时撤销替身服务 |
| `--source-mode xpc` | 真实导入、选择、取址。仅在显式探针中使用 A06 已核验进程身份的接口强杀当前验证宿主。若一开始就无法连接，另测本地播放并输出 `status=failed` 和 `localIsolation`，完整流程退出码仍为 1 |
| `--stream-port 端口` | 使用 B02 和显式的 127.0.0.1 固定响应代理，支持 200、分块和 Range 206。验证脚本的 `--stream` 自动开启临时端口、核对请求并关闭，不转发上游。省略端口时使用对应的内存 WAV |
| `--output-uid UID` | 指定真实设备 UID，启用 AudioDeviceManager；在线流由 OnlineAudioDevicePlayer 直接消费网络 PCM16 流。省略时探针使用离线 PCM 消费端，普通界面使用硬件 |
| `--switch-output-uid UID` | 与 `--output-uid` 配合，指定另一个真实 UID。可直接给 `verify_player.mjs` 传这两个参数。省略时只重绑原设备，不能作为跨设备验证 |
| `--hold-seconds 0…160` | 默认 0，按消费帧推进。正数使用 180 秒信号并在隐藏时向标准错误写一行含 PID 和单调纳秒的 JSON，随后按实际时长驻留。独立回环服务也需提供相同时长的文件。验证脚本的 `--stream` 使用默认 20 秒信号 |

成功时标准输出一行 JSON，退出码 0。`events` 使用 LXDomain 的 PlaybackEvent，单调时间为 DispatchTime 的纳秒读数。按数组顺序读取，以 `intent.attemptId` 对齐选曲与起播，`intent.target.track.id.token` 保留 JSON 原文。`startedCounts` 按尝试计数，`driverStarts` 独立统计驱动成功起播次数。测试目标依次为 kg_2、mg_4、local_5、local_17，每个目标各一次。中间两次有 preloadId，分别表示手动和自然接管。设备重绑和显式恢复在 local_5 上依次产生两组 paused、resumed。最后一项应为 stopped。`initialOutput`、`output` 和 `outputGeneration` 分别记录切换前后的选择与切换代次。验证脚本未传 `--headless` 时必须观察到真实窗口，否则验收失败。

`sourceRequests` 应为 2。宿主故障确认后重新采样 local_5 的位置，要求同曲再推进至少 0.25 秒，随后另选 local_17 也能起播。`hostFault` 区分内存不可用和真实强杀，后者另附 hostPID。XPC 探针在握手后和强杀前向标准错误写入 `LX_PLAYER_XPC_PID`，脚本在正常结束、异常、超时及中断时均复核已登记 PID 退出。离线 `renderedFrames`、`streamFrames` 和 `pcmPeak` 记录已消费总帧、在线样本帧及 PCM16 峰值，不能证明设备出声。隐藏和恢复的时间戳为十进制纳秒字符串。采集器应同时检查退出码、进程退出及测量模式。

C03 探针在 mg_4 曲尾继续推进会话，直到索引切换到 local_5，再核对下一首是否正常起播。进度先到曲长时仍等待末块播放回调，沿用 12 秒进度超时。

本地播放器到达曲尾或设备播完网络流末块后，界面可能尚未更新曲目。此时暂停会保留当前曲，恢复时才自然接管下一首，队尾则停止。向前拖回曲中时，播放状态下从新位置继续，暂停状态下只更新位置。设备拒绝起播后可直接切换音源。设置 `LX_AUDIO_DEVICE=1` 运行 `LXPlaybackTests.localDeviceEndBeforePoll`，使用全零 WAV 分别复验 AVPlayer 和本地分块 PCM 的设备曲尾交接。

## 证据边界

- 物理起播前后均复核地址有效期、请求归属、选曲代次和输出，确认首轮 IO 后再发布 started。若等待中到期，立即暂停并释放媒体，不发布 started。`AudioDeviceManager.start(generation:beforePlay:play:)`、`LocalPlayer.play(beforeStart:)` 与 `OnlineAudioDevicePlayer.play(beforeStart:)` 均已在最后一次同步业务校验与实际起播之间消除 `await` 空窗，校验期间若调用 `stop()`/`pause()` 会立即取消起播。
- 初测仅有内置扬声器。可控双设备替身覆盖不同 UID 切换、暂停恢复、旧预载失效和失效选择不回退。后续的内置扬声器到外接显示器切换记录见 [C06 开盖补测](C06-stability-and-route-review.md)。
- C03 播放器保留只读分片 `prototypeFixtureAdapter`，按合成样本构造发行信封，队列仅展开当前与相邻曲目。独立 `--list-probe` 已由 D02 切换到 `sqliteLibraryAdapter`，两组读数分开统计。
- B02 离线消费端按块读取并校验 PCM，可在下载尚未完成时开始消费。真实设备在线播放路径由 `OnlineAudioDevicePlayer` 直接消费 `OnlineStreamPlayer` 网络 PCM16 流（无需先读取本地 WAV 或比对整段 PCM）。macOS 14–26 使用 [节点起播异常保护](../Compatibility/Audio/output-devices.md)，仍需实机验证。B06 实时流式设备音效链、B07 数字回环和物理无缝程度尚待验证。
- C06 用 `--sdk-route2` 通过已有的沙盒 XPC 执行 A08 路线二，单独统计调用次数和失败。当前主程序没有平台 JS 引擎。
- 沙盒无图形会话、XPC 不可连接或禁止监听时，相应项目记为未测。Debug 集成测试使用 URLProtocol 驱动真实 B02。`b7ef50e1` 的临时签名 Release 包分别用 `verify_player.mjs --xpc --stream` 和追加 `--headless` 验证窗口、无窗口两种模式。两轮均使用回环流和离线 PCM，实测各两次取址、四个播放意图各起播一次，强制结束验证宿主后仍可本地播放。这里不评估物理听感、合盖输出、长期内存与功耗。
