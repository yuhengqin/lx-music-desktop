import AVFoundation
import Foundation

/// 直接消费 OnlineStreamPlayer 网络 PCM16 流并经 AVAudioEngine 输出到真实音频设备。
/// 预载准备阶段只连接音频图，绝不调用 render()，避免提前产生起播事件或重复加载本地 WAV。
@MainActor
public final class OnlineAudioDevicePlayer {
    private static let chunkFrames = 4096
    private static let maxInFlight = 3

    public let stream: OnlineStreamPlayer
    public let sampleRate: Int
    public let channels: Int
    public let totalFrames: Int
    public let devices: AudioDeviceManager

    private let engine: AVAudioEngine
    private let node = AVAudioPlayerNode()
    private let format: AVAudioFormat
    private var connected = false
    private var generation: UInt64 = 0
    private var playGeneration: UInt64 = 0
    private var session: UInt64 = 0
    private var baseFrame = 0
    private var pausedFrame = 0
    private var cursorFrame = 0
    private var inFlight = 0
    private var sourceEOF = false
    private var refillTask: Task<Void, Never>?

    public private(set) var consumedFrames = 0
    public private(set) var peakInt16 = 0
    public private(set) var reachedEOF = false
    public private(set) var isPlaying = false
    public private(set) var streamError: (any Error)?
    package var scheduledPCM = PCMStatistics()

    public var duration: Double { Double(totalFrames) / Double(sampleRate) }

    public var currentTime: Double? {
        guard sampleRate > 0 else { return nil }
        let frame: Int
        if isPlaying, let last = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: last),
           playerTime.sampleTime >= 0 {
            frame = min(totalFrames, baseFrame + Int(playerTime.sampleTime))
        } else {
            frame = pausedFrame
        }
        return Double(frame) / Double(sampleRate)
    }

    public convenience init(stream: OnlineStreamPlayer, sampleRate: Int, channels: Int, totalFrames: Int,
                            output: AudioOutputPreference = .init()) throws {
        try self.init(stream: stream, sampleRate: sampleRate, channels: channels, totalFrames: totalFrames,
                      output: output, backend: nil)
    }

    init(stream: OnlineStreamPlayer, sampleRate: Int, channels: Int, totalFrames: Int,
         output: AudioOutputPreference, backend: (any AudioDeviceBackend)?, engine: AVAudioEngine = AVAudioEngine()) throws {
        guard (8000...192_000).contains(sampleRate), (1...2).contains(channels), totalFrames > 0,
              let format = AVAudioFormat(standardFormatWithSampleRate: Double(sampleRate),
                                         channels: AVAudioChannelCount(channels)) else {
            throw OnlinePlaybackError.invalidWAV
        }
        self.engine = engine
        self.stream = stream
        self.sampleRate = sampleRate
        self.channels = channels
        self.totalFrames = totalFrames
        self.format = format
        engine.attach(node)
        let box = WeakBox()
        devices = AudioDeviceManager(
            backend: backend ?? CoreAudioBackend(.engine(engine, node, format),
                                                 onPause: { box.owner?.syncPaused() }),
            preference: output
        )
        box.owner = self
    }

    @MainActor
    private final class WeakBox {
        weak var owner: OnlineAudioDevicePlayer?
    }

    public func prepare() throws {
        if !connected {
            engine.connect(node, to: engine.mainMixerNode, format: format)
            connected = true
        }
    }

    public func checkFailure() throws {
        if let streamError { throw streamError }
    }

    private func startEngineIfNeeded() throws {
        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }
        guard engine.isRunning else { throw LocalAudioError.outputUnavailable }
    }

    private func makePCMBuffer(_ data: Data) throws -> AVAudioPCMBuffer {
        let stride = channels * 2
        guard !data.isEmpty, data.count.isMultiple(of: stride) else { throw OnlinePlaybackError.invalidWAV }
        let frameCount = data.count / stride
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)),
              let planes = buffer.floatChannelData else {
            throw LocalAudioError.invalidPCM
        }
        buffer.frameLength = AVAudioFrameCount(frameCount)
        data.withUnsafeBytes { raw in
            for frame in 0..<frameCount {
                for ch in 0..<channels {
                    let byteOffset = (frame * channels + ch) * 2
                    let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: byteOffset, as: Int16.self))
                    let absSample = abs(Int(sample))
                    if absSample > peakInt16 { peakInt16 = absSample }
                    planes[ch][frame] = Float(sample) / 32768.0
                }
            }
        }
        return buffer
    }

    private func finishIfDrained() {
        guard inFlight == 0 else { return }
        if sourceEOF && streamError == nil {
            isPlaying = false
            reachedEOF = true
            pausedFrame = totalFrames
        } else if streamError != nil {
            isPlaying = false
        }
    }

    private func pullChunk(waitTimeout: Duration = .seconds(5),
                           isValid: () -> Bool) async throws -> AVAudioPCMBuffer? {
        let deadline = ContinuousClock.now + waitTimeout
        while true {
            try Task.checkCancellation()
            guard isValid() else { throw CancellationError() }
            if await stream.paused {
                await stream.resume()
            }
            guard isValid() else { throw CancellationError() }
            let block: Data
            do {
                block = try await stream.render(maxFrames: Self.chunkFrames)
            } catch {
                throw error
            }
            // 在更新累计消费帧数与 PCM 统计前复核代次，避免旧回填污染新定位或停止后的状态。
            guard isValid() else { throw CancellationError() }
            if !block.isEmpty {
                let count = block.count / (channels * 2)
                consumedFrames += count
                cursorFrame += count
                let buffer = try makePCMBuffer(block)
                if scheduledPCM.frames < 8192 { try? scheduledPCM.append(buffer) }
                return buffer
            }
            if let failure = await stream.failure {
                throw failure
            }
            guard isValid() else { throw CancellationError() }
            let state = await stream.state
            guard isValid() else { throw CancellationError() }
            if state == .ended {
                if baseFrame == 0 && cursorFrame != totalFrames {
                    throw OnlinePlaybackError.interrupted
                }
                return nil
            }
            if state == .cancelled || state == .failed || state == .idle {
                throw OnlinePlaybackError.interrupted
            }
            guard ContinuousClock.now < deadline else {
                throw OnlinePlaybackError.interrupted
            }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    private func schedule(_ buffer: AVAudioPCMBuffer, token: UInt64) {
        inFlight += 1
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, token == self.generation else { return }
                self.inFlight = max(0, self.inFlight - 1)
                if self.isPlaying && !self.sourceEOF && self.streamError == nil {
                    self.startRefillIfNeeded(token: token)
                } else {
                    self.finishIfDrained()
                }
            }
        }
    }

    private func startRefillIfNeeded(token: UInt64) {
        guard refillTask == nil, isPlaying, !sourceEOF, streamError == nil, inFlight < Self.maxInFlight else { return }
        refillTask = Task { @MainActor [weak self] in
            defer {
                if let self, token == self.generation { self.refillTask = nil }
            }
            while let self, token == self.generation, self.isPlaying, !self.sourceEOF,
                  self.streamError == nil, self.inFlight < Self.maxInFlight {
                do {
                    guard let buffer = try await self.pullChunk(isValid: {
                        token == self.generation && self.isPlaying
                    }) else {
                        guard token == self.generation else { return }
                        self.sourceEOF = true
                        self.finishIfDrained()
                        return
                    }
                    guard token == self.generation, self.isPlaying else { return }
                    self.schedule(buffer, token: token)
                } catch is CancellationError {
                    return
                } catch {
                    guard token == self.generation else { return }
                    self.streamError = error
                    self.finishIfDrained()
                    return
                }
            }
        }
    }

    public func play(beforeStart: () throws -> Void = {}) async throws {
        try Task.checkCancellation()
        playGeneration &+= 1
        let request = playGeneration
        let currentSession = session
        func guardedBeforeStart() throws {
            try beforeStart()
            guard request == playGeneration, currentSession == session else { throw CancellationError() }
        }
        if isPlaying && engine.isRunning && node.isPlaying && streamError == nil && inFlight > 0 {
            try guardedBeforeStart()
            return
        }
        if isPlaying {
            syncPaused()
        }
        let route = try await devices.prepareForPlayback()
        guard request == playGeneration, currentSession == session else { throw CancellationError() }
        try LocalPCMPlayer.requireComponents(offline: false)
        try prepare()

        var prefill: [AVAudioPCMBuffer] = []
        let targetFrame = pausedFrame
        func validPlay() -> Bool { request == playGeneration && currentSession == session }
        if targetFrame == 0 && cursorFrame == 0 {
            // 首次起播至少预取 1 个网络块（最多 3 块）。
            for idx in 0..<Self.maxInFlight {
                guard let buffer = try await pullChunk(isValid: validPlay) else {
                    sourceEOF = true
                    break
                }
                prefill.append(buffer)
                guard validPlay() else { throw CancellationError() }
                if idx == 0, await stream.bufferedFrames == 0, await stream.state != .ended { break }
            }
        } else if cursorFrame == targetFrame {
            // 暂停恢复或定位后按当前字节偏移拉取至少 1 块。
            if let buffer = try await pullChunk(isValid: validPlay) {
                prefill.append(buffer)
            } else {
                sourceEOF = true
            }
        } else {
            // 暂停时已排程但未播出的缓冲被 node.stop() 丢弃，需按 pausedFrame 重新对齐网络流。
            let byteOffset = 44 + targetFrame * channels * 2
            try await stream.seek(toByte: byteOffset)
            guard validPlay() else { throw CancellationError() }
            cursorFrame = targetFrame
            if let buffer = try await pullChunk(isValid: validPlay) {
                prefill.append(buffer)
            } else {
                sourceEOF = true
            }
        }
        guard request == playGeneration, currentSession == session else { throw CancellationError() }
        guard !prefill.isEmpty else {
            throw streamError ?? OnlinePlaybackError.interrupted
        }

        try devices.start(generation: route, beforePlay: guardedBeforeStart) { [self] in
            generation &+= 1
            let token = generation
            refillTask?.cancel()
            refillTask = nil
            inFlight = 0
            reachedEOF = false
            streamError = nil
            node.stop()
            baseFrame = targetFrame
            for buffer in prefill {
                schedule(buffer, token: token)
            }
            try startEngineIfNeeded()
            try AudioNodePlayback.play(node, offline: false)
            isPlaying = true
            startRefillIfNeeded(token: token)
        }
    }

    func syncPaused() {
        if isPlaying, let last = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: last),
           playerTime.sampleTime >= 0 {
            pausedFrame = min(totalFrames, baseFrame + Int(playerTime.sampleTime))
            // 暂停会废弃尚未送达的 dataPlayedBack。已走到末帧时没有可恢复的 Range。
            if pausedFrame == totalFrames && cursorFrame == totalFrames && streamError == nil {
                reachedEOF = true
            }
        }
        isPlaying = false
        generation &+= 1
        refillTask?.cancel()
        refillTask = nil
        inFlight = 0
        sourceEOF = false
    }

    public func pause() {
        playGeneration &+= 1
        syncPaused()
        node.stop()
        engine.pause()
    }

    public func stop() {
        session &+= 1
        pause()
        pausedFrame = 0
        baseFrame = 0
        reachedEOF = false
        streamError = nil
        scheduledPCM = PCMStatistics()
        engine.stop()
    }

    public func seek(to seconds: Double) async throws -> Double {
        try Task.checkCancellation()
        guard seconds.isFinite, seconds >= 0, seconds < duration else {
            throw LocalAudioError.invalidSeek
        }
        let targetFrame = max(0, min(totalFrames - 1, Int((seconds * Double(sampleRate)).rounded())))
        let wasPlaying = isPlaying
        pause()
        let seekSession = session
        let seekPlayGen = playGeneration
        baseFrame = targetFrame
        pausedFrame = targetFrame
        cursorFrame = targetFrame
        reachedEOF = false
        streamError = nil
        scheduledPCM = PCMStatistics()
        try await stream.seek(toByte: 44 + targetFrame * channels * 2)
        // 定位挂起期间若收到 stop()/pause() 或新定位，不得再根据旧 wasPlaying 重新起播。
        guard seekSession == session, seekPlayGen == playGeneration else { throw CancellationError() }
        if wasPlaying {
            try await play()
        }
        return Double(targetFrame) / Double(sampleRate)
    }
}
