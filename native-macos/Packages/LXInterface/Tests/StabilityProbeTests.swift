import Foundation
import LXDomain
import Testing
@testable import LXInterface
@testable import LXPlayback
@testable import LXSource
@testable import LXSourceHostRuntime

private let fixtures = ProcessInfo.processInfo.environment["LX_FIXTURES_DIR"].map { URL(filePath: $0) }

@Test("C06 和原探针参数隔离，长测时长、检查点及可选能力边界")
func c06Options() throws {
    let dir = FileManager.default.temporaryDirectory
    let base = ["--stability-probe", "--mode", "soak", "--duration-seconds"]
    let options = try PlayerOptions(arguments: base + ["86400", "--checkpoint-seconds", "3600",
                                                       "--effects", "--sdk-route2", "--headless"], bundled: dir)
    let config = try #require(options.stability)
    #expect(config.duration == 86400 && config.checkpoint == 3600 && config.effects && config.route2)
    #expect(options.sourceMode == .xpc && options.probe && options.headless)
    let hardware = ["--output-uid", "BuiltInSpeakerDevice"]
    let physical = try PlayerOptions(arguments: base + ["945", "--headless", "--sdk-route2"] + hardware, bundled: dir)
    #expect(physical.outputUID == hardware.last && physical.stability?.route2 == true)
    #expect(physical.stability?.effects == false && options.outputUID == nil)
    #expect(throws: ContractError.self) {
        try PlayerOptions(arguments: base + ["945", "--effects"] + hardware, bundled: dir)
    }
    #expect(throws: ContractError.self) {
        try PlayerOptions(arguments: ["--stability-probe", "--mode", "interact", "--duration-seconds", "1"] + hardware,
                          bundled: dir)
    }
    for extra in [["0"], ["86401"], ["1", "--checkpoint-seconds", "3601"], ["1", "--checkpoint-seconds", "0"],
                  ["1", "--effects", "--effects"], ["1", "--hold-seconds", "2"], ["1", "--player-probe"],
                  ["1", "--stream-port", "65536"]] {
        #expect(throws: ContractError.self) { try PlayerOptions(arguments: base + extra, bundled: dir) }
    }
    #expect(throws: ContractError.self) { try PlayerOptions(arguments: ["--player-probe", "--effects"], bundled: dir) }
}

@Test("C06 内置非空搜索向量逐字匹配真实 JSC 结果及 A08 样本")
func c06SearchSample() throws {
    let url = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
        .appending(path: "Tests/Compatibility/PlatformSDK/golden-fixtures.json")
    let data = try Data(contentsOf: url)
    let fixture = try #require(JSONSerialization.jsonObject(with: data) as? [String: [Any]])
    for (key, text) in [("input", Route2Sample.input), ("output", Route2Sample.expected)] {
        let list = try #require(fixture[key])
        let sample = try JSONSerialization.jsonObject(with: Data(text.utf8))
        let canonical = try JSONSerialization.data(withJSONObject: sample, options: .sortedKeys)
        #expect(try JSONSerialization.data(withJSONObject: [list[1]], options: .sortedKeys) == canonical)
    }
    let engine = SourceHostEngine()
    #expect(engine.perform(.platformSDK(inputJSON: Route2Sample.input)) == .json(Data(Route2Sample.expected.utf8)))
}

@Test("C05 单平台队列沿用五万首样本的 kw 顺序和 128k 音质", .enabled(if: fixtures != nil))
@MainActor
func c05Queue() async throws {
    let model = PlaylistViewModel()
    await model.request(.fiftyThousand, from: try #require(fixtures), keyword: "").value
    if let failure = model.failure { throw failure }
    let adapter = try #require(model.result?.fixtureAdapter)
    let queue = try adapter.playerQueue(localOnly: false, onlineLoop: true, sources: [.kw])
    let tracks = try (0..<3).map { try queue.track($0) }
    #expect(tracks.map { $0.target.track.id?.value } == ["kw_0", "kw_6", "kw_12"])
    #expect(tracks.map { $0.target.songId?.value } == ["0", "6", "12"])
    for track in tracks {
        let fields = try #require(JSONSerialization.jsonObject(with: track.music.bytes) as? [String: Any])
        let meta = try #require(fields["meta"] as? [String: Any])
        #expect(meta["qualitys"] as? [[String: String]] == [["type": "128k"]])
        #expect(meta["_qualitys"] as? [String: [String: String]] == ["128k": [:]])
    }
}

@Test("C06 未搜索队列绕过本地条目，跨 drain 检测重复起播及自然接管", .enabled(if: fixtures != nil))
@MainActor
func c06Handoff() async throws {
    let root = try #require(fixtures)
    let adapter = try FixtureList.thousand.read(from: root)
    let session = try PlayerSession(directory: FileManager.default.temporaryDirectory,
        clip: root.appending(path: "runtime/180.wav"), sourceMode: .memory, output: .offline)
    let id = try await session.importSource(root.appending(path: "scripts/valid.js"))
    try await session.selectSource(id)
    let queue = try adapter.playerQueue(localOnly: false, onlineLoop: true)
    try session.play(queue, at: 4)
    await session.waitForPreparation()
    let first = session.drainEvents()
    let started = try #require(first.first { $0.phase == .started })
    #expect(started.intent.target.track.id?.value == "mg_4")
    var counters = StabilityEvents()
    counters.consume(first)
    try await session.advance(frames: 171 * 8000 - 1)
    await session.waitForPreparation()
    #expect(session.preloadState == .ready)
    try await session.advance(frames: 9 * 8000)
    await session.waitForPreparation()
    let second = session.drainEvents()
    #expect(second.last?.intent.target.track.id?.value == "kw_6")
    counters.consume(second)
    #expect(counters.natural == 1 && counters.starts == 2 && counters.duplicates == 0 && counters.invalid == 0)
    counters.consume([started])
    #expect(counters.duplicates == 1)
    try await session.shutdown()
    #expect(session.activeTasks == 0 && session.retainedMedia == 0)
}

@Test("交互计时区分调度迟到和欠载，按每个节拍保留原有 250 ms 门槛")
func c06LateTicks() {
    var timing = InteractionTickTiming()
    timing.record(.milliseconds(250), hidden: false)
    #expect(timing.lateTicks == 0)
    timing.record(.milliseconds(251), hidden: true)
    timing.record(.milliseconds(340), hidden: false)
    timing.record(.milliseconds(60), hidden: true)
    #expect(timing.lateTicks == 2)
    #expect(timing.visibleMax == .milliseconds(340) && timing.hiddenMax == .milliseconds(251))
}

@Test("C06 真实节拍、交互、检查点和失败终态", .enabled(if: fixtures != nil), arguments: ["soak", "interact", "failed"])
@MainActor
func c06Stability(_ scenario: String) async throws {
    let root = try #require(fixtures)
    var args = ["--stability-probe", "--mode", scenario == "failed" ? "soak" : scenario, "--source-mode", "memory",
                "--duration-seconds", "1", "--checkpoint-seconds", "1", "--effects", "--headless"]
    if scenario == "soak" { args += ["--script", root.appending(path: "scripts/valid.js").path] }
    let options = try PlayerOptions(arguments: args, bundled: root)
    let session = try options.session(directory: FileManager.default.temporaryDirectory)
    if scenario == "failed" { try await session.shutdown() }
    var rows = [[String: Any]]()
    let probe = StabilityProbe(try #require(options.stability), options: options, session: session, panel: nil) { line in
        #expect(line.last == 10)
        rows.append(try #require(JSONSerialization.jsonObject(with: line) as? [String: Any]))
    }
    if scenario == "failed" {
        await #expect(throws: ContractError.self) { try await probe.execute() }
        #expect(rows.last?["status"] as? String == "failed")
        #expect(rows.last?["error"] is String)
        return
    }
    try await probe.execute()
    let final = try #require(rows.last)
    #expect(rows.first?["kind"] as? String == "checkpoint" && final["kind"] as? String == "final")
    #expect(final["status"] as? String == "ok" && final["error"] is NSNull)
    #expect(final["activeTasks"] as? Int == 0 && final["retainedMedia"] as? Int == 0)
    #expect(final["effectNonZeroDelta"] as? Bool == true && session.effectFrames == session.renderedFrames)
    #expect(final["route2Calls"] as? Int == 0)
    #expect(rows.first?["checkpointIndex"] as? Int == 1 && rows.first?["scheduledSec"] as? Int == 1)
    #expect(final["stallCount"] as? Int == 0 && final["underrunCount"] as? Int == 0)
    if scenario == "soak" {
        #expect(final["scriptHash"] as? String == PlayerSource.fixtureRevision)
        #expect(final["libraryCount"] as? Int == 50000)
        let manifest = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: root.appending(path: "manifest.json"))) as? [String: Any])
        let hashes = try #require(manifest["sha256"] as? [String: String])
        #expect(final["libraryHash"] as? String == hashes["library/50000.json"])
        #expect(final["trackIDs"] as? [String] == ["kw_0"])
        #expect(session.renderedFrames == 8000 && session.streamFrames == 8000)
    } else {
        #expect(final["lateTicks"] as? Int == 0)
        #expect(try #require(final["hiddenMaxDelayMs"] as? Double) <= 250)
        #expect(try #require(final["visibleMaxDelayMs"] as? Double) <= 250)
        #expect(final["playlistSwitches"] as? Int == final["rounds"] as? Int)
        #expect(session.renderedFrames >= 2400 && session.streamFrames == session.renderedFrames)
        #expect((final["sourceSwitches"] as? Int ?? 0) >= 1)
        #expect((final["visibilityCycles"] as? Int ?? 0) >= 1)
        let rounds = try #require(final["rounds"] as? Int)
        #expect(final["searches"] as? Int == 21 * rounds)
        #expect(final["favoritesVisits"] as? Int == rounds)
        #expect(final["window"] as? Bool == false)
        #expect(final["output"] as? String == "offline")
    }
}
