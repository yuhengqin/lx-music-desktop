import Foundation
import LXAudio
import LXDomain

@MainActor
public final class PlaybackStateMachine {
    private enum MediaNotice {
        case progress(Double, Double)
        case buffering, resumed, ended, stallTimeout(UInt64)
        case failure(any Error)
    }

    private struct PendingNotices {
        var values: [MediaNotice] = []

        mutating func append(_ notice: MediaNotice) {
            switch (values.last, notice) {
            case (.ended, _), (.failure, _), (.buffering, .buffering), (.resumed, .resumed): return
            case (.progress, .progress): values.removeLast()
            default: break
            }
            values.append(notice)
        }
    }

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
        var deadline: (at: ContinuousClock.Instant, error: PlaybackEngineError, timer: Task<Void, Never>)?
        var seek: Task<Double, any Error>?
        var resumeAfterSeek = false
        var cursorSequence: UInt64 = 0
        var cursor: PlaybackCursor
        var pendingSeekCursor: PlaybackCursor?
        var notices: [UInt64: PendingNotices] = [:]
        var flushingNotices = false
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
            clearDeadline()
            defer { work = nil }
            return work
        }

        func clearDeadline() {
            deadline?.timer.cancel()
            deadline = nil
        }

        func checkDeadline() throws {
            if let deadline, ContinuousClock.now >= deadline.at { throw deadline.error }
        }

        func detachSeek() -> Task<Double, any Error>? {
            resumeAfterSeek = false
            pendingSeekCursor = nil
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
    private var mediaControl: Task<Void, Never>?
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
            attempt.notices.removeAll()
            attempt.bufferingAnchorSeconds = nil
            let previous = attempt.detachWork()
            let generation = attempt.generation
            enqueue(driver.pause(intent: attempt.intent))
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
        let seeking = Task { [driver, intent = attempt.intent, mediaControl] in
            await mediaControl?.value
            try Task.checkCancellation()
            return try await driver.seek(intent: intent, to: seconds, cursor: cursor)
        }
        attempt.seek = seeking
        defer {
            if attempt.seek == seeking {
                let shouldResume = attempt.resumeAfterSeek
                let generation = attempt.generation
                let movedWhileStalled = attempt.cursor == cursor && attempt.media == .stalled
                _ = attempt.detachSeek()
                flushNotices(attempt)
                // 定位后仍在缓冲，等待新位置的推进。旧游标的截止时间不能触发新位置的重试。
                if movedWhileStalled, current(attempt, generation), attempt.media == .stalled {
                    waitForProgress(attempt)
                }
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
        guard durationSeconds.isFinite, durationSeconds > 0, positionSeconds.isFinite,
              positionSeconds >= 0, positionSeconds <= durationSeconds else { return }
        receive(.progress(positionSeconds, durationSeconds), cursor: cursor)
    }

    public func handleEnded(cursor: PlaybackCursor) { receive(.ended, cursor: cursor) }
    public func handleBufferingStarted(cursor: PlaybackCursor) { receive(.buffering, cursor: cursor) }
    public func handlePlaybackResumed(cursor: PlaybackCursor) { receive(.resumed, cursor: cursor) }
    public func handleFailure(cursor: PlaybackCursor, error: any Error) { receive(.failure(error), cursor: cursor) }

    // 驱动可能已切换游标或实际出声，但对应的异步调用还没交回控制权。
    // 同一意图只接受当前和在途两个游标，确认操作结果后按生效游标回放。
    private func receive(_ notice: MediaNotice, cursor: PlaybackCursor) {
        guard let attempt = active, !attempt.paused,
              attempt.cursor == cursor || attempt.pendingSeekCursor == cursor else { return }
        if attempt.media == .starting || attempt.seek != nil || attempt.flushingNotices {
            attempt.notices[cursor.revision, default: PendingNotices()].append(notice)
            return
        }
        apply(notice, to: attempt)
    }

    private func apply(_ notice: MediaNotice, to attempt: Attempt) {
        guard attempt.media == .playing || attempt.media == .stalled else { return }
        switch notice {
        case .progress(let position, let duration):
            progress(attempt, positionSeconds: position, durationSeconds: duration)
        case .ended:
            if snapshot.durationSeconds > 0 { snapshot.positionSeconds = snapshot.durationSeconds }
            finish(attempt, .ended)
        case .failure(let error): recover(attempt, error)
        case .stallTimeout(let generation):
            // 同一游标在定位期间也可能先恢复、再断流。只结算发出此计时的那次缓冲。
            if current(attempt, generation), attempt.media == .stalled {
                recover(attempt, OnlinePlaybackError.interrupted)
            }
        case .buffering: beginBuffering(attempt)
        case .resumed: endBuffering(attempt)
        }
    }

    private func flushNotices(_ attempt: Attempt) {
        let cursor = attempt.cursor
        var batch = attempt.notices[cursor.revision]?.values ?? []
        attempt.notices.removeAll()
        // 缓冲、恢复事件的监听器可以同步转发更多通知。按批次排在已有通知之后，
        // 每条都重新核对用户意图，避免迟到故障或曲尾改写已经决定的终态。
        attempt.flushingNotices = true
        defer {
            attempt.flushingNotices = false
            attempt.notices[cursor.revision] = nil
        }
        while !batch.isEmpty {
            for notice in batch {
                guard active === attempt, !attempt.paused, !attempt.retired, attempt.cursor == cursor else { return }
                apply(notice, to: attempt)
            }
            batch = attempt.notices.removeValue(forKey: cursor.revision)?.values ?? []
        }
    }

    private func progress(_ attempt: Attempt, positionSeconds: Double, durationSeconds: Double) {
        // 驱动可以先校正时长，之后才有位置推进。单独更新时长不能重置预算或结束断流。
        snapshot.durationSeconds = durationSeconds
        snapshot.positionSeconds = min(snapshot.positionSeconds, durationSeconds)
        if let anchor = attempt.bufferingAnchorSeconds, positionSeconds <= anchor { return }
        // 刷新就绪、恢复通知和定位都不能代替一次真实的进度推进。
        if let anchor = attempt.retryAnchorSeconds {
            guard positionSeconds > anchor else { return }
            snapshot.retryCount = 0
            attempt.retryAnchorSeconds = nil
        }
        snapshot.positionSeconds = positionSeconds
        if attempt.media == .stalled { endBuffering(attempt) }
    }

    private func beginBuffering(_ attempt: Attempt) {
        guard attempt.media == .playing else { return }
        attempt.media = .stalled
        attempt.bufferingAnchorSeconds = snapshot.positionSeconds
        let generation = attempt.generation
        emit(attempt, .buffering)
        if current(attempt, generation), attempt.media == .stalled { waitForProgress(attempt) }
    }

    private func waitForProgress(_ attempt: Attempt) {
        guard attempt.intent.target.track.source != .local else { return }
        let cursor = attempt.cursor
        // 重复缓冲通知不延后截止时间。原连接恢复、暂停或停止均撤销本次等待。
        run(attempt) { [weak self, policy] generation in
            try await policy.sleep(.seconds(10))
            guard let self, self.current(attempt, generation) else { return }
            self.receive(.stallTimeout(generation), cursor: cursor)
        }
    }

    private func endBuffering(_ attempt: Attempt) {
        guard attempt.media == .stalled else { return }
        attempt.media = .playing
        attempt.bufferingAnchorSeconds = nil
        let timer = attempt.detachWork()
        let generation = attempt.generation
        timer?.cancel()
        guard current(attempt, generation), attempt.media == .playing else { return }
        emit(attempt, .resumed)
    }

    public func drainEvents() -> [PlaybackEvent] {
        defer { events.removeAll() }
        return events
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
        attempt.notices.removeAll()
        attempt.bufferingAnchorSeconds = nil
        let previous = attempt.detachWork()
        let seeking = attempt.detachSeek()
        let generation = attempt.generation
        if stop { enqueue(driver.stop(intent: attempt.intent)) }
        seeking?.cancel()
        previous?.cancel()
        return current(attempt, generation)
    }

    // 控制跨意图串行。取消起播任务不会取消已经登记的暂停或停止。
    private func enqueue(_ control: PlaybackMediaControl?) {
        guard let control else { return }
        mediaControl = Task { [previous = mediaControl] in
            await previous?.value
            await control()
        }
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
            if self?.current(attempt, generation) == true {
                attempt.clearDeadline()
                attempt.work = nil
            }
        }
        previous?.cancel()
    }

    // 不等待被取消的驱动返回。阶段切换、暂停起播、停止和换曲均撤销对应计时。
    private func limit(_ attempt: Attempt, to timeout: Duration, onTimeout error: PlaybackEngineError) {
        attempt.clearDeadline()
        let at = ContinuousClock.now + timeout
        let generation = attempt.generation
        let timer = Task { [weak self, weak attempt] in
            do { try await Task.sleep(until: at, clock: .continuous) } catch { return }
            guard !Task.isCancelled, let self, let attempt, self.current(attempt, generation),
                  attempt.deadline?.at == at else { return }
            self.recover(attempt, error)
        }
        attempt.deadline = (at, error, timer)
    }

    private func prepare(_ attempt: Attempt, refresh: Bool) {
        let intent = attempt.intent
        attempt.media = refresh ? .refreshing : .loading
        attempt.expiry = nil
        run(attempt) { [weak self, loader, resolver, driver, policy] generation in
            let source: ResolvedMediaSource
            if intent.target.track.source == .local {
                self?.emit(attempt, .buffering)
                guard self?.current(attempt, generation) == true else { return }
                self?.limit(attempt, to: policy.mediaTimeout, onTimeout:
                    .init(reason: .decodeFailed, message: "本地音频加载超时"))
                guard let path = intent.target.track.filePath else { throw LocalAudioError.missing }
                let metadata = try await loader.load(filePath: path)
                try Task.checkCancellation()
                guard self?.current(attempt, generation) == true else { return }
                try attempt.checkDeadline()
                guard metadata.durationSeconds.isFinite, metadata.durationSeconds > 0 else { throw LocalAudioError.noFrames }
                self?.snapshot.currentMetadata = metadata
                self?.snapshot.durationSeconds = metadata.durationSeconds
                source = ResolvedMediaSource(url: URL(fileURLWithPath: path, isDirectory: false))
            } else {
                self?.emit(attempt, .resolving)
                guard self?.current(attempt, generation) == true else { return }
                self?.limit(attempt, to: policy.resolveTimeout, onTimeout:
                    .init(reason: .sourceResolveFailed, message: "获取播放地址超时", isTransient: true))
                source = try await resolver.resolve(intent: intent, refresh: refresh)
                try Task.checkCancellation()
                guard self?.current(attempt, generation) == true else { return }
                try attempt.checkDeadline()
                attempt.clearDeadline()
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
                guard self?.current(attempt, generation) == true else { return }
                self?.limit(attempt, to: policy.mediaTimeout, onTimeout:
                    .init(reason: .networkFailed, message: "在线音频加载超时", isTransient: true))
            }
            await self?.mediaControl?.value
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
            attempt.clearDeadline()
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
        let position = snapshot.positionSeconds
        run(attempt) { [weak self, driver, policy] generation in
            self?.limit(attempt, to: policy.mediaTimeout, onTimeout:
                .init(reason: .deviceBindFailed, message: "音频起播超时"))
            @MainActor func validateBeforeStart() throws {
                guard let self else { throw CancellationError() }
                try self.validate(attempt, generation)
                guard !attempt.paused, attempt.media == .starting, attempt.cursor == cursor
                else { throw CancellationError() }
            }
            await self?.mediaControl?.value
            try validateBeforeStart()
            try await driver.start(intent: attempt.intent, at: position, cursor: cursor, validateBeforeStart: validateBeforeStart)
            try validateBeforeStart()
            attempt.clearDeadline()
            let phase: PlaybackEvent.Phase = attempt.started ? .resumed : .started
            attempt.started = true
            attempt.expiry = nil
            // started 的监听器也可能同步转发媒体通知。待本轮通知结束再按到达顺序结算。
            guard let self else { return }
            self.emit(attempt, phase)
            guard self.current(attempt, generation), attempt.media == .starting else { return }
            attempt.media = .playing
            self.flushNotices(attempt)
        }
    }

    private func time() -> PlaybackTime {
        PlaybackTime(unixMs: clock.unixMs(), monotonicNs: clock.monotonicNs())
    }

    private func validate(_ attempt: Attempt, _ generation: UInt64) throws {
        try Task.checkCancellation()
        guard current(attempt, generation) else { throw CancellationError() }
        try attempt.checkDeadline()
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
