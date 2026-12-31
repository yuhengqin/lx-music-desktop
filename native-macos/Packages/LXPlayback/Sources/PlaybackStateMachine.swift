import Foundation
import LXAudio
import LXDomain

@MainActor
public final class PlaybackStateMachine {
    /// 暂停是用户意图，独立于驱动的准备进度。首次加载可在暂停期间继续。
    @MainActor private final class Attempt {
        enum Media { case loading, backoff, refreshing, needsReload, ready, starting, playing, stalled }

        let intent: PlaybackIntent
        var media: Media = .loading
        var paused = false
        var started = false
        var milestone: PlaybackEvent.Phase = .selected
        var expiry: (unixMs: UInt64, received: PlaybackTime)?
        var generation: UInt64 = 0
        var work: Task<Void, Never>?
        var seek: Task<Double, any Error>?
        var resumeAfterSeek = false
        var cursorSequence: UInt64 = 0
        var cursor: PlaybackCursor
        var pendingSeekCursor: PlaybackCursor?
        var endedSeekRevisions: Set<UInt64> = []
        var bufferingAnchorSeconds: Double?
        var retryAnchorSeconds: Double?
        var retired: Bool { media == .backoff || media == .needsReload }

        init(_ intent: PlaybackIntent) {
            self.intent = intent
            cursor = PlaybackCursor(attemptId: intent.attemptId, revision: 0)
        }

        func advanceCursor() -> PlaybackCursor {
            cursorSequence += 1
            pendingSeekCursor = nil
            cursor = PlaybackCursor(attemptId: intent.attemptId, revision: cursorSequence)
            return cursor
        }

        func allocateSeekCursor() -> PlaybackCursor {
            cursorSequence += 1
            let candidate = PlaybackCursor(attemptId: intent.attemptId, revision: cursorSequence)
            pendingSeekCursor = candidate
            return candidate
        }

        func detachWork() -> Task<Void, Never>? {
            generation += 1
            defer { work = nil }
            return work
        }

        func detachSeek() -> Task<Double, any Error>? {
            resumeAfterSeek = false
            pendingSeekCursor = nil
            endedSeekRevisions.removeAll()
            defer { seek = nil }
            return seek
        }
    }

    private let resolver: any PlaybackURLResolving
    private let driver: any PlaybackMediaDriver
    private let loader: any LocalTrackMetadataLoading
    private let clock: any PlaybackClock
    private let policy: PlaybackRetryPolicy
    private var active: Attempt?
    private var lastTimestamp: UInt64 = 0
    private var notifications: [PlaybackEvent] = []
    private var notifying = false
    var work: Task<Void, Never>? { active?.work }

    public private(set) var snapshot = PlaybackMachineSnapshot()
    public private(set) var events: [PlaybackEvent] = []
    public var onEvent: (@MainActor (PlaybackEvent) -> Void)?

    public init(resolver: any PlaybackURLResolving, driver: any PlaybackMediaDriver,
                loader: any LocalTrackMetadataLoading = DefaultLocalTrackLoader(),
                clock: any PlaybackClock = SystemPlaybackClock(), policy: PlaybackRetryPolicy = .init()) {
        self.resolver = resolver
        self.driver = driver
        self.loader = loader
        self.clock = clock
        self.policy = policy
    }

    isolated deinit {
        if let previous = active {
            active = nil
            retire(previous)
        }
    }

    @discardableResult
    public func play(target: ReleaseIdentity, outputDevice: String, queueVersion: UInt64) throws -> PlaybackIntent {
        let intent = try PlaybackIntent(attemptId: UUID().uuidString, target: target, queueVersion: queueVersion,
                                        outputDevice: outputDevice, preloadId: nil)
        let previous = active
        let attempt = Attempt(intent)
        let generation = attempt.generation
        active = attempt
        snapshot = PlaybackMachineSnapshot(activeIntent: intent)
        // 成对登记后再通知。旧曲终态回调里的暂停、停止和再次选曲均作用于新选择。
        if let previous { record(previous, .superseded) }
        emit(attempt, .selected)
        if let previous { retire(previous) }
        if current(attempt, generation) { prepare(attempt, refresh: false) }
        return intent
    }

    public func pause() {
        snapshot.isAutoSkipRecommended = false
        guard let attempt = active else { return }
        attempt.resumeAfterSeek = false
        guard !attempt.paused else { return }
        attempt.paused = true
        switch attempt.media {
        case .backoff, .refreshing:
            guard retire(attempt) else { return }
        case .starting, .playing, .stalled:
            attempt.media = .ready
            attempt.bufferingAnchorSeconds = nil
            let previous = attempt.detachWork()
            let generation = attempt.generation
            driver.pause(intent: attempt.intent)
            previous?.cancel()
            guard current(attempt, generation) else { return }
        case .loading, .ready, .needsReload:
            break
        }
        if active === attempt, attempt.paused { emit(attempt, .paused) }
    }

    public func resume() {
        guard let attempt = active, attempt.paused else { return }
        if attempt.media == .ready, attempt.seek != nil {
            attempt.resumeAfterSeek = true
            return
        }
        attempt.paused = false
        switch attempt.media {
        case .loading:
            snapshot.phase = attempt.milestone
        case .ready:
            snapshot.phase = .mediaReady
            start(attempt)
        case .needsReload:
            prepare(attempt, refresh: true)
        default: break
        }
    }

    public func stop() {
        if let active { finish(active, .stopped) }
        else { snapshot = PlaybackMachineSnapshot() }
    }

    public func seek(to seconds: Double) async throws {
        try Task.checkCancellation()
        guard let attempt = active, [.ready, .playing, .stalled].contains(attempt.media),
              attempt.seek == nil, seconds.isFinite, seconds >= 0, seconds < snapshot.durationSeconds
        else { throw LocalAudioError.invalidSeek }

        let cursor = attempt.allocateSeekCursor()
        let seeking = Task { [driver, intent = attempt.intent] in
            try Task.checkCancellation()
            return try await driver.seek(intent: intent, to: seconds, cursor: cursor)
        }
        attempt.seek = seeking
        defer {
            if attempt.seek == seeking {
                // 驱动返回前，新旧游标都可能报告曲尾。只结算最终生效的那个。
                let ended = attempt.endedSeekRevisions.contains(attempt.cursor.revision)
                let shouldResume = attempt.resumeAfterSeek
                _ = attempt.detachSeek()
                if ended { handleEnded(cursor: attempt.cursor) }
                if active === attempt, shouldResume, attempt.paused, attempt.media == .ready { resume() }
            }
        }
        let actual = try await withTaskCancellationHandler {
            try await seeking.value
        } onCancel: {
            seeking.cancel()
        }
        guard active === attempt, !attempt.retired, attempt.seek == seeking, attempt.pendingSeekCursor == cursor
        else { throw CancellationError() }
        guard actual.isFinite, actual >= 0, actual <= snapshot.durationSeconds else { throw LocalAudioError.invalidSeek }
        // 驱动已正常返回新游标；即使调用任务随后或在此前已被取消，也须先同步游标与位置再向上传递取消。
        attempt.cursor = cursor
        snapshot.positionSeconds = actual
        if attempt.media == .stalled { attempt.bufferingAnchorSeconds = actual }
        if attempt.retryAnchorSeconds != nil { attempt.retryAnchorSeconds = actual }
        try Task.checkCancellation()
    }

    public func handleProgress(cursor: PlaybackCursor, positionSeconds: Double, durationSeconds: Double) {
        guard let attempt = playing(cursor), attempt.seek == nil,
              durationSeconds.isFinite, durationSeconds > 0, positionSeconds.isFinite,
              positionSeconds >= 0, positionSeconds <= durationSeconds else { return }
        if let anchor = attempt.bufferingAnchorSeconds, positionSeconds <= anchor { return }
        // 刷新就绪、恢复通知和定位都不能代替一次真实的进度推进。
        if let anchor = attempt.retryAnchorSeconds {
            guard positionSeconds > anchor else { return }
            snapshot.retryCount = 0
            attempt.retryAnchorSeconds = nil
        }
        snapshot.durationSeconds = durationSeconds
        snapshot.positionSeconds = positionSeconds
        if attempt.media == .stalled { handlePlaybackResumed(cursor: cursor) }
    }

    public func handleEnded(cursor: PlaybackCursor) {
        guard let attempt = playing(cursor, includingPendingSeek: true) else { return }
        if attempt.seek != nil {
            attempt.endedSeekRevisions.insert(cursor.revision)
            return
        }
        if snapshot.durationSeconds > 0 { snapshot.positionSeconds = snapshot.durationSeconds }
        finish(attempt, .ended)
    }

    public func handleBufferingStarted(cursor: PlaybackCursor) {
        guard let attempt = playing(cursor), attempt.seek == nil, attempt.media == .playing else { return }
        attempt.media = .stalled
        attempt.bufferingAnchorSeconds = snapshot.positionSeconds
        let generation = attempt.generation
        emit(attempt, .buffering)
        guard current(attempt, generation), attempt.media == .stalled, attempt.intent.target.track.source != .local
        else { return }
        // 重复缓冲通知不延后截止时间。原连接恢复、暂停或停止均撤销本次等待。
        run(attempt) { [policy] _ in
            try await policy.sleep(.seconds(10))
            throw OnlinePlaybackError.interrupted
        }
    }

    public func handlePlaybackResumed(cursor: PlaybackCursor) {
        guard let attempt = playing(cursor), attempt.seek == nil, attempt.media == .stalled else { return }
        attempt.media = .playing
        attempt.bufferingAnchorSeconds = nil
        let timer = attempt.detachWork()
        let generation = attempt.generation
        timer?.cancel()
        guard current(attempt, generation), attempt.media == .playing else { return }
        emit(attempt, .resumed)
    }

    public func handleFailure(cursor: PlaybackCursor, error: any Error) {
        guard let attempt = playing(cursor, includingPendingSeek: true) else { return }
        recover(attempt, error)
    }

    public func drainEvents() -> [PlaybackEvent] {
        defer { events.removeAll() }
        return events
    }

    private func playing(_ cursor: PlaybackCursor, includingPendingSeek: Bool = false) -> Attempt? {
        guard let active, !active.paused,
              active.cursor == cursor || (includingPendingSeek && active.pendingSeekCursor == cursor),
              active.media == .playing || active.media == .stalled else { return nil }
        return active
    }

    private func current(_ attempt: Attempt, _ generation: UInt64) -> Bool {
        // 每次选曲独占一个实例。同一意图内，准备、起播和恢复任务再按代次区分。
        active === attempt && attempt.generation == generation
    }

    /// 先撤销所有权。以下三个调用都可能同步重入，只释放已摘下的旧实例和任务。
    @discardableResult
    private func retire(_ attempt: Attempt, to media: Attempt.Media = .needsReload) -> Bool {
        let stop = !attempt.retired
        attempt.media = media
        attempt.bufferingAnchorSeconds = nil
        let previous = attempt.detachWork()
        let seeking = attempt.detachSeek()
        let generation = attempt.generation
        if stop { driver.stop(intent: attempt.intent) }
        seeking?.cancel()
        previous?.cancel()
        return current(attempt, generation)
    }

    /// 同一意图的准备、起播、断流计时和退避互斥。即使底层忽略取消，旧任务也不能交付结果。
    private func run(_ attempt: Attempt, _ operation: @escaping @MainActor (UInt64) async throws -> Void) {
        let previous = attempt.detachWork()
        let generation = attempt.generation
        attempt.work = Task { [weak self] in
            guard self?.current(attempt, generation) == true else { return }
            do {
                try Task.checkCancellation()
                try await operation(generation)
            } catch {
                guard self?.current(attempt, generation) == true else { return }
                self?.recover(attempt, error)
            }
            if self?.current(attempt, generation) == true { attempt.work = nil }
        }
        previous?.cancel()
    }

    private func prepare(_ attempt: Attempt, refresh: Bool) {
        let intent = attempt.intent
        attempt.media = refresh ? .refreshing : .loading
        attempt.expiry = nil
        run(attempt) { [weak self, loader, resolver, driver] generation in
            let source: ResolvedMediaSource
            if intent.target.track.source == .local {
                self?.emit(attempt, .buffering)
                guard self?.current(attempt, generation) == true else { return }
                guard let path = intent.target.track.filePath else { throw LocalAudioError.missing }
                let metadata = try await loader.load(filePath: path)
                try Task.checkCancellation()
                guard self?.current(attempt, generation) == true else { return }
                guard metadata.durationSeconds.isFinite, metadata.durationSeconds > 0 else { throw LocalAudioError.noFrames }
                self?.snapshot.currentMetadata = metadata
                self?.snapshot.durationSeconds = metadata.durationSeconds
                source = ResolvedMediaSource(url: URL(fileURLWithPath: path, isDirectory: false))
            } else {
                self?.emit(attempt, .resolving)
                guard self?.current(attempt, generation) == true else { return }
                source = try await resolver.resolve(intent: intent, refresh: refresh)
                try Task.checkCancellation()
                guard self?.current(attempt, generation) == true else { return }
                guard let scheme = source.url.scheme?.lowercased(), ["http", "https"].contains(scheme),
                      source.url.host()?.isEmpty == false else { throw OnlinePlaybackError.invalidSource }
                if let expiry = source.expiresAt, let now = self?.time() {
                    guard self?.current(attempt, generation) == true else { return }
                    guard expiry > now.unixMs else { throw OnlinePlaybackError.expiredAddress }
                    attempt.expiry = (expiry, now)
                }
                self?.emit(attempt, .resolved)
                guard self?.current(attempt, generation) == true else { return }
                self?.emit(attempt, .buffering)
            }
            guard self?.current(attempt, generation) == true else { return }
            try self?.validate(attempt, generation)
            let measured = try await driver.prepare(intent: intent, source: source)
            try self?.validate(attempt, generation)
            guard var duration = self?.snapshot.durationSeconds, var position = self?.snapshot.positionSeconds
            else { return }
            if let measured, intent.target.track.source != .local {
                guard measured.isFinite, measured > 0 else {
                    throw PlaybackEngineError(reason: .decodeFailed, message: "媒体时长无效")
                }
                duration = measured
            }
            if refresh, position > 0 {
                let target = duration > 0 ? min(position, duration.nextDown) : position
                position = try await driver.seek(intent: intent, to: target, cursor: attempt.advanceCursor())
                try self?.validate(attempt, generation)
                guard position.isFinite, position >= 0, duration == 0 || position <= duration else {
                    throw LocalAudioError.invalidSeek
                }
            }
            guard let self, self.current(attempt, generation) else { return }
            // 刷新后时长可能缩短。定位得到确认前，快照始终保留原来的一对数值。
            var ready = self.snapshot
            ready.durationSeconds = duration
            ready.positionSeconds = position
            self.snapshot = ready
            if ready.retryCount > 0 { attempt.retryAnchorSeconds = position }
            attempt.media = .ready
            self.emit(attempt, .mediaReady)
            if self.current(attempt, generation), !attempt.paused { self.start(attempt) }
        }
    }

    private func start(_ attempt: Attempt) {
        attempt.media = .starting
        let cursor = attempt.advanceCursor()
        run(attempt) { [weak self, driver] generation in
            @MainActor func validateBeforeStart() throws {
                guard let self else { throw CancellationError() }
                try self.validate(attempt, generation)
                guard !attempt.paused, attempt.media == .starting, attempt.cursor == cursor
                else { throw CancellationError() }
            }
            try validateBeforeStart()
            try await driver.start(intent: attempt.intent, cursor: cursor, validateBeforeStart: validateBeforeStart)
            try validateBeforeStart()
            let phase: PlaybackEvent.Phase = attempt.started ? .resumed : .started
            attempt.started = true
            attempt.media = .playing
            attempt.expiry = nil
            self?.emit(attempt, phase)
        }
    }

    private func time() -> PlaybackTime {
        PlaybackTime(unixMs: clock.unixMs(), monotonicNs: clock.monotonicNs())
    }

    private func validate(_ attempt: Attempt, _ generation: UInt64) throws {
        try Task.checkCancellation()
        guard current(attempt, generation) else { throw CancellationError() }
        let device = driver.outputDevice
        guard current(attempt, generation), !Task.isCancelled else { throw CancellationError() }
        guard device == attempt.intent.outputDevice else { throw AudioDeviceError.routeChanged }
        guard let expiry = attempt.expiry else { return }
        let now = time()
        guard current(attempt, generation), !Task.isCancelled else { throw CancellationError() }
        guard expiry.unixMs > now.unixMs, now.monotonicNs >= expiry.received.monotonicNs,
              (now.monotonicNs - expiry.received.monotonicNs) / 1_000_000 < expiry.unixMs - expiry.received.unixMs
        else { throw OnlinePlaybackError.expiredAddress }
    }

    private func recover(_ attempt: Attempt, _ error: any Error) {
        switch error {
        case SourceErrorCode.superseded, OnlinePlaybackError.source(.superseded):
            return finish(attempt, .superseded)
        default: break
        }
        let issue = PlaybackEngineError.classify(error)
        if issue.failure.reason == .cancelled { return finish(attempt, .cancelled) }
        // 等待本身出错时不能递归安排同一次重试。
        guard attempt.media != .backoff,
              let delay = policy.delay(for: issue, intent: attempt.intent, retryCount: snapshot.retryCount)
        else { return finish(attempt, .failed, failure: issue.failure) }

        if attempt.paused {
            // 只有可恢复的瞬时故障保留等待显式恢复的意图。
            retire(attempt)
            return
        }
        guard retire(attempt, to: .backoff) else { return }
        let ticket = attempt.generation
        if snapshot.phase != .buffering { emit(attempt, .buffering) }
        guard current(attempt, ticket), attempt.media == .backoff else { return }
        run(attempt) { [weak self, policy] generation in
            try await policy.sleep(delay)
            try Task.checkCancellation()
            guard let self, self.current(attempt, generation), !attempt.paused else { return }
            self.snapshot.retryCount += 1
            self.prepare(attempt, refresh: true)
        }
    }

    private func finish(_ attempt: Attempt, _ phase: PlaybackEvent.Phase, failure: PlaybackEvent.Failure? = nil) {
        guard active === attempt else { return }
        active = nil
        if phase == .stopped { snapshot = PlaybackMachineSnapshot() }
        snapshot.activeIntent = nil
        snapshot.lastFailure = failure
        snapshot.isAutoSkipRecommended = phase == .failed && !attempt.paused && policy.autoSkipOnError
        emit(attempt, phase, failure: failure)
        retire(attempt)
    }

    private func emit(_ attempt: Attempt, _ phase: PlaybackEvent.Phase, failure: PlaybackEvent.Failure? = nil) {
        if phase != .paused { attempt.milestone = phase }
        snapshot.phase = active === attempt && attempt.paused ? .paused : phase
        record(attempt, phase, failure: failure)
        // 同步重入可追加事件，仍按登记顺序通知，不让后一次切歌的终态抢在选曲之前。
        guard !notifying else { return }
        notifying = true
        defer { notifying = false }
        while !notifications.isEmpty {
            let next = notifications.removeFirst()
            onEvent?(next)
        }
    }

    private func record(_ attempt: Attempt, _ phase: PlaybackEvent.Phase, failure: PlaybackEvent.Failure? = nil) {
        lastTimestamp = max(lastTimestamp, clock.monotonicNs())
        do {
            let event = try PlaybackEvent(intent: attempt.intent, phase: phase,
                                          monotonicNs: lastTimestamp, failure: failure)
            events.append(event)
            notifications.append(event)
        } catch {
            preconditionFailure("播放事件不符合领域契约")
        }
    }
}
