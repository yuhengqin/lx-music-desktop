import Foundation
import LXAudio
import LXDomain

public struct ResolvedMediaSource: Equatable, Sendable {
    public let url: URL
    /// 与 SourceResult 一致，单位为 Unix 毫秒。未提供有效期时为 nil。
    public let expiresAt: UInt64?

    public init(url: URL, expiresAt: UInt64? = nil) {
        self.url = url
        self.expiresAt = expiresAt
    }
}

public struct LocalTrackSnapshot: Equatable, Sendable {
    public let title: String
    public let singer: String
    public let album: String
    public let durationSeconds: Double
    public let interval: String
    public let cover: LocalMetadata.Cover?
    public let lyrics: LocalLyrics?

    public init(title: String, singer: String, album: String, durationSeconds: Double, interval: String,
                cover: LocalMetadata.Cover?, lyrics: LocalLyrics?) {
        self.title = title
        self.singer = singer
        self.album = album
        self.durationSeconds = durationSeconds
        self.interval = interval
        self.cover = cover
        self.lyrics = lyrics
    }
}

public struct PlaybackMachineSnapshot: Equatable, Sendable {
    public internal(set) var phase: PlaybackEvent.Phase = .stopped
    public internal(set) var activeIntent: PlaybackIntent?
    public internal(set) var currentMetadata: LocalTrackSnapshot?
    public var currentLyrics: LocalLyrics? { currentMetadata?.lyrics }
    public var isBuffering: Bool { phase == .buffering }
    public internal(set) var isAutoSkipRecommended = false
    public internal(set) var retryCount = 0
    public internal(set) var lastFailure: PlaybackEvent.Failure?
    public internal(set) var positionSeconds = 0.0
    /// 0 表示尚无可用时长，此时不能接受用户定位。
    public internal(set) var durationSeconds = 0.0
}

/// 取址器和驱动可直接给出领域错误及其瞬时性。事件仍只使用冻结的 Failure。
public struct PlaybackEngineError: LocalizedError, Equatable, Sendable {
    public let failure: PlaybackEvent.Failure
    public let isTransient: Bool
    public var errorDescription: String? { failure.message }

    public init(reason: PlaybackFailureReason, message: String, isTransient: Bool = false) {
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        failure = .init(reason: reason, message: text.isEmpty ? "播放失败" : text)
        self.isTransient = isTransient
    }
}
