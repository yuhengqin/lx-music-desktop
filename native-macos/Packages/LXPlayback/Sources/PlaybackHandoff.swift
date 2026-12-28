import Foundation
import LXDomain

/// 每个 requestId 独占一个媒体实例。取址、缓冲和设备确认可挂起，均须响应取消。
/// 缓冲不得起播。绑定只准备已选路由，迟到的异步确认不得重新选择输出设备。
@MainActor
public protocol PlaybackHandoffDriver: AnyObject {
    var outputDevice: String { get }
    var switchGeneration: UInt64 { get }
    func resolve(_ request: SourceRequest) async throws -> SourceResult
    func buffer(_ result: SourceResult, intent: PlaybackIntent) async throws
    func prepareForPlayback() async throws -> UInt64
    /// 复核设备代次、实际路由和媒体后，同步调用 validateBeforeStart，紧接着调用实际播放方法。
    /// 检查抛错须原样传出且不得播放。仅在起播成功时返回，不得回退至其他设备。
    func start(requestId: String, generation: UInt64, validateBeforeStart: () throws -> Void) async throws
    /// 只取消指定请求、停止并释放其媒体，不能影响其他请求或共享设备准备。
    func cancel(requestId: String)
}

public struct PlaybackSourceSession: Equatable, Sendable {
    public let scriptId: String
    public let scriptVersion: String?
    public let scriptRevision: String
    public let generation: UInt64
    public let accountScope: String

    public init(scriptId: String, scriptVersion: String?, scriptRevision: String,
                generation: UInt64, accountScope: String) throws {
        guard !scriptId.isEmpty, !scriptRevision.isEmpty, !accountScope.isEmpty else {
            throw ContractError.invalidField("scriptId/scriptRevision/accountScope")
        }
        self.scriptId = scriptId
        self.scriptVersion = scriptVersion
        self.scriptRevision = scriptRevision
        self.generation = generation
        self.accountScope = accountScope
    }

    func request(for target: ReleaseIdentity) throws -> SourceRequest {
        try SourceRequest(requestId: UUID().uuidString, scriptId: scriptId, scriptVersion: scriptVersion,
                          scriptRevision: scriptRevision, generation: generation, action: .musicUrl,
                          target: target, accountScope: accountScope)
    }
}

public struct PlaybackTime: Sendable {
    public let unixMs: UInt64
    public let monotonicNs: UInt64

    public init(unixMs: UInt64, monotonicNs: UInt64) {
        self.unixMs = unixMs
        self.monotonicNs = monotonicNs
    }

    public static func now() -> Self {
        let elapsed = origin.duration(to: .now).components
        return Self(unixMs: UInt64(Date().timeIntervalSince1970 * 1000),
                    monotonicNs: UInt64(elapsed.seconds) * 1_000_000_000 + UInt64(elapsed.attoseconds / 1_000_000_000))
    }

    private static let origin = ContinuousClock.now
}

public enum HandoffState: Sendable, Equatable {
    case idle, fetchingURL, buffering, ready, failed, expired
    case binding, playing, superseded, cancelled
}

public struct PlaybackResource: Sendable {
    public let intent: PlaybackIntent
    public let request: SourceRequest
    public internal(set) var state: HandoffState = .fetchingURL
    public internal(set) var expiresAt: UInt64?
    public internal(set) var failure: PlaybackEvent.Failure?
    public var sourceGeneration: UInt64 { request.generation }
}

/// 媒体回调携带注册时取得的游标。定位后旧的进度或结束通知不能推进队列。
public struct PlaybackCursor: Equatable, Sendable {
    public let attemptId: String
    let revision: UInt64
}
