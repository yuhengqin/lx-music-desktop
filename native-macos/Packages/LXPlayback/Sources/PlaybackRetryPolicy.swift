import Foundation
import LXAudio
import LXDomain

public struct PlaybackRetryPolicy: Sendable {
    public let maxRetries: Int
    public let baseDelay: Duration
    public let autoSkipOnError: Bool
    public let resolveTimeout: Duration
    public let mediaTimeout: Duration
    let sleep: @Sendable (Duration) async throws -> Void

    public init(maxRetries: Int = 2, baseDelay: Duration = .milliseconds(250), autoSkipOnError: Bool = true,
                resolveTimeout: Duration = .seconds(20), mediaTimeout: Duration = .seconds(10),
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.maxRetries = max(0, maxRetries)
        self.baseDelay = max(.zero, baseDelay)
        self.autoSkipOnError = autoSkipOnError
        self.resolveTimeout = max(.zero, resolveTimeout)
        self.mediaTimeout = max(.zero, mediaTimeout)
        self.sleep = sleep
    }

    func delay(for error: PlaybackEngineError, intent: PlaybackIntent, retryCount: Int) -> Duration? {
        guard intent.target.track.source != .local, error.isTransient, retryCount < maxRetries else { return nil }
        switch error.failure.reason {
        case .networkFailed, .sourceResolveFailed:
            return baseDelay * (retryCount + 1)
        case .cancelled, .deviceUnavailable, .deviceBindFailed, .decodeFailed, .unknown:
            return nil
        }
    }
}

extension PlaybackEngineError {
    static func classify(_ error: any Error) -> Self {
        switch error {
        case let known as Self:
            known
        case is CancellationError, URLError.cancelled, OnlinePlaybackError.request(.cancelled):
            .init(reason: .cancelled, message: "播放请求已取消")
        case let device as AudioDeviceError:
            .init(reason: device.failureReason, message: device.localizedDescription)
        case let local as LocalAudioError:
            DefaultLocalTrackLoader.failure(local)
        case OnlinePlaybackError.expiredAddress:
            .init(reason: .sourceResolveFailed, message: "播放地址已过期", isTransient: true)
        case SourceErrorCode.timeout, SourceErrorCode.network,
             OnlinePlaybackError.source(.timeout), OnlinePlaybackError.source(.network),
             OnlinePlaybackError.request(.timeout), OnlinePlaybackError.request(.network),
             OnlinePlaybackError.interrupted, OnlinePlaybackError.http(429),
             OnlinePlaybackError.server(500), OnlinePlaybackError.server(502...504),
             URLError.timedOut, URLError.networkConnectionLost, URLError.notConnectedToInternet:
            .init(reason: .networkFailed, message: "播放请求超时或网络中断", isTransient: true)
        case OnlinePlaybackError.invalidWAV:
            .init(reason: .decodeFailed, message: "音频数据无效")
        case is SourceErrorCode, OnlinePlaybackError.source, OnlinePlaybackError.invalidSource,
             OnlinePlaybackError.missing, OnlinePlaybackError.gone, OnlinePlaybackError.forbidden:
            .init(reason: .sourceResolveFailed, message: "无法获取可用的播放地址")
        case is OnlinePlaybackError, is URLError:
            .init(reason: .networkFailed, message: "媒体请求失败")
        default:
            .init(reason: .unknown, message: "播放时发生未知错误")
        }
    }
}
