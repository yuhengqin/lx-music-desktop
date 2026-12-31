import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import os
import Testing

struct MachineClock: PlaybackClock {
    private let value = OSAllocatedUnfairLock(initialState: PlaybackTime(unixMs: 1_000, monotonicNs: 100))

    func set(ms: UInt64, ns: UInt64) {
        value.withLock { $0 = PlaybackTime(unixMs: ms, monotonicNs: ns) }
    }

    func unixMs() -> UInt64 { value.withLock { $0.unixMs } }

    func monotonicNs() -> UInt64 {
        value.withLock {
            let result = $0.monotonicNs
            $0 = PlaybackTime(unixMs: $0.unixMs, monotonicNs: result + 1)
            return result
        }
    }
}

@MainActor
final class MachineDriver: PlaybackMediaDriver, PlaybackURLResolving, LocalTrackMetadataLoading {
    var outputDevice = "usb"
    var duration: Double? = 120
    var expiry: UInt64?
    var resolveError: (any Error)?
    var prepareError: (any Error)?
    var startError: (any Error)?
    var loader: (@MainActor (String) async throws -> LocalTrackSnapshot)?
    var beforeSeek: (@MainActor () async throws -> Void)?
    var afterSeekCommit: (@MainActor () -> Void)?
    var afterStartCommit: (@MainActor (PlaybackCursor) -> Void)?
    var onPause: PlaybackMediaControl?
    var onStop: PlaybackMediaControl?
    var beforeStart: (@MainActor () async -> Void)?
    var sleep: (@MainActor (Duration) async throws -> Void)?
    private var gate: Gate?
    private(set) var requests: [PlaybackIntent] = []
    private(set) var refreshes: [Bool] = []
    private(set) var prepared: [PlaybackIntent] = []
    private(set) var sources: [ResolvedMediaSource] = []
    private(set) var startCalls: [PlaybackIntent] = []
    private(set) var starts: [PlaybackIntent] = []
    private(set) var startPositions: [Double] = []
    private(set) var deliveredStartError: (any Error)?
    private(set) var cursor: PlaybackCursor?
    private(set) var pauses: [PlaybackIntent] = []
    private(set) var stops: [PlaybackIntent] = []
    private(set) var seeks: [Double] = []
    private(set) var sleeps: [Duration] = []

    func machine(clock: MachineClock = .init(), policy: PlaybackRetryPolicy? = nil) -> PlaybackStateMachine {
        PlaybackStateMachine(resolver: self, driver: self, loader: self, clock: clock,
                             policy: policy ?? .init(sleep: { try await self.wait($0) }))
    }

    private func wait(_ delay: Duration) async throws {
        sleeps.append(delay)
        try await sleep?(delay)
    }

    func hold(_ stage: Stage) -> Gate {
        let pending = Gate(stage, respondsToCancellation: false)
        gate = pending
        return pending
    }

    private func wait(_ stage: Stage) async throws {
        guard let gate, gate.stage == stage else { return }
        self.gate = nil
        try await gate.pause()
    }

    func resolve(intent: PlaybackIntent, refresh: Bool) async throws -> ResolvedMediaSource {
        requests.append(intent)
        refreshes.append(refresh)
        let error = resolveError
        let url = try #require(URL(string: "https://media.invalid/" + intent.attemptId))
        let result = ResolvedMediaSource(url: url, expiresAt: expiry)
        try await wait(.fetchingURL)
        if let error { throw error }
        return result
    }

    func load(filePath: String) async throws -> LocalTrackSnapshot {
        if let loader { return try await loader(filePath) }
        return try await DefaultLocalTrackLoader().load(filePath: filePath)
    }

    func prepare(intent: PlaybackIntent, source: ResolvedMediaSource) async throws -> Double? {
        prepared.append(intent)
        sources.append(source)
        let error = prepareError
        try await wait(.buffering)
        if let error { throw error }
        return duration
    }

    func start(intent: PlaybackIntent, at positionSeconds: Double, cursor: PlaybackCursor,
               validateBeforeStart: () throws -> Void) async throws {
        startCalls.append(intent)
        self.cursor = cursor
        let error = startError
        try await wait(.binding)
        // 底层可能忽略取消，仍向调用方交付原始起播错误。
        if let error {
            deliveredStartError = error
            throw error
        }
        await beforeStart?()
        try validateBeforeStart()
        starts.append(intent)
        startPositions.append(positionSeconds)
        afterStartCommit?(cursor)
    }

    func pause(intent: PlaybackIntent) -> PlaybackMediaControl? {
        pauses.append(intent)
        return onPause
    }

    func stop(intent: PlaybackIntent) -> PlaybackMediaControl? {
        stops.append(intent)
        return onStop
    }

    func seek(intent: PlaybackIntent, to seconds: Double, cursor: PlaybackCursor) async throws -> Double {
        seeks.append(seconds)
        try await beforeSeek?()
        self.cursor = cursor
        afterSeekCommit?()
        return seconds
    }
}

func localRelease(_ path: String) throws -> ReleaseIdentity {
    let music: [String: Any] = ["id": path, "source": "local", "meta": ["filePath": path, "songId": path]]
    return try ReleaseIdentity(musicInfo: LegacyJSON(JSONSerialization.data(withJSONObject: music)))
}

extension PlaybackStateMachine {
    @discardableResult
    func select(_ id: String = "A") throws -> PlaybackIntent {
        try play(target: release(id), outputDevice: "usb", queueVersion: 17)
    }

    /// 准备、退避和起播可依次登记新任务，逐个等待，不靠固定睡眠猜测执行顺序。
    func settle() async {
        while let pending = work { await pending.value }
    }

    func phases(for intent: PlaybackIntent) -> [PlaybackEvent.Phase] {
        events.filter { $0.intent == intent }.map(\.phase)
    }
}
