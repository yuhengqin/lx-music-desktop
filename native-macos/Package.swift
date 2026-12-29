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
    "LXInterface": ["LXDomain", "LXPlayback", "LXAudio", "LXSource"],
]

let modules = [
    "LXDomain", "LXSource", "LXNetwork", "LXAudio",
    "LXPlayback", "LXLibrary", "LXInterface",
]

let package = Package(
    name: "LXMusicPackages",
    platforms: [.macOS(.v14)],
    products: modules.map { .library(name: $0, type: .static, targets: [$0]) },
    targets: [
        .target(name: "LXAudioGuard", path: "Packages/LXAudio/Guard"),
    ] + modules.flatMap { name -> [Target] in
        let deps = moduleDependencies[name] ?? []
        let targetDeps = deps.map { Target.Dependency.target(name: $0) }
        let testDeps = ([name] + deps).map { Target.Dependency.target(name: $0) }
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
