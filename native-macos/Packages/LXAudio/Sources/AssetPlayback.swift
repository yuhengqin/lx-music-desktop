import AVFoundation

public struct AssetDecode: Sendable {
    public internal(set) var firstTime: Double?
    public internal(set) var pcm = PCMStatistics()
}

extension LocalAudio {
    func audioTrack(in asset: AVAsset) async throws -> AVAssetTrack {
        do {
            guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
                throw LocalAudioError.noAudioTrack
            }
            if let source = try await track.load(.formatDescriptions).first?.audioStreamBasicDescription {
                try validateCodec(source.mFormatID)
            }
            return track
        } catch is CancellationError { throw CancellationError() }
        catch { throw LocalAudioError.decoding("音轨", error) }
    }

    public func readAsset(from seconds: Double = 0) async throws -> AssetDecode {
        var result = AssetDecode()
        try await readAsset(AVURLAsset(url: url), from: seconds, into: &result)
        return result
    }

    func readAsset(_ asset: AVURLAsset, from seconds: Double, into result: inout AssetDecode) async throws {
        guard seconds.isFinite, seconds >= 0 else { throw LocalAudioError.invalidSeek }
        var stage = "音轨"
        do {
            let track = try await audioTrack(in: asset)
            stage = "创建读取器"
            let reader = try AVAssetReader(asset: asset)
            // 原始小端 PCM16 可直接读取，避免依赖额外的系统转换组件。
            let source = try await track.load(.formatDescriptions).first?.audioStreamBasicDescription
            let pcm16 = source?.mFormatID == kAudioFormatLinearPCM && source?.mBitsPerChannel == 16 &&
                source?.mFormatFlags == kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: pcm16 ? nil : [
                AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: false,
                AVLinearPCMIsBigEndianKey: false,
            ])
            guard reader.canAdd(output) else { throw LocalAudioError.failed("无法添加 PCM 输出") }
            reader.add(output)
            if seconds > 0 {
                reader.timeRange = CMTimeRange(start: CMTime(seconds: seconds, preferredTimescale: 600_000),
                                               duration: .positiveInfinity)
            }
            stage = "启动读取"
            guard reader.startReading() else { throw reader.error ?? LocalAudioError.failed(stage) }
            stage = "读取 PCM"
            while let sample = output.copyNextSampleBuffer() {
                try Task.checkCancellation()
                let count = CMSampleBufferGetNumSamples(sample)
                if count == 0 { continue }
                guard let description = CMSampleBufferGetFormatDescription(sample),
                      let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
                      format.mFormatID == kAudioFormatLinearPCM, format.mBitsPerChannel == (pcm16 ? 16 : 32),
                      pcm16 ? format.mFormatFlags == kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked
                          : format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
                      format.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0
                else { throw LocalAudioError.invalidPCM }
                var block: CMBlockBuffer?
                var list = AudioBufferList()
                let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
                    sample, bufferListSizeNeededOut: nil, bufferListOut: &list,
                    bufferListSize: MemoryLayout<AudioBufferList>.size, blockBufferAllocator: nil,
                    blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: &block)
                guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
                try withExtendedLifetime(block) {
                    try result.pcm.append(&list, count: count, rate: format.mSampleRate, pcm16: pcm16)
                }
                let pts = CMSampleBufferGetPresentationTimeStamp(sample).seconds
                if result.firstTime == nil, pts.isFinite { result.firstTime = pts }
            }
            guard reader.status == .completed else {
                throw reader.error ?? LocalAudioError.failed("读取中断，状态 \(reader.status.rawValue)")
            }
            guard result.pcm.frames > 0 else { throw LocalAudioError.noFrames }
        } catch is CancellationError { throw CancellationError() }
        catch { throw LocalAudioError.decoding(stage, error) }
    }
}

@MainActor
public final class LocalPlayer {
    private let audio: LocalAudio
    private var playGeneration = 0
    private var seekGeneration = 0
    private var session = 0
    private var validated = false
    private let timeout: Duration
    let item: AVPlayerItem
    let player: AVPlayer
    public let devices: AudioDeviceManager
    public var duration: Double? { item.duration.isNumeric ? item.duration.seconds : nil }
    public var currentTime: Double? {
        let time = player.currentTime()
        return time.isNumeric ? time.seconds : nil
    }

    public convenience init(_ audio: LocalAudio, timeout: Duration = .seconds(3), output: AudioOutputPreference = .init()) {
        self.init(audio, timeout: timeout, output: output, backend: nil)
    }

    init(_ audio: LocalAudio, timeout: Duration, output: AudioOutputPreference, backend: (any AudioDeviceBackend)?) {
        self.audio = audio
        self.timeout = timeout
        item = AVPlayerItem(url: audio.url)
        player = AVPlayer()
        devices = AudioDeviceManager(backend: backend ?? CoreAudioBackend(.player(player)), preference: output)
    }

    public func prepare() async throws {
        let current = session
        if !validated {
            _ = try await audio.audioTrack(in: item.asset)
            try Task.checkCancellation()
            guard current == session else { throw CancellationError() }
            validated = true
        }
        if player.currentItem == nil { player.replaceCurrentItem(with: item) }
        let deadline = ContinuousClock.now + timeout
        while item.status != .readyToPlay {
            guard current == session else { throw CancellationError() }
            try checkFailure()
            guard ContinuousClock.now < deadline else { throw LocalAudioError.failed("AVPlayer 就绪超时") }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    func checkFailure() throws {
        if let error = item.error ?? player.error { throw LocalAudioError.decoding("AVPlayer", error) }
        if item.status == .failed || player.status == .failed { throw LocalAudioError.failed("AVPlayer 失败") }
    }

    public func play() async throws {
        try Task.checkCancellation()
        playGeneration &+= 1
        let request = playGeneration
        // B01 的静音解码探针无需启动设备。指定设备及待重选记录始终经过路由校验。
        let mutedProbe = player.isMuted && devices.state == .idle && devices.preference == AudioOutputPreference()
        let route = mutedProbe ? nil : try await devices.prepareForPlayback()
        guard request == playGeneration else { throw CancellationError() }
        if !player.isMuted { try LocalPCMPlayer.requireComponents(offline: false) }
        try await prepare()
        try Task.checkCancellation()
        guard request == playGeneration else { throw CancellationError() }
        if let route {
            try devices.start(generation: route) { player.play() }
        } else {
            guard player.isMuted, devices.state == .idle else { throw CancellationError() }
            player.play()
        }
    }

    public func pause() {
        playGeneration &+= 1
        player.pause()
    }

    public func stop() {
        pause()
        session &+= 1
        seekGeneration &+= 1
        item.cancelPendingSeeks()
        player.replaceCurrentItem(with: nil)
    }

    @MainActor private final class SeekResult { var finished: Bool? }

    @discardableResult
    public func seek(to seconds: Double) async throws -> Double {
        try Task.checkCancellation()
        guard seconds.isFinite, seconds >= 0 else { throw LocalAudioError.invalidSeek }
        seekGeneration &+= 1
        let request = seekGeneration
        item.cancelPendingSeeks()
        try await prepare()
        try Task.checkCancellation()
        guard request == seekGeneration else { throw CancellationError() }
        let result = SeekResult()
        let target = CMTime(seconds: seconds, preferredTimescale: 600_000)
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { finished in
            Task { @MainActor in result.finished = finished }
        }
        defer {
            if request == seekGeneration && result.finished == nil { item.cancelPendingSeeks() }
        }
        let deadline = ContinuousClock.now + min(timeout, .seconds(2))
        while true {
            try Task.checkCancellation()
            guard request == seekGeneration else { throw CancellationError() }
            try checkFailure()
            if result.finished != nil { break }
            guard ContinuousClock.now < deadline else { throw LocalAudioError.failed("AVPlayer Seek 超时") }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard result.finished == true, let currentTime else { throw LocalAudioError.invalidSeek }
        return currentTime
    }
}
