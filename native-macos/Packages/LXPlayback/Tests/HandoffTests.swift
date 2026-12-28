import LXAudio
import LXDomain
import LXPlayback
import Testing

private let reusable: [HandoffState] = [.fetchingURL, .buffering, .ready]
private let allPreloads: [HandoffState] = reusable + [.failed, .expired]

@MainActor
@Suite("预载窗口和交接")
struct HandoffTests {
    @Test("短曲、边界、无候选、禁用、单曲循环和重复进度")
    func window() async throws {
        let f = try Fixture()
        let player = f.player
        let token = try await f.playing()
        for (position, duration) in [(90.0, 100.0), (9, 10), (10, 10), (101, 100), (.nan, 100), (95, .infinity)] {
            try player.progress(token, position: position, duration: duration)
            #expect(player.preloadState == .idle)
        }
        for next in [nil, f.a] {
            try player.updateQueue(version: 1, next: next, attemptId: token.attemptId)
            try player.progress(token, position: 95, duration: 100)
            #expect(player.preloadState == .idle)
        }
        try player.updateQueue(version: 1, next: f.b, attemptId: token.attemptId)
        player.preloadEnabled = false
        try player.progress(token, position: 95, duration: 100)
        #expect(player.preloadState == .idle)
        player.preloadEnabled = true
        try player.progress(token, position: 90.01, duration: 100)
        let standby = try #require(player.preload)
        #expect(standby.intent.preloadId == standby.request.requestId)
        #expect(standby.intent.queueVersion == 1)
        #expect(standby.sourceGeneration == 1)
        for time in [91.0, 96, 99] { try player.progress(token, position: time, duration: 100) }
        await player.waitForPreparation()
        #expect(player.preloadState == .ready)
        #expect(f.driver.requests.map(\.target) == [f.a, f.b])
        try player.progress(token, position: 90, duration: 100)
        #expect(player.preloadState == .idle)
        #expect(f.driver.cancellations == [standby.request.requestId])
        try player.progress(token, position: 91, duration: 100)
        await player.waitForPreparation()
        #expect(player.preloadState == .ready)
        player.preloadEnabled = false
        #expect(player.preloadState == .idle)
        #expect(f.driver.live.count == 1)
    }

    @Test("自定义窗口，拒绝无效窗口和不完整发行")
    func configuration() async throws {
        #expect(throws: ContractError.invalidField("window")) { try Fixture(window: .nan) }
        #expect(throws: ContractError.invalidField("window")) { try Fixture(window: 0) }
        let f = try Fixture(window: 4)
        let token = try await f.playing()
        try f.player.progress(token, position: 96, duration: 100)
        #expect(f.player.preloadState == .idle)
        try f.player.progress(token, position: 96.1, duration: 100)
        await f.player.waitForPreparation()
        #expect(f.player.preloadState == .ready)
        let summary = ReleaseIdentity(track: f.b.track)
        #expect(throws: ContractError.invalidField("releaseKey")) { try f.player.play(summary) }
        #expect(throws: ContractError.invalidField("releaseKey")) {
            try f.player.updateQueue(version: 2, next: summary, attemptId: token.attemptId)
        }
        #expect(f.player.preloadState == .ready)
        #expect(f.player.cursor == token)
    }

    @Test("回拖释放旧资源，定位后三秒重启，旧游标失效", arguments: reusable)
    func seekBack(stage: HandoffState) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        let gate = try await f.preload(stage, token: token)
        let old = try #require(f.player.preload)
        let inside = try #require(f.player.seek(token, to: 94, duration: 100))
        #expect(f.player.preload?.intent == old.intent)
        let outside = try #require(f.player.seek(inside, to: 90, duration: 100))
        #expect(f.player.preloadState == .idle)
        #expect(f.driver.cancellations == [old.request.requestId])
        try f.player.progress(token, position: 96, duration: 100)
        #expect(try f.player.naturalEnd(token) == nil)
        #expect(f.player.preloadState == .idle)
        let new = try #require(f.player.seek(outside, to: 92, duration: 100))
        try f.player.progress(new, position: 94.99, duration: 100)
        #expect(f.player.preloadState == .idle)
        try f.player.progress(new, position: 95, duration: 100)
        let fresh = try #require(f.player.preload)
        #expect(fresh.intent != old.intent)
        gate?.resume.send()
        await f.player.waitForPreparation()
        if let gate { #expect(gate.cancelled) }
        #expect(f.player.preloadState == .ready)
        #expect(f.player.preload?.intent == fresh.intent)
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, f.b])
        #expect(f.driver.starts.count == 1)
        #expect(f.driver.live.count == 2)
    }

    @Test("手动切歌仅复用有效预载，并按接管阶段计数", arguments: allPreloads)
    func manual(stage: HandoffState) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        let gate = try await f.preload(stage, token: token)
        let old = try #require(f.player.preload)
        let intent = try f.player.play(f.b)
        #expect(f.player.preloadState == .idle)
        #expect(try f.player.naturalEnd(token) == nil)
        gate?.resume.send()
        await f.player.waitForPreparation()
        let reuse = reusable.contains(stage)
        if let gate { #expect(!gate.cancelled) }
        #expect(intent.preloadId == (reuse ? old.request.requestId : nil))
        #expect(f.driver.requests.map(\.target) == (reuse ? [f.a, f.b] : [f.a, f.b, f.b]))
        #expect(f.driver.buffered.count == (stage == .failed ? 3 : 2))
        #expect(f.driver.starts == [f.driver.requests[0].requestId, f.driver.requests.last?.requestId])
        #expect(f.driver.live.count == 1)
        #expect(f.player.current?.state == .playing)
        #expect(f.player.current?.intent == intent)
        let phases: [PlaybackEvent.Phase] = switch stage {
        case .buffering: [.selected, .buffering, .mediaReady, .started]
        case .ready: [.selected, .mediaReady, .started]
        default: [.selected, .resolving, .resolved, .buffering, .mediaReady, .started]
        }
        #expect(f.phases(intent) == phases)
        #expect(f.player.events.filter { $0.phase == .superseded }.count == 1)
    }

    @Test("自然结束只消费就绪资源，重复结束和迟到回包均无效", arguments: allPreloads)
    func natural(stage: HandoffState) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        let gate = try await f.preload(stage, token: token)
        let old = try #require(f.player.preload)
        try f.player.progress(token, position: 100, duration: 100)
        let intent = try #require(try f.player.naturalEnd(token))
        #expect(try f.player.naturalEnd(token) == nil)
        gate?.resume.send()
        await f.player.waitForPreparation()
        if let gate { #expect(gate.cancelled) }
        #expect(intent.preloadId == (stage == .ready ? old.request.requestId : nil))
        #expect(f.driver.requests.map(\.target) == (stage == .ready ? [f.a, f.b] : [f.a, f.b, f.b]))
        #expect(f.driver.cancellations.contains(old.request.requestId) == (stage != .ready))
        #expect(f.driver.starts.count == 2)
        #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
        #expect(f.player.events.filter { $0.phase == .ended }.count == 1)
        #expect(f.phases(intent).filter { $0 == .started }.count == 1)
        let new = try #require(f.player.cursor)
        #expect(try f.player.naturalEnd(new) == nil)
        #expect(f.player.current == nil)
        #expect(f.driver.live.isEmpty)
        #expect(f.phases(intent).last == .ended)
    }

    @Test("同曲不同专辑或不同音质不得复用", arguments: [true, false])
    func differentRelease(album: Bool) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        _ = try await f.preload(.ready, token: token)
        let other = try album ? release("B", album: "2") : release("B", quality: .k320)
        #expect(other.track == f.b.track)
        let intent = try f.player.play(other)
        await f.player.waitForPreparation()
        #expect(intent.preloadId == nil)
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, other])
        #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
    }

    @Test("失败和过期不随进度或回拖自动重试", arguments: [HandoffState.failed, .expired])
    func noRetry(stage: HandoffState) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        _ = try await f.preload(stage, token: token)
        let new = try #require(f.player.seek(token, to: 60, duration: 100))
        for time in [91.0, 95, 99] { try f.player.progress(new, position: time, duration: 100) }
        await f.player.waitForPreparation()
        #expect(f.player.preloadState == stage)
        #expect(f.driver.requests.count == 2)
        #expect(f.driver.live.count == 1)
    }

    @Test("连续十次接管逐次核对媒体和起播")
    func continuous() async throws {
        let f = try Fixture()
        let first = try f.player.play(f.a)
        var attempts = [first.attemptId]
        await f.player.waitForPreparation()
        for index in 1...10 {
            let token = try #require(f.player.cursor)
            let target = try release(String(index))
            try f.player.updateQueue(version: UInt64(index), next: target, attemptId: token.attemptId)
            try f.player.progress(token, position: 96, duration: 100)
            await f.player.waitForPreparation()
            let standby = try #require(f.player.preload)
            let intent = try index.isMultiple(of: 2) ? f.player.play(target) : f.player.naturalEnd(token)
            await f.player.waitForPreparation()
            #expect(intent == standby.intent)
            attempts.append(standby.intent.attemptId)
            #expect(f.driver.starts.last == standby.request.requestId)
            #expect(f.driver.live.count == 1)
        }
        #expect(f.driver.requests.count == 11)
        #expect(f.driver.buffered.count == 11)
        #expect(f.driver.starts.count == 11)
        #expect(f.driver.starts == f.driver.requests.map(\.requestId))
        #expect(Set(f.driver.starts).count == 11)
        #expect(Set(attempts).count == 11)
        #expect(f.player.events.filter { $0.phase == .started }.map(\.intent.attemptId) == attempts)
    }

    @Test("单曲循环不预载，实际结束后重新准备，消费事件后不重复投递")
    func singleLoop() async throws {
        let f = try Fixture()
        let token = try await f.playing()
        try f.player.updateQueue(version: 2, next: f.a, attemptId: token.attemptId)
        try f.player.progress(token, position: 96, duration: 100)
        #expect(f.player.preloadState == .idle)
        let first = f.player.drainEvents()
        #expect(first.map(\.phase) == [.selected, .resolving, .resolved, .buffering, .mediaReady, .started])
        let repeated = try #require(try f.player.naturalEnd(token))
        await f.player.waitForPreparation()
        #expect(repeated.attemptId != token.attemptId)
        #expect(repeated.preloadId == nil)
        #expect(f.driver.requests.map(\.target) == [f.a, f.a])
        f.player.stop()
        let remaining = f.player.drainEvents()
        #expect(remaining.map(\.phase) == [.ended, .selected, .resolving, .resolved, .buffering, .mediaReady, .started, .stopped])
        #expect(f.player.drainEvents().isEmpty)
        #expect(f.driver.live.isEmpty)
    }
}
