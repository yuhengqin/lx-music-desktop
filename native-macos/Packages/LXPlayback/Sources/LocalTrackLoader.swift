import AVFoundation
import LXAudio
import LXDomain

public struct DefaultLocalTrackLoader: LocalTrackMetadataLoading {
    public init() {}

    public func load(filePath: String) async throws -> LocalTrackSnapshot {
        try Task.checkCancellation()
        guard !filePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !filePath.utf8.contains(0), FileManager.default.isReadableFile(atPath: filePath)
        else { throw Self.failure(.missing) }

        do {
            let audio = try LocalAudio(URL(fileURLWithPath: filePath))
            let metadata: LocalMetadata
            do {
                metadata = try await audio.metadata()
            } catch let error as CocoaError {
                try Task.checkCancellation()
                guard FileManager.default.isReadableFile(atPath: filePath) else { throw LocalAudioError.missing }
                let failed = error.url ?? error.filePath.map { URL(fileURLWithPath: $0) }
                guard let failed, ["lrc", "krc"].contains(failed.pathExtension.lowercased()),
                      failed.deletingPathExtension().lastPathComponent == audio.url.deletingPathExtension().lastPathComponent
                else { throw PlaybackEngineError(reason: .decodeFailed, message: "读取本地音频元数据失败") }
                return try Self.audioOnly(audio)
            }
            try Task.checkCancellation()
            return LocalTrackSnapshot(
                title: metadata.name, singer: metadata.singer, album: metadata.albumName,
                durationSeconds: metadata.duration, interval: metadata.interval,
                cover: metadata.cover, lyrics: metadata.lyrics
            )
        } catch let error as LocalAudioError {
            if !FileManager.default.isReadableFile(atPath: filePath) { throw Self.failure(.missing) }
            throw Self.failure(error)
        }
    }

    /// LXAudio 会先打开同名歌词。附件打开失败时单独确认音频时长，保留可播放的本体。
    private static func audioOnly(_ audio: LocalAudio) throws -> LocalTrackSnapshot {
        let duration: Double
        if let timing = try audio.oggFLACTiming() {
            duration = timing.duration
        } else {
            let file: AVAudioFile
            do { file = try AVAudioFile(forReading: audio.url) }
            catch {
                if !FileManager.default.isReadableFile(atPath: audio.url.path) { throw LocalAudioError.missing }
                throw PlaybackEngineError(reason: .decodeFailed, message: "读取本地音频时长失败")
            }
            duration = Double(file.length) / file.processingFormat.sampleRate
        }
        try Task.checkCancellation()
        guard duration.isFinite, duration > 0, duration < Double(Int.max) else { throw LocalAudioError.noFrames }
        let seconds = Int(duration)
        let interval = seconds == 0 ? "--/--" : String(format: "%02ld:%02ld", seconds / 60, seconds % 60)
        let title = audio.url.deletingPathExtension().lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        return LocalTrackSnapshot(title: title, singer: "", album: "", durationSeconds: duration,
                                  interval: interval, cover: nil, lyrics: nil)
    }

    static func failure(_ error: LocalAudioError) -> PlaybackEngineError {
        switch error {
        case .missing, .notLocalFile:
            .init(reason: .sourceResolveFailed, message: "本地音频文件不存在或不可读")
        case .outputUnavailable:
            .init(reason: .deviceUnavailable, message: "音频输出设备不可用")
        case .empty, .truncated, .incomplete:
            .init(reason: .decodeFailed, message: "本地音频文件为空或不完整")
        case .unsupportedExtension, .unsupportedCodec, .invalidContainer, .noAudioTrack:
            .init(reason: .decodeFailed, message: "本地音频格式无效或不受支持")
        default:
            .init(reason: .decodeFailed, message: "本地音频解码或元数据读取失败")
        }
    }
}
