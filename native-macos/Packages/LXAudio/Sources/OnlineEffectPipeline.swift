import AVFoundation

public struct OnlineEffectBlock: Sendable {
    /// 交错 Float32。末块只返回有效帧。
    public let samples: [Float]
    public let output: AudioOutputBinding
    public var frames: Int { samples.count / Int(output.channels) }
}

public enum OnlineEffectRead: Sendable {
    case block(OnlineEffectBlock)
    case underrun, paused, ended
    /// 声明的字节和尾音都已处理，等待 HTTP 完成回执，尚不能确认成功。
    case awaitingEnd
}

public struct OnlineEffectMetrics: Sendable {
    public internal(set) var peakBufferedFrames = 0
    public internal(set) var underruns = 0
    public internal(set) var outputFrames = 0
    public internal(set) var convolutionFrames = 0
    public internal(set) var spectrumTransforms = 0
    public internal(set) var lastBlockMs: Double?
}

/// 由 OnlineStreamPlayer 串行持有。队列中保留 TimePitch 预读但尚未推进播放时钟的源帧，
/// 换路时从当前媒体位置重新取样。定位则连同 OnlineWAV 一起清空。
final class OnlineEffectPipeline {
    static let capacity = 32_768
    private static let n = SoundEffectGraph.blockSize
    private static let lookahead = 8192
    let graph: SoundEffectGraph
    let binding: AudioOutputBinding
    private let directory: URL?
    private let block: AVAudioPCMBuffer
    private let origin: Double
    private var position: Double
    private var consumed = 0
    private var scheduled = 0
    private var rendered = 0
    private var speed: Double { Double(graph.settings.rate) }

    init(_ settings: SoundEffects, output: AudioOutputBinding, directory: URL?,
         previous: OnlineEffectPipeline? = nil, wav: OnlineWAV? = nil) throws {
        guard (1...32).contains(output.channels), output.channels <= output.device.outputChannels,
              (8000...192000).contains(output.device.sampleRate) else { throw AudioDeviceError.invalidFormat }
        binding = output
        self.directory = directory
        origin = previous.map { $0.position - Double($0.consumed) } ?? 0
        position = origin
        let candidate = try previous?.graph.rebuilt(for: output) ??
            SoundEffectGraph(settings: settings, sampleRate: output.device.sampleRate, impulseDirectory: directory)
        if let wav, let format = wav.format {
            let total = (previous?.consumed ?? 0) + wav.available + (format.length - wav.nextByte + format.stride - 1) / format.stride
            let timeline = Timeline(origin: origin, total: total, sourceRate: Double(format.rate), outputRate: candidate.sampleRate)
            let media = timeline.mediaFrames
            let speed = Double(candidate.settings.rate)
            let pitch = candidate.settings.usesTimePitch
            let inputEnd = media + (candidate.settings.equalizer == nil ? 0 : Int(candidate.sampleRate * 0.75))
            let outputEnd = Int(ceil(Double(inputEnd) / speed)) + candidate.convolutionTailFrames
                + (pitch ? Int(candidate.sampleRate * 0.5) : 0)
            if total > 0, outputEnd > 0 {
                let frames = min(Self.n, outputEnd)
                let demand = Int(ceil(Double(frames) * speed)) + (pitch ? Self.lookahead : 0)
                let target = min(inputEnd, (demand + Self.n - 1) / Self.n * Self.n)
                let nextPosition = timeline.position(Double(frames) * speed)
                let last = timeline.position(Double(min(media, target) - 1))
                let required = min(total, max(Int(nextPosition), Int(ceil(last)) + 1))
                guard required - (previous?.consumed ?? 0) <= Self.capacity else {
                    throw SoundEffectError.invalidParameter("变速与采样率组合超出在线预读上限")
                }
            }
        }
        graph = candidate
        guard let format = AVAudioFormat(standardFormatWithSampleRate: graph.sampleRate, channels: 2),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(Self.n))
        else { throw LocalAudioError.invalidPCM }
        block = buffer
        if settings.usesTimePitch { try graph.prepareStreaming(format: format) }
    }

    func reset() throws -> OnlineEffectPipeline {
        try OnlineEffectPipeline(graph.settings, output: binding, directory: directory)
    }

    func rerouted(to output: AudioOutputBinding, wav: OnlineWAV? = nil) throws -> OnlineEffectPipeline {
        try OnlineEffectPipeline(graph.settings, output: output, directory: directory, previous: self, wav: wav)
    }

    // 同一坐标用于判断终点、插值与释放源帧。先乘后除，在整数附近吸收换路传递的舍入误差。
    private struct Timeline {
        let origin: Double
        let total: Int
        let sourceRate: Double
        let outputRate: Double

        func position(_ index: Double) -> Double {
            let x = origin + index * sourceRate / outputRate
            let nearest = x.rounded()
            // 5 MiB 单声道上限下，Double 的源帧间距小于 5e-10 帧。
            return min(Double(total), abs(x - nearest) < 1e-8 ? nearest : x)
        }

        var mediaFrames: Int {
            let candidate = Int((Double(total) - origin) * outputRate / sourceRate)
            return position(Double(candidate)) < Double(total) ? candidate + 1 : candidate
        }
    }

    // 缺数据时不推进时钟、排程静音或更改 DSP 历史。
    func pull(_ wav: inout OnlineWAV) throws -> OnlineEffectBlock? {
        guard let format = wav.format else { return nil }
        guard format.supportsEffects else {
            throw LocalAudioError.unsupportedCodec("在线音效仅支持 8–192 kHz 单声道或双声道 PCM16")
        }
        let total = consumed + wav.available + (format.length - wav.nextByte + format.stride - 1) / format.stride
        let timeline = Timeline(origin: origin, total: total, sourceRate: Double(format.rate), outputRate: graph.sampleRate)
        let media = timeline.mediaFrames
        let pitch = graph.settings.usesTimePitch
        // IIR 无有限尾长，给 EQ 留出 750 ms 衰减。TimePitch 另留 500 ms 观察区。
        let inputEnd = media + (graph.settings.equalizer == nil ? 0 : Int(graph.sampleRate * 0.75))
        let outputEnd = Int(ceil(Double(inputEnd) / speed)) + graph.convolutionTailFrames
            + (pitch ? Int(graph.sampleRate * 0.5) : 0)
        guard total > 0, rendered < outputEnd else { return nil }
        let frames = min(Self.n, outputEnd - rendered)
        let next = rendered + frames
        let demand = Int(ceil(Double(next) * speed)) + (pitch ? Self.lookahead : 0)
        let target = min(inputEnd, (demand + Self.n - 1) / Self.n * Self.n)
        let nextPosition = timeline.position(Double(next) * speed)
        let last = timeline.position(Double(min(media, target) - 1))
        let required = min(total, max(Int(nextPosition), Int(ceil(last)) + 1))
        guard required - consumed <= Self.capacity else {
            throw SoundEffectError.invalidParameter("变速与采样率组合超出在线预读上限")
        }
        guard required <= consumed + wav.available else { return nil }

        if pitch {
            while scheduled < target {
                guard let input = AVAudioPCMBuffer(pcmFormat: block.format, frameCapacity: UInt32(Self.n))
                else { throw LocalAudioError.invalidPCM }
                try fill(input, from: wav, format: format, offset: scheduled, media: media, timeline: timeline)
                try graph.enqueueOffline(input)
                scheduled += Self.n
            }
            try graph.renderBlock(to: block)
        } else {
            try fill(block, from: wav, format: format, offset: rendered, media: media, timeline: timeline)
            try graph.processBlock(block)
        }
        let result = try Self.interleave(block, frames: frames, output: binding)
        position = nextPosition
        let advance = Int(position) - consumed
        if advance > 0 {
            _ = try wav.read(advance)
            consumed += advance
        }
        rendered = next
        return result
    }

    // 使用绝对源帧坐标计算插值，避免分块取整造成相位漂移。同采样率整数位置直接读样本。
    private func fill(_ buffer: AVAudioPCMBuffer, from wav: OnlineWAV, format: OnlineWAV.Format,
                      offset: Int, media: Int, timeline: Timeline) throws {
        buffer.frameLength = UInt32(Self.n)
        let floats = buffer.floatChannelData!
        let count = min(Self.n, max(0, media - offset))
        for ch in 0..<2 { (floats[ch] + count).update(repeating: 0, count: Self.n - count) }
        // 纯尾音不再访问源缓存。仍有媒体帧时，插值的两端都必须落在完整帧内。
        guard count > 0 else { return }
        let end = consumed + wav.available
        try wav.withSamples { bytes in
            for i in 0..<count {
                let x = timeline.position(Double(offset + i))
                let frame = Int(x)
                let fraction = Float(x - Double(frame))
                let next = fraction == 0 ? frame : min(frame + 1, timeline.total - 1)
                guard consumed <= frame, frame <= next, next < end else { throw LocalAudioError.invalidPCM }
                for ch in 0..<2 {
                    let channel = min(ch, format.channels - 1)
                    func sample(_ index: Int) -> Float {
                        let byte = (index - consumed) * format.stride + channel * 2
                        return Float(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: byte, as: Int16.self))) / 32768
                    }
                    let a = sample(frame)
                    floats[ch][i] = next == frame ? a : a + fraction * (sample(next) - a)
                }
            }
        }
    }

    static func interleave(_ buffer: AVAudioPCMBuffer, frames: Int,
                           output: AudioOutputBinding) throws -> OnlineEffectBlock {
        guard let data = buffer.floatChannelData, buffer.format.channelCount == 2,
              !buffer.format.isInterleaved, frames > 0, frames <= Int(buffer.frameLength),
              (1...32).contains(output.channels) else { throw LocalAudioError.invalidPCM }
        let width = Int(output.channels)
        var samples = [Float](repeating: 0, count: frames * width)
        for i in 0..<frames {
            let left = data[0][i], right = data[1][i]
            guard left.isFinite, right.isFinite else { throw LocalAudioError.invalidPCM }
            if width == 1 {
                samples[i] = left * 0.5 + right * 0.5
            } else {
                samples[i * width] = left
                samples[i * width + 1] = right
            }
        }
        return OnlineEffectBlock(samples: samples, output: output)
    }
}
