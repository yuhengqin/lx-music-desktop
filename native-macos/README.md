# LX Music 原生验证工程 · P0-02

仅面向 Apple Silicon。共享 scheme 与应用目标都叫 `LXMusicNative`，验证包版本为 0.1.0（构建 1）。原版 `lx-music-desktop` 0.0.13 只作行为参照，构建不依赖 Electron、Node.js 或原版产物。

## 系统和依赖

- 本机验证环境为 macOS 27.0（26A428，arm64）、Xcode 27.3（27C47）、macOS SDK 27.3、Swift 6.4.4。应用与包的最低部署目标均为 **macOS 14.0 Sonoma**。低版本系统尚未实机验证。
- 构建需要完整 Xcode、Swift 6 工具链、SwiftPM（清单版本 6.0）和系统 `/bin/sh`。应用启用 Swift 6 与完整严格并发检查，包使用 Swift 6 语言模式。测试只用工具链自带的 Swift Testing。
- 应用使用 AppKit 的 `NSApplication`、`NSApplicationDelegate`、`NSWindow`、`NSMenu` 和 macOS 14 起的 `activate()`。目录准备使用 Foundation 的 `URL.applicationSupportDirectory`、路径 API（macOS 13 起可用）和系统的 `openat`、`mkdirat`、`unlinkat`。自检使用 Swift 并发的 `Task.sleep(for:)`（macOS 13 起可用）。
- 根目录的 `Package.swift` 声明七个独立模块及对应测试目标，源码和测试在 `Packages/<模块名>/{Sources,Tests}`。所有模块仅提供公开标识，只依赖 Swift 标准库。`LXDomain` 不引入 AppKit 或 SwiftUI。没有外部包，也未接入音频、数据库、网络、XPC 或脚本运行时。

## 构建和测试

以下命令均从仓库根目录执行。普通宿主机无需添加沙盒参数。本次受限环境不允许 SwiftPM 嵌套创建沙盒，报错为 `sandbox-exec: sandbox_apply: Operation not permitted`。仅在这种环境中，对下方 `swift test` 增加 `--disable-sandbox`，对 `xcodebuild` 增加 `SWIFTPM_SANDBOX_OPTION=--disable-sandbox`。这些选项仅用于本地包的 SwiftPM 子进程，不修改系统配置。

```sh
export NATIVE="$PWD/native-macos"
export CLANG_MODULE_CACHE_PATH="$NATIVE/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"

swift test --package-path "$NATIVE" --scratch-path "$NATIVE/.build" \
  --cache-path "$NATIVE/.swiftpm-cache" --config-path "$NATIVE/.swiftpm-config" \
  --security-path "$NATIVE/.swiftpm-security"
```

单独执行某个模块的测试时，在上述命令末尾加 `--filter LXDomainTests`。可替换为 `LXSourceTests`、`LXNetworkTests`、`LXAudioTests`、`LXPlaybackTests`、`LXLibraryTests` 或 `LXInterfaceTests`。

Xcode 编译应用前通过 [BuildDomain.sh](App/BuildDomain.sh) 调用 SwiftPM 构建本地静态库 `libLXDomain.a`，由 SwiftPM 判断增量编译范围。这样可以分别指定 SwiftPM 的缓存与子进程选项。应用构建使用 `.build/xcode`，与命令行包测试分开。

```sh
xcodebuild -project native-macos/LXMusic.xcodeproj -scheme LXMusicNative \
  -configuration Release -arch arm64 -derivedDataPath "$NATIVE/.derived-data" \
  -clonedSourcePackagesDirPath "$NATIVE/.source-packages" \
  -packageCachePath "$NATIVE/.swiftpm-cache" CACHE_ROOT="$NATIVE/.derived-data/Caches" \
  CODE_SIGNING_ALLOWED=NO build

app="$NATIVE/.derived-data/Build/Products/Release/LXMusicNative.app"
exe="$app/Contents/MacOS/LXMusicNative"
lipo -archs "$exe"
xcrun vtool -show-build "$exe"
plutil -p "$app/Contents/Info.plist"
nm "$exe" | grep LXDomain
```

应仅有 `arm64`，`minos` 为 `14.0`，Bundle ID 为 `com.lxmusic.native.validation`，没有 `CFBundleURLTypes`。可检查 `Packages/LXDomain/Sources` 与 `.build/xcode` 下的 `LXDomain-primary.d`，确认源码与 Release 编译依赖均不含 AppKit、SwiftUI。

## 隔离与窗口验收

正常启动默认使用 `~/Library/Application Support/LXMusicNativeValidation/`。设置 `LX_NATIVE_DATA_DIR` 可覆盖为绝对路径。应用在初始化 AppKit 前创建缺失目录，在目标目录独占创建并立即移除随机空文件，检查写入与清理权限。失败时向标准错误输出原因并以 1 退出，不回退到其他目录。

路径支持空格和中文。拒绝空值、相对路径、根目录、含 `.`、`..` 或 `lx-music-desktop` 的路径分量（旧版名忽略大小写）。系统路径 `/tmp` 和 `/var` 先映射到 `/private` 下，再逐级拒绝符号链接。程序不注册 URL Scheme、全局快捷键、开机自启或单实例锁。

在已登录的 macOS 图形会话中，接上面的 `exe` 执行以下自检。只在传入 `--lifecycle-check` 时自动操作窗口并向标准输出记录事件，自检必须显式指定数据目录。

```sh
(
  set -eu
  root=$(mktemp -d)
  data="$root/全新 数据"
  trap 'rmdir "$data" "$root"' EXIT
  LX_NATIVE_DATA_DIR="$data" "$exe" --lifecycle-check
  test -d "$data"
)
echo "自检退出码=$?"
```

应依次看到目录就绪、NSApplication 初始化完成、主窗口可见、关窗后应用仍在运行、通过菜单重开可见、应用即将退出，最终退出码为 0。去掉 `--lifecycle-check` 可手动测试关闭窗口（⌘W）、点击 Dock 图标或选择“重新打开主窗口”（⌘0）、退出（⌘Q）。菜单快捷键只在应用内生效。

本次受限环境下，Release 已创建中文空格目录并清除探针，随后在 `NSApplication.shared` 收到 `SIGABRT`（信号 6）。图形会话查询返回空，最小 AppKit 对照应用包同样在此中止。关窗、重开、正常退出仍待宿主机验证。全程仅用临时数据和模拟旧版路径，未访问真实 Electron 目录或启动原版。
