import AVFoundation

/// B01 短片段验证。先顺序解码再按实际 PCM 帧定位，避开未知长度容器的原生 Seek。
/// 长音轨常规播放使用 LocalPlayer，不在内存里展开整首歌。
public actor LocalPCMPlayer {
    private var generation = 0
    private let engine: AVAudioEngine
    private let node: AVAudioPlayerNode
    private let buffers: [AVAudioPCMBuffer]
    private let format: AVAudioFormat
    public nonisolated let frames: Int64
    public let offline: Bool

    static func requireComponents(offline: Bool) throws {
        let output = offline ? kAudioUnitSubType_GenericOutput : kAudioUnitSubType_DefaultOutput
        for (type, subtype) in [(kAudioUnitType_Mixer, kAudioUnitSubType_MultiChannelMixer),
                                (kAudioUnitType_Output, output)] {
            var desc = AudioComponentDescription(componentType: type, componentSubType: subtype,
                                                 componentManufacturer: kAudioUnitManufacturer_Apple,
                                                 componentFlags: 0, componentFlagsMask: 0)
            guard AudioComponentFindNext(nil, &desc) != nil else { throw LocalAudioError.outputUnavailable }
        }
    }

    static func checkBudget(frames: Int64, channels: UInt32) throws {
        guard channels > 0, frames >= 0 else { throw LocalAudioError.invalidPCM }
        guard frames <= 64 * 1024 * 1024 / Int64(MemoryLayout<Float>.stride) / Int64(channels)
        else { throw LocalAudioError.clipTooLarge }
    }

    static func decodeClip(_ audio: LocalAudio) throws -> (buffers: [AVAudioPCMBuffer], frames: Int64, format: AVAudioFormat) {
        let file = try audio.open()
        let format = file.processingFormat
        var chunks: [AVAudioPCMBuffer] = []
        var count: Int64 = 0
        var pcm = PCMStatistics()
        let decoded = try audio.decode(file, into: &pcm) { buffer in
            count += Int64(buffer.frameLength)
            try Self.checkBudget(frames: count, channels: format.channelCount)
            chunks.append(try Self.copy(buffer, skipping: 0))
        }
        return (chunks, decoded.pcm.frames, format)
    }

    public init(_ audio: LocalAudio, offline: Bool = true) async throws {
        try Self.requireComponents(offline: offline)
        let clip = try Self.decodeClip(audio)
        buffers = clip.buffers
        frames = clip.frames
        format = clip.format
        self.offline = offline
        engine = AVAudioEngine()
        node = AVAudioPlayerNode()
        engine.attach(node)
        if offline {
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        } else {
            let output = engine.outputNode.outputFormat(forBus: 0)
            guard output.channelCount > 0, output.sampleRate > 0 else { throw LocalAudioError.outputUnavailable }
        }
        engine.connect(node, to: engine.mainMixerNode, format: format)
    }

    private static func copy(_ source: AVAudioPCMBuffer, skipping: AVAudioFrameCount) throws -> AVAudioPCMBuffer {
        let count = source.frameLength - skipping
        guard let buffer = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: count),
              let input = source.floatChannelData, let output = buffer.floatChannelData
        else { throw LocalAudioError.invalidPCM }
        buffer.frameLength = count
        for channel in 0..<Int(source.format.channelCount) {
            output[channel].update(from: input[channel].advanced(by: Int(skipping)), count: Int(count))
        }
        return buffer
    }

    public func play(from frame: Int64 = 0) async throws {
        generation &+= 1
        let request = generation
        do {
            try schedule(from: frame)
            if !engine.isRunning {
                engine.prepare()
                try engine.start()
            }
            if !offline {
                // isRunning 可能早于首个 IO 周期。要求输出节点的采样时钟确实在前进。
                let deadline = ContinuousClock.now + .milliseconds(750)
                var first: Int64?
                while true {
                    try Task.checkCancellation()
                    guard generation == request else { throw CancellationError() }
                    guard engine.isRunning, ContinuousClock.now < deadline else {
                        throw LocalAudioError.failed("设备 IO 启动超时，输出节点采样时钟未推进")
                    }
                    if let time = engine.outputNode.lastRenderTime, time.isSampleTimeValid {
                        if let first, time.sampleTime > first { break }
                        first = time.sampleTime
                    }
                    try await Task.sleep(for: .milliseconds(10))
                }
            }
            guard engine.isRunning else { throw LocalAudioError.outputUnavailable }
            if #available(macOS 27, *) {
                try node.playAudio()
            } else {
                // macOS 14–26 的 play() 可能因设备在时钟检查后失效而抛出 NSException。
                // Swift catch 无法拦截。B03/LXAudio 接入设备管理前须用 Objective-C
                // @try/@catch 包装此调用并转换为错误，或在旧版宿主机实测确认。
                node.play()
            }
        } catch {
            if generation == request { stop() }
            if error is CancellationError { throw error }
            throw LocalAudioError.system("AVAudioEngine 启动或节点起播", error)
        }
    }

    private func schedule(from frame: Int64) throws {
        guard frame >= 0, frame < frames else { throw LocalAudioError.invalidSeek }
        node.stop()
        var remaining = frame
        for buffer in buffers {
            if remaining >= buffer.frameLength {
                remaining -= Int64(buffer.frameLength)
                continue
            }
            let chunk = remaining == 0 ? buffer : try Self.copy(buffer, skipping: UInt32(remaining))
            node.scheduleBuffer(chunk)
            remaining = 0
        }
    }

    public var renderedPosition: Int64? {
        guard let time = node.lastRenderTime else { return nil }
        return node.playerTime(forNodeTime: time)?.sampleTime
    }

    public func stop() {
        generation &+= 1
        node.stop()
        engine.stop()
    }

    public func render(from frame: Int64 = 0) async throws -> PCMStatistics {
        guard offline, let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096)
        else { throw LocalAudioError.invalidPCM }
        defer { stop() }
        try await play(from: frame)
        var result = PCMStatistics()
        while result.frames < frames - frame {
            try Task.checkCancellation()
            let count = UInt32(min(4096, frames - frame - result.frames))
            let status = try engine.renderOffline(count, to: output)
            guard status == .success, output.frameLength > 0 else {
                throw LocalAudioError.failed("离线渲染中断，状态 \(status.rawValue)")
            }
            try result.append(output)
        }
        return result
    }
}
