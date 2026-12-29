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
private final class LocalFileStream {
    private static let chunkFrames: AVAudioFrameCount = 4096
    private static let maxInFlight = 3

    let engine = AVAudioEngine()
    let node = AVAudioPlayerNode()
    let format: AVAudioFormat
    private let audio: LocalAudio
    private var file: AVAudioFile?
    private var flacDecoder: OggFLACDecoder?
    private var openError: (any Error)?
    private var totalFrames: Int64 = 0
    private var rate: Double = 48_000
    private var baseFrame: Int64 = 0
    private var pausedFrame: Int64 = 0
    private var nextReadFrame: Int64 = 0
    private var inFlight = 0
    private var reachedEOF = false
    private(set) var isPlaying = false
    private var generation: UInt64 = 0
    private var connected = false
    private(set) var streamError: (any Error)?
    #if DEBUG
    var debugFailAfterChunks: Int?
    private var debugChunksRead = 0
    #endif
    var duration: Double? { totalFrames > 0 && rate > 0 ? Double(totalFrames) / rate : nil }
    private(set) var scheduledPCM = PCMStatistics()

    init(_ audio: LocalAudio) {
        self.audio = audio
        do {
            let opened = try Self.openSource(audio)
            flacDecoder = opened.flacDecoder
            file = opened.file
            format = opened.format
            totalFrames = opened.totalFrames
            rate = opened.rate
        } catch {
            openError = error
            flacDecoder = nil
            file = nil
            totalFrames = 0
            rate = 48_000
            format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        }
        engine.attach(node)
    }

    private static func openSource(_ audio: LocalAudio) throws -> (
        flacDecoder: OggFLACDecoder?, file: AVAudioFile?, format: AVAudioFormat, totalFrames: Int64, rate: Double
    ) {
        if try audio.oggFLACTiming() != nil {
            let decoder = try OggFLACDecoder(audio)
            return (decoder, nil, decoder.format, decoder.totalFrames, decoder.rate)
        }
        let opened = try audio.open()
        return (nil, opened, opened.processingFormat, opened.length, opened.processingFormat.sampleRate)
    }

    private func reopenIfNeeded() throws {
        guard flacDecoder == nil && file == nil else { return }
        let opened = try Self.openSource(audio)
        guard opened.format.sampleRate == format.sampleRate &&
              opened.format.channelCount == format.channelCount else {
            opened.flacDecoder?.close()
            throw LocalAudioError.invalidPCM
        }
        flacDecoder = opened.flacDecoder
        file = opened.file
        totalFrames = opened.totalFrames
        rate = opened.rate
        openError = nil
        streamError = nil
    }

    var currentTime: Double? {
        guard rate > 0 else { return nil }
        let frame: Int64
        if isPlaying, let last = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: last),
           playerTime.sampleTime >= 0 {
            frame = min(totalFrames > 0 ? totalFrames : Int64.max, baseFrame + playerTime.sampleTime)
        } else {
            frame = pausedFrame
        }
        return Double(frame) / rate
    }

    func prepare() throws {
        if let openError { throw openError }
        try reopenIfNeeded()
        guard (flacDecoder != nil || file != nil), rate > 0 else { throw LocalAudioError.failed("音频文件未就绪") }
        guard totalFrames > 0 else { throw LocalAudioError.noFrames }
        if !connected {
            engine.connect(node, to: engine.mainMixerNode, format: format)
            connected = true
        }
    }

    func startEngineIfNeeded(muted: Bool) throws {
        engine.mainMixerNode.outputVolume = muted ? 0 : 1
        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }
        guard engine.isRunning else { throw LocalAudioError.outputUnavailable }
    }

    private func seekSource(to frame: Int64) throws {
        if let flacDecoder {
            try flacDecoder.seek(to: frame)
        } else if let file {
            file.framePosition = frame
        } else {
            throw openError ?? LocalAudioError.failed("音频文件未就绪")
        }
    }

    private func recordEOF() {
        reachedEOF = true
        // OGG FLAC 与从头顺序读取严格校验精确帧数；Vorbis/Opus 定位后（baseFrame > 0）存在已知 granule 舍入误差。
        if (flacDecoder != nil || audio.ext == "wav" || baseFrame == 0) && totalFrames > 0 && nextReadFrame < totalFrames && streamError == nil {
            streamError = LocalAudioError.incomplete(expected: totalFrames, actual: nextReadFrame)
        }
    }

    private func finishIfDrained() {
        guard inFlight == 0 else { return }
        if reachedEOF && streamError == nil {
            isPlaying = false
            pausedFrame = totalFrames > 0 ? totalFrames : nextReadFrame
        } else if streamError != nil {
            isPlaying = false
        }
    }

    private func scheduleNext(token: UInt64) {
        guard token == generation, flacDecoder != nil || file != nil else { return }
        while inFlight < Self.maxInFlight && !reachedEOF && streamError == nil {
            #if DEBUG
            if let limit = debugFailAfterChunks, debugChunksRead >= limit {
                streamError = LocalAudioError.failed("debug injected OGG read failure")
                finishIfDrained()
                return
            }
            #endif
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: Self.chunkFrames) else {
                streamError = LocalAudioError.invalidPCM
                finishIfDrained()
                return
            }
            do {
                if let flacDecoder {
                    if !(try flacDecoder.read(into: buffer)) {
                        recordEOF()
                        finishIfDrained()
                        return
                    }
                } else if let file {
                    try file.read(into: buffer)
                }
            } catch {
                if file != nil && LocalAudio.isEOF(error) {
                    recordEOF()
                } else {
                    streamError = LocalAudioError.decoding("LocalFileStream.read", error)
                }
                finishIfDrained()
                return
            }
            if buffer.frameLength == 0 {
                recordEOF()
                finishIfDrained()
                return
            }
            nextReadFrame += Int64(buffer.frameLength)
            inFlight += 1
            #if DEBUG
            debugChunksRead += 1
            #endif
            if scheduledPCM.frames < 8192 { try? scheduledPCM.append(buffer) }
            node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, token == self.generation else { return }
                    self.inFlight = max(0, self.inFlight - 1)
                    if self.isPlaying && !self.reachedEOF && self.streamError == nil {
                        self.scheduleNext(token: token)
                    } else {
                        self.finishIfDrained()
                    }
                }
            }
        }
    }

    func beginPlayback(muted: Bool) throws {
        if isPlaying && engine.isRunning && node.isPlaying && streamError == nil && inFlight > 0 {
            engine.mainMixerNode.outputVolume = muted ? 0 : 1
            return
        }
        if isPlaying {
            syncPaused()
        }
        try reopenIfNeeded()
        guard flacDecoder != nil || file != nil else { throw openError ?? LocalAudioError.failed("音频文件未就绪") }
        let startFrame = max(0, min(pausedFrame, max(0, totalFrames - 1)))
        // CoreAudioBackend.bind/pause 可能已清空节点缓冲，每次起播均按当前进度重新排程。
        generation &+= 1
        let token = generation
        inFlight = 0
        reachedEOF = false
        streamError = nil
        #if DEBUG
        debugChunksRead = 0
        #endif
        scheduledPCM = PCMStatistics()
        node.stop()
        baseFrame = startFrame
        nextReadFrame = startFrame
        try seekSource(to: startFrame)
        scheduleNext(token: token)
        guard streamError == nil, inFlight > 0 else {
            throw streamError ?? LocalAudioError.noFrames
        }
        try startEngineIfNeeded(muted: muted)
        try AudioNodePlayback.play(node)
        isPlaying = true
    }

    func syncPaused() {
        if isPlaying, let last = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: last),
           playerTime.sampleTime >= 0 {
            pausedFrame = min(totalFrames > 0 ? totalFrames : Int64.max, baseFrame + playerTime.sampleTime)
        }
        isPlaying = false
        generation &+= 1
        inFlight = 0
        reachedEOF = false
    }

    func pause() {
        syncPaused()
        node.stop()
        engine.pause()
    }

    func stop() {
        pause()
        pausedFrame = 0
        baseFrame = 0
        nextReadFrame = 0
        streamError = nil
        #if DEBUG
        debugChunksRead = 0
        debugFailAfterChunks = nil
        #endif
        scheduledPCM = PCMStatistics()
        engine.stop()
        flacDecoder?.close()
        flacDecoder = nil
        file = nil
    }

    func seek(to seconds: Double, muted: Bool) throws -> Double {
        try reopenIfNeeded()
        guard flacDecoder != nil || file != nil else { throw openError ?? LocalAudioError.failed("音频文件未就绪") }
        guard seconds.isFinite, seconds >= 0, totalFrames > 0, rate > 0 else {
            throw LocalAudioError.invalidSeek
        }
        let maxSeconds = Double(totalFrames) / rate
        guard seconds <= maxSeconds else { throw LocalAudioError.invalidSeek }
        let wasPlaying = isPlaying
        let rawFrame = Int64((seconds * rate).rounded())
        let targetFrame = max(0, min(rawFrame, max(0, totalFrames - 1)))
        generation &+= 1
        let token = generation
        inFlight = 0
        reachedEOF = false
        streamError = nil
        #if DEBUG
        debugChunksRead = 0
        #endif
        scheduledPCM = PCMStatistics()
        node.stop()
        baseFrame = targetFrame
        pausedFrame = targetFrame
        nextReadFrame = targetFrame
        try seekSource(to: targetFrame)
        if wasPlaying {
            scheduleNext(token: token)
            guard streamError == nil, inFlight > 0 else {
                isPlaying = false
                throw streamError ?? LocalAudioError.noFrames
            }
            try startEngineIfNeeded(muted: muted)
            try AudioNodePlayback.play(node)
            isPlaying = true
        }
        return Double(targetFrame) / rate
    }
}

@MainActor
public final class LocalPlayer {
    private let audio: LocalAudio
    private let fileStream: LocalFileStream?
    private var playGeneration = 0
    private var seekGeneration = 0
    private var session = 0
    private var validated = false
    private let timeout: Duration
    let item: AVPlayerItem
    let player: AVPlayer
    public let devices: AudioDeviceManager
    public var duration: Double? {
        if let fileStream { return fileStream.duration }
        return item.duration.isNumeric ? item.duration.seconds : nil
    }
    public var currentTime: Double? {
        if let fileStream { return fileStream.currentTime }
        let time = player.currentTime()
        return time.isNumeric ? time.seconds : nil
    }
    package var scheduledFilePCM: PCMStatistics? { fileStream?.scheduledPCM }
    package var isFilePlaying: Bool? { fileStream?.isPlaying }
    #if DEBUG
    var debugFailOggReadAfterChunks: Int? {
        get { fileStream?.debugFailAfterChunks }
        set { fileStream?.debugFailAfterChunks = newValue }
    }
    #endif

    public convenience init(_ audio: LocalAudio, timeout: Duration = .seconds(3), output: AudioOutputPreference = .init()) {
        self.init(audio, timeout: timeout, output: output, backend: nil)
    }

    // 播放会话已校验 WAV 容器及 PCM16 帧布局。普通文件仍按原有容器能力选择解码路径。
    package convenience init(pcmFile audio: LocalAudio, output: AudioOutputPreference) {
        self.init(audio, timeout: .seconds(3), output: output, backend: nil, streamPCM: true)
    }

    init(_ audio: LocalAudio, timeout: Duration, output: AudioOutputPreference,
         backend: (any AudioDeviceBackend)?, forceAVPlayer: Bool = false, streamPCM: Bool = false) {
        self.audio = audio
        self.timeout = timeout
        item = AVPlayerItem(url: audio.url)
        player = AVPlayer()
        if !forceAVPlayer, backend == nil, streamPCM || audio.ext == "ogg" || audio.ext == "oga" {
            let stream = LocalFileStream(audio)
            fileStream = stream
            devices = AudioDeviceManager(
                backend: CoreAudioBackend(.engine(stream.engine, stream.node, stream.format),
                                          onPause: { [weak stream] in stream?.syncPaused() }),
                preference: output
            )
        } else {
            fileStream = nil
            devices = AudioDeviceManager(backend: backend ?? CoreAudioBackend(.player(player)), preference: output)
        }
    }

    public func prepare() async throws {
        let current = session
        if let fileStream {
            try Task.checkCancellation()
            guard current == session else { throw CancellationError() }
            try fileStream.prepare()
            validated = true
            return
        }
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

    // 候选只绑定设备、预热空引擎，不排程样本。接管时仍需复核路由和业务意图。
    package func prepareStandby() async throws {
        let token = session, play = playGeneration, seek = seekGeneration
        let route = try await devices.prepareForPlayback()
        func validate() throws {
            try Task.checkCancellation()
            guard token == session, play == playGeneration, seek == seekGeneration,
                  devices.switchGeneration == route else { throw CancellationError() }
        }
        try validate()
        try await prepare()
        try validate()
        if let fileStream {
            try devices.start(generation: route, beforePlay: validate) {
                try fileStream.startEngineIfNeeded(muted: self.player.isMuted)
            }
        }
    }

    public func checkFailure() throws {
        if let fileStream {
            if let error = fileStream.streamError { throw error }
            return
        }
        if let error = item.error ?? player.error { throw LocalAudioError.decoding("AVPlayer", error) }
        if item.status == .failed || player.status == .failed { throw LocalAudioError.failed("AVPlayer 失败") }
    }

    public func play(beforeStart: () throws -> Void = {}) async throws {
        try Task.checkCancellation()
        playGeneration &+= 1
        let request = playGeneration
        let currentSession = session
        // B01 的静音解码探针无需启动设备。指定设备及待重选记录始终经过路由校验。
        let mutedProbe = player.isMuted && devices.state == .idle && devices.preference == AudioOutputPreference()
        let route = mutedProbe ? nil : try await devices.prepareForPlayback()
        guard request == playGeneration, currentSession == session else { throw CancellationError() }
        if !player.isMuted { try LocalPCMPlayer.requireComponents(offline: false) }
        try await prepare()
        try Task.checkCancellation()
        guard request == playGeneration, currentSession == session else { throw CancellationError() }
        func guardedBeforeStart() throws {
            try beforeStart()
            guard request == playGeneration, currentSession == session else { throw CancellationError() }
        }
        let startAction: () throws -> Void = { [self] in
            if let fileStream {
                try fileStream.beginPlayback(muted: player.isMuted)
            } else {
                player.play()
            }
        }
        if let route {
            try devices.start(generation: route, beforePlay: guardedBeforeStart, play: startAction)
        } else {
            guard player.isMuted, devices.state == .idle else { throw CancellationError() }
            try guardedBeforeStart()
            try startAction()
        }
    }

    public func pause() {
        playGeneration &+= 1
        if let fileStream { fileStream.pause() }
        else { player.pause() }
    }

    public func stop() {
        pause()
        session &+= 1
        seekGeneration &+= 1
        if let fileStream {
            fileStream.stop()
        } else {
            item.cancelPendingSeeks()
            player.replaceCurrentItem(with: nil)
        }
    }

    @MainActor private final class SeekResult { var finished: Bool? }

    @discardableResult
    public func seek(to seconds: Double) async throws -> Double {
        try Task.checkCancellation()
        guard seconds.isFinite, seconds >= 0 else { throw LocalAudioError.invalidSeek }
        seekGeneration &+= 1
        let request = seekGeneration
        if let fileStream {
            try await prepare()
            try Task.checkCancellation()
            guard request == seekGeneration else { throw CancellationError() }
            return try fileStream.seek(to: seconds, muted: player.isMuted)
        }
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
