import Foundation
import LXDomain
import LXNetwork

public struct OnlinePlaybackMetrics: Sendable, Equatable {
    public internal(set) var sourceRequests = 0
    public internal(set) var mediaRequests = 0
    public internal(set) var bytesReceived = 0
    public internal(set) var resumeRangeRequests = 0
    public internal(set) var rangeRequests = 0
    public internal(set) var duplicateBytes = 0
    public internal(set) var skippedBytes = 0
    public internal(set) var firstByteMs: Double?
    public internal(set) var waitingCount = 0
    public internal(set) var recoveryCount = 0
}

public enum OnlinePlaybackState: Sendable {
    case idle, resolving, buffering, ready, playing, waiting, ended, seekRejected, failed, cancelled
}

public enum OnlinePlaybackEvent: String, Sendable {
    case selected, resolved, cacheHit, sourceFailed, ready, started, waiting, recovered
    case paused, resumed, ended, expired, failed, cancelled, seekRejected
}

/// 拉取式播放。选曲和定位异步供给缓冲，消费方以自己的时钟调用 render。
public actor OnlineStreamPlayer {
    public typealias Resolver = @Sendable (SourceRequest) async throws -> SourceResult
    public private(set) var intent: PlaybackIntent?
    public private(set) var source: SourceRequest?
    public private(set) var events: [OnlinePlaybackEvent] = []
    public private(set) var metrics = OnlinePlaybackMetrics()
    public private(set) var failure: OnlinePlaybackError?
    public private(set) var state: OnlinePlaybackState = .idle
    public var waiting: Bool { state == .waiting }
    public var sampleRate: Int? { wav.format?.rate }
    public var channels: Int? { wav.format?.channels }
    public var totalFrames: Int? { wav.format.map { ($0.length - 44) / $0.stride } }
    public private(set) var paused = false
    public var pcm: PCMStatistics { wav.pcm }
    public var bufferedFrames: Int { wav.available }

    public private(set) var effectMetrics = OnlineEffectMetrics()
    public var effectSettings: SoundEffects? { effects?.graph.settings }
    public var spectrum: [Float]? { effects?.graph.spectrum() }
    private var effects: OnlineEffectPipeline?
    private var starved = false
    private var effectTransfer: (attempt: Int, error: (any Error)?)?
    private var spaceWaiter: CheckedContinuation<Void, Never>?
    private var inputWaiter: (id: UUID, continuation: CheckedContinuation<Void, Never>)?

    private let downloader: MediaDownloader
    private var options = OnlinePlaybackOptions()
    private(set) var generation: UInt64 = 0
    // 被定位或切歌替换的生产任务仍可能在退出，只有各自的 defer 才能移除句柄。
    private var producers: [UInt64: Task<Void, Never>] = [:]
    var producerCount: Int { producers.count }
    private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var pausedWork: CheckedContinuation<Void, Never>?
    private var cancelTransfer: (@Sendable () -> Void)?
    private var address: String?
    private var expiry: UInt64?
    private var wav = OnlineWAV()
    private var coverage = IndexSet()
    private var complete = false
    private var started = false

    public init() { downloader = MediaDownloader() }
    #if DEBUG
    init(adapter: @escaping MediaDownloader.Adapter) { downloader = MediaDownloader(adapt: adapter) }
    #endif

    /// 返回被替换目标的计数，避免把跳过的流量归到新曲。
    @discardableResult
    public func select(_ intent: PlaybackIntent, primary: SourceRequest, fallback: SourceRequest? = nil,
                       cached: SourceResult? = nil, options: OnlinePlaybackOptions = .init(),
                       resolve: @escaping Resolver) -> OnlinePlaybackMetrics? {
        cancel()
        let previous = self.intent == nil ? nil : metrics
        self.intent = intent
        self.options = options
        source = nil
        events = [.selected]
        metrics = OnlinePlaybackMetrics()
        effectMetrics = OnlineEffectMetrics()
        starved = false
        coverage = IndexSet()
        wav = OnlineWAV()
        failure = nil
        address = nil
        expiry = nil
        state = .resolving
        paused = false
        complete = false
        started = false
        let token = generation
        producers[token] = Task {
            defer { completeWork(token) }
            do {
                guard options.lowWaterFrames >= 0, options.highWaterFrames > options.lowWaterFrames,
                      (0...2).contains(options.maxResumes) else { throw ScriptHTTPError.invalidOptions }
                try await locate(primary, fallback, cached, resolve, token)
                // 首次即可请求 bytes=0-，沿用完整的 Content-Range、首部和续传校验。
                try await download(from: options.startWithRange ? 0 : nil, token)
            } catch { await finish(error, token) }
        }
        return previous
    }

    /// 只等待当前代次传输结束。取消等待者不会取消播放任务。
    public func waitForDownload() async {
        guard producers[generation] != nil, !Task.isCancelled else { return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { waiters[id] = $0 }
        } onCancel: {
            Task { await self.stopWaiting(id) }
        }
    }

    private func stopWaiting(_ id: UUID) {
        waiters.removeValue(forKey: id)?.resume()
    }

    private func completeWork(_ token: UInt64) {
        producers[token] = nil
        if token == generation { resumeWaiters() }
    }

    private func resumeWaiters() {
        for waiter in waiters.values { waiter.resume() }
        waiters.removeAll()
    }

    private func invalidate() {
        producers[generation]?.cancel()
        resumeWaiters()
        generation &+= 1
        effectTransfer = nil
        wakeWork()
        wakeProducer()
        wakeConsumer()
        cancelTransfer?()
        cancelTransfer = nil
    }

    /// 长测回收要等到生产任务实际退出。cancel 自身保留原有同步语义。
    package func cancelAndWait() async {
        cancel()
        let pending = Array(producers.values)
        for task in pending { await task.value }
    }

    public func cancel() {
        invalidate()
        if effects != nil {
            effects = nil
            address = nil
        }
        guard state != .idle, state != .ended, state != .cancelled, state != .failed else { return }
        metrics.skippedBytes = metrics.bytesReceived
        state = .cancelled
        paused = false
        address = nil
        wav = OnlineWAV()
        events.append(.cancelled)
    }

    public func pause() {
        guard !paused, [.resolving, .buffering, .ready, .playing, .waiting].contains(state) else { return }
        paused = true
        effects?.graph.resetSurroundPhase()
        wakeConsumer()
        events.append(.paused)
    }

    public func resume() {
        guard paused, ![.idle, .ended, .failed, .cancelled].contains(state) else { return }
        paused = false
        events.append(.resumed)
        wakeWork()
    }

    // 每代只有一个取址/下载任务。唤醒到重新取得 actor 之间可能再次暂停或切歌。
    private func waitUntilResumed(_ token: UInt64) async {
        while paused && generation == token {
            await withCheckedContinuation { pausedWork = $0 }
        }
    }

    private func wakeWork() {
        pausedWork?.resume()
        pausedWork = nil
    }

    public func seek(toByte offset: Int) throws {
        guard address != nil else { throw OnlinePlaybackError.invalidRange }
        let prepared = try effects?.reset()
        try wav.seek(to: offset)
        invalidate()
        effects = prepared
        starved = false
        let token = generation
        failure = nil
        complete = false
        state = .buffering
        producers[token] = Task {
            defer { completeWork(token) }
            do { try await download(from: offset, token) }
            catch { await finish(error, token) }
        }
    }

    /// 未就绪、等待或暂停时返回空块。错误及结束可从 failure 和 events 区分。
    public func render(maxFrames: Int = 4096) throws -> Data {
        if let failure { throw failure }
        guard effects == nil else { throw SoundEffectError.invalidParameter("请使用在线音效块读取入口") }
        guard state == .ready || state == .playing, !paused, maxFrames > 0, wav.available > 0 else { return Data() }
        let block = try wav.read(min(maxFrames, wav.available))
        state = .playing
        if !started {
            started = true
            events.append(.started)
        }
        updateBuffer()
        return block
    }

    private func updateBuffer() {
        wakeConsumer()
        if complete && wav.available == 0 && effects == nil {
            paused = false
            state = .ended
            events.append(.ended)
            wakeWork()
        } else if complete || wav.available >= options.highWaterFrames || (effects != nil && wav.nextByte == wav.length) {
            if state == .buffering {
                state = .ready
                events.append(.ready)
            } else if waiting {
                state = .playing
                metrics.recoveryCount += 1
                events.append(.recovered)
            }
        } else if state == .playing, wav.nextByte != wav.length, wav.available <= options.lowWaterFrames {
            state = .waiting
            metrics.waitingCount += 1
            events.append(.waiting)
        }
    }

    private func check(_ token: UInt64) throws {
        try Task.checkCancellation()
        guard generation == token else { throw CancellationError() }
    }

    private func finish(_ error: any Error, _ token: UInt64) async {
        guard generation == token else { return }
        if error is CancellationError || Task.isCancelled { return cancel() }
        let reason = error as? OnlinePlaybackError ?? .request(error as? ScriptHTTPError ?? .network)
        // 在线音效的 GET 截止时间包含背压和暂停，超时后不再保留生产任务。
        if effects == nil || reason != .request(.timeout) { await waitUntilResumed(token) }
        guard generation == token else { return }
        failure = reason
        wakeConsumer()
        if case .rangeNotSatisfiable = reason {
            state = .seekRejected
            events.append(.seekRejected)
            return
        }
        state = .failed
        if effects != nil {
            effects = nil
            wav = OnlineWAV()
        }
        paused = false
        address = nil
        if reason == .gone || reason == .expiredAddress || reason == .forbidden { events.append(.expired) }
        events.append(.failed)
    }

    private func valid(_ deadline: UInt64?) -> Bool {
        guard let deadline else { return true }
        return deadline > UInt64(Date().timeIntervalSince1970 * 1000)
    }

    private func locate(_ primary: SourceRequest, _ fallback: SourceRequest?, _ cached: SourceResult?,
                        _ resolve: Resolver, _ token: UInt64) async throws {
        await waitUntilResumed(token)
        try check(token)
        guard primary.action == .musicUrl, primary.target == intent?.target, primary.target.track.source != .local
        else { throw OnlinePlaybackError.invalidSource }
        if let cached, cached.request.target == primary.target, cached.request.scriptId == primary.scriptId,
           cached.request.scriptRevision == primary.scriptRevision, cached.request.scriptVersion == primary.scriptVersion,
           cached.request.generation == primary.generation, cached.request.accountScope == primary.accountScope,
           valid(cached.expiresAt), case .musicUrl(let url) = cached.outcome {
            bind(cached, url, .cacheHit)
            return
        }
        for request in [primary, fallback].compactMap({ $0 }) {
            guard request.action == .musicUrl, request.target.track.source != .local,
                  request.accountScope == primary.accountScope else { throw OnlinePlaybackError.invalidSource }
            metrics.sourceRequests += 1
            do {
                let result = try await resolve(request)
                try check(token)
                guard result.request == request else { throw OnlinePlaybackError.invalidSource }
                switch result.outcome {
                case .musicUrl(let url):
                    guard valid(result.expiresAt) else { throw OnlinePlaybackError.expiredAddress }
                    bind(result, url, .resolved)
                    return
                case .cancelled: throw CancellationError()
                case .failure(let code): throw OnlinePlaybackError.source(code)
                default: throw OnlinePlaybackError.invalidSource
                }
            } catch {
                try check(token)
                let reason = try resolutionFailure(error)
                await waitUntilResumed(token)
                try check(token)
                events.append(.sourceFailed)
                guard request == primary, let fallback, fallback != primary else { throw reason }
                switch reason {
                case .source(.timeout), .source(.network), .request(.timeout), .request(.network), .server(500...599):
                    continue
                default: throw reason
                }
            }
        }
    }

    private func resolutionFailure(_ error: any Error) throws -> OnlinePlaybackError {
        let reason: OnlinePlaybackError
        switch error {
        case is CancellationError: throw CancellationError()
        case let code as SourceErrorCode: reason = .source(code)
        case let code as ScriptHTTPError: reason = .request(code)
        case let failure as OnlinePlaybackError: reason = failure
        default: reason = .invalidSource
        }
        switch reason {
        case .source(.superseded), .request(.cancelled): throw CancellationError()
        case .rangeNotSatisfiable: return .invalidSource
        default: return reason
        }
    }

    private func bind(_ result: SourceResult, _ url: String, _ event: OnlinePlaybackEvent) {
        state = .buffering
        source = result.request
        address = url
        expiry = result.expiresAt
        events.append(event)
    }

    private func download(from offset: Int?, _ token: UInt64) async throws {
        await waitUntilResumed(token)
        try check(token)
        let start = ContinuousClock.now
        var range = offset
        for attempt in 0...options.maxResumes {
            guard let address, valid(expiry) else { throw OnlinePlaybackError.expiredAddress }
            do {
                try await receive(address, range, attempt, start, token)
                try check(token)
                guard let length = wav.length, wav.nextByte == length else { throw OnlinePlaybackError.interrupted }
                guard wav.format != nil else { throw OnlinePlaybackError.invalidWAV }
                complete = true
                updateBuffer()
                return
            } catch OnlinePlaybackError.interrupted {
                try check(token)
                // URLSession 可能在交付第一块前报告断连，此时只能从 0 开始，仍复核 206 和实体标识。
                guard attempt < options.maxResumes, wav.nextByte != wav.length
                else { throw OnlinePlaybackError.interrupted }
                range = wav.nextByte
                try await Task.sleep(for: .milliseconds(50 << attempt))
                await waitUntilResumed(token)
                try check(token)
            }
        }
    }

    private func receive(_ address: String, _ range: Int?, _ attempt: Int, _ start: ContinuousClock.Instant,
                         _ token: UInt64) async throws {
        try check(token)
        let transfer = try downloader.open(address, offset: range, validator: wav.validator, options: options,
                                           bounded: effects != nil) { [weak self] error in
            Task { await self?.transferFailed(error, attempt: attempt, token: token) }
        }
        if effects != nil { effectTransfer = (attempt, nil) }
        cancelTransfer = transfer.cancel
        defer {
            if token == generation {
                effectTransfer = nil
                transfer.cancel()
                cancelTransfer = nil
            }
        }
        metrics.mediaRequests += 1
        var accepted = false
        for try await part in transfer.parts {
            switch part {
            case .response(let response):
                try check(token)
                guard !accepted else { throw OnlinePlaybackError.invalidResponse }
                try wav.accept(response, range: range)
                accepted = true
                if range != nil { metrics.rangeRequests += 1 }
                if attempt > 0 { metrics.resumeRangeRequests += 1 }
            case .bytes(let data, let time):
                guard accepted else { throw OnlinePlaybackError.invalidResponse }
                try check(token)
                if effects != nil {
                    try await feedEffects(data, at: time, start: start, token: token)
                    transfer.consumed()
                } else {
                    try receiveChunk(data, at: time, start: start, generation: token)
                }
            }
        }
        try check(token)
        guard accepted else { throw OnlinePlaybackError.invalidResponse }
    }

    // 在写入缓冲、统计或触发恢复之前校验代次，覆盖已离开委托队列的旧数据。
    func receiveChunk(_ data: Data, at time: ContinuousClock.Instant, start: ContinuousClock.Instant,
                      generation token: UInt64) throws {
        try check(token)
        if metrics.firstByteMs == nil {
            let elapsed = start.duration(to: time).components
            metrics.firstByteMs = Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15
        }
        let offset = wav.nextByte
        try wav.append(data, forEffects: effects != nil)
        metrics.bytesReceived += data.count
        let bytes = offset..<wav.nextByte
        metrics.duplicateBytes += coverage.count(in: bytes)
        coverage.insert(integersIn: bytes)
        updateBuffer()
    }
}

extension OnlineStreamPlayer {
    /// 在非实时控制端建图。调用方必须边下载边消费，不能先 waitForDownload 再读取。
    public func selectWithEffects(_ intent: PlaybackIntent, primary: SourceRequest, fallback: SourceRequest? = nil,
                                  cached: SourceResult? = nil, options: OnlinePlaybackOptions = .init(),
                                  settings: SoundEffects, output: AudioOutputBinding, impulseDirectory: URL? = nil,
                                  resolve: @escaping Resolver) throws {
        guard options.highWaterFrames <= OnlineEffectPipeline.capacity else { throw ScriptHTTPError.invalidOptions }
        let prepared = try OnlineEffectPipeline(settings, output: output, directory: impulseDirectory)
        select(intent, primary: primary, fallback: fallback, cached: cached, options: options, resolve: resolve)
        effects = prepared
    }

    /// 调用方先确认 B03 的绑定。仅在两次拉块之间重建与释放图，不重新取址或下载。
    public func switchEffectOutput(to output: AudioOutputBinding) throws {
        guard let effects, state != .ended else { throw AudioDeviceError.notReady }
        let prepared = try effects.rerouted(to: output, wav: wav)
        self.effects = prepared
        wakeConsumer()
    }

    public func setEffectVolume(_ volume: Float, muted: Bool) throws {
        guard let effects else { throw AudioDeviceError.notReady }
        try effects.graph.setVolume(volume)
        effects.graph.setMuted(muted)
    }

    private func transferFailed(_ error: any Error, attempt: Int, token: UInt64) {
        guard token == generation, effectTransfer?.attempt == attempt else { return }
        effectTransfer?.error = error
        wakeProducer()
    }

    private func feedEffects(_ data: Data, at time: ContinuousClock.Instant, start: ContinuousClock.Instant,
                             token: UInt64) async throws {
        var bytes = data
        while !bytes.isEmpty {
            try check(token)
            if let error = effectTransfer?.error { throw error }
            let size = min(bytes.count, wav.writableBytes(capacity: OnlineEffectPipeline.capacity))
            if size == 0 {
                await withCheckedContinuation { spaceWaiter = $0 }
                continue
            }
            try receiveChunk(bytes.prefix(size), at: time, start: start, generation: token)
            effectMetrics.peakBufferedFrames = max(effectMetrics.peakBufferedFrames, bufferedFrames)
            bytes = bytes.dropFirst(size)
        }
    }

    private func wakeProducer() {
        spaceWaiter?.resume()
        spaceWaiter = nil
    }

    private func wakeConsumer(_ id: UUID? = nil) {
        guard let inputWaiter, id == nil || inputWaiter.id == id else { return }
        self.inputWaiter = nil
        inputWaiter.continuation.resume()
    }

    /// 单一消费者。离线生产者可等待，按播放时钟拉取时连续缺块只记一次欠载。
    public func readEffects(waitForInput: Bool = false) async throws -> OnlineEffectRead {
        let token = generation
        while true {
            try check(token)
            guard inputWaiter == nil else { throw SoundEffectError.invalidParameter("已有音效读取在等待") }
            if let failure { throw failure }
            if state == .cancelled { throw CancellationError() }
            if state == .ended { return .ended }
            if paused { return .paused }
            guard effects != nil else { throw AudioDeviceError.notReady }
            if state == .ready || state == .playing {
                do {
                    if let block = try pullEffects() { return .block(block) }
                } catch {
                    cancel()
                    throw error
                }
                if complete {
                    state = .ended
                    events.append(.ended)
                    return .ended
                }
            }
            guard waitForInput else {
                if wav.nextByte == wav.length, wav.available == 0 { return .awaitingEnd }
                if !starved {
                    effectMetrics.underruns += 1
                    starved = true
                }
                return .underrun
            }
            let id = UUID()
            await withTaskCancellationHandler {
                await withCheckedContinuation { inputWaiter = (id, $0) }
            } onCancel: {
                Task { await self.wakeConsumer(id) }
            }
        }
    }

    private func pullEffects() throws -> OnlineEffectBlock? {
        guard let effects else { throw AudioDeviceError.notReady }
        let before = ContinuousClock.now
        let graph = effects.graph
        let convolution = graph.convolutionFrames, spectrum = graph.spectrumTransforms
        guard let block = try effects.pull(&wav) else { return nil }
        let elapsed = before.duration(to: .now).components
        effectMetrics.lastBlockMs = Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15
        effectMetrics.outputFrames += block.frames
        effectMetrics.convolutionFrames += graph.convolutionFrames - convolution
        effectMetrics.spectrumTransforms += graph.spectrumTransforms - spectrum
        state = .playing
        starved = false
        if !started {
            started = true
            events.append(.started)
        }
        wakeProducer()
        return block
    }
}
