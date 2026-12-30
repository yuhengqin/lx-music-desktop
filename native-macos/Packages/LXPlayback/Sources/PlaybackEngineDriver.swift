import Foundation
import LXDomain

public protocol PlaybackClock: Sendable {
    @Sendable func monotonicNs() -> UInt64
    @Sendable func unixMs() -> UInt64
}

extension PlaybackClock {
    public func unixMs() -> UInt64 { PlaybackTime.now().unixMs }
}

public struct SystemPlaybackClock: PlaybackClock {
    public init() {}
    public func monotonicNs() -> UInt64 { PlaybackTime.now().monotonicNs }
}

public protocol PlaybackURLResolving: Sendable {
    /// 仅处理在线发行。刷新时绕过旧地址，任务取消时撤销本次请求。
    func resolve(intent: PlaybackIntent, refresh: Bool) async throws -> ResolvedMediaSource
}

public protocol LocalTrackMetadataLoading: Sendable {
    func load(filePath: String) async throws -> LocalTrackSnapshot
}

/// 每个异步操作只修改传入意图的媒体。挂起后、提交媒体或实际出声前须复核取消、实例和输出路由。
@MainActor
public protocol PlaybackMediaDriver: AnyObject {
    var outputDevice: String { get }
    /// 只准备和缓冲，绝不起播。已知时返回媒体时长（秒）。
    func prepare(intent: PlaybackIntent, source: ResolvedMediaSource) async throws -> Double?
    /// 通知在注册时捕获游标。绑定完成后同步调用 validateBeforeStart，紧接着起播。
    /// 校验失败必须原样抛出且不得出声，只有实际启动成功后才返回。
    func start(intent: PlaybackIntent, cursor: PlaybackCursor, validateBeforeStart: () throws -> Void) async throws
    func pause(intent: PlaybackIntent)
    /// 同步撤销该实例的输出及通知，允许尚未加载时调用。刷新后不得转发旧实例的通知。
    func stop(intent: PlaybackIntent)
    /// 定位时仅在实际定位生效且正常返回时换用新游标注册后续通知；定位失败或提前取消抛错时必须保留原游标。返回实际到达的位置（秒）。
    func seek(intent: PlaybackIntent, to seconds: Double, cursor: PlaybackCursor) async throws -> Double
}
