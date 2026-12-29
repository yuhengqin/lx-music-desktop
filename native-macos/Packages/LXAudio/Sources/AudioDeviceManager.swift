import CoreAudio
import Foundation
import LXDomain

public struct AudioOutputDevice: Equatable, Sendable {
    public enum Transport: Sendable { case builtIn, bluetooth, usb, virtual, other }

    public let id: AudioDeviceID
    public let uid: String
    public let name: String
    public let outputChannels: UInt32
    public let sampleRate: Double
    public let transport: Transport
    public let isSystemDefault: Bool

    func hasSameRoute(as other: Self) -> Bool {
        id == other.id && uid == other.uid && outputChannels == other.outputChannels &&
            sampleRate == other.sampleRate && transport == other.transport
    }
}

public enum AudioDeviceSelection: Codable, Equatable, Sendable {
    case systemDefault
    case device(uid: String)
}

/// 只持久化选择和迁移记录。数字设备编号仅在本次枚举中有效。
public struct AudioOutputPreference: Codable, Equatable, Sendable {
    public let legacyMediaDeviceId: String?
    public fileprivate(set) var selection: AudioDeviceSelection?
    public fileprivate(set) var isMaxOutputChannelCount: Bool

    public init(mediaDeviceId: String? = nil, isMaxOutputChannelCount: Bool = false) {
        legacyMediaDeviceId = mediaDeviceId
        selection = mediaDeviceId == nil || mediaDeviceId == "" || mediaDeviceId == "default" ? .systemDefault : nil
        self.isMaxOutputChannelCount = isMaxOutputChannelCount
    }

    public init(selection: AudioDeviceSelection, isMaxOutputChannelCount: Bool = false) {
        legacyMediaDeviceId = nil
        self.selection = selection
        self.isMaxOutputChannelCount = isMaxOutputChannelCount
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(mediaDeviceId: try fields.decodeIfPresent(String.self, forKey: .legacyMediaDeviceId),
                  isMaxOutputChannelCount: try fields.decode(Bool.self, forKey: .isMaxOutputChannelCount))
        if let saved = try fields.decodeIfPresent(AudioDeviceSelection.self, forKey: .selection) {
            guard saved != .device(uid: "") else {
                throw DecodingError.dataCorruptedError(forKey: .selection, in: fields, debugDescription: "输出设备 UID 为空")
            }
            selection = saved
        } else if legacyMediaDeviceId == nil {
            // 原生偏好一定有选择或旧记录。损坏的记录不能被解释为用户同意外放。
            throw DecodingError.dataCorruptedError(forKey: .selection, in: fields, debugDescription: "缺少输出设备选择及迁移记录")
        }
    }
}

public enum AudioDeviceError: LocalizedError, Equatable, Sendable {
    case requiresReselection, disconnected, noDefault, invalidFormat, routeChanged, sleeping, notReady
    case noIOCycle, exceptionGuardUnavailable, requiresMixer
    case system(stage: String, code: Int)

    public var failureReason: PlaybackFailureReason {
        switch self {
        case .requiresReselection, .disconnected, .noDefault, .sleeping, .noIOCycle: .deviceUnavailable
        default: .deviceBindFailed
        }
    }

    public var errorDescription: String? {
        switch self {
        case .requiresReselection: "需要重新选择目标输出设备"
        case .disconnected: "所选输出设备已断开，等待重新连接"
        case .noDefault: "系统默认输出设备不可用"
        case .invalidFormat: "输出设备的声道或采样率不可用"
        case .routeChanged: "实际输出与选择不符，已暂停播放"
        case .sleeping: "系统正在睡眠，已暂停播放"
        case .notReady: "输出设备尚未就绪"
        case .noIOCycle: "输出设备采样时钟未推进，已阻止起播"
        case .exceptionGuardUnavailable: "当前系统缺少音频节点异常保护，已阻止设备起播"
        case .requiresMixer: "最大输出声道数需要使用音频引擎混音器"
        case let .system(stage, code): "\(stage)失败，错误码 \(code)"
        }
    }
}

public struct AudioOutputBinding: Sendable, Equatable {
    public let device: AudioOutputDevice
    public let channels: UInt32
    public let followsSystemDefault: Bool
    public let isMaxOutputChannelCount: Bool

    func hasSameRoute(as other: Self) -> Bool {
        device.hasSameRoute(as: other.device) && channels == other.channels &&
            followsSystemDefault == other.followsSystemDefault && isMaxOutputChannelCount == other.isMaxOutputChannelCount
    }
}

public enum AudioDeviceState: Sendable, Equatable {
    case idle, binding, sleeping
    case requiresReselection(legacyId: String)
    case disconnectedPendingReconnect(uid: String)
    case ready(AudioOutputBinding)
    case failed(AudioDeviceError)
}

public enum AudioDeviceEvent: Sendable {
    case devicesChanged, defaultChanged, configurationChanged, willSleep, didWake
}

/// 写入输出端必须在同一执行域同步完成。异步回执只读，旧操作不能在挂起后改写硬件。
@MainActor
protocol AudioDeviceBackend: AnyObject {
    func devices() throws -> [AudioOutputDevice]
    func observe(_ receive: @escaping @MainActor @Sendable (AudioDeviceEvent) async -> Void) throws
    func pause()
    func bind(_ binding: AudioOutputBinding) throws
    func confirm(_ binding: AudioOutputBinding) async throws
    func verify(_ binding: AudioOutputBinding) throws
}

@MainActor
public final class AudioDeviceManager {
    public private(set) var preference: AudioOutputPreference
    public private(set) var state: AudioDeviceState = .idle
    public private(set) var switchGeneration: UInt64 = 0
    private let backend: any AudioDeviceBackend
    private var sleeping = false
    private var observing = false
    // 手动选择独占提交权。硬件重建只读取已确认偏好，不继承这个请求。
    private final class SelectionRequest {}
    private var selectionRequest: SelectionRequest?
    private var activeBinding: AudioOutputBinding?
    private var preparation: Task<UInt64, any Error>?

    init(backend: any AudioDeviceBackend, preference: AudioOutputPreference) {
        self.backend = backend
        self.preference = preference
        if preference.selection == nil, let id = preference.legacyMediaDeviceId {
            state = .requiresReselection(legacyId: id)
            backend.pause()
        }
    }

    public func devices() throws -> [AudioOutputDevice] { try backend.devices() }

    public func select(_ selection: AudioDeviceSelection) async throws {
        guard selection != .device(uid: "") else { throw AudioDeviceError.requiresReselection }
        try Task.checkCancellation()
        if selection == preference.selection {
            try await rebind()
            return
        }
        let token = try beginBinding()
        let request = SelectionRequest()
        selectionRequest = request
        defer { if selectionRequest === request { selectionRequest = nil } }
        try await bind(selection, generation: token, request: request)
    }

    public func setMaxOutputChannelCount(_ enabled: Bool) async throws {
        preference.isMaxOutputChannelCount = enabled
        if preference.selection == nil, selectionRequest != nil {
            invalidateBinding()
            throw fail(AudioDeviceError.requiresReselection)
        }
        try await rebind()
    }

    public func handle(_ event: AudioDeviceEvent) async {
        switch event {
        case .willSleep:
            sleeping = true
            invalidateBinding()
            backend.pause()
            if let id = preference.legacyMediaDeviceId, preference.selection == nil {
                state = .requiresReselection(legacyId: id)
            } else { state = .sleeping }
            return
        case .didWake: sleeping = false
        case .defaultChanged, .devicesChanged, .configurationChanged: break
        }
        // 手动切换期间已暂停，原请求会在提交前复核设备。通知不能替它确认或提交。
        guard !sleeping, selectionRequest == nil, let target = preference.selection else { return }
        do {
            if event == .devicesChanged || (event == .defaultChanged && target != .systemDefault) {
                if case let .ready(previous) = state, (try? backend.verify(previous)) != nil,
                   let current = try? resolve(target), current.hasSameRoute(as: previous) {
                    state = .ready(current)
                    return
                }
                if state == .binding, let activeBinding, preparation != nil,
                   (try? backend.verify(activeBinding)) != nil,
                   let current = try? resolve(target), current.hasSameRoute(as: activeBinding) {
                    // 无实质路由变化时保留共享准备任务，避免无关通知取消并发播放或阻塞通知处理。
                    return
                }
            }
            try await rebind()
        } catch {
            // 通知没有调用方。失败已进入可查询状态，过期回执不改变新状态。
        }
    }

    private func resolve(_ selection: AudioDeviceSelection) throws -> AudioOutputBinding {
        let devices = try backend.devices()
        let device: AudioOutputDevice
        switch selection {
        case .systemDefault:
            guard let output = devices.first(where: \.isSystemDefault) else { throw AudioDeviceError.noDefault }
            device = output
        case let .device(uid):
            guard let output = devices.first(where: { $0.uid == uid }) else { throw AudioDeviceError.disconnected }
            device = output
        }
        guard device.id != kAudioObjectUnknown, !device.uid.isEmpty, device.outputChannels > 0,
              device.sampleRate.isFinite, device.sampleRate > 0 else { throw AudioDeviceError.invalidFormat }
        let maximum = preference.isMaxOutputChannelCount
        return AudioOutputBinding(device: device, channels: maximum ? device.outputChannels : min(2, device.outputChannels),
                                  followsSystemDefault: selection == .systemDefault, isMaxOutputChannelCount: maximum)
    }

    /// 恢复只重建图和绑定，不替用户恢复播放。
    public func rebind() async throws {
        _ = try await rebuild().value
        try Task.checkCancellation()
    }

    private func invalidateBinding() {
        switchGeneration &+= 1
        selectionRequest = nil
        activeBinding = nil
        preparation?.cancel()
        preparation = nil
    }

    private func beginBinding() throws -> UInt64 {
        guard !sleeping else { throw AudioDeviceError.sleeping }
        invalidateBinding()
        backend.pause()
        state = .binding
        return switchGeneration
    }

    // 仅已确认路由的重建可共享。单个播放请求取消时，其他等待者仍可使用同一回执。
    private func rebuild() throws -> Task<UInt64, any Error> {
        guard let selection = preference.selection else { throw AudioDeviceError.requiresReselection }
        let token = try beginBinding()
        let task = Task {
            defer { if token == switchGeneration { preparation = nil } }
            try await bind(selection, generation: token)
            return token
        }
        preparation = task
        return task
    }

    private func bind(_ selection: AudioDeviceSelection, generation token: UInt64,
                      request: SelectionRequest? = nil) async throws {
        do {
            try Task.checkCancellation()
            if !observing {
                try backend.observe { [weak self] event in await self?.handle(event) }
                observing = true
            }
            let binding = try resolve(selection)
            try backend.bind(binding)
            if request == nil { activeBinding = binding }
            try await backend.confirm(binding)
            guard token == switchGeneration else { throw CancellationError() }
            try Task.checkCancellation()
            try backend.verify(binding)
            if let request {
                try Task.checkCancellation()
                guard selectionRequest === request else { throw CancellationError() }
                preference.selection = selection
            }
            activeBinding = nil
            state = .ready(binding)
        } catch {
            guard token == switchGeneration else { throw CancellationError() }
            throw fail(error)
        }
    }

    private func fail(_ error: any Error) -> any Error {
        activeBinding = nil
        backend.pause()
        if preference.selection == nil, let id = preference.legacyMediaDeviceId {
            state = .requiresReselection(legacyId: id)
            return error
        }
        if error is CancellationError {
            state = .idle
            return error
        }
        let ns = error as NSError
        let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError
        let failure: AudioDeviceError
        if let known = error as? AudioDeviceError {
            failure = known
        } else if ns.code == -10863 || underlying?.code == -10863 {
            failure = .system(stage: "音频起播（请检查设备 IO 周期）", code: -10863)
        } else {
            failure = .system(stage: "音频输出", code: ns.code)
        }
        if case let .device(uid) = preference.selection, failure == .disconnected,
           selectionRequest == nil {
            state = .disconnectedPendingReconnect(uid: uid)
        } else {
            state = .failed(failure)
        }
        return failure
    }

    /// 异步准备媒体前取得代次，最后一次校验和实际起播之间不能再挂起。
    public func prepareForPlayback() async throws -> UInt64 {
        try Task.checkCancellation()
        let task: Task<UInt64, any Error>
        switch state {
        case .binding:
            guard let preparation else { throw AudioDeviceError.notReady }
            task = preparation
        case .failed(let failure): throw failure
        case .ready: return switchGeneration
        default: task = try rebuild()
        }
        let token = try await task.value
        try Task.checkCancellation()
        guard token == switchGeneration else { throw CancellationError() }
        return token
    }

    /// isRunning 可能早于首个 IO 周期。观察两次有效采样，禁止凭引擎状态推断设备就绪。
    public func waitForIO(generation: UInt64, timeout: Duration = .milliseconds(750),
                          sample: () throws -> Int64?) async throws {
        let deadline = ContinuousClock.now + timeout
        var first: Int64?
        while true {
            try Task.checkCancellation()
            guard generation == switchGeneration else { throw CancellationError() }
            guard ContinuousClock.now < deadline else { throw AudioDeviceError.noIOCycle }
            if let current = try sample() {
                if let first, current > first { return }
                first = current
            }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    public func start(generation: UInt64, beforePlay: () throws -> Void, play: () throws -> Void) throws {
        guard generation == switchGeneration else { throw CancellationError() }
        guard case let .ready(binding) = state else { throw AudioDeviceError.notReady }
        do {
            try Task.checkCancellation()
            try backend.verify(binding)
        } catch { throw fail(error) }
        // 业务校验与实际起播之间零 await，业务错误原样抛出，不经 fail() 转换。
        try beforePlay()
        guard generation == switchGeneration else { throw CancellationError() }
        guard case .ready = state else { throw AudioDeviceError.notReady }
        do {
            try play()
        } catch { throw fail(error) }
    }

    public func start(generation: UInt64, _ play: () throws -> Void) throws {
        try start(generation: generation, beforePlay: {}, play: play)
    }

    public func playbackFailed(_ error: any Error, generation: UInt64) -> any Error {
        guard generation == switchGeneration else { return CancellationError() }
        return fail(error)
    }
}
