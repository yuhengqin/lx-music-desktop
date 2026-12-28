import Foundation
import LXAudio
import LXDomain
import LXPlayback
import Testing

@MainActor
final class Signal {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var signalled = false

    func wait() async {
        if !signalled { await withCheckedContinuation { waiters.append($0) } }
    }

    func send() {
        signalled = true
        for waiter in waiters { waiter.resume() }
        waiters.removeAll()
    }
}

enum Stage: CaseIterable, Sendable {
    case fetchingURL, buffering, binding
}

/// 默认允许取消后仍然回包，也可模拟底层收到取消后自行退出。
@MainActor
final class Gate {
    let stage: Stage
    let entered = Signal()
    let resume = Signal()
    let exited = Signal()
    private(set) var cancelled = false

    private let respondsToCancellation: Bool

    init(_ stage: Stage, respondsToCancellation: Bool) {
        self.stage = stage
        self.respondsToCancellation = respondsToCancellation
    }

    func pause() async throws {
        entered.send()
        if respondsToCancellation {
            await withTaskCancellationHandler {
                await resume.wait()
            } onCancel: { [resume] in
                Task { @MainActor in resume.send() }
            }
        } else {
            await resume.wait()
        }
        cancelled = Task.isCancelled
        exited.send()
        if respondsToCancellation { try Task.checkCancellation() }
    }
}

enum ResponseMismatch: CaseIterable, Sendable {
    case requestId, accountScope, scriptVersion, scriptRevision, generation

    func changing(_ request: SourceRequest) throws -> SourceRequest {
        try SourceRequest(
            requestId: self == .requestId ? "other" : request.requestId, scriptId: request.scriptId,
            scriptVersion: self == .scriptVersion ? "2" : request.scriptVersion,
            scriptRevision: self == .scriptRevision ? "changed" : request.scriptRevision,
            generation: self == .generation ? request.generation + 1 : request.generation,
            action: request.action, target: request.target,
            accountScope: self == .accountScope ? "other" : request.accountScope
        )
    }
}

@MainActor
final class Driver: PlaybackHandoffDriver {
    var unixMs: UInt64 = 10_000
    var monotonicNs: UInt64 = 500_000
    var expiry: UInt64?
    var outcome: SourceOutcome = .musicUrl(url: "https://media.invalid/fixture")
    var wrongResponse: ResponseMismatch?
    var bufferError: OnlinePlaybackError?
    var bindError: AudioDeviceError?
    var startError: AudioDeviceError?
    var outputDevice = "usb"
    var switchGeneration: UInt64 = 1

    private var gate: Gate?
    var onCancel: (() -> Void)?
    var onRouteChecked: (() -> Void)?
    var onStarted: (() -> Void)?
    var startPending: Gate?
    private(set) var requests: [SourceRequest] = []
    private(set) var buffered: [SourceRequest] = []
    private(set) var bindings: [UInt64] = []
    private(set) var startCalls: [String] = []
    private(set) var starts: [String] = []
    private(set) var cancellations: [String] = []
    private(set) var live = Set<String>()

    func hold(_ stage: Stage, respondsToCancellation: Bool = false) -> Gate {
        let pending = Gate(stage, respondsToCancellation: respondsToCancellation)
        gate = pending
        return pending
    }

    private func pause(_ stage: Stage) async throws {
        guard let gate, gate.stage == stage else { return }
        self.gate = nil
        try await gate.pause()
    }

    func now() -> PlaybackTime { PlaybackTime(unixMs: unixMs, monotonicNs: monotonicNs) }

    func resolve(_ request: SourceRequest) async throws -> SourceResult {
        requests.append(request)
        live.insert(request.requestId)
        let response = try wrongResponse?.changing(request) ?? request
        let result = try SourceResult(request: response, outcome: outcome, expiresAt: expiry)
        try await pause(.fetchingURL)
        return result
    }

    func buffer(_ result: SourceResult, intent: PlaybackIntent) async throws {
        #expect(result.request.target == intent.target)
        #expect(live.contains(result.request.requestId))
        buffered.append(result.request)
        let error = bufferError
        try await pause(.buffering)
        if let error { throw error }
    }

    func prepareForPlayback() async throws -> UInt64 {
        let token = switchGeneration
        bindings.append(token)
        let error = bindError
        try await pause(.binding)
        if let error { throw error }
        return token
    }

    func start(requestId: String, generation: UInt64, validateBeforeStart: () throws -> Void) async throws {
        startCalls.append(requestId)
        #expect(live.contains(requestId))
        #expect(generation == switchGeneration)
        #expect(buffered.contains { $0.requestId == requestId })
        if let startError { throw startError }
        onRouteChecked?()
        try validateBeforeStart()
        starts.append(requestId)
        onStarted?()
        try await startPending?.pause()
    }

    func cancel(requestId: String) {
        #expect(!cancellations.contains(requestId))
        cancellations.append(requestId)
        live.remove(requestId)
        onCancel?()
    }
}

func release(_ id: String, album: String = "1", quality: Quality = .k128) throws -> ReleaseIdentity {
    let info = #"{"id":"\#(id)","source":"wy","meta":{"songId":"\#(id)","albumId":"\#(album)"}}"#
    return try ReleaseIdentity(musicInfo: LegacyJSON(Data(info.utf8)), quality: quality)
}

func session(_ generation: UInt64 = 1) throws -> PlaybackSourceSession {
    try PlaybackSourceSession(scriptId: "test", scriptVersion: "1", scriptRevision: "fixed",
                              generation: generation, accountScope: "fixture")
}

@MainActor
struct Fixture {
    let driver: Driver
    let player: PreloadHandoffCoordinator
    let a: ReleaseIdentity
    let b: ReleaseIdentity
    let c: ReleaseIdentity

    init(window: Double = 10) throws {
        let driver = Driver()
        self.driver = driver
        player = try PreloadHandoffCoordinator(driver: driver, source: session(), window: window, now: driver.now)
        a = try release("A")
        b = try release("B")
        c = try release("C")
    }

    func playing() async throws -> PlaybackCursor {
        try player.play(a)
        await player.waitForPreparation()
        let token = try #require(player.cursor)
        try player.updateQueue(version: 1, next: b, attemptId: token.attemptId)
        return token
    }

    func preload(_ stage: HandoffState, token: PlaybackCursor) async throws -> Gate? {
        let gate: Gate?
        switch stage {
        case .fetchingURL: gate = driver.hold(.fetchingURL)
        case .buffering: gate = driver.hold(.buffering)
        case .failed:
            gate = nil
            driver.bufferError = .invalidWAV
        case .expired:
            gate = nil
            driver.expiry = driver.unixMs
        default: gate = nil
        }
        try player.progress(token, position: 96, duration: 100)
        if let gate { await gate.entered.wait() }
        else { await player.waitForPreparation() }
        driver.bufferError = nil
        driver.expiry = nil
        #expect(player.preloadState == stage)
        #expect(driver.requests.map(\.target) == [a, b])
        #expect(driver.bindings == [1])
        #expect(player.events.map(\.phase) == [.selected, .resolving, .resolved, .buffering, .mediaReady, .started])
        return gate
    }

    func phases(_ intent: PlaybackIntent) -> [PlaybackEvent.Phase] {
        player.events.filter { $0.intent == intent }.map(\.phase)
    }
}
