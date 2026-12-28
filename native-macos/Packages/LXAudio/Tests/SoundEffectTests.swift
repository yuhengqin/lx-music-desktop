import AVFoundation
import Testing
@testable import LXAudio

let rendererRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../../src/renderer").standardizedFileURL
let impulseDirectory = rendererRoot.appendingPathComponent("assets/medias/filters")

func stereo(_ frames: Int = 512, rate: Double = 48_000, left: Float = 0, right: Float = 0) throws -> AVAudioPCMBuffer {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2))
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(frames)))
    buffer.frameLength = UInt32(frames)
    let samples = try #require(buffer.floatChannelData)
    samples[0].update(repeating: left, count: frames)
    samples[1].update(repeating: right, count: frames)
    return buffer
}

func channel(_ buffer: AVAudioPCMBuffer, _ index: Int = 0) -> [Float] {
    Array(UnsafeBufferPointer(start: buffer.floatChannelData![index], count: Int(buffer.frameLength)))
}

private func tone(_ index: Int, _ hz: Double) -> Double {
    sin(2 * .pi * hz * Double(index) / 48_000)
}

// 让叠加后的多频信号仍低于压缩软拐点下沿，单独测量线性 EQ 响应。
private let measurementAmplitude = 0.00025

private func multitone() -> [Float] {
    var samples = [Float](repeating: 0, count: 512 * 128)
    for hz in EqualizerPreset.frequencies {
        for i in samples.indices { samples[i] += Float(measurementAmplitude * tone(i, Double(hz))) }
    }
    return samples
}

private func direct(_ input: [Float], settings: SoundEffects) throws -> [Float] {
    let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
    let block = try stereo()
    var output = [Float]()
    for offset in stride(from: 0, to: input.count, by: 512) {
        input.withUnsafeBufferPointer {
            block.floatChannelData![0].update(from: $0.baseAddress! + offset, count: 512)
        }
        try graph.processBlock(block)
        output += channel(block)
    }
    return output
}

private func offline(_ input: [[Float]], settings: SoundEffects, blocks: Int) throws -> [[Float]] {
    let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000, impulseDirectory: impulseDirectory)
    let clip = try stereo(input[0].count)
    for ch in 0...1 { clip.floatChannelData![ch].update(from: input[ch], count: input[ch].count) }
    try graph.startOffline(input: clip)
    let block = try stereo()
    var output = [[Float](), [Float]()]
    for _ in 0..<blocks {
        try graph.renderBlock(to: block)
        for ch in 0...1 { output[ch] += channel(block, ch) }
    }
    return output
}

// 每 10 ms 计算一次能量，同时约束首尾时长与内部有效窗比例。
func activeRange(_ signal: [Float], minimumRMS: Float) throws -> Range<Int> {
    let active = stride(from: 0, through: signal.count - 480, by: 480).filter {
        signal[$0..<($0 + 480)].reduce(Float(0)) { $0 + $1 * $1 } > 480 * minimumRMS * minimumRMS
    }
    let begin = try #require(active.first)
    let end = try #require(active.last) + 480
    #expect(Double(active.count * 480) / Double(end - begin) >= 0.99)
    #expect(end < signal.count - 480)
    return begin..<end
}

func steadyFrequency(_ signal: [Float], active: Range<Int>) throws -> Double {
    let mid = active.lowerBound + active.count / 2
    try #require(active.count >= 48_000)
    let crossings = ((mid - 24_000 + 1)..<(mid + 24_000)).filter { signal[$0 - 1] <= 0 && signal[$0] > 0 }
    let first = try #require(crossings.first)
    let last = try #require(crossings.last)
    try #require(last > first)
    return Double(crossings.count - 1) * 48_000 / Double(last - first)
}

private func gainDB(_ output: [Float], hz: Double) -> Double {
    var sinSum = 0.0
    var cosSum = 0.0
    for i in (output.count - 48_000)..<output.count {
        let phase = 2 * .pi * hz * Double(i) / 48_000
        sinSum += Double(output[i]) * sin(phase)
        cosSum += Double(output[i]) * cos(phase)
    }
    return 20 * log10(hypot(sinSum, cosSum) / (24_000 * measurementAmplitude))
}

@Suite("原生音效")
struct SoundEffectTests {
    @Test("按旧版注册顺序逐点核对 9 组 EQ 和 13 个 IR 及默认干湿增益")
    func legacyRegistry() throws {
        let source = try String(contentsOf: rendererRoot.appendingPathComponent("plugins/player/index.ts"), encoding: .utf8)
        let lines = source.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(lines.contains("export const freqs = \(EqualizerPreset.frequencies) as const"))
        #expect(lines.contains("filter.Q.value = \(EqualizerPreset.q)"))
        let eq = lines.filter { $0.hasPrefix("{ name: '") && $0.contains("hz31:") }
        #expect(eq.count == 9)
        #expect(EqualizerPreset.builtIn.count == 9)
        for (line, preset) in zip(eq, EqualizerPreset.builtIn) {
            let pairs = zip(EqualizerPreset.frequencies, preset.gains).map { "hz\($0): \(Int($1))" }
            #expect(line == "{ name: '\(preset.name)', \(pairs.joined(separator: ", ")) },")
            #expect(preset.gains.allSatisfy { $0.rounded() == $0 })
        }
        let ir = lines.filter { $0.hasPrefix("{ name: '") && $0.contains("mainGain:") }
        #expect(ir.count == 13)
        #expect(ReverbPreset.registered.count == 13)
        for (line, preset) in zip(ir, ReverbPreset.registered) {
            let parts = line.components(separatedBy: "'")
            try #require(parts.count == 5)
            #expect(parts[1] == preset.name)
            #expect(parts[3] == preset.fileName)
            let gains = parts[2].components(separatedBy: ", ").compactMap { Float($0.components(separatedBy: ": ").last!) }
            #expect(gains == [preset.dryGain, preset.wetGain])
        }
        let files = try FileManager.default.contentsOfDirectory(atPath: impulseDirectory.path)
        #expect(Set(files.filter { $0.hasSuffix(".wav") }) == Set(ReverbPreset.registered.map(\.fileName) + ["medium-room1.wav"]))
        #expect(throws: SoundEffectError.unknownImpulse("medium-room1.wav")) {
            try ReverbPreset(fileName: "medium-room1.wav")
        }
    }

    @Test("非法参数拒绝，旧版音高倍率独立于播放速率")
    func parameters() throws {
        for value: Double in [.nan, .infinity, -.infinity, 15.1, -15.1] {
            #expect(throws: SoundEffectError.self) { try EqualizerPreset(name: "越界", gains: Array(repeating: value, count: 10)) }
        }
        #expect(throws: SoundEffectError.self) { try EqualizerPreset(name: "缺频段", gains: [1]) }
        var settings = SoundEffects()
        settings.rate = 1.25
        settings.pitchFactor = 0.5
        #expect(settings.pitchCents == -1200 && settings.rate == 1.25)
        settings.semitones = 7
        #expect(abs(settings.pitchFactor - 1.498307) < 0.00001)
        settings.reverb = .registered[0]
        let invalidParameters: [(WritableKeyPath<SoundEffects, Float>, Float)] = [
            (\.volume, .nan), (\.pan, -2), (\.rate, 0), (\.semitones, .infinity),
            (\.surroundRadius, .nan), (\.surroundRadius, 0), (\.surroundRadius, 31),
            (\.surroundSpeed, .infinity), (\.surroundSpeed, 0), (\.surroundSpeed, 51),
            (\.reverb!.dryGain, -1), (\.reverb!.wetGain, 5.1),
        ]
        for (key, value) in invalidParameters {
            var invalid = settings
            invalid[keyPath: key] = value
            #expect(throws: SoundEffectError.self) { try invalid.validate(sampleRate: 48_000) }
        }
    }

    @Test("保调开关只改变最终音分，合成音高必须在系统范围内")
    func pitchComposition() throws {
        var settings = SoundEffects()
        settings.rate = 1.5
        #expect(settings.preservesPitch && settings.pitchCents == 0)
        settings.preservesPitch = false
        #expect(abs(settings.pitchCents - 701.955) < 0.001)
        settings.semitones = 7
        #expect(abs(settings.pitchCents - 1401.955) < 0.001)
        #expect(abs(settings.pitchFactor - 1.498307) < 0.00001)
        for direction: Float in [-1, 1] {
            settings.rate = direction < 0 ? 0.5 : 2
            settings.semitones = 12 * direction
            try settings.validate(sampleRate: 48_000)
            #expect(settings.pitchCents == 2400 * direction)
            settings.semitones += direction
            #expect(throws: SoundEffectError.invalidParameter("叠加后的音高")) {
                try SoundEffectGraph(settings: settings, sampleRate: 48_000)
            }
        }
    }

    @Test("旁路、调音量、静音和 DSP 在修改数据或启动离线引擎之前拒绝非有限 PCM")
    func invalidPCM() throws {
        for mode in 0...3 {
            var settings = SoundEffects()
            if mode == 1 { settings.volume = 0.5 }
            if mode == 2 { settings.muted = true }
            if mode == 3 {
                settings.equalizer = .builtIn[0]
                settings.spectrumEnabled = true
            }
            let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
            for value: Float in [.nan, .infinity, -.infinity] {
                for ch in 0...1 {
                    let block = try stereo(left: 0.25, right: -0.25)
                    block.floatChannelData![ch][511] = value
                    #expect(throws: LocalAudioError.invalidPCM) { try graph.processBlock(block) }
                    #expect(throws: LocalAudioError.invalidPCM) { try graph.startOffline(input: block) }
                    #expect(channel(block)[0] == 0.25 && channel(block, 1)[0] == -0.25)
                }
            }
            #expect(graph.processedFrames == 0 && graph.spectrumTransforms == 0 && graph.convolutionFrames == 0)
        }
    }

    @Test("末帧脉冲在无卷积时仍有 EQ 尾音")
    func equalizerTail() throws {
        var settings = SoundEffects()
        settings.equalizer = .builtIn[7]
        let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        #expect(graph.convolutionTailFrames == 0)
        let input = try stereo()
        input.floatChannelData![0][511] = 0.1
        try graph.processBlock(input)
        let tail = try stereo()
        try graph.processBlock(tail)
        #expect(channel(tail).contains { abs($0) > 1e-5 })
        #expect(channel(tail, 1).allSatisfy { $0 == 0 })
    }

    @Test("均衡后起播失败须换图，重试不能重复处理输入")
    func failedOfflineStart() throws {
        var settings = SoundEffects()
        settings.equalizer = .builtIn[0]
        settings.spectrumEnabled = true
        let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        let input = try stereo(left: 0.1)
        #expect(throws: LocalAudioError.outputUnavailable) {
            try graph.startOffline(input: input) { throw LocalAudioError.outputUnavailable }
        }
        #expect(channel(input)[0] == 0.1 && graph.spectrumTransforms == 0)
        #expect(throws: LocalAudioError.outputUnavailable) {
            try graph.startOffline(input: input) {
                return { throw LocalAudioError.outputUnavailable }
            }
        }
        let processed = channel(input)
        #expect(processed[0] != 0.1 && graph.spectrumTransforms == 2)
        #expect(throws: SoundEffectError.offlineStartConsumed) { try graph.startOffline(input: input) }
        #expect(throws: SoundEffectError.offlineStartConsumed) { try graph.processBlock(input) }
        #expect(channel(input) == processed && graph.spectrumTransforms == 2)
    }

    @Test("十频同播，逐段测中心增益和相邻频点，关闭后逐样本相等")
    func response() throws {
        let input = multitone()
        let frequencies = EqualizerPreset.frequencies
        var worst = 0.0
        for (index, hz) in frequencies.enumerated() {
            var gains = Array(repeating: 0.0, count: 10)
            let target = index.isMultiple(of: 2) ? 6.0 : -6.0
            gains[index] = target
            var settings = SoundEffects()
            settings.equalizer = try EqualizerPreset(name: "测量", gains: gains)
            let output = try direct(input, settings: settings)
            let actual = gainDB(output, hz: Double(hz))
            #expect(abs(actual - target) < 0.01)
            worst = max(worst, abs(actual - target))
            let neighbor = Double(frequencies[index == 9 ? 8 : index + 1])
            let ratio = tan(.pi * neighbor / 48_000) / tan(.pi * Double(hz) / 48_000)
            let offset = pow(1.4 * (ratio - 1 / ratio), 2)
            let a2 = pow(10, target / 20)
            let expected = 10 * log10((offset + a2) / (offset + 1 / a2))
            #expect(abs(gainDB(output, hz: neighbor) - expected) < 0.01)
        }
        print("EQ 十段最大中心误差 dB", worst)
        let unchanged = try direct(input, settings: SoundEffects())
        #expect(unchanged == input)
    }

    @Test("关闭时不运行 FFT，分析开启后在 EQ 前命中第 16 个 bin")
    func spectrumAndBypass() throws {
        var settings = SoundEffects()
        let block = try stereo()
        let input = (0..<512).map { Float(tone($0, 3000) * 0.5) }
        for i in 0..<2 { block.floatChannelData![i].update(from: input, count: input.count) }
        let bypass = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        for _ in 0..<100 { try bypass.processBlock(block) }
        #expect(bypass.bypassed && bypass.processedFrames == 0)
        #expect(bypass.convolutionFrames == 0 && bypass.spectrumTransforms == 0)
        #expect(bypass.spectrum() == nil && channel(block) == input)
        #expect(channel(block, 1) == input)
        settings.spectrumEnabled = true
        settings.equalizer = .builtIn[0]
        let on = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        try on.processBlock(block)
        let bins = try #require(on.spectrum())
        #expect(on.spectrumTransforms == 2 && on.processedFrames == 512 && on.convolutionFrames == 0)
        #expect(bins.count == 128 && bins.allSatisfy { $0.isFinite })
        #expect(bins.firstIndex(of: bins.max()!) == 16)
        #expect(abs(bins[16] + 6.0206) < 0.001)
        #expect(channel(block) != input)
        print("频谱峰值 bin 16，dBFS", bins[16])
    }

    @Test("9 组预设逐频点核对串联后的实际增益")
    func presetResponse() throws {
        let input = multitone()
        let frequencies = EqualizerPreset.frequencies.map(Double.init)
        var worst = 0.0
        for preset in EqualizerPreset.builtIn {
            var settings = SoundEffects()
            settings.equalizer = preset
            let output = try direct(input, settings: settings)
            for hz in frequencies {
                var expected = 0.0
                for (center, gain) in zip(frequencies, preset.gains) {
                    let ratio = tan(.pi * hz / 48_000) / tan(.pi * center / 48_000)
                    let offset = pow(1.4 * (ratio - 1 / ratio), 2)
                    let a2 = pow(10, gain / 20)
                    expected += 10 * log10((offset + a2) / (offset + 1 / a2))
                }
                let error = abs(gainDB(output, hz: hz) - expected)
                #expect(error < 0.01)
                worst = max(worst, error)
            }
        }
        print("9 组预设 90 个测点最大误差 dB", worst)
    }

    @Test("左右声像、独立静音和音量恢复")
    func volume() throws {
        for pan: Float in [-1, 0, 0.5, 1] {
            var settings = SoundEffects()
            settings.pan = pan
            settings.volume = 0.375
            let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
            let block = try stereo(left: 0.002, right: 0.001)
            try graph.processBlock(block)
            let l = channel(block)
            let r = channel(block, 1)
            let angle = pan * .pi / 2
            let left: Float = pan > 0 ? 0.002 * cos(angle) : 0.002 - 0.001 * sin(angle)
            let right: Float = pan < 0 ? 0.001 * cos(angle) : 0.001 + 0.002 * sin(angle)
            #expect(l.allSatisfy { abs($0 - left * 0.375) < 1e-6 })
            #expect(r.allSatisfy { abs($0 - right * 0.375) < 1e-6 })
            graph.setMuted(true)
            try graph.processBlock(block)
            #expect(channel(block).allSatisfy { $0 == 0 } && channel(block, 1).allSatisfy { $0 == 0 })
            #expect(throws: SoundEffectError.self) { try graph.setVolume(1.1) }
            graph.setMuted(false)
            let restored = try stereo(left: 0.002, right: 0.001)
            try graph.processBlock(restored)
            #expect(channel(restored) == l && channel(restored, 1) == r)
        }
    }
}

@Suite("音效手动渲染")
struct OfflineSoundEffectTests {
    @Test("AVAudioEngine 左右异频逐样本直通、EQ 增益及声道隔离")
    func engineEQ() throws {
        let frequencies = [1000.0, 4000.0]
        let input = frequencies.map { hz in
            (0..<65_536).map { Float(measurementAmplitude * tone($0, hz)) }
        }
        var settings = SoundEffects()
        let dry = try offline(input, settings: settings, blocks: 128)
        for ch in 0...1 { #expect(dry[ch] == input[ch]) }
        for (ch, gain) in [6.0, -6.0].enumerated() {
            var gains = [Double](repeating: 0, count: 10)
            gains[ch == 0 ? 5 : 7] = gain
            settings.equalizer = try EqualizerPreset(name: "单段", gains: gains)
            let output = try offline(input, settings: settings, blocks: 128)
            #expect(abs(gainDB(output[ch], hz: frequencies[ch]) - gain) < 0.01)
            for i in 0...1 {
                #expect(output[i].allSatisfy { $0.isFinite })
                #expect(gainDB(output[i], hz: frequencies[1 - i]) < -90)
            }
        }
    }

    @Test("TimePitch 双声道时长、连续性、峰值与保调开关", arguments: [
        (1.5, 0.0, true), (0.75, 0, true), (1, 7, true), (1, -12, true), (1.25, 3, true),
        (1.5, 0, false), (1.5, 7, false),
    ])
    func timePitch(_ rate: Double, _ semitones: Double, _ preserve: Bool) throws {
        var settings = SoundEffects()
        settings.rate = Float(rate)
        settings.semitones = Float(semitones)
        settings.preservesPitch = preserve
        let frequencies = [440.0, 330.0]
        let input = frequencies.map { hz in (0..<96_000).map { Float(tone($0, hz) * 0.2) } }
        // 实际拉取 3.41 秒，按能量找首尾，不用期望时长裁剪输出。
        let output = try offline(input, settings: settings, blocks: 320)
        for ch in 0...1 {
            let signal = output[ch]
            #expect(signal.allSatisfy { $0.isFinite && abs($0) < 1 })
            let active = try activeRange(signal, minimumRMS: 0.032)
            let duration = Double(active.count) / 48_000
            #expect(abs(duration - 2 / rate) < 0.08)
            let frequency = try steadyFrequency(signal, active: active)
            let expected = frequencies[ch] * exp2(semitones / 12) * (preserve ? 1 : rate)
            #expect(abs(frequency - expected) < 2)
            print("TimePitch 倍率、半音、保调、声道、时长、基频、首窗帧",
                  rate, semitones, preserve, ch, duration, frequency, active.lowerBound)
        }
    }
}
