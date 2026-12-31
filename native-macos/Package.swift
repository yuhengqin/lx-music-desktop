// swift-tools-version: 6.0
import PackageDescription

// 模块依赖有向无环图在此一次性冻结，并行任务不得擅自修改本文件。
let moduleDependencies: [String: [String]] = [
    "LXDomain": [],
    "LXNetwork": ["LXDomain"],
    "LXSource": ["LXDomain", "LXNetwork"],
    "LXAudio": ["LXDomain", "LXNetwork", "LXAudioGuard"],
    "LXLibrary": ["LXDomain"],
    "LXPlayback": ["LXDomain", "LXAudio", "LXSource", "LXLibrary"],
    "LXInterface": ["LXDomain", "LXPlayback", "LXAudio", "LXSource", "LXLibrary", "LXNetwork"],
]

let modules = [
    "LXDomain", "LXSource", "LXNetwork", "LXAudio",
    "LXPlayback", "LXLibrary", "LXInterface",
]

let package = Package(
    name: "LXMusicPackages",
    platforms: [.macOS(.v14)],
    products: (modules + ["LXPlatformJS"]).map { .library(name: $0, type: .static, targets: [$0]) },
    targets: [
        .target(name: "LXAudioGuard", path: "Packages/LXAudio/Guard"),
        // 路线二平台 JS 引擎独立成目标，仅由 LXSourceHost.xpc 与测试链接，主程序不链接 JavaScriptCore。
        .target(
            name: "LXPlatformJS",
            dependencies: ["LXDomain", "LXNetwork"],
            path: "Packages/LXNetwork/PlatformJS"
        ),
        // XPC 目标直接编译同一份宿主源码。SwiftPM 仅将其提供给需要真实引擎的测试。
        .target(
            name: "LXSourceHostRuntime",
            dependencies: ["LXSource", "LXNetwork", "LXPlatformJS"],
            path: "Packages/LXSource/Host"
        ),
    ] + modules.flatMap { name -> [Target] in
        let deps = moduleDependencies[name] ?? []
        let targetDeps = deps.map { Target.Dependency.target(name: $0) }
        let extraTestDeps: [Target.Dependency] = switch name {
        case "LXSource", "LXInterface": [.target(name: "LXPlatformJS"), .target(name: "LXSourceHostRuntime")]
        case "LXNetwork": [.target(name: "LXPlatformJS")]
        default: []
        }
        let testDeps = ([name] + deps).map { Target.Dependency.target(name: $0) } + extraTestDeps
        return [
            .target(name: name, dependencies: targetDeps, path: "Packages/\(name)/Sources"),
            .testTarget(
                name: "\(name)Tests",
                dependencies: testDeps,
                path: "Packages/\(name)/Tests"
            ),
        ]
    },
    swiftLanguageModes: [.v6]
)
