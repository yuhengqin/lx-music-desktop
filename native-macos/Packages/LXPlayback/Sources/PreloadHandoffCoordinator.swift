import Foundation
import LXAudio
import LXDomain

/// 与设备管理器共用执行域。每个媒体实例只属于当前播放或下一首中的一个。
@MainActor
public final class PreloadHandoffCoordinator {
    private final class Slot {
        var resource: PlaybackResource
        var receivedAt: PlaybackTime?
        var released = false
        var id: String { resource.request.requestId }
        var intent: PlaybackIntent { resource.intent }

        init(request: SourceRequest, intent: PlaybackIntent) {
            resource = PlaybackResource(intent: intent, request: request)
        }

        func expired(at now: PlaybackTime) -> Bool {
            guard let expiry = resource.expiresAt, let receivedAt else { return false }
            // Unix 毫秒与单调纳秒分开比较。墙钟回拨不能延长原有效期，也不乘大数构造截止点。
            guard expiry > now.unixMs, expiry > receivedAt.unixMs,
                  now.monotonicNs >= receivedAt.monotonicNs else { return true }
            return (now.monotonicNs - receivedAt.monotonicNs) / 1_000_000 >= expiry - receivedAt.unixMs
        }
    }

    private let driver: any PlaybackHandoffDriver
    private let now: @MainActor () -> PlaybackTime
    private let window: Double
    private var source: PlaybackSourceSession
    private var active: Slot?
    private var standby: Slot?
    private var selectionGeneration: UInt64 = 0
    private var work: [String: Task<Void, Never>] = [:]
    var activeTaskCount: Int { work.count }
    var preloadTaskCount: Int { standby.map { work[$0.id] == nil ? 0 : 1 } ?? 0 }
    private var seekPosition: Double = 0
    private var next: ReleaseIdentity?
    public private(set) var queueVersion: UInt64 = 0
    public private(set) var cursor: PlaybackCursor?
    public private(set) var events: [PlaybackEvent] = []

    public var preloadEnabled = true {
        didSet { if !preloadEnabled { discardPreload() } }
    }

    public var current: PlaybackResource? {
        if let active { checkExpiry(active) }
        return active?.resource
    }

    public var preload: PlaybackResource? {
        if let standby { checkExpiry(standby) }
        return standby?.resource
    }

    public var preloadState: HandoffState { preload?.state ?? .idle }

    public init(driver: any PlaybackHandoffDriver, source: PlaybackSourceSession, window: Double = 10,
                now: @escaping @MainActor () -> PlaybackTime = PlaybackTime.now) throws {
        guard window.isFinite, window > 0 else { throw ContractError.invalidField("window") }
        self.driver = driver
        self.source = source
        self.window = window
        self.now = now
    }

    isolated deinit {
        // 已脱离两个位置的任务在释放时已收到取消信号。
        if let active { release(active) }
        if let standby { release(standby) }
    }

    /// 队列提供已经过滤的下一首。单曲循环传当前发行，曲尾停止传 nil。
    /// 携带计算候选时的播放尝试 ID，无进行中的尝试时传 nil。
    public func updateQueue(version: UInt64, next target: ReleaseIdentity?, attemptId: String?) throws {
        let owner = active.flatMap { $0.released ? nil : $0.intent.attemptId }
        guard attemptId == owner, version >= queueVersion else { throw SourceErrorCode.superseded }
        guard version != queueVersion || target != next else { return }
        if let target { _ = try source.request(for: target) }
        let changedVersion = version != queueVersion
        queueVersion = version
        next = target
        discardPreload(invalidatingPendingPlayback: changedVersion)
    }

    public func updateSource(_ session: PlaybackSourceSession) throws {
        guard source != session else { return }
        guard session.generation > source.generation else { throw SourceErrorCode.superseded }
        source = session
        discardPreload(invalidatingPendingPlayback: true)
    }

    /// 在输出选择改变时调用。已起播的设备重建由设备管理器负责。
    public func outputDeviceChanged() {
        discardPreload(invalidatingPendingPlayback: true)
    }

    private func discardPreload(invalidatingPendingPlayback: Bool = false) {
        let previous = standby
        standby = nil
        if invalidatingPendingPlayback, let active, !active.released, active.resource.state != .playing {
            terminate(active, state: .superseded)
        }
        if let previous { release(previous) }
    }

    /// 显式定位只更新窗口和游标。重新预载要从定位点再走满三秒。
    @discardableResult
    public func seek(_ token: PlaybackCursor, to position: Double, duration: Double) -> PlaybackCursor? {
        guard token == cursor, active?.resource.state == .playing,
              position.isFinite, position >= 0, duration.isFinite, position <= duration else { return nil }
        cursor = PlaybackCursor(attemptId: token.attemptId, revision: token.revision + 1)
        seekPosition = position
        if !inWindow(position, duration) { leaveWindow() }
        return cursor
    }

    private func inWindow(_ position: Double, _ duration: Double) -> Bool {
        duration.isFinite && duration > window && position.isFinite && position >= 0 &&
            position < duration && duration - position < window
    }

    private func leaveWindow() {
        // 失败和过期保留为本候选的终态，避免反复回拖造成请求风暴。
        guard let standby else { return }
        checkExpiry(standby)
        if !standby.released { discardPreload() }
    }

    public func progress(_ token: PlaybackCursor, position: Double, duration: Double) throws {
        guard token == cursor, let active, active.resource.state == .playing else { return }
        // 曲尾最后一帧可能先于结束通知，保留已有资源供自然结束复核。
        if duration.isFinite, duration > window, position == duration { return }
        guard inWindow(position, duration) else { return leaveWindow() }
        if let standby {
            checkExpiry(standby)
            return
        }
        guard preloadEnabled, position - seekPosition >= 3, let next, next != active.intent.target else { return }
        let outputDevice = driver.outputDevice
        guard self.active === active, cursor == token, standby == nil, preloadEnabled, self.next == next else { return }
        let slot = try makeSlot(next, preload: true, outputDevice: outputDevice)
        standby = slot
        prepare(slot)
    }

    @discardableResult
    public func play(_ target: ReleaseIdentity) throws -> PlaybackIntent {
        try select(target, natural: false)
    }

    @discardableResult
    public func naturalEnd(_ token: PlaybackCursor) throws -> PlaybackIntent? {
        guard token == cursor, active?.resource.state == .playing else { return nil }
        guard let next else {
            replaceSelection(with: nil, ending: .ended)
            return nil
        }
        return try select(next, natural: true)
    }

    private func makeSlot(_ target: ReleaseIdentity, preload: Bool, outputDevice: String) throws -> Slot {
        let request = try source.request(for: target)
        let intent = try PlaybackIntent(attemptId: UUID().uuidString, target: target, queueVersion: queueVersion,
                                        outputDevice: outputDevice, preloadId: preload ? request.requestId : nil)
        return Slot(request: request, intent: intent)
    }

    private func select(_ target: ReleaseIdentity, natural: Bool) throws -> PlaybackIntent {
        let generation = selectionGeneration
        let outputDevice = driver.outputDevice
        guard generation == selectionGeneration else { throw SourceErrorCode.superseded }
        let slot: Slot
        if let standby, standby.intent.target == target, matches(standby, outputDevice: outputDevice),
           !standby.released, !standby.expired(at: now()), !natural || standby.resource.state == .ready {
            slot = standby
        } else {
            slot = try makeSlot(target, preload: false, outputDevice: outputDevice)
        }
        replaceSelection(with: slot, ending: natural ? .ended : .superseded)
        return slot.intent
    }

    private func replaceSelection(with slot: Slot?, ending phase: PlaybackEvent.Phase) {
        // cancel 可同步重入。先移交两个槽位并记录选择，再只释放已撤销的旧实例。
        selectionGeneration += 1
        let generation = selectionGeneration
        let previous = active
        let discarded = standby
        standby = nil
        active = slot
        cursor = nil
        next = nil
        seekPosition = 0
        if let previous, !previous.released { emit(previous, phase) }
        if let slot { emit(slot, .selected) }
        if let discarded, discarded !== slot { release(discarded) }
        if let previous { release(previous) }
        guard let slot, generation == selectionGeneration, active === slot, !slot.released else { return }
        switch slot.resource.state {
        case .fetchingURL:
            emit(slot, .resolving)
            if slot.intent.preloadId == nil { prepare(slot) }
        case .buffering:
            emit(slot, .buffering)
        case .ready:
            emit(slot, .mediaReady)
            prepare(slot)
        default: preconditionFailure("无法接管已终止的媒体")
        }
    }

    private func matches(_ slot: Slot, outputDevice: String) -> Bool {
        slot.resource.sourceGeneration == source.generation && slot.intent.queueVersion == queueVersion &&
            slot.intent.outputDevice == outputDevice
    }

    private func checkExpiry(_ slot: Slot) {
        guard !slot.released, slot.resource.state != .playing, slot.expired(at: now()) else { return }
        terminate(slot, state: .expired, reason: .sourceResolveFailed, message: "播放地址已过期")
    }

    /// 每次挂起后重新核对所有权。手动接管转移同一个实例，无需重开取址或缓冲。
    private func valid(_ slot: Slot) -> Bool {
        guard !slot.released else { return false }
        let outputDevice = driver.outputDevice
        guard !slot.released, active === slot || standby === slot else { return false }
        guard matches(slot, outputDevice: outputDevice), !Task.isCancelled else {
            terminate(slot, state: .superseded)
            return false
        }
        checkExpiry(slot)
        return !slot.released
    }

    private func prepare(_ slot: Slot) {
        work[slot.id] = Task { [weak self, driver] in
            defer { self?.work[slot.id] = nil }
            do {
                guard self?.valid(slot) == true else { return }
                if slot.resource.state == .fetchingURL {
                    let result = try await driver.resolve(slot.resource.request)
                    guard self?.accept(result, for: slot) == true else { return }
                    try await driver.buffer(result, intent: slot.intent)
                    guard self?.valid(slot) == true else { return }
                    slot.resource.state = .ready
                    if self?.active === slot { self?.emit(slot, .mediaReady) }
                }
                guard self?.active === slot, self?.valid(slot) == true else { return }
                slot.resource.state = .binding
                let generation = try await driver.prepareForPlayback()
                try await self?.start(slot, generation: generation)
            } catch {
                self?.failed(slot, error)
            }
        }
    }

    private func start(_ slot: Slot, generation: UInt64) async throws {
        let selection = selectionGeneration
        func stillSelected() -> Bool {
            selection == selectionGeneration && active === slot && !slot.released
        }

        guard active === slot, slot.resource.state == .binding, valid(slot) else { return }
        guard driver.switchGeneration == generation else { throw SourceErrorCode.superseded }
        guard stillSelected() else { return }
        func validate() throws {
            guard driver.switchGeneration == generation, matches(slot, outputDevice: driver.outputDevice),
                  stillSelected(), slot.resource.state == .binding, !Task.isCancelled else {
                throw SourceErrorCode.superseded
            }
            guard !slot.expired(at: now()) else { throw OnlinePlaybackError.expiredAddress }
        }
        try await driver.start(requestId: slot.id, generation: generation, validateBeforeStart: validate)
        // 起播或首轮 IO 等待期间可能已到期、换曲或换设备。失败交由 failed 释放原请求。
        try validate()
        slot.resource.state = .playing
        cursor = PlaybackCursor(attemptId: slot.intent.attemptId, revision: 0)
        emit(slot, .started)
    }

    private func accept(_ result: SourceResult, for slot: Slot) -> Bool {
        guard valid(slot) else { return false }
        guard result.request == slot.resource.request else {
            terminate(slot, state: .failed, reason: .sourceResolveFailed, message: "取址响应与请求不匹配")
            return false
        }
        switch result.outcome {
        case .musicUrl:
            slot.receivedAt = now()
            slot.resource.expiresAt = result.expiresAt
            checkExpiry(slot)
            guard !slot.released else { return false }
            slot.resource.state = .buffering
            if active === slot {
                emit(slot, .resolved)
                emit(slot, .buffering)
            }
            return true
        case .failure(let code): failed(slot, code)
        case .cancelled: terminate(slot, state: .cancelled)
        default: terminate(slot, state: .failed, reason: .sourceResolveFailed, message: "取址结果类型错误")
        }
        return false
    }

    private func failed(_ slot: Slot, _ error: any Error) {
        guard valid(slot) else { return }
        switch error {
        case SourceErrorCode.superseded, OnlinePlaybackError.source(.superseded):
            terminate(slot, state: .superseded)
        case is CancellationError:
            terminate(slot, state: slot.resource.state == .binding ? .superseded : .cancelled)
        case OnlinePlaybackError.expiredAddress, OnlinePlaybackError.gone, OnlinePlaybackError.forbidden:
            terminate(slot, state: .expired, reason: .sourceResolveFailed, message: "播放地址已失效")
        case let device as AudioDeviceError:
            terminate(slot, state: .failed, reason: device.failureReason, message: device.localizedDescription)
        case OnlinePlaybackError.invalidSource:
            terminate(slot, state: .failed, reason: .sourceResolveFailed, message: "音源未返回受控样本地址")
        case SourceErrorCode.hostUnavailable:
            terminate(slot, state: .failed, reason: .sourceResolveFailed, message: "音源服务不可用，可选择本地合成音频")
        case OnlinePlaybackError.invalidWAV, is LocalAudioError:
            terminate(slot, state: .failed, reason: .decodeFailed, message: "媒体解码失败")
        default:
            switch slot.resource.state {
            case .binding: terminate(slot, state: .failed, reason: .deviceBindFailed, message: "输出设备起播失败")
            case .buffering: terminate(slot, state: .failed, reason: .networkFailed, message: "媒体缓冲失败")
            default: terminate(slot, state: .failed, reason: .sourceResolveFailed, message: "获取播放地址失败")
            }
        }
    }

    private func terminate(_ slot: Slot, state: HandoffState, reason: PlaybackFailureReason? = nil,
                           message: String = "") {
        slot.resource.state = state
        slot.resource.failure = reason.map { .init(reason: $0, message: message) }
        if active === slot {
            switch state {
            case .superseded: emit(slot, .superseded)
            case .cancelled: emit(slot, .cancelled)
            default: emit(slot, .failed)
            }
        }
        release(slot)
    }

    private func emit(_ slot: Slot, _ phase: PlaybackEvent.Phase) {
        // 仅在内部构造失败事件，失败原因与阶段须始终成对出现。
        do {
            events.append(try PlaybackEvent(intent: slot.intent, phase: phase, monotonicNs: now().monotonicNs,
                                            failure: slot.resource.failure))
        } catch { preconditionFailure("无效的播放事件：\(error)") }
    }

    private func release(_ slot: Slot) {
        guard !slot.released else { return }
        slot.released = true
        work[slot.id]?.cancel()
        driver.cancel(requestId: slot.id)
    }

    func transport(_ token: PlaybackCursor, paused: Bool) {
        guard cursor == token, let active, active.resource.state == .playing else { return }
        emit(active, paused ? .paused : .resumed)
    }

    func playbackFailed(_ token: PlaybackCursor, error: any Error) {
        guard cursor == token, let active, active.resource.state == .playing else { return }
        cursor = nil
        discardPreload()
        if let device = error as? AudioDeviceError {
            terminate(active, state: .failed, reason: device.failureReason, message: device.localizedDescription)
        } else {
            terminate(active, state: .failed, reason: .decodeFailed, message: "播放中断，请检查音频数据")
        }
    }

    public func stop() {
        replaceSelection(with: nil, ending: active?.resource.state == .playing ? .stopped : .cancelled)
    }

    /// 取走尚未消费的事件。连续播放时由调用方定期读取并释放历史发行信息。
    public func drainEvents() -> [PlaybackEvent] {
        defer { events = [] }
        return events
    }

    /// 等待调用前已登记的任务（含已取消的旧代次）退出，不等待后续选曲。
    public func waitForPreparation() async {
        let pending = Array(work.values)
        for task in pending { await task.value }
    }
}
