# B03 输出设备与旧版迁移

2026-12-27，修复前的宿主机严格并发验证中，`LXAudioTests.OutputDevice` 17/17 通过，`LXAudioTests.Online` 30/30 通过，Release `LXAudio` 构建成功。**宿主机 Core Audio 只读枚举记录为 `id=71, builtIn, 2ch, 48000 Hz, default=true`。** 这项记录只证明宿主机可见该输出设备，未验证实际绑定或出声位置。

本轮修复在 macOS 27.0 arm64、Swift 6.4.4 沙盒中启用严格并发并将警告视为错误。Release `LXAudio` 构建成功。沙盒内 HAL 返回空列表，未改系统默认输出或音量，未要求物理出声。

| 套件 | 通过 | 跳过 | 证据范围 |
|---|---:|---:|---|
| `LXAudioTests.OutputDevice` | 23 | 1 | 替身路由与播放图、真实 5.1 格式构造、静音 AVPlayer、迁移保护。跳过空列表下的本机设备断言 |
| `LXAudioTests.Online` | 30 | 1 | B02 内存传输与离线消费。未设置 `LX_HTTP_FIXTURE_URL`，跳过真实 TCP 回环 |

此前 B01 局部回归通过 4 项，覆盖暂停及停止、Seek 代次、PCM 上限和双音调定位。缺少系统组件时沿用既有参考 WAV 验证，未证明设备渲染或所有原生解码可用。

## 枚举与绑定

`CoreAudioBackend.outputDevices()` 读取 HAL 设备列表，排除离线、仅输入和无输出声道的对象。只读入口无需构建播放图或注册监听。每条 `AudioOutputDevice` 的格式如下。

| 字段 | 来源和含义 |
|---|---|
| `id: AudioDeviceID` | 本次枚举的 Core Audio 对象编号。重连后可能变化或被复用，不持久化 |
| `uid: String` | `kAudioDevicePropertyDeviceUID`，原生固定选择的唯一匹配键 |
| `name: String` | `kAudioObjectPropertyName`，只供显示 |
| `outputChannels: UInt32` | 输出范围的 `kAudioDevicePropertyStreamConfiguration` 各缓冲区声道数之和 |
| `sampleRate: Double` | `kAudioDevicePropertyNominalSampleRate`，单位 Hz。绑定要求有限且大于零 |
| `transport: Transport` | 内置、蓝牙（含 LE）、USB、虚拟（含聚合）、其他 |
| `isSystemDefault: Bool` | 对照 `kAudioHardwarePropertyDefaultOutputDevice`，允许没有默认设备 |

有设备时测试检查编号和 UID 唯一、名称非空、声道和采样率有效、默认设备最多一台。日志只打印编号、传输类型、声道数、采样率、默认标记及 UID 和名称的有效性。HAL 读取失败会报错，只有成功读到空列表才跳过。

- `LocalPCMPlayer(…, offline: false, output: …)` 将设备图交给主执行域。绑定前停节点和引擎，只对当前输出 Audio Unit 的全局作用域、元素 0 写入并回读 `kAudioOutputUnitProperty_CurrentDevice`。固定 UID 时即使编号与当前默认输出相同也显式写入。系统默认设备属性只读和监听。B01 离线手动渲染不经过设备路由。
- 通过 `devices.setMaxOutputChannelCount(_:)` 切换声道策略。`AudioOutputPreference.isMaxOutputChannelCount` 关闭时请求 `min(2, outputChannels)`，开启时请求全部输出声道。切换或重连后重新计算。主混音器到输出节点的连接使用硬件采样率，多于两声道使用硬件布局。超过硬件上限、缺少所需布局或回读不符时拒绝起播。六声道测试仅构造真实 `AVAudioFormat`，没有连接六声道硬件。
- `LocalPlayer(…, output: …)` 对 AVPlayer 设置并回读 `audioOutputDeviceUniqueID`。跟随默认时也明确绑定当前 UID，默认设备变化后再解析。AVPlayer 自行协商声道，无法配置引擎混音总线，开启最大声道时返回 `.requiresMixer` 并暂停。只有 B01 使用初始默认偏好的静音探针可跳过设备准备。
- B02 的 `OnlineStreamPlayer.render` 只交付 PCM。应用层的播放意图、偏好落盘、重选界面和在线 PCM 接入真实输出不属于本次验证。

## 迁移保护矩阵

导入时把旧设置传入 `AudioOutputPreference(mediaDeviceId:isMaxOutputChannelCount:)`，将完整偏好传给播放器。原生偏好支持 Codable 往返，保留 `legacyMediaDeviceId`。显式重选调用播放器的 `devices.select`，设备模式的 PCM 播放器通过可选的 `devices` 暴露管理器。

| 输入或动作 | 选择及记录 | 起播约束 |
|---|---|---|
| 未指定、空字符串、精确的 `default` | `.systemDefault`，原值照存 | 解析到可用默认设备并通过校验后允许起播 |
| 其他任意旧值，包括看起来与 UID 相同的 Chromium 哈希 | 保留原串，选择为空，状态为 `.requiresReselection(legacyId:)` | 立即暂停，不进行默认绑定。切歌、声道开关、设备通知和唤醒都不能解锁 |
| 旧哈希后显式选择失败，包括写入成功但回读失败 | 保留原串和待重选状态 | 继续阻止起播，向调用方返回失败原因 |
| 显式选定系统默认或现有 UID 并通过回读 | 记录新选择，原串保留，后续载入以新选择为准 | 恢复就绪，等待新的播放请求 |
| 已保存的 UID 缺失或拔出 | 保留 UID，进入 `.disconnectedPendingReconnect` | 暂停，拒绝同名或复用编号的其他设备。原 UID 重连后重新枚举并绑定 |
| 已有有效选择，手动切换或起播校验失败 | 保留上次确认的选择，记录故障 | 不在失败路径启动任何输出。显式重绑或有效通知可恢复就绪 |
| 原生存档同时丢失选择和迁移记录 | 解码报错 | 禁止把损坏记录视为同意使用默认输出 |

## 切换、通知和故障

写入与最终起播校验在主执行域同步完成，异步确认只读。手动选择持有独立的请求标识，每次硬件绑定或睡眠推进路由代次。A → B → C 由测试挂起 A、B 的回执，C 起播后逆序返回，旧成功、失败和迟到的播放错误均不能改写选择或暂停 C。睡眠使在途请求失效，唤醒重新检查当前已确认的选择。**恢复只到就绪，通知不会自行发起播放。** PCM 节点停止后由调用方指定恢复帧。

| 本轮修复 | 行为与回归验证 |
|---|---|
| 固定当前默认设备 | `pinDefaultHeadphones` 检查同编号写入和回读。默认从耳机 B 切到同格式扬声器 A 时复核实际路由。偏离时先暂停，再按 B 的 UID 重绑，失败时保持暂停 |
| 手动选择与硬件重建 | `cancelledSelection`、`failedConfirmation` 覆盖选择 B 后取消或确认失败的请求与设备列表、引擎配置通知交错。手动切换期间已暂停，由原请求复核后提交。声道开关使在途切换失效，只重建已确认的选择。没有已确认选择时保留旧哈希保护 |
| 首次并发播放 | `sharedPreparation`、`sharedPCMPreparation` 挂起首次绑定。静音 AVPlayer 和替身 PCM 图分别验证连续播放、暂停或停止后再播放，以及取消旧请求。已确认路由共用一次准备，只允许最新且未被暂停的请求起播。手动切换到另一设备期间仍拒绝起播 |
| 监听注销 | `stopObserving()` 检查注销结果，失败可重试。析构兜底只记录错误码。`listenerRemoval` 注入失败，验证其余监听照常清理、成功项不重复注销 |
| 路由比较 | `fixedRouteMetadata` 覆盖固定 B 成为系统默认和改名。列表及默认变化都复核实际设备。路由比较包含编号、UID、硬件声道、采样率、传输类型和输出配置，忽略名称与默认标记。采样率变化或 `AVAudioEngineConfigurationChange` 仍触发重建 |
| 非法帧定位 | `invalidPCMSeek` 对负帧和恰好到达总帧数的请求均检查 `.invalidSeek`、停止当前节点及作废等待绑定的旧请求 |

设备引擎启动后最多等 750 ms，每 10 ms 检查输出采样时钟。超时返回 `.noIOCycle`，不编造系统错误码。节点实际返回的 `-10863`（含底层错误）保留数值并提示排查 IO 周期。此码也可表示当前上下文无法执行操作，不能仅凭错误码认定合盖。硬件绑定错误保留阶段和错误码，诊断不含用户设备标识。

macOS 27 起使用 [`try node.playAudio()`](https://developer.apple.com/documentation/avfaudio/avaudioplayernode/playaudio%28%29)。macOS 14–26 由 [LXAudioGuard](../../../Packages/LXAudio/Guard/LXAudioGuard.m) 在 Objective-C 栈内执行 `[node play]`，将 `NSException` 转为 `.nodePlaybackException`。本地 PCM、OGG/OGA、在线 PCM 和离线音效共用此边界。起播前仍核对路由、设备代次和当前请求。此保护只覆盖起播调用，不能代替旧系统的解码器和设备实测。

在 macOS 27.0 上直接执行旧接口分支。未连接节点的异常已转换为 Swift 播放错误，离线图起播后渲染 512 帧并检出非零信号。arm64 Release 的最低部署版本仍为 14.0，主程序含桥接实现，XPC 不依赖该目标。

## 与旧版测试对照

对照 [media-device-sound-effect.test.cjs](../../../../tests/media-device-sound-effect.test.cjs) 的行为，未运行 Electron 测试。

| 旧版场景 | B03 对应验证及差异 |
|---|---|
| 首次启用音效、切歌继承选择，默认设备按需枚举 | `routing`、`legacyDefault`、`localPlayerProtection`。首次绑定时开始监听。Web Audio 音效链与界面生命周期未移植 |
| 缺少上下文选输出能力时禁止漏到默认设备，切回默认后使用最大声道 | `channels`、`mixerFormat`、`playerRequiresMixer`。引擎按上限配置，AVPlayer 明确拒绝无法应用的设置 |
| 蓝牙迟到、USB 重选、切歌并发、旧成功或失败回执 | `rapidSwitch`、`failedConfirmation`、`routeChanged`。同步写入后仅允许只读确认，起播前再次回读 |
| 手动切换失败、启动缺少目标、切歌继承失败 | `bindFailure`、`sleepAndWake`、`legacyProtection`。保留已确认选择并暂停，不自动改存默认设备 |
| 拔出暂停或按偏好回退、同名重连 | `configurationChange`。B03 对指定 UID 始终暂停并等待原 UID，不采用旧版允许回退的分支 |
| 重试期间媒体暂停、软暂停渐变、提示去重 | `sleepAndWake` 和 B01 准备中暂停验证无自动重播。系统媒体键、20 ms 增益渐变和弹窗去重未验证 |

## 复测与硬件缺口

从仓库根目录运行。未设置 `LX_HTTP_FIXTURE_URL` 时 B02 跳过真实 TCP 项，回环准备见[在线复测说明](online-playback.md)。

```sh
NATIVE="$PWD/native-macos"
export CLANG_MODULE_CACHE_PATH="$NATIVE/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$NATIVE/.clang-module-cache"
for suite in LXAudioTests.OutputDevice LXAudioTests.Online; do
  swift test --package-path "$NATIVE" --scratch-path "$NATIVE/.build" \
    --cache-path "$NATIVE/.swiftpm-cache" --config-path "$NATIVE/.swiftpm-config" \
    --security-path "$NATIVE/.swiftpm-security" --disable-sandbox \
    -Xswiftc -warnings-as-errors -Xswiftc -strict-concurrency=complete --filter "$suite" || exit 1
done
```

以下均未实测。替身状态和格式构造无法证明实际出声位置或切换瞬间无泄漏。

- 本轮修复后的宿主机枚举复测，内置扬声器、有线耳机、蓝牙、USB 和多声道硬件的实际绑定、回读及听测。
- 真实拔插、同 UID 重连、系统默认变化、采样率变化、引擎配置通知以及切换期间是否有瞬时外放。
- 合盖无 IO 周期、开盖、系统睡眠和唤醒后的设备时钟及播放状态。
- macOS 14–26 实机的节点异常转换、离线渲染和物理设备回归。
