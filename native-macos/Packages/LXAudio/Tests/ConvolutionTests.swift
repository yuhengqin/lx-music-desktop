import AVFoundation
import Accelerate
import Testing
@testable import LXAudio

private let lengths = [72312, 192000, 65536, 65044, 68232, 54095, 44100, 192000, 147120, 124928, 158336, 168237, 176400]

// 稀疏输入的直接时域卷积。每个非零样本平移并缩放整条 IR，不分区也不使用 FFT。
private func reference(_ ir: ImpulseResponse, _ input: [[Float]]) -> [[Float]] {
    let count = ir.frames + input[0].count - 1
    var result = Array(repeating: [Float](repeating: 0, count: count), count: 2)
    for ch in 0..<ir.channels {
        let h = ir.pcm.floatChannelData![ch]
        let source = input[ir.channels == 2 ? ch : ch / 2]
        result[ch % 2].withUnsafeMutableBufferPointer { output in
            for (offset, value) in source.enumerated() where value != 0 {
                var gain = value
                let y = output.baseAddress! + offset
                vDSP_vsma(h, 1, &gain, y, 1, y, 1, vDSP_Length(ir.frames))
            }
        }
    }
    return result
}

private func measure(_ response: ImpulseResponse, input: [[Float]]) throws -> (error: Double, snr: Double, tail: Double) {
    let expected = reference(response, input)
    let convolver = try PartitionedConvolver(response)
    let block = try stereo()
    let channels = block.floatChannelData!
    var peakError = 0.0
    var noise = 0.0
    var energy = 0.0
    var tailEnergy = 0.0
    let count = expected[0].count
    let last = try #require(expected[0].indices.last { expected[0][$0] != 0 || expected[1][$0] != 0 })
    let tailStart = last / 2
    var expectedTail = 0.0
    var silencePeak = 0.0
    let n = SoundEffectGraph.blockSize
    // 多拉一个完整零块，检验最后一个分区之后无环绕回声。
    for start in stride(from: 0, to: count + n, by: n) {
        for ch in 0..<2 {
            channels[ch].update(repeating: 0, count: n)
            if start < input[ch].count {
                input[ch].withUnsafeBufferPointer {
                    channels[ch].update(from: $0.baseAddress! + start, count: min(n, $0.count - start))
                }
            }
        }
        convolver.process(left: channels[0], right: channels[1], dry: 0, wet: 1)
        for ch in 0..<2 {
            for i in 0..<n {
                let frame = start + i
                let actual = Double(channels[ch][i])
                let target = frame < count ? Double(expected[ch][frame]) : 0
                let delta = actual - target
                peakError = max(peakError, abs(delta))
                noise += delta * delta
                energy += target * target
                if frame >= tailStart && frame <= last {
                    tailEnergy += actual * actual
                    expectedTail += target * target
                }
                if frame > last { silencePeak = max(silencePeak, abs(actual)) }
            }
        }
    }
    #expect(energy > 0 && noise.isFinite && tailEnergy.isFinite)
    #expect(expectedTail > 0 && abs(tailEnergy - expectedTail) < 0.00001 * expectedTail)
    #expect(silencePeak < 1e-7)
    return (peakError, 10 * log10(energy / noise), tailEnergy)
}

@Suite("分段卷积")
struct ConvolutionTests {
    @Test("13 个真实 IR 的单位脉冲、跨分区输入与完整尾音")
    func impulseMatrix() throws {
        var small = Array(repeating: [Float](repeating: 0, count: 1031), count: 2)
        for i in [0, 1, 7, 31, 508, 509, 510, 511, 512, 513, 1023, 1024, 1030] {
            small[0][i] = 0.025 * cos(Float(i))
            small[1][i] = 0.04 * sin(Float(i) + 0.7)
        }
        try #require(ReverbPreset.registered.count == lengths.count)
        for (index, preset) in ReverbPreset.registered.enumerated() {
            let rate: Double = [1, 7].contains(index) ? 48_000 : 44_100
            let ir = try ImpulseResponse(preset: preset, directory: impulseDirectory, sampleRate: rate)
            #expect(ir.frames == lengths[index])
            #expect(ir.channels == ([2, 4, 6].contains(index) ? 4 : 2))
            let otherRate: Double = rate == 48_000 ? 44_100 : 48_000
            let other = try ImpulseResponse(preset: preset, directory: impulseDirectory, sampleRate: otherRate)
            #expect(other.channels == ir.channels && other.pcm.format.sampleRate == otherRate)
            #expect(abs(Double(other.frames) - Double(ir.frames) * otherRate / rate) <= 1)
            for response in [ir, other] {
                var sum = 0.0
                for ch in 0..<response.channels {
                    for value in channel(response.pcm, ch) { sum += Double(value) * Double(value) }
                }
                let rms = sqrt(sum / Double(response.frames * response.channels))
                let target = pow(10.0, -2.9) * 44_100 / response.pcm.format.sampleRate * (response.channels == 4 ? 0.5 : 1)
                #expect(abs(rms / target - 1) < 1e-5)
            }
            let impulse = try measure(ir, input: [[1], [1]])
            let signal = try measure(ir, input: small)
            print(preset.fileName, ir.frames, "脉冲误差/SNR/尾能", impulse, "小信号误差/SNR/尾能", signal)
            #expect(impulse.error < 1e-6 && impulse.snr > 110)
            #expect(signal.error < 1e-7 && signal.snr > 110)
            #expect(impulse.tail > 0 && signal.tail > 0)
        }
    }

    @Test("四声道 IR 分别激励左右输入，重采样保持各路径的内容和峰值位置")
    func trueStereo() throws {
        let preset = try ReverbPreset(fileName: "spreader50-65ms.wav")
        let original = try ImpulseResponse(preset: preset, directory: impulseDirectory, sampleRate: 44_100)
        let converted = try ImpulseResponse(preset: preset, directory: impulseDirectory, sampleRate: 48_000)
        try #require(original.channels == 4 && converted.channels == 4)
        // 扩展器四条路径的主峰集中且可辨。逐路对照，避免双路同时激励掩盖交换。
        for (source, paths) in [[0, 1], [2, 3]].enumerated() {
            let convolver = try PartitionedConvolver(converted)
            var result = [[Float](), [Float]()]
            for offset in stride(from: 0, to: converted.frames, by: 512) {
                let block = try stereo()
                let data = block.floatChannelData!
                if offset == 0 { data[source][0] = 1 }
                convolver.process(left: data[0], right: data[1], dry: 0, wet: 1)
                for ch in 0...1 { result[ch] += channel(block, ch) }
            }
            for (output, path) in paths.enumerated() {
                let reference = channel(original.pcm, path)
                let expected = channel(converted.pcm, path)
                let actual = result[output]
                let peak = try #require(actual.indices.max { abs(actual[$0]) < abs(actual[$1]) })
                let originalPeak = try #require(reference.indices.max { abs(reference[$0]) < abs(reference[$1]) })
                #expect(abs(Double(peak) - Double(originalPeak) * 48_000 / 44_100) <= 2)
                #expect(zip(actual, expected).allSatisfy { abs($0 - $1) < 1e-6 })
                // 插值回原采样时刻做归一化互相关，独立检查极性、时序和通道内容。
                var dot = 0.0, a = 0.0, b = 0.0
                for i in reference.indices {
                    let x = Double(reference[i])
                    let time = Double(i) * 48_000 / 44_100
                    let j = Int(time)
                    let y = Double(actual[j]) + (time - Double(j)) * Double(actual[j + 1] - actual[j])
                    dot += x * y
                    a += x * x
                    b += y * y
                }
                #expect(dot / sqrt(a * b) > 0.9)
            }
        }
    }

    @Test("缺失文件、无效 IR 样本及路径拒绝")
    func invalidImpulse() throws {
        #expect(throws: SoundEffectError.unknownImpulse("../filter-telephone.wav")) {
            try ReverbPreset(fileName: "../filter-telephone.wav")
        }
        let preset = ReverbPreset.registered[0]
        #expect(throws: SoundEffectError.missingImpulse(preset.fileName)) {
            try ImpulseResponse(preset: preset, directory: impulseDirectory.appendingPathComponent("不存在"), sampleRate: 48_000)
        }
        for sample: Float in [0, .nan, .infinity] {
            let buffer = try stereo(left: sample)
            #expect(throws: SoundEffectError.invalidImpulse(preset.fileName)) {
                try ImpulseResponse.normalize(buffer, name: preset.fileName)
            }
        }
    }

    @Test("高干增益、声像叠加与 EQ 提升均限峰，湿增益跨零只关闭卷积")
    func dryProtection() throws {
        for pan: Float in [0, 1] {
            var settings = SoundEffects()
            settings.reverb = .registered[0]
            settings.reverb?.dryGain = 5
            settings.pan = pan
            var previous = [Float]()
            for wet: Float in [0.0001, 0] {
                settings.reverb?.wetGain = wet
                let graph = try SoundEffectGraph(settings: settings, sampleRate: 44_100,
                                                 impulseDirectory: wet == 0 ? nil : impulseDirectory)
                let block = try stereo(rate: 44_100, left: 1, right: 1)
                try graph.processBlock(block)
                let samples = channel(block) + channel(block, 1)
                #expect(samples.allSatisfy { abs($0) <= 0.990001 })
                #expect(channel(block, 1)[0] > 0.98)
                #expect(graph.convolutionFrames == (wet == 0 ? 0 : 512))
                if wet == 0 { #expect(zip(previous, samples).allSatisfy { abs($0 - $1) < 0.001 }) }
                previous = samples
            }
        }
        var settings = SoundEffects()
        settings.pan = 1
        let pan = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        let block = try stereo(left: 1, right: 1)
        try pan.processBlock(block)
        #expect(channel(block, 1)[0] > 0.98 && channel(block, 1).allSatisfy { abs($0) <= 0.990001 })
        settings.pan = 0
        settings.equalizer = try EqualizerPreset(name: "提升", gains: [0, 0, 0, 0, 0, 15, 0, 0, 0, 0])
        let eq = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        let tone = (0..<512).map { Float(sin(2 * Double.pi * Double($0) / 48)) }
        for ch in 0...1 { block.floatChannelData![ch].update(from: tone, count: 512) }
        try eq.processBlock(block)
        let samples = channel(block) + channel(block, 1)
        #expect(samples.contains { $0 > 0.98 } && samples.allSatisfy { abs($0) <= 0.990001 })
        #expect(pan.convolutionFrames == 0 && eq.convolutionFrames == 0)

        // 单位干增益下，湿增益 0.1 -> 0.0001 -> 0 不应关闭压缩器导致约 19 dB 突变。
        var unity = SoundEffects()
        unity.reverb = .registered[0]
        unity.reverb?.dryGain = 1
        var peaks = [Float]()
        for wet: Float in [0.1, 0.0001, 0] {
            unity.reverb?.wetGain = wet
            let graph = try SoundEffectGraph(settings: unity, sampleRate: 44_100,
                                             impulseDirectory: wet == 0 ? nil : impulseDirectory)
            var peak: Float = 0
            for start in stride(from: 0, to: 44_100, by: 512) {
                let block = try stereo(rate: 44_100)
                for frame in 0..<512 {
                    let v = Float(0.75 * sin(2 * Double.pi * 1000 * Double(start + frame) / 44_100))
                    block.floatChannelData![0][frame] = v
                    block.floatChannelData![1][frame] = v
                }
                try graph.processBlock(block)
                if start >= 44_100 - 4410 {
                    for frame in 0..<512 { peak = max(peak, abs(channel(block)[frame])) }
                }
            }
            #expect(graph.convolutionFrames == (wet == 0 ? 0 : (44_100 / 512 + 1) * 512))
            #expect(!graph.bypassed)
            peaks.append(peak)
        }
        #expect(abs(peaks[0] - peaks[2]) < 0.01 && abs(peaks[1] - peaks[2]) < 0.005)
    }

    @Test("干湿比例、未选预设直通及高增益压缩")
    func mixAndCompressor() throws {
        var settings = SoundEffects()
        let passthrough = try SoundEffectGraph(settings: settings, sampleRate: 44_100)
        let raw = try stereo(rate: 44_100, left: 0.75, right: -0.3)
        try passthrough.processBlock(raw)
        #expect(channel(raw).allSatisfy { $0 == 0.75 } && channel(raw, 1).allSatisfy { $0 == -0.3 })
        #expect(passthrough.bypassed && passthrough.convolutionFrames == 0 && passthrough.tailFrames == 0)

        settings.reverb = .registered[0]
        settings.reverb?.dryGain = 1
        settings.reverb?.wetGain = 0
        let dry = try SoundEffectGraph(settings: settings, sampleRate: 44_100)
        #expect(!dry.bypassed && dry.convolutionFrames == 0 && dry.tailFrames == 0)
        let ir = try ImpulseResponse(preset: .registered[0], directory: impulseDirectory, sampleRate: 44_100)
        for (main, send): (Float, Float) in [(0, 1), (0.4, 0.75)] {
            settings.reverb?.dryGain = main
            settings.reverb?.wetGain = send
            let graph = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
            #expect(graph.tailFrames == ir.frames - 1)
            let block = try stereo(rate: 44_100)
            block.floatChannelData![0][0] = 0.001
            var error: Float = 0
            var wetPeak: Float = 0
            for start in stride(from: 0, to: ir.frames, by: 512) {
                try graph.processBlock(block)
                for i in 0..<min(512, ir.frames - start) {
                    let wet = ir.pcm.floatChannelData![0][start + i] * 0.001 * send
                    let expected = wet + (start + i == 0 ? main * 0.001 : 0)
                    error = max(error, abs(block.floatChannelData![0][i] - expected))
                    wetPeak = max(wetPeak, abs(wet))
                }
                block.floatChannelData![0].update(repeating: 0, count: 512)
            }
            #expect(wetPeak > 1e-6 && error < 1e-9)
        }
        settings.reverb?.dryGain = 5
        settings.reverb?.wetGain = 5
        let loud = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
        var peak: Float = 0
        var steady: Float = 0
        for index in 0..<24 {
            let block = try stereo(rate: 44_100, left: 1, right: -0.5)
            try loud.processBlock(block)
            let samples = channel(block) + channel(block, 1)
            #expect(samples.allSatisfy { $0.isFinite })
            let maximum = samples.map { abs($0) }.max()!
            peak = max(peak, maximum)
            if index >= 12 { steady = max(steady, maximum) }
        }
        print("干湿各 5，瞬态峰、稳态峰", peak, steady)
        #expect(peak > 0.5 && peak <= 1)
        #expect(steady > 0.01 && steady < 0.5)
        settings.pan = 1
        let side = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
        let invalid = try stereo(rate: 44_100, left: 1, right: .nan)
        #expect(throws: LocalAudioError.invalidPCM) { try side.processBlock(invalid) }
        #expect(side.convolutionFrames == 0)
        let mono = try stereo(rate: 44_100, left: 1, right: 1)
        try side.processBlock(mono)
        #expect(channel(mono, 1).allSatisfy { abs($0) <= 1 })
        #expect(channel(mono, 1)[0] > 0.9)
    }
}
