import AVFoundation

protocol PCMDeviceGraph: AnyObject {
    var renderedPosition: Int64? { get }
    func schedule(from frame: Int64) throws
    func startEngine() throws
    func sampleTime() throws -> Int64?
    func playNode() throws
    func stop()
}

/// B01 短片段验证。先顺序解码再按实际 PCM 帧定位，避开未知长度容器的原生 Seek。
/// 长音轨常规播放使用 LocalPlayer，不在内存里展开整首歌。
public actor LocalPCMPlayer {
    private enum Destination {
        case offline(Graph)
        case device(DevicePlayback)
    }

    private let destination: Destination
    public nonisolated let devices: AudioDeviceManager?
    public nonisolated let frames: Int64
    public let offline: Bool

    static func requireComponents(offline: Bool) throws {
        let output = offline ? kAudioUnitSubType_GenericOutput : kAudioUnitSubType_HALOutput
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

    public init(_ audio: LocalAudio, offline: Bool = true, output: AudioOutputPreference = .init()) async throws {
        try Self.requireComponents(offline: offline)
        let clip = try Self.decodeClip(audio)
        frames = clip.frames
        self.offline = offline
        let graph = Graph(buffers: clip.buffers, format: clip.format)
        if offline {
            try graph.engine.enableManualRenderingMode(.offline, format: graph.format, maximumFrameCount: 4096)
            graph.engine.connect(graph.node, to: graph.engine.mainMixerNode, format: graph.format)
            destination = .offline(graph)
            devices = nil
        } else {
            let playback = await DevicePlayback(graph: graph, output: output)
            destination = .device(playback)
            devices = playback.devices
        }
    }

    init(frames: Int64, playback: DevicePlayback) {
        self.frames = frames
        devices = playback.devices
        offline = false
        destination = .device(playback)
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
        guard frame >= 0, frame < frames else {
            await stop()
            throw LocalAudioError.invalidSeek
        }
        switch destination {
        case .device(let playback): try await playback.play(from: frame)
        case .offline(let graph):
            do {
                try graph.schedule(from: frame)
                try graph.startEngine()
                try AudioNodePlayback.play(graph.node, offline: true)
            } catch {
                graph.stop()
                throw LocalAudioError.system("离线引擎启动或节点起播", error)
            }
        }
    }

    public var renderedPosition: Int64? {
        get async {
            switch destination {
            case .offline(let graph): graph.renderedPosition
            case .device(let playback): await playback.renderedPosition
            }
        }
    }

    public func stop() async {
        switch destination {
        case .offline(let graph): graph.stop()
        case .device(let playback): await playback.stop()
        }
    }

    public func render(from frame: Int64 = 0) async throws -> PCMStatistics {
        guard case .offline(let graph) = destination,
              let output = AVAudioPCMBuffer(pcmFormat: graph.format, frameCapacity: 4096)
        else { throw LocalAudioError.invalidPCM }
        defer { graph.stop() }
        try await play(from: frame)
        var result = PCMStatistics()
        while result.frames < frames - frame {
            try Task.checkCancellation()
            let count = UInt32(min(4096, frames - frame - result.frames))
            let status = try graph.engine.renderOffline(count, to: output)
            guard status == .success, output.frameLength > 0 else {
                throw LocalAudioError.failed("离线渲染中断，状态 \(status.rawValue)")
            }
            try result.append(output)
        }
        return result
    }

    // 图只归一个执行域所有。离线渲染留在原 actor，设备图和路由写入一起交给主执行域。
    fileprivate final class Graph: PCMDeviceGraph {
        let engine = AVAudioEngine()
        let node = AVAudioPlayerNode()
        let buffers: [AVAudioPCMBuffer]
        let format: AVAudioFormat

        init(buffers: [AVAudioPCMBuffer], format: AVAudioFormat) {
            self.buffers = buffers
            self.format = format
            engine.attach(node)
        }

        func startEngine() throws {
            if !engine.isRunning {
                engine.prepare()
                try engine.start()
            }
            guard engine.isRunning else { throw LocalAudioError.outputUnavailable }
        }

        func sampleTime() throws -> Int64? {
            guard engine.isRunning else { throw AudioDeviceError.noIOCycle }
            guard let time = engine.outputNode.lastRenderTime, time.isSampleTimeValid else { return nil }
            return time.sampleTime
        }

        func playNode() throws {
            try AudioNodePlayback.play(node)
        }

        func stop() {
            node.stop()
            engine.stop()
        }

        func schedule(from frame: Int64) throws {
            node.stop()
            var remaining = frame
            for buffer in buffers {
                if remaining >= buffer.frameLength {
                    remaining -= Int64(buffer.frameLength)
                    continue
                }
                let chunk = remaining == 0 ? buffer : try LocalPCMPlayer.copy(buffer, skipping: UInt32(remaining))
                node.scheduleBuffer(chunk)
                remaining = 0
            }
        }

        var renderedPosition: Int64? {
            guard let time = node.lastRenderTime else { return nil }
            return node.playerTime(forNodeTime: time)?.sampleTime
        }
    }

    @MainActor final class DevicePlayback {
        private let graph: any PCMDeviceGraph
        var renderedPosition: Int64? { graph.renderedPosition }
        let devices: AudioDeviceManager
        private var generation = 0

        fileprivate convenience init(graph: sending Graph, output: AudioOutputPreference) {
            let backend = CoreAudioBackend(.engine(graph.engine, graph.node, graph.format))
            self.init(graph: graph, devices: AudioDeviceManager(backend: backend, preference: output))
        }

        init(graph: sending any PCMDeviceGraph, devices: AudioDeviceManager) {
            self.graph = graph
            self.devices = devices
        }

        func stop() {
            generation &+= 1
            graph.stop()
        }

        func play(from frame: Int64) async throws {
            try Task.checkCancellation()
            generation &+= 1
            let request = generation
            let route = try await devices.prepareForPlayback()
            guard generation == request else { throw CancellationError() }
            do {
                try graph.schedule(from: frame)
                try graph.startEngine()
                try await devices.waitForIO(generation: route) {
                    guard self.generation == request else { throw CancellationError() }
                    return try self.graph.sampleTime()
                }
            } catch {
                guard generation == request else { throw CancellationError() }
                throw devices.playbackFailed(error, generation: route)
            }
            guard generation == request else { throw CancellationError() }
            try devices.start(generation: route) {
                try graph.playNode()
            }
        }
    }
}

/// 设备起播的异常边界。macOS 14–26 的 NSException 无法用 Swift catch 捕获。
/// 后续统一调整 Package.swift 时在此接入 Objective-C @try/@catch 桥接，缺少保护时拒绝设备起播。
enum AudioNodePlayback {
    typealias LegacyGuard = (AVAudioPlayerNode) throws -> Void

    static func play(_ node: AVAudioPlayerNode, offline: Bool = false, legacyGuard: LegacyGuard? = nil) throws {
        if #available(macOS 27, *) {
            try node.playAudio()
        } else if let legacyGuard {
            try legacyGuard(node)
        } else if offline {
            // 保留 B01 离线手动渲染，不连接物理设备。
            node.play()
        } else {
            throw AudioDeviceError.exceptionGuardUnavailable
        }
    }
}
