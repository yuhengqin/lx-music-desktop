import AVFoundation
import Accelerate

/// 文件检查、解码、重采样和归一化都在建图阶段完成。
struct ImpulseResponse {
    let pcm: AVAudioPCMBuffer
    var frames: Int { Int(pcm.frameLength) }
    var channels: Int { Int(pcm.format.channelCount) }

    init(preset: ReverbPreset, directory: URL, sampleRate: Double) throws {
        let name = preset.fileName
        let url = directory.appendingPathComponent(name)
        guard directory.isFileURL else { throw SoundEffectError.invalidParameter("混响目录") }
        do {
            let file = try LocalAudio(url).open()
            let format = file.processingFormat
            guard [2, 4].contains(format.channelCount), [44_100, 48_000].contains(format.sampleRate),
                  file.length > 0, file.length <= 192_000,
                  let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(file.length))
            else { throw SoundEffectError.invalidImpulse(name) }
            try file.read(into: input)
            guard input.frameLength == file.length else { throw SoundEffectError.invalidImpulse(name) }
            pcm = try Self.resample(input, to: sampleRate)
            try Self.normalize(pcm, name: name)
        } catch LocalAudioError.missing {
            throw SoundEffectError.missingImpulse(name)
        } catch {
            throw SoundEffectError.invalidImpulse(name)
        }
    }

    private static func resample(_ input: AVAudioPCMBuffer, to rate: Double) throws -> AVAudioPCMBuffer {
        guard rate != input.format.sampleRate else { return input }
        guard (8_000...192_000).contains(rate) else { throw LocalAudioError.invalidPCM }
        let format: AVAudioFormat
        if let layout = input.format.channelLayout {
            format = AVAudioFormat(standardFormatWithSampleRate: rate, channelLayout: layout)
        } else if input.format.channelCount == 2,
                  let stereo = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2) {
            format = stereo
        } else { throw LocalAudioError.invalidPCM }
        let length = Double(input.frameLength) * rate / input.format.sampleRate
        guard let converter = AVAudioConverter(from: input.format, to: format),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(ceil(length)))
        else { throw LocalAudioError.invalidPCM }
        let reader = ImpulseReader(input)
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { count, status in
            reader.read(count, status)
        }
        if let error { throw error }
        guard status != .error, abs(Double(output.frameLength) - length) <= 1 else { throw LocalAudioError.invalidPCM }
        return output
    }

    static func normalize(_ buffer: AVAudioPCMBuffer, name: String) throws {
        let count = Int(buffer.format.channelCount)
        let n = vDSP_Length(buffer.frameLength)
        guard n > 0, let samples = buffer.floatChannelData else { throw SoundEffectError.invalidImpulse(name) }
        var energy = 0.0
        for channel in 0..<count {
            var sum: Float = 0
            vDSP_svesq(samples[channel], 1, &sum, n)
            energy += Double(sum)
        }
        guard energy.isFinite, energy > 0 else { throw SoundEffectError.invalidImpulse(name) }
        // Web Audio ConvolverNode 的 RMS 标定，四声道有两路输入相加。
        let rms = sqrt(energy / Double(n * UInt(count)))
        let target = pow(10.0, -58 / 20.0) * 44_100 / buffer.format.sampleRate
        var scale = Float(target / max(0.000125, rms) * (count == 4 ? 0.5 : 1))
        for channel in 0..<count {
            vDSP_vsmul(samples[channel], 1, &scale, samples[channel], 1, n)
        }
    }
}

// AVAudioConverter 在同步 convert 调用中串行索取输入，游标只在该调用期间可见。
private final class ImpulseReader: @unchecked Sendable {
    private let input: AVAudioPCMBuffer
    private var offset: UInt32 = 0

    init(_ input: AVAudioPCMBuffer) { self.input = input }

    func read(_ requested: UInt32, _ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
        let frames = min(requested, input.frameLength - offset)
        guard frames > 0 else {
            status.pointee = .endOfStream
            return nil
        }
        guard let chunk = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: frames) else {
            status.pointee = .noDataNow
            return nil
        }
        chunk.frameLength = frames
        for ch in 0..<Int(input.format.channelCount) {
            chunk.floatChannelData![ch].update(from: input.floatChannelData![ch] + Int(offset), count: Int(frames))
        }
        offset += frames
        status.pointee = .haveData
        return chunk
    }
}
