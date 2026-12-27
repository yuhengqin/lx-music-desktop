// swift-tools-version: 6.0
import PackageDescription

let modules = [
    "LXDomain", "LXSource", "LXNetwork", "LXAudio",
    "LXPlayback", "LXLibrary", "LXInterface",
]

let package = Package(
    name: "LXMusicPackages",
    platforms: [.macOS(.v14)],
    products: modules.map { .library(name: $0, type: .static, targets: [$0]) },
    targets: modules.flatMap { name -> [Target] in
        let moduleDependencies: [Target.Dependency] = name == "LXDomain" ? [] : [.target(name: "LXDomain")]
        let testDependencies: [Target.Dependency] = name == "LXDomain"
            ? [.target(name: name)]
            : [.target(name: name), .target(name: "LXDomain")]
        return [
            .target(name: name, dependencies: moduleDependencies, path: "Packages/\(name)/Sources"),
            .testTarget(
                name: "\(name)Tests",
                dependencies: testDependencies,
                path: "Packages/\(name)/Tests"
            ),
        ]
    },
    swiftLanguageModes: [.v6]
)
