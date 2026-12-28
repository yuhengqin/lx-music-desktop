import AVFoundation
import Testing
@testable import LXAudio

private func route(_ rate: Double, id: UInt32) -> AudioOutputBinding {
    let device = AudioOutputDevice(id: id, uid: "test-\(id)", name: "测试路由", outputChannels: 2,
                                   sampleRate: rate, transport: .usb, isSystemDefault: false)
    return AudioOutputBinding(device: device, channels: 2, followsSystemDefault: false, isMaxOutputChannelCount: false)
}

private func configured() -> SoundEffects {
    var settings = SoundEffects()
    settings.equalizer = .builtIn[4]
    settings.reverb = .registered[2]
    settings.reverb?.dryGain = 0.55
    settings.reverb?.wetGain = 1.75
    settings.pan = -0.6
    settings.volume = 0.325
    settings.spectrumEnabled = true
    settings.muted = true
    return settings
}

@Suite("音效路由快照")
struct SoundEffectRouteTests {
    @Test("路由由 44.1 kHz 变为 48 kHz，四声道重采样，保持静音并恢复全部处理")
    func rebuild() throws {
        let settings = configured()
        let old = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
        let muted = try old.rebuilt(for: route(48_000, id: 2))
        #expect(old.tailFrames == 65_535)
        #expect(abs(Double(muted.tailFrames + 1) - 65_536 * 48_000.0 / 44_100) <= 1)
        #expect(muted.sampleRate == 48_000 && muted.settings == settings)
        let control = try SoundEffectGraph(settings: settings, sampleRate: 48_000, impulseDirectory: impulseDirectory)
        control.setMuted(false)
        var tail: Float = 0
        for index in 0..<32 {
            let a = try stereo()
            let b = try stereo()
            if index == 0 {
                a.floatChannelData![0][0] = 0.25
                b.floatChannelData![0][0] = 0.25
            }
            if index == 1 { muted.setMuted(false) }
            try muted.processBlock(a)
            try control.processBlock(b)
            if index == 0 {
                #expect(channel(a).allSatisfy { $0 == 0 } && channel(a, 1).allSatisfy { $0 == 0 })
                #expect(channel(b)[0] != 0)
            } else {
                #expect(channel(a) == channel(b) && channel(a, 1) == channel(b, 1))
                tail += channel(a, 1).reduce(0) { $0 + $1 * $1 }
            }
        }
        #expect(tail > 1e-8 && muted.settings.outputGain == settings.volume)
        #expect(muted.spectrumTransforms == 64 && muted.convolutionFrames == 16_384)
        let reset = try muted.rebuilt(for: route(44_100, id: 3))
        #expect(reset.settings == control.settings && reset.processedFrames == 0)
        let silent = try stereo(rate: 44_100)
        try reset.processBlock(silent)
        #expect(channel(silent).allSatisfy { $0 == 0 })
        #expect(throws: SoundEffectError.self) { try muted.rebuilt(for: route(.nan, id: 4)) }
        #expect(muted.settings == control.settings)
    }

    @Test("变速与音高快照独立保持，拒绝绕过 TimePitch 的直接处理")
    func timePitchSnapshot() throws {
        var settings = configured()
        settings.rate = 1.5
        settings.semitones = -3.5
        for preserve in [true, false] {
            settings.preservesPitch = preserve
            let original = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
            let next = try original.rebuilt(for: route(48_000, id: 2))
            #expect(next.settings == settings && next.settings.pitchCents == original.settings.pitchCents)
            #expect(abs(next.settings.pitchCents - (preserve ? -350 : 351.955)) < 0.001)
            #expect(!next.bypassed && next.settings.usesTimePitch)
            let buffer = try stereo()
            #expect(throws: SoundEffectError.self) { try next.processBlock(buffer) }
        }
    }

    @Test("环绕按播放帧完整旋转，速度和距离沿用旧版滑杆，暂停停止后居中")
    func surround() throws {
        for (speed, radius, period) in [(1, 5, 34_560), (2, 20, 69_120)] {
            var settings = SoundEffects()
            settings.surroundEnabled = true
            settings.surroundRadius = Float(radius)
            settings.surroundSpeed = Float(speed)
            let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
            var left = [Float](), right = [Float]()
            while left.count <= period {
                let block = try stereo(left: 0.004, right: 0.004)
                try graph.processBlock(block)
                left += channel(block)
                right += channel(block, 1)
            }
            let center: Float = radius == 5 ? 0.004 : 0.004 / (2 * sqrt(2))
            let side: Float = radius == 5 ? 0.008 : 0.004
            for i in [0, period / 2, period] {
                #expect(abs(left[i] - center) < 1e-7 && abs(right[i] - center) < 1e-7)
            }
            #expect(abs(left[period / 4]) < 1e-7 && abs(right[period / 4] - side) < 1e-7)
            #expect(abs(right[3 * period / 4]) < 1e-7 && abs(left[3 * period / 4] - side) < 1e-7)
            #expect(abs(left.max()! - side) < 1e-7 && abs(right.max()! - side) < 1e-7)
            graph.resetSurroundPhase()
            let resumed = try stereo(left: 0.004, right: 0.004)
            try graph.processBlock(resumed)
            #expect(channel(resumed) == Array(left.prefix(512)))
            #expect(channel(resumed, 1) == Array(right.prefix(512)))
            #expect(graph.convolutionFrames == 0 && !graph.bypassed)
            let loud = try stereo(left: 1, right: 1)
            try graph.processBlock(loud)
            #expect((channel(loud) + channel(loud, 1)).allSatisfy { abs($0) <= 0.990001 })
        }
    }

    @Test("跨采样率重建保留环绕相位，并以新采样率继续推进")
    func surroundRoute() throws {
        var settings = SoundEffects()
        settings.surroundEnabled = true
        settings.surroundSpeed = 1
        settings.surroundRadius = 8
        let old = try SoundEffectGraph(settings: settings, sampleRate: 44_100)
        for _ in 0..<12 { try old.processBlock(stereo(rate: 44_100)) }
        let next = try old.rebuilt(for: route(48_000, id: 2))
        #expect(next.settings == settings)
        let block = try stereo(left: 0.004)
        try next.processBlock(block)
        for i in [0, 511] {
            let elapsed = 6144.0 / 44_100 + Double(i) / 48_000
            let phase = 2 * Double.pi * elapsed / 0.72
            let gain = 0.004 / max(1, 0.8 * sqrt(1 + pow(cos(phase), 2)))
            #expect(abs(Double(channel(block)[i]) - gain * cos(phase)) < 1e-7)
            #expect(abs(Double(channel(block, 1)[i]) - gain * sin(phase)) < 1e-7)
        }
    }

    @Test("16 种直接 DSP 组合，切换预设后无旧尾音，关闭后不再执行 FFT")
    func combinations() throws {
        var graph = try SoundEffectGraph(settings: SoundEffects(), sampleRate: 44_100)
        for mask in (0..<16).reversed() {
            var settings = SoundEffects()
            if mask & 1 != 0 { settings.equalizer = .builtIn[2] }
            if mask & 2 != 0 { settings.reverb = .registered[mask % 2] }
            if mask & 4 != 0 { settings.pan = 0.3 }
            settings.spectrumEnabled = mask & 8 != 0
            let prepared = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
            graph = prepared
            let block = try stereo(rate: 44_100)
            try graph.processBlock(block)
            #expect(channel(block).allSatisfy { $0 == 0 } && channel(block, 1).allSatisfy { $0 == 0 })
            block.floatChannelData![0][0] = 0.1
            try graph.processBlock(block)
            #expect(channel(block).allSatisfy { $0.isFinite })
            #expect(graph.bypassed == (mask == 0))
            #expect(graph.convolutionFrames == (mask & 2 != 0 ? 1024 : 0))
            #expect(graph.spectrumTransforms == (mask & 8 != 0 ? 4 : 0))
        }
        #expect(graph.processedFrames == 0 && graph.spectrum() == nil)
        #expect(throws: LocalAudioError.invalidPCM) { try graph.processBlock(stereo(511, rate: 44_100)) }
        #expect(throws: LocalAudioError.invalidPCM) { try graph.processBlock(stereo()) }
    }
}

extension OfflineSoundEffectTests {
    @Test("换路后渲染至混响排空，核对变速时长、双声道、静音及音量比例")
    func routeWithTimePitch() throws {
        var settings = configured()
        settings.rate = 1.5
        settings.semitones = 7
        // 保留四路混响，使尾音低于识别干声时长的能量门限。
        settings.reverb?.wetGain = 0.2
        let source = try SoundEffectGraph(settings: settings, sampleRate: 44_100, impulseDirectory: impulseDirectory)
        let graph = try source.rebuilt(for: route(48_000, id: 2))
        #expect(graph.settings == settings)
        let control = try SoundEffectGraph(settings: settings, sampleRate: 48_000, impulseDirectory: impulseDirectory)
        control.setMuted(false)
        try control.setVolume(1)
        for target in [graph, control] {
            let input = try stereo(96_000)
            for frame in 0..<96_000 {
                let sample = Float(0.03 * sin(2 * Double.pi * 440 * Double(frame) / 48_000))
                input.floatChannelData![0][frame] = sample
                input.floatChannelData![1][frame] = sample * 0.5
            }
            try target.startOffline(input: input)
        }
        let block = try stereo()
        var output = [[Float](), [Float]()]
        var reference = [[Float](), [Float]()]
        let n = SoundEffectGraph.blockSize
        // 预计 64,000 帧干声，另留完整 IR 和半秒的系统延迟及静默观察区。
        let blocks = (64_000 + graph.convolutionTailFrames + 24_000 + n - 1) / n
        for index in 0..<blocks {
            if index == 8 { graph.setMuted(false) }
            try graph.renderBlock(to: block)
            for ch in 0...1 { output[ch] += channel(block, ch) }
            try control.renderBlock(to: block)
            for ch in 0...1 { reference[ch] += channel(block, ch) }
        }
        #expect(graph.settings.outputGain == settings.volume)
        #expect(graph.convolutionFrames == blocks * n && graph.spectrumTransforms == 375)
        for ch in 0...1 {
            let signal = output[ch]
            let unity = reference[ch]
            #expect(signal.prefix(8 * n).allSatisfy { $0 == 0 })
            #expect(signal.allSatisfy { $0.isFinite && abs($0) <= settings.volume })
            #expect(unity.allSatisfy { $0.isFinite && abs($0) < 1 })
            let steady = 12_000..<48_000
            let rms = sqrt(unity[steady].reduce(Float(0)) { $0 + $1 * $1 } / Float(steady.count))
            try #require(rms > 0.001)
            let active = try activeRange(unity, minimumRMS: rms * 0.5)
            #expect(abs(Double(active.count) / 48_000 - 2 / 1.5) < 0.08)
            let resumed = try activeRange(signal, minimumRMS: rms * settings.volume * 0.5)
            #expect(abs(resumed.lowerBound - max(8 * n, active.lowerBound)) <= 480)
            #expect(abs(resumed.upperBound - active.upperBound) <= 480)
            let frequency = try steadyFrequency(signal, active: active)
            #expect(abs(frequency - 440 * exp2(7.0 / 12)) < 5)
            let audible = (8 * n)..<signal.count
            let energy = signal[audible].reduce(Float(0)) { $0 + $1 * $1 }
            let full = unity[audible].reduce(Float(0)) { $0 + $1 * $1 }
            #expect(abs(sqrt(energy / full) - settings.volume) < 0.001)
            let tailStart = active.upperBound + 4800
            try #require(tailStart + graph.convolutionTailFrames <= signal.count)
            let tail = signal[tailStart...].reduce(Float(0)) { $0 + $1 * $1 }
            #expect(tail > 1e-8 && tail < energy * 0.1)
            #expect(signal.suffix(4800).allSatisfy { abs($0) < 1e-7 })
        }
    }
}
