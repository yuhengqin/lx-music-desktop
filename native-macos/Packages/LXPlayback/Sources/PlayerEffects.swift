import AVFoundation
import LXAudio

/// 只在启用离线音效时创建。统计按源帧计，两声道与所有插值点均参与差值计算。
@MainActor
final class PlayerEffectMetrics {
    private(set) var frames = 0
    private(set) var failures = 0
    private var squaredDelta = 0.0
    var rms: Double { frames == 0 ? 0 : sqrt(squaredDelta / Double(frames)) }

    func makeRenderer() throws -> PlayerEffects {
        do { return try PlayerEffects(metrics: self) }
        catch { failures += 1; throw error }
    }

    fileprivate func record(_ errorPower: Double, frames: Int) {
        squaredDelta += errorPower
        self.frames += frames
    }

    fileprivate func fail() { failures += 1 }
}

@MainActor
final class PlayerEffects {
    // 8 kHz 下 B05 会跳过 4/8/16 kHz。整数插值到 64 kHz，让十段都参与处理。
    private static let factor = 8
    private static let size = SoundEffectGraph.blockSize
    static let sourceBlockSize = size / factor
    private let graph: SoundEffectGraph
    private let buffer: AVAudioPCMBuffer
    private let metrics: PlayerEffectMetrics
    private var dry = [Float](repeating: 0, count: size)
    private var filled = 0
    private var previous: Float?
    private(set) var peak: Float = 0

    fileprivate init(metrics: PlayerEffectMetrics) throws {
        self.metrics = metrics
        var settings = SoundEffects()
        settings.equalizer = EqualizerPreset.builtIn[0] // pop，十段均非零
        graph = try SoundEffectGraph(settings: settings, sampleRate: Double(8000 * Self.factor))
        guard !graph.bypassed,
              let format = AVAudioFormat(standardFormatWithSampleRate: graph.sampleRate, channels: 2),
              let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(Self.size))
        else { throw LocalAudioError.invalidPCM }
        buffer = pcm
        buffer.frameLength = UInt32(Self.size)
    }

    func consume(_ pcm: Data, last: Bool) throws {
        do {
            guard pcm.count.isMultiple(of: 2) else { throw LocalAudioError.invalidPCM }
            try pcm.withUnsafeBytes { bytes in
                for offset in stride(from: 0, to: bytes.count, by: 2) {
                    let value = Float(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: Int16.self))) / 32768
                    let start = previous ?? value
                    for step in 1...Self.factor {
                        dry[filled] = start + (value - start) * Float(step) / Float(Self.factor)
                        filled += 1
                    }
                    previous = value
                    if filled == Self.size { try render() }
                }
            }
            if last && filled > 0 { try render() }
        } catch {
            metrics.fail()
            throw error
        }
    }

    private func render() throws {
        guard let channels = buffer.floatChannelData else { throw LocalAudioError.invalidPCM }
        for ch in 0..<2 {
            channels[ch].update(from: dry, count: filled)
            (channels[ch] + filled).update(repeating: 0, count: Self.size - filled)
        }
        try graph.processBlock(buffer)
        var power = 0.0
        for ch in 0..<2 {
            for index in 0..<filled {
                let sample = channels[ch][index]
                guard sample.isFinite, abs(sample) < 1 else { throw LocalAudioError.invalidPCM }
                peak = max(peak, abs(sample))
                let delta = Double(sample) - Double(dry[index])
                power += delta * delta
            }
        }
        metrics.record(power / Double(Self.factor * 2), frames: filled / Self.factor)
        filled = 0
    }
}
