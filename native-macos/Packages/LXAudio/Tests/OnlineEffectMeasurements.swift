#if DEBUG
import AVFoundation
import Darwin
import Testing
@testable import LXAudio

private func residentBytes() throws -> UInt64 {
    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.size)
    let result = withUnsafeMutablePointer(to: &info) { ptr in
        ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
            task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
        }
    }
    guard result == KERN_SUCCESS else { throw LocalAudioError.failed("读取进程常驻内存失败 \(result)") }
    return info.resident_size
}

private func cpuMs() throws -> (user: Double, system: Double) {
    var usage = rusage()
    guard getrusage(RUSAGE_SELF, &usage) == 0 else { throw LocalAudioError.failed("读取进程 CPU 失败") }
    func ms(_ time: timeval) -> Double { Double(time.tv_sec) * 1000 + Double(time.tv_usec) / 1000 }
    return (ms(usage.ru_utime), ms(usage.ru_stime))
}

private func milliseconds(_ duration: Duration) -> Double {
    let parts = duration.components
    return Double(parts.seconds) * 1000 + Double(parts.attoseconds) / 1e15
}

@Suite("在线音效测量", .serialized, .timeLimit(.minutes(2)))
struct OnlineEffectMeasurements {
    // 单独过滤本套件采集进程指标，避免并发的其他套件计入。仅 TimePitch 留存信号做频率核对。
    @discardableResult
    private func measure(_ name: String, _ settings: SoundEffects, path: String = "/media.wav?effects",
                         clocked: Bool = false, slow: Bool = false) async throws -> [Float] {
        _ = effectWave
        _ = OnlineMemoryHTTP.wave
        let http = OnlineHTTPFixture()
        let player = http.player()
        var times = [Double]()
        var signal = [Float]()
        var audible = false
        var activeTail = false
        let mediaEnd = Int(ceil(96_013 / Double(settings.rate)))
        var frames = 0
        let base = try residentBytes()
        let cpu = try cpuMs()
        let start = ContinuousClock.now
        try await player.begin(settings, path: path)
        var peak = max(base, try residentBytes())
        var first: ContinuousClock.Instant?
        var origin: ContinuousClock.Instant?
        var process = 0.0
        while true {
            if clocked, let origin {
                try await Task.sleep(until: origin + .seconds(Double(frames) / 48_000), clock: .continuous)
            }
            var read = try await player.readEffects(waitForInput: !clocked || first == nil)
            if case .underrun = read {
                read = try await player.readEffects(waitForInput: true)
                origin = .now - .seconds(Double(frames) / 48_000)
            }
            if case .ended = read { break }
            guard case let .block(block) = read else { throw OnlinePlaybackError.interrupted }
            if first == nil {
                first = .now
                origin = first
            }
            peak = max(peak, try residentBytes())
            let stats = await player.effectMetrics
            let ms = try #require(stats.lastBlockMs)
            if block.frames == 512 { times.append(ms) }
            process += ms
            if block.samples.contains(where: { abs($0) > 1e-7 }) {
                audible = true
                if frames + block.frames > mediaEnd {
                    let offset = max(0, mediaEnd - frames) * Int(block.output.channels)
                    if block.samples.dropFirst(offset).contains(where: { abs($0) > 1e-7 }) { activeTail = true }
                }
            }
            if settings.usesTimePitch { signal += block.samples }
            frames += block.frames
        }
        let end = try cpuMs()
        let user = end.user - cpu.user, system = end.system - cpu.system
        let stats = await player.effectMetrics
        let media = await player.metrics
        let extra = http.requests.count - 1 - media.resumeRangeRequests
        let durationMs = Double(frames) / 48
        let ready = milliseconds(start.duration(to: try #require(first)))
        times.sort()
        func p(_ quantile: Double) -> Double { times[Int(ceil(Double(times.count) * quantile)) - 1] }
        try #require(!times.isEmpty)
        print("B06 \(name) frames=\(frames) blocks=\(times.count) GET=\(media.mediaRequests) extra=\(extra) " +
              "underrun=\(stats.underruns) peakPCM=\(stats.peakBufferedFrames) " +
              String(format: "user=%.3f sys=%.3f cpuRTF=%.5f process=%.3f RTF=%.5f RSS=%.3f first=%.3f p50=%.4f p95=%.4f max=%.4f",
                     user, system, (user + system) / durationMs, process, process / durationMs,
                     Double(peak - base) / 1_048_576, ready, p(0.5), p(0.95), p(1)))
        #expect(stats.outputFrames == frames && frames > 0)
        #expect(await player.pcm.frames == 96_013)
        #expect(media.sourceRequests == 1 && media.mediaRequests == http.requests.count && extra == 0)
        #expect(media.resumeRangeRequests == (path.hasPrefix("/interrupted") ? 1 : 0))
        #expect(stats.underruns == (slow ? 1 : 0))
        #expect(stats.peakBufferedFrames <= OnlineEffectPipeline.capacity)
        #expect(audible == !settings.muted)
        if settings.reverb != nil {
            #expect(activeTail)
            #expect(stats.convolutionFrames == (frames + 511) / 512 * 512)
        }
        if settings.spectrumEnabled { #expect(stats.spectrumTransforms > 0) }
        await player.cancel()
        return signal
    }

    @Test("逐项测量旁路、EQ、环绕、音量静音、频谱和 13 组真实 IR")
    func profiles() async throws {
        try await measure("旁路", .init())
        var eq = SoundEffects()
        eq.equalizer = .builtIn[0]
        try await measure("EQ", eq)
        var pan = SoundEffects()
        pan.surroundEnabled = true
        pan.surroundSpeed = 1
        try await measure("环绕", pan)
        var gain = SoundEffects()
        gain.volume = 0.25
        try await measure("音量", gain)
        gain.muted = true
        try await measure("静音", gain)
        var analyzer = SoundEffects()
        analyzer.spectrumEnabled = true
        try await measure("频谱", analyzer)
        try #require(ReverbPreset.registered.count == 13)
        for preset in ReverbPreset.registered {
            try await measure(preset.name, combined(preset))
        }
        try await measure("续传", combined(), path: "/interrupted?effects")
    }

    @Test("按 48 kHz 播放时钟拉取，正常和慢流分别零次和一次欠载")
    func paced() async throws {
        try await measure("正常时钟", combined(), clocked: true)
        try await measure("注入慢流", combined(), path: "/media.wav?effectsSlow", clocked: true, slow: true)
    }

    @Test("在线连续排程，手动渲染变速变调、EQ、混响、环绕和频谱至尾音排空")
    func onlineTimePitch() async throws {
        var description = AudioComponentDescription()
        print("B06 AudioComponentCount=\(AudioComponentCount(&description))")
        var settings = combined(.registered[2])
        settings.rate = 1.5
        settings.semitones = 7
        settings.surroundSpeed = 50
        settings.reverb?.wetGain = 0.2
        let stereo = try await measure("TimePitch", settings)
        let mediaEnd = Int(ceil(96_013 / Double(settings.rate)))
        try #require(stereo.count == 2 * 183_339)
        for (ch, hz) in [440.0, 330.0].enumerated() {
            let signal = stride(from: ch, to: stereo.count, by: 2).map { stereo[$0] }
            let active = try activeRange(signal, minimumRMS: 0.003)
            let frequency = try steadyFrequency(signal, active: active)
            print("B06 TimePitch ch=\(ch) active=\(active) firstActiveMs=\(Double(active.lowerBound) / 48) Hz=\(frequency)")
            #expect(abs(frequency - hz * exp2(7.0 / 12)) < 5)
            #expect(abs(active.count - mediaEnd) < 3840)
            #expect(active.lowerBound < 24_000)
            // 避开变速后的干声和系统起播延迟，确认仍有混响能量，最后 100 ms 已静默。
            let tailStart = max(mediaEnd, active.upperBound) + 4800
            try #require(tailStart < signal.count - 4800)
            let energy = signal[tailStart...].reduce(Float(0)) { $0 + $1 * $1 }
            #expect(energy > 1e-8)
            #expect(signal.suffix(4800).allSatisfy { abs($0) < 1e-7 })
        }
    }
}
#endif
