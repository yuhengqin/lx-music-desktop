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
        [
            .target(name: name, path: "Packages/\(name)/Sources"),
            .testTarget(
                name: "\(name)Tests",
                dependencies: [.target(name: name)],
                path: "Packages/\(name)/Tests"
            ),
        ]
    },
    swiftLanguageModes: [.v6]
)
