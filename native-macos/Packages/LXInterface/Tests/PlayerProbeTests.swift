import Foundation
import LXDomain
import LXPlayback
@testable import LXInterface
import Testing

@Test("播放参数保持旧探针互斥，拒绝非法模式、轮号、端口和隐藏时间")
func playerArguments() throws {
    let dir = FileManager.default.temporaryDirectory
    let initial = try PlayerOptions(arguments: [], bundled: dir)
    #expect(!initial.probe && initial.sourceMode == .xpc)
    let probe = try PlayerOptions(arguments: ["--player-probe", "--headless"], bundled: dir)
    #expect(probe.probe && probe.sourceMode == .memory && probe.headless)
    let pair = try PlayerOptions(arguments: ["--player-probe", "--output-uid", "A", "--switch-output-uid", "B"],
                                 bundled: dir)
    #expect(pair.outputUID == "A" && pair.switchOutputUID == "B")
    for extra in [["--switch-output-uid", "B"], ["--output-uid", "A", "--switch-output-uid", "A"],
                  ["--startup-probe"], ["--lifecycle-check"], ["--list-probe"], ["--source-host-check"],
                  ["--round", "1"], ["--source-mode", "unknown"], ["--stream-port", "0"], ["--hold-seconds", "161"]] {
        #expect(throws: ContractError.self) { try PlayerOptions(arguments: ["--player-probe"] + extra, bundled: dir) }
    }
    #expect(ListScenario(rawValue: "open50k") == .open50k)
    #expect(ListScenario(rawValue: "pasteCold") == .pasteCold)
    #expect(ListScenario(rawValue: "search20") == .search20)
    #expect(ListScenario(rawValue: "scroll60")?.scrollHz == 60)
    #expect(ListScenario(rawValue: "scroll120")?.scrollHz == 120)
    #expect(ListScenario(rawValue: "scroll75") == nil)
    #expect(ListScenario.search20.scrollHz == nil)
}

private let sampleRoot = ProcessInfo.processInfo.environment["LX_FIXTURES_DIR"].map { URL(filePath: $0) }

@Test("五万首完整播放探针校验事件归属、预载、隐藏、暂停恢复与故障隔离", .enabled(if: sampleRoot != nil))
@MainActor
func fullPlayerProbe() async throws {
    let options = try PlayerOptions(arguments: ["--player-probe", "--headless"], bundled: #require(sampleRoot))
    let session = try options.session(directory: FileManager.default.temporaryDirectory)
    let data = try await PlayerProbe.run(options: options, session: session, panel: nil)
    let report = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    #expect(report?["loadedRows"] as? Int == 50000)
    #expect(report?["matches"] as? Int == 33335)
    #expect(report?["driverStarts"] as? Int == 4)
    #expect(report?["hostFault"] as? String == "unavailable")
    #expect(report?["sourceRequests"] as? Int == 2)
    #expect(session.snapshot.state == .idle)
    #expect(session.streamFrames > 0 && session.renderedFrames > session.streamFrames)
    let counts = try #require(report?["startedCounts"] as? [String: Int])
    #expect(counts.count == 4 && counts.values.allSatisfy { $0 == 1 })
}

@Test("模拟脚本宿主失效后在线请求失败，当前本地曲目继续推进并可再次起播", .enabled(if: sampleRoot != nil))
@MainActor
func sourceFaultDuringLocalPlayback() async throws {
    let root = try #require(sampleRoot)
    let adapter = try FixtureList.thousand.read(from: root)
    let options = try PlayerOptions(arguments: ["--player-probe"], bundled: root)
    let session = try options.session(directory: FileManager.default.temporaryDirectory)
    let id = try await session.importSource(root.appending(path: "scripts/valid.js"))
    try await session.selectSource(id)
    let queue = try adapter.playerQueue(localOnly: false)
    try session.play(queue, at: 5)
    await session.waitForPreparation()
    try await session.interruptHostForProbe()
    try await session.advance(frames: 88000)
    await session.waitForPreparation()
    #expect(session.preloadState == .failed)
    #expect(session.snapshot.state == .playing && session.snapshot.position == 11.000125)
    try session.skip(1)
    await session.waitForPreparation()
    #expect(session.snapshot.state == .failed)
    try session.play(queue, at: 11)
    await session.waitForPreparation()
    try await session.advance()
    #expect(session.snapshot.position > 0)
    let starts = session.drainEvents().filter { $0.phase == .started }
    #expect(starts.map { $0.intent.target.track.id?.value } == ["local_5", "local_11"])
    try await session.shutdown()
}

@Test("样本根、子目录和文件链接不能穿透旧版目录，脚本和信号使用相同边界")
@MainActor
func linkedFixtures() async throws {
    let fm = FileManager.default
    let base = fm.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    let old = base.appending(path: "Library/Application Support/lx-music-desktop")
    let repoFixtures = base.appending(path: "Project/lx-music-desktop/native-macos/Fixtures")
    let root = base.appending(path: "fixtures")
    try fm.createDirectory(at: old.appending(path: "library"), withIntermediateDirectories: true)
    try fm.createDirectory(at: repoFixtures.appending(path: "library"), withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: base) }
    let repoClip = repoFixtures.appending(path: "20.wav")
    try Data("RIFF".utf8).write(to: repoClip)
    try PlayerFiles.checkDirectory(repoFixtures)
    #expect(try PlayerFiles.read(repoClip) == Data("RIFF".utf8))
    let target = old.appending(path: "library/0.json")
    try Data(#"{"id":"old","list":[]}"#.utf8).write(to: target)
    func options(_ path: URL) throws -> PlayerOptions {
        try PlayerOptions(arguments: ["--player-probe", "--fixtures", path.path], bundled: base)
    }
    #expect(throws: ContractError.self) { try options(old) }
    // 含 "." 分量的旧版正式数据目录必须同样拒绝，防止绕过连续分量匹配。
    let dotA = URL(fileURLWithPath: base.path + "/Library/./Application Support/lx-music-desktop", isDirectory: true)
    let dotB = URL(fileURLWithPath: base.path + "/Library/Application Support/./lx-music-desktop", isDirectory: true)
    #expect(throws: ContractError.self) { try PlayerFiles.checkDirectory(dotA) }
    #expect(throws: ContractError.self) { try PlayerFiles.checkDirectory(dotB) }
    try fm.createSymbolicLink(at: root, withDestinationURL: old)
    #expect(throws: ContractError.self) { try options(root) }
    try fm.removeItem(at: root)
    try fm.createDirectory(at: root, withIntermediateDirectories: false)
    let options = try options(root)
    let library = root.appending(path: "library")
    try fm.createSymbolicLink(at: library, withDestinationURL: old.appending(path: "library"))
    #expect(throws: ContractError.self) { try FixtureList.empty.read(from: options.fixtures) }
    try fm.removeItem(at: library)
    try fm.createDirectory(at: library, withIntermediateDirectories: false)
    try fm.createSymbolicLink(at: library.appending(path: "0.json"), withDestinationURL: target)
    #expect(throws: ContractError.self) { try FixtureList.empty.read(from: options.fixtures) }
    let script = root.appending(path: "valid.js")
    try fm.createSymbolicLink(at: script, withDestinationURL: target)
    let clip = root.appending(path: "20.wav")
    try fm.createSymbolicLink(at: clip, withDestinationURL: target)
    #expect(throws: ContractError.self) { try PlayerFiles.read(clip) }
    for mode in [PlayerSourceMode.memory, .xpc] {
        let player = try PlayerSession(directory: base, clip: clip, sourceMode: mode, output: .offline)
        await #expect(throws: ContractError.self) { try await player.importSource(script) }
        #expect(!fm.fileExists(atPath: base.appending(path: "Sources").path))
        try await player.shutdown()
    }
}
