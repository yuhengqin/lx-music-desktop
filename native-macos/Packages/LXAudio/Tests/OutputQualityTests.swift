#if DEBUG
import AVFoundation
import CryptoKit
import Testing
@testable import LXAudio

private func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

// 每项独立导出，组件缺失时仍能取得交接、EQ 和 IR 的原始结果。
private func export(_ name: String, _ value: Any) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("B07 \(name) \(String(decoding: data, as: UTF8.self))")
    guard let path = ProcessInfo.processInfo.environment["LX_B07_OUT"] else { return }
    try #require(path.hasPrefix("/"))
    let directory = URL(fileURLWithPath: path).standardizedFileURL
    var existing = directory
    while !FileManager.default.fileExists(atPath: existing.path) { existing.deleteLastPathComponent() }
    let target = existing.resolvingSymlinksInPath().path.lowercased() + "/" +
        directory.pathComponents.dropFirst(existing.pathComponents.count).joined(separator: "/").lowercased() + "/"
    try #require(!target.contains("/library/application support/lx-music-desktop/"))
    try #require(!target.contains("/lx-music-desktop/dist/") && !target.contains("/lx-music-desktop/build/"))
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try data.write(to: directory.appending(path: "b07_\(name).json"), options: .atomic)
}

private func timing(_ samples: [Double]) -> [String: Any] {
    let ordered = samples.sorted()
    func p(_ q: Double) -> Double { ordered[Int(ceil(Double(ordered.count) * q)) - 1] }
    return ["ms": samples, "p50": p(0.5), "p95": p(0.95), "max": p(1)]
}

private func elapsed(_ start: UInt64) -> Double {
    Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
}

// 只统计拼接样本中与接缝相连的静音帧。调用者没有排程的墙钟时间不会出现在这里。
private func seamSilence(_ left: [Float], _ right: [Float]) -> Double {
    let before = left.reversed().prefix { abs($0) < 1e-7 }.count
    let after = right.prefix { abs($0) < 1e-7 }.count
    return Double(before + after) / 8
}

private struct Levels {
    var peak: Float = 0
    var clips = 0
    var maxDelta: Float = 0
    var previous: Float?

    mutating func add(_ samples: [Float]) throws {
        guard samples.allSatisfy(\.isFinite) else { throw LocalAudioError.invalidPCM }
        for sample in samples {
            peak = max(peak, abs(sample))
            if abs(sample) > 1 { clips += 1 }
            if let previous { maxDelta = max(maxDelta, abs(sample - previous)) }
            previous = sample
        }
    }
}

private func prepared() async throws -> OnlineStreamPlayer {
    let player = OnlineHTTPFixture().player()
    try await player.begin(path: "/media.wav", output: effectRoute(8000, channels: 1))
    try await eventually { await player.state == .ready }
    return player
}

@Suite("B07 输出质量", .serialized, .timeLimit(.minutes(2)))
struct OutputQualityTests {
    @Test("分析器校准，区分削波、静音、过零和正常满幅")
    func calibration() throws {
        var levels = Levels()
        try levels.add([-1, 1, -1.125, 1.25])
        #expect(levels.clips == 2 && levels.peak == 1.25 && levels.maxDelta == 2.375)
        #expect(throws: LocalAudioError.invalidPCM) { try levels.add([.nan]) }
        #expect(seamSilence([1, 0, 0], [0, 0, -1]) == 0.5)
        #expect(seamSilence([-0.1], [0.1]) == 0)
        var signal = [Float](repeating: 0, count: 4800)
        signal += (0..<96_000).map { Float(0.2 * sin(2 * Double.pi * 440 * Double($0) / 48_000)) }
        signal += [Float](repeating: 0, count: 4800)
        let stats = try analyze(signal, expected: 440, rate: 1)
        #expect(stats["onsetMs"] as? Double == 100 && stats["durationMs"] as? Double == 2000)
        #expect(abs(try #require(stats["errorHz"] as? Double)) < 0.001)
        #expect(try #require(stats["fitSNRdB"] as? Double) > 100)
    }

    @Test("24 次在线 PCM 交接，含定位、自然结束和手动接管")
    func switches() async throws {
        let wave = OnlineMemoryHTTP.wave
        let source = wave.dropFirst(44).withUnsafeBytes { bytes in
            bytes.bindMemory(to: Int16.self).map { Float($0) / 32768 }
        }
        var levels = Levels()
        var waits = [Double](), seams = [Float](), seeks = [Double](), silence = [Double]()
        var overlap = 0, interruptions = 0, underruns = 0, frames = 0
        var player = try await prepared()
        var current = try await player.nextBlock()
        for i in 0..<24 {
            let next = try await prepared()
            let natural = i % 3 == 1
            var segment = current.samples
            let end = natural ? source.count : 88_064
            while segment.count < end { segment += try await player.nextBlock().samples }
            try #require(segment.count == end)
            if !segment.elementsEqual(source.prefix(end)) { interruptions += 1 }
            try levels.add(segment)
            frames += segment.count
            if i % 3 == 2 {
                let cursor = 120_000
                let start = DispatchTime.now().uptimeNanoseconds
                try await player.seek(toByte: 44 + 2 * cursor)
                var after = try await player.nextBlock().samples
                seeks.append(elapsed(start))
                for _ in 1..<8 { after += try await player.nextBlock().samples }
                try #require(after.count == 4096)
                if !after.elementsEqual(source[cursor..<(cursor + 4096)]) { interruptions += 1 }
                try levels.add(after)
                frames += after.count
                segment = after
            }
            let events = await player.events
            #expect(events.filter { $0 == .started }.count == 1)
            interruptions += events.filter { $0 == .failed || $0 == .cancelled }.count
            underruns += await player.effectMetrics.underruns
            let start = DispatchTime.now().uptimeNanoseconds
            if natural {
                guard case .ended = try await player.readEffects(waitForInput: true) else {
                    throw OnlinePlaybackError.interrupted
                }
            } else {
                await player.cancel()
            }
            current = try await next.nextBlock()
            waits.append(elapsed(start))
            // 向旧实例再次请求同一输出时隙，若仍能产出 PCM 就有双曲渲染。
            do {
                switch try await player.readEffects() {
                case .block: overlap += 1
                case .ended where natural: break
                default: throw OnlinePlaybackError.interrupted
                }
            } catch is CancellationError where !natural {
                #expect(await player.state == .cancelled)
            }
            let previous = try #require(levels.previous)
            let first = try #require(current.samples.first)
            seams.append(abs(first - previous))
            silence.append(seamSilence(segment, current.samples))
            player = next
        }
        try levels.add(current.samples)
        #expect(current.samples.elementsEqual(source.prefix(current.frames)))
        frames += current.frames
        await player.cancel()
        #expect(overlap == 0 && interruptions == 0 && underruns == 0 && levels.clips == 0)
        #expect(silence.allSatisfy { $0 == 0 })
        try export("switches", ["sha256": digest(wave), "frames": frames, "pull": timing(waits),
            "seamSilence": timing(silence),
            "seek": timing(seeks), "seams": seams, "maxSeam": try #require(seams.max()),
            "maxDelta": levels.maxDelta, "peak": levels.peak, "clips": levels.clips,
            "overlap": overlap, "interruptions": interruptions, "underruns": underruns])
    }

    @Test("B06 组合音效按 48 kHz 实时节拍非阻塞读取")
    func paced() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        try await player.begin(combined())
        var frames = 0
        var origin: ContinuousClock.Instant?
        var levels = Levels()
        while true {
            if let origin { try await Task.sleep(until: origin + .seconds(Double(frames) / 48_000)) }
            var read = try await player.readEffects(waitForInput: origin == nil)
            if case .underrun = read { read = try await player.readEffects(waitForInput: true) }
            if case .awaitingEnd = read { read = try await player.readEffects(waitForInput: true) }
            if case .ended = read { break }
            guard case .block(let block) = read else { throw OnlinePlaybackError.interrupted }
            if origin == nil { origin = .now }
            try levels.add(block.samples)
            frames += block.frames
        }
        let stats = await player.effectMetrics
        let metrics = await player.metrics
        let events = await player.events
        let interruptions = events.filter { [.failed, .cancelled, .waiting].contains($0) }.count
        #expect(interruptions == 0 && stats.underruns == 0 && metrics.resumeRangeRequests == 0)
        #expect(http.requests.count == 1 && events.last == .ended && stats.outputFrames == frames)
        #expect(levels.peak > 0 && levels.clips == 0 && stats.convolutionFrames > 0 && stats.spectrumTransforms > 0)
        try export("paced", ["frames": frames, "peak": levels.peak, "clips": levels.clips,
            "interruptions": interruptions, "underruns": stats.underruns, "requests": http.requests.count])
        await player.cancel()
    }

    @Test("九组十段 EQ 逐频点实测与级联理论响应")
    func equalizers() throws {
        let frequencies = EqualizerPreset.frequencies.map(Double.init)
        var input = [Float](repeating: 0, count: 65_536)
        for f in frequencies {
            for i in input.indices { input[i] += Float(0.00025 * sin(2 * .pi * f * Double(i) / 48_000)) }
        }
        var gains = [String: [Double]]()
        var worst = 0.0
        for preset in EqualizerPreset.builtIn {
            var settings = SoundEffects()
            settings.equalizer = preset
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
            for hz in frequencies {
                var x = 0.0, y = 0.0, expected = 0.0
                for (i, sample) in output.suffix(48_000).enumerated() {
                    let phase = 2 * .pi * hz * Double(i) / 48_000
                    x += Double(sample) * sin(phase)
                    y += Double(sample) * cos(phase)
                }
                for (center, gain) in zip(frequencies, preset.gains) {
                    let r = tan(.pi * hz / 48_000) / tan(.pi * center / 48_000)
                    let d = pow(1.4 * (r - 1 / r), 2), a = pow(10, gain / 20)
                    expected += 10 * log10((d + a) / (d + 1 / a))
                }
                let db = 20 * log10(hypot(x, y) / 6)
                gains[preset.name, default: []].append(db)
                worst = max(worst, abs(db - expected))
            }
        }
        #expect(gains.count == 9 && frequencies.count == 10 && worst < 0.01)
        try export("eq", ["frequencies": frequencies, "db": gains, "maxErrorDB": worst])
    }

    @Test("13 组纯湿卷积，左右分别激励，包含四声道交叉路径")
    func impulses() throws {
        var rows = [[String: Any]]()
        for preset in ReverbPreset.registered {
            let ir = try ImpulseResponse(preset: preset, directory: impulseDirectory, sampleRate: 48_000)
            var paths = [[String: Any]]()
            for input in 0...1 {
                let convolver = try PartitionedConvolver(ir)
                let block = try stereo()
                let data = block.floatChannelData!
                var output = [[Float](), [Float]()]
                for offset in stride(from: 0, to: ir.frames + 512, by: 512) {
                    for ch in 0...1 { data[ch].update(repeating: 0, count: 512) }
                    if offset == 0 { data[input][0] = 1 }
                    convolver.process(left: data[0], right: data[1], dry: 0, wet: 1)
                    for ch in 0...1 { output[ch] += channel(block, ch) }
                }
                for ch in 0...1 {
                    let signal = output[ch]
                    if ir.channels == 2 && ch != input {
                        #expect(signal.allSatisfy { abs($0) < 1e-7 })
                        continue
                    }
                    let reference = ir.pcm.floatChannelData![ir.channels == 2 ? ch : input * 2 + ch]
                    let last = try #require((0..<ir.frames).last { reference[$0] != 0 })
                    var levels = Levels()
                    try levels.add(signal)
                    let tail = signal[(last / 2)...last].reduce(0.0) { $0 + Double($1) * Double($1) }
                    let error = (0..<ir.frames).reduce(Float(0)) { max($0, abs(signal[$1] - reference[$1])) }
                    #expect(error < 1e-6 && tail > 0 && levels.clips == 0)
                    #expect(signal.dropFirst(last + 1).allSatisfy { abs($0) < 1e-7 })
                    let end = try #require(signal.lastIndex { abs($0) > 1e-7 })
                    paths.append(["input": input, "output": ch, "peak": levels.peak, "clips": levels.clips,
                                  "tailEnergy": tail, "lastActiveMs": Double(end) / 48, "maxError": error])
                }
            }
            rows.append(["file": preset.fileName, "frames": ir.frames, "channels": ir.channels, "paths": paths])
        }
        #expect(rows.count == 13)
        try export("ir", rows)
    }

    @Test("TimePitch 双声道对照", arguments: ["plus7", "preserve", "varispeed"])
    func timePitch(_ mode: String) throws {
        var description = AudioComponentDescription()
        let count = AudioComponentCount(&description)
        var settings = SoundEffects()
        settings.rate = mode == "plus7" ? 1 : 1.5
        settings.semitones = mode == "plus7" ? 7 : 0
        settings.preservesPitch = mode != "varispeed"
        let input = try stereo(96_000)
        let frequencies = [440, 330]
        var bytes = Data()
        for ch in 0...1 {
            for i in 0..<96_000 {
                let phase = 2 * Double.pi * Double(i * frequencies[ch] % 48_000) / 48_000
                input.floatChannelData![ch][i] = Float(0.2 * sin(phase))
            }
            bytes.append(channel(input, ch).withUnsafeBytes { Data($0) })
        }
        var report: [String: Any] = ["sha256": digest(bytes), "components": count, "mode": mode,
            "rate": settings.rate, "semitones": settings.semitones, "preservesPitch": settings.preservesPitch]
        do {
            let graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
            try graph.startOffline(input: input)
            let block = try stereo()
            var output = [[Float](), [Float]()]
            for _ in 0..<320 {
                try graph.renderBlock(to: block)
                for ch in 0...1 { output[ch] += channel(block, ch) }
            }
            report["channels"] = try frequencies.enumerated().map { ch, hz in
                let expected = Double(hz) * exp2(Double(settings.pitchCents) / 1200)
                return try analyze(output[ch], expected: expected, rate: Double(settings.rate))
            }
        } catch {
            report["error"] = String(describing: error)
            try export(mode, report)
            throw error
        }
        try export(mode, report)
    }

    // 与 Node 端一致，取中间一秒上升过零插值，再按实测频率最小二乘拟合正弦。
    private func analyze(_ samples: [Float], expected: Double, rate: Double) throws -> [String: Any] {
        var levels = Levels()
        try levels.add(samples)
        let signal = samples.map(Double.init)
        let active = stride(from: 0, through: signal.count - 480, by: 480).filter {
            signal[$0..<($0 + 480)].reduce(0.0) { $0 + $1 * $1 } > 480 * 0.032 * 0.032
        }
        let start = try #require(active.first)
        let end = try #require(active.last) + 480
        let duration = Double(end - start) / 48
        let ratio = Double(active.count * 480) / Double(end - start)
        try #require(end - start >= 48_000)
        let base = (start + end) / 2 - 24_000
        let center = Array(signal[base..<(base + 48_000)])
        var crossings = [Double]()
        for i in 1..<center.count where center[i - 1] <= 0 && center[i] > 0 {
            crossings.append(Double(i) - center[i] / (center[i] - center[i - 1]))
        }
        try #require(crossings.count > 1)
        let hz = Double(crossings.count - 1) * 48_000 / (crossings.last! - crossings[0])
        var ss = 0.0, cc = 0.0, sc = 0.0, xs = 0.0, xc = 0.0
        let omega = 2 * Double.pi * hz / 48_000
        for (i, x) in center.enumerated() {
            let s = sin(omega * Double(i)), c = cos(omega * Double(i))
            ss += s * s
            cc += c * c
            sc += s * c
            xs += x * s
            xc += x * c
        }
        let det = ss * cc - sc * sc
        let a = (xs * cc - xc * sc) / det, b = (xc * ss - xs * sc) / det
        var residual = 0.0, power = 0.0
        for (i, x) in center.enumerated() {
            let fit = a * sin(omega * Double(i)) + b * cos(omega * Double(i))
            residual += (x - fit) * (x - fit)
            power += fit * fit
        }
        #expect(abs(hz - expected) < 2 && abs(duration - 2000 / rate) < 80)
        #expect(end < samples.count - 480 && ratio >= 0.99 && levels.clips == 0)
        return ["hz": hz, "errorHz": hz - expected, "durationMs": duration, "onsetMs": Double(start) / 48,
                "peak": levels.peak, "clips": levels.clips, "maxDelta": levels.maxDelta, "activeRatio": ratio,
                "fitSNRdB": 10 * log10(power / residual)]
    }
}
#endif
