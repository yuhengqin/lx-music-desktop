#if DEBUG
import AVFoundation
import Testing
@testable import LXAudio
import LXNetwork

func signal(rate: Int, frames: Int, headerOnly: Bool = false, channels: Int = 2) -> Data {
    var wave = Data("RIFF".utf8)
    func add<T: FixedWidthInteger>(_ value: T) {
        withUnsafeBytes(of: value.littleEndian) { wave.append(contentsOf: $0) }
    }
    let width = channels * 2
    add(UInt32(frames * width + 36))
    wave.append(contentsOf: "WAVEfmt ".utf8)
    add(UInt32(16))
    add(UInt16(1))
    add(UInt16(channels))
    add(UInt32(rate))
    add(UInt32(rate * width))
    add(UInt16(width))
    add(UInt16(16))
    wave.append(contentsOf: "data".utf8)
    add(UInt32(frames * width))
    if !headerOnly {
        precondition(channels == 2)
        for i in 0..<frames {
            let phase = Double(i) * 2 * .pi / Double(rate)
            add(Int16(1000 * sin(phase * 440)))
            add(Int16(800 * sin(phase * 330)))
        }
    }
    return wave
}

let effectWave = signal(rate: 48_000, frames: 96_013)
let signalTail = signal(rate: 48_000, frames: 16_384 + 13)
let effectWave44 = signal(rate: 44_100, frames: 88_200)
let excessiveWaveHeader = signal(rate: 48_000, frames: 1_310_720, headerOnly: true)

func effectRoute(_ rate: Double = 48_000, channels: UInt32 = 2) -> AudioOutputBinding {
    let device = AudioOutputDevice(id: 7, uid: "test", name: "模拟", outputChannels: channels,
                                   sampleRate: rate, transport: .usb, isSystemDefault: false)
    return AudioOutputBinding(device: device, channels: channels, followsSystemDefault: false,
                              isMaxOutputChannelCount: true)
}

func combined(_ preset: ReverbPreset = .registered[6]) -> SoundEffects {
    var settings = SoundEffects()
    settings.equalizer = .builtIn[0]
    settings.reverb = preset
    settings.surroundEnabled = true
    settings.surroundSpeed = 1
    settings.spectrumEnabled = true
    settings.volume = 0.55
    return settings
}

extension OnlineStreamPlayer {
    func begin(_ settings: SoundEffects = .init(), path: String = "/media.wav?effects",
               output: AudioOutputBinding = effectRoute(), options: OnlinePlaybackOptions = .init(),
               directory: URL? = impulseDirectory) throws {
        let song = try OnlineSong()
        try selectWithEffects(song.intent, primary: song.request, options: options, settings: settings,
                              output: output, impulseDirectory: directory) { _ in try song.result(path) }
    }

    func nextBlock() async throws -> OnlineEffectBlock {
        guard case let .block(block) = try await readEffects(waitForInput: true)
        else { throw OnlinePlaybackError.interrupted }
        return block
    }

    // 仅测试收集完整结果作逐样本比较。生产路径每次只交付一个块。
    func collect() async throws -> [Float] {
        var output = [Float]()
        while true {
            switch try await readEffects(waitForInput: true) {
            case .block(let block): output += block.samples
            case .ended: return output
            default: throw OnlinePlaybackError.interrupted
            }
        }
    }
}

private func reference(_ wave: Data) -> [Float] {
    wave.dropFirst(44).withUnsafeBytes { bytes in
        stride(from: 0, to: bytes.count, by: 2).map {
            Float(bytes.loadUnaligned(fromByteOffset: $0, as: Int16.self)) / 32768
        }
    }
}

@Suite("在线音效", .timeLimit(.minutes(1)))
struct OnlineEffectTests {
    @Test("满队列停止接收，直通逐样本一致，短尾块无补零泄露")
    func bypass() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        try await player.begin()
        try await eventually { await player.bufferedFrames == OnlineEffectPipeline.capacity }
        let before = await player.metrics
        #expect(before.bytesReceived == 44 + OnlineEffectPipeline.capacity * 4)
        #expect(before.bytesReceived < effectWave.count)
        let samples = try await player.collect()
        #expect(samples == reference(effectWave))
        let stats = await player.effectMetrics
        #expect(stats.peakBufferedFrames == 32_768 && stats.outputFrames == 96_013)
        #expect(stats.convolutionFrames == 0 && stats.spectrumTransforms == 0 && stats.underruns == 0)
        #expect(await player.pcm.frames == 96_013)
        #expect(http.requests.count == 1)
        guard case .ended = try await player.readEffects() else {
            Issue.record("EOF 被误判为欠载")
            return
        }
        #expect(await player.effectMetrics.underruns == 0)
    }

    @Test("中途断在半帧，Range 续传后与连续处理含尾音逐样本相同")
    func resume() async throws {
        let control = OnlineHTTPFixture().player()
        try await control.begin(combined())
        let reference = try await control.collect()
        let http = OnlineHTTPFixture()
        let player = http.player()
        var options = OnlinePlaybackOptions()
        options.highWaterFrames = 1024
        try await player.begin(combined(), path: "/interrupted?effects", options: options)
        let first = try await player.nextBlock()
        #expect(first.samples.contains { $0 != 0 })
        let output = first.samples + (try await player.collect())
        #expect(output == reference)
        let metrics = await player.metrics
        #expect(metrics.resumeRangeRequests == 1 && metrics.duplicateBytes == 0 && metrics.bytesReceived == effectWave.count)
        #expect(http.requests.map(\.range) == [nil, "bytes=8193-"])
        #expect(await player.effectMetrics.convolutionFrames == control.effectMetrics.convolutionFrames)
    }

    @Test("连续两次定位取消旧 Range，静默区无旧尾音，随后与全新图一致")
    func seek() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        var options = OnlinePlaybackOptions()
        let id = UUID().uuidString
        options.headers["X-Test"] = id
        try await player.begin(combined(), path: "/media.wav?effectsHold", options: options)
        for _ in 0..<6 { _ = try await player.nextBlock() }
        try await player.seek(toByte: 4140)
        try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(id) } }
        _ = OnlineMemoryHTTP.stopped.withLock { $0.remove(id) }
        let block = try await player.nextBlock()
        #expect(block.samples.contains { abs($0) > 1e-4 })
        try await player.seek(toByte: 44 + 48_000 * 4)
        try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(id) } }
        let samples = try await player.collect()
        #expect(samples.prefix(2048).allSatisfy { $0 == 0 })
        let graph = try SoundEffectGraph(settings: combined(), sampleRate: 48_000, impulseDirectory: impulseDirectory)
        let expected = reference(effectWave)
        for index in 0..<6 {
            let input = try stereo()
            if index >= 2 {
                for i in 0..<512 {
                    let base = (48_000 + index * 512 + i) * 2
                    input.floatChannelData![0][i] = expected[base]
                    input.floatChannelData![1][i] = expected[base + 1]
                }
            }
            try graph.processBlock(input)
            for ch in 0...1 {
                let values = (0..<512).map { samples[index * 1024 + 2 * $0 + ch] }
                #expect(values == channel(input, ch))
            }
        }
        #expect(await player.pcm.frames == 48_013)
        #expect(http.requests.map(\.range) == [nil, "bytes=4140-", "bytes=192044-"])
    }

    @Test("首字节延迟和中途耗尽各计一次，恢复无旧块，正常 EOF 不计")
    func shortage() async throws {
        for path in ["/delayed?effects", "/media.wav?effectsSlow"] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            try await player.begin(path: path)
            var samples = [Float]()
            if path.contains("Slow") {
                for _ in 0..<8 { samples += try await player.nextBlock().samples }
            }
            for _ in 0..<3 {
                guard case .underrun = try await player.readEffects() else {
                    Issue.record("未报告欠载")
                    return
                }
            }
            samples += try await player.collect()
            #expect(samples == reference(effectWave))
            #expect(await player.effectMetrics.underruns == 1)
            #expect(http.requests.count == 1)
        }
    }

    @Test("下载及等待输入均可取消，满缓冲等待生产者也被释放")
    func cancellation() async throws {
        for path in ["/timeout", "/media.wav?effectsHold"] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            let id = UUID().uuidString
            var options = OnlinePlaybackOptions()
            options.headers["X-Test"] = id
            try await player.begin(combined(), path: path, options: options)
            if path == "/timeout" {
                try await eventually { OnlineMemoryHTTP.hanging.withLock { $0.contains(id) } }
            } else {
                _ = try await player.nextBlock()
                try await eventually { await player.bufferedFrames == OnlineEffectPipeline.capacity }
            }
            if path == "/timeout" {
                let waiter = Task { try await player.readEffects(waitForInput: true) }
                try await Task.sleep(for: .milliseconds(10))
                await player.cancel()
                await #expect(throws: CancellationError.self) { try await waiter.value }
            } else {
                await player.cancel()
            }
            try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(id) } }
            #expect(await player.state == .cancelled)
            #expect(await player.bufferedFrames == 0)
            #expect(await player.effectSettings == nil)
            #expect(http.requests.count == 1)
        }
    }

    @Test("满缓冲停止拉取后，传输截止会释放生产者并报告超时")
    func fullBufferTimeout() async throws {
        for pause in [false, true] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            var options = OnlinePlaybackOptions()
            options.timeoutMs = 500
            let id = UUID().uuidString
            options.headers["X-Test"] = id
            try await player.begin(path: "/media.wav?effectsHold", options: options)
            try await eventually { await player.bufferedFrames == OnlineEffectPipeline.capacity }
            if pause { await player.pause() }
            try await eventually { await player.state == .failed }
            await player.waitForDownload()
            #expect(await player.failure == .request(.timeout))
            await #expect(throws: OnlinePlaybackError.request(.timeout)) { try await player.readEffects() }
            #expect(await player.bufferedFrames == 0)
            #expect(await player.effectSettings == nil)
            #expect(await player.events.last == .failed)
            #expect(http.requests.count == 1)
            try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(id) } }
        }
    }

    @Test("仅 44 字节首部即拒绝八声道和越界采样率，无需拉取 PCM")
    func unsupportedHeader() async throws {
        for path in ["effects8ch", "effectsLow", "effectsHigh"] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            var options = OnlinePlaybackOptions()
            options.timeoutMs = 1000
            try await player.begin(path: "/media.wav?" + path, options: options)
            await player.waitForDownload()
            #expect(await player.failure == .invalidWAV)
            #expect(await player.state == .failed)
            #expect(await player.effectMetrics.peakBufferedFrames == 0)
            #expect(await player.metrics.bytesReceived <= 44)
            #expect(http.requests.count == 1)
        }
    }

    @Test("延迟完成回执不误报欠载，低于高水位的短流和末块均可在 EOF 前交付")
    func delayedCompletion() async throws {
        for (path, blocks) in [("effectsShort", 0), ("effectsTail", 32)] {
            let player = OnlineHTTPFixture().player()
            var options = OnlinePlaybackOptions()
            let id = UUID().uuidString
            options.headers["X-Test"] = id
            defer { OnlineMemoryHTTP.finishResponse(id) }
            try await player.begin(path: "/media.wav?" + path, options: options)
            for _ in 0..<blocks { _ = try await player.nextBlock() }
            try await eventually { await player.bufferedFrames == 13 }
            guard case let .block(last) = try await player.readEffects() else {
                Issue.record("未交付最后一块")
                return
            }
            #expect(last.frames == 13)
            guard case .awaitingEnd = try await player.readEffects() else {
                Issue.record("未等待 HTTP 完成回执")
                return
            }
            OnlineMemoryHTTP.finishResponse(id)
            #expect(try await player.collect().isEmpty)
            #expect(await player.effectMetrics.underruns == 0)
            #expect(await player.state == .ended)
        }
    }

    @Test("换路保留配置和媒体位置，不重发请求，静音后恢复")
    func routeChange() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        var settings = combined()
        try await player.begin(settings, path: "/media.wav?effects44", output: effectRoute(44_100))
        let initial = try await player.nextBlock()
        #expect(initial.output.device.sampleRate == 44_100 && initial.samples.contains { $0 != 0 })
        #expect(await player.spectrum?.count == 128)
        settings.volume = 0.25
        settings.muted = true
        try await player.setEffectVolume(0.25, muted: true)
        await #expect(throws: AudioDeviceError.invalidFormat) { try await player.switchEffectOutput(to: effectRoute(.nan)) }
        let output = effectRoute(48_000, channels: 4)
        try await player.switchEffectOutput(to: output)
        #expect(await player.effectSettings == settings)
        let muted = try await player.nextBlock()
        #expect(muted.output == output && muted.samples.allSatisfy { $0 == 0 })
        try await player.setEffectVolume(0.25, muted: false)
        let rest = try await player.collect()
        #expect(rest.contains { $0 != 0 })
        #expect(rest.enumerated().allSatisfy { $0.offset % 4 < 2 || $0.element == 0 })
        let expected = Int(ceil((88_200.0 - 512) * 48_000 / 44_100))
        #expect(rest.count / 4 + 512 == expected + 36_000 + 47_999)
        #expect(await player.pcm.frames == 88_200)
        #expect(http.requests.count == 1)
    }

    @Test("换路或新图准备失败后，旧图的媒体位置、延迟线和 GET 保持不变")
    func failedRoute() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let control = OnlineHTTPFixture().player()
        let settings = combined()
        try await player.begin(settings)
        try await control.begin(settings)
        for _ in 0..<3 {
            let expected = try await control.nextBlock()
            #expect(try await player.nextBlock().samples == expected.samples)
        }
        await #expect(throws: AudioDeviceError.invalidFormat) {
            try await player.switchEffectOutput(to: effectRoute(48_000, channels: 0))
        }
        await #expect(throws: SoundEffectError.missingImpulse(settings.reverb!.fileName)) {
            try await player.begin(settings, output: effectRoute(44_100), directory: nil)
        }
        let next = try await player.nextBlock()
        #expect(next.output == effectRoute())
        #expect(try await control.nextBlock().samples == next.samples)
        #expect(await player.pcm.frames == 2048)
        #expect(await player.state == .playing)
        #expect(http.requests.count == 1)
        await control.cancel()
        await player.cancel()
    }

    @Test("TimePitch 定位重建引擎，旧排程不泄入静默区，双声道在新位置恢复")
    func timePitchSeek() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        var settings = SoundEffects()
        settings.rate = 1.5
        settings.semitones = 7
        do {
            try await player.begin(settings, path: "/media.wav?effectsPitchSeek")
        } catch {
            #expect(http.requests.isEmpty)
            #expect(await player.state == .idle)
            throw error
        }
        var before = [Float]()
        for _ in 0..<24 { before += try await player.nextBlock().samples }
        #expect(before.contains { abs($0) > 0.001 })
        await #expect(throws: AudioDeviceError.invalidFormat) {
            try await player.switchEffectOutput(to: effectRoute(.nan))
        }
        let next = try await player.nextBlock()
        #expect(next.output == effectRoute() && next.samples.contains { abs($0) > 0.001 })
        #expect(http.requests.count == 1)
        try await player.seek(toByte: 44 + 48_000 * 4)
        let output = try await player.collect()
        try #require(output.count == 2 * (32_009 + 24_000))
        // 前 2048 帧严格为零（无旧排程泄漏）；第 3377 帧起出现约 2.1e-5（-93.6 dBFS）的 TimePitch overlap=8 前瞻预振铃。
        #expect(output.prefix(2048 * 2).allSatisfy { abs($0) < 1e-7 })
        #expect(output.prefix(4096 * 2).allSatisfy { abs($0) < 1e-4 })
        for ch in 0..<2 {
            #expect(stride(from: 6400 * 2 + ch, to: output.count, by: 2).contains { abs(output[$0]) > 0.001 })
        }
        #expect(await player.pcm.frames == 48_013)
        #expect(await player.effectSettings == settings)
        #expect(http.requests.map(\.range) == [nil, "bytes=192044-"])
    }

    @Test("非整数换采样率跨块续接，单声道与独立插值参考逐帧对齐")
    func resampling() async throws {
        let player = OnlineHTTPFixture().player()
        try await player.begin(path: "/media.wav?effects44", output: effectRoute(44_100))
        _ = try await player.nextBlock()
        try await player.switchEffectOutput(to: effectRoute(48_000, channels: 1))
        let output = try await player.collect()
        let input = reference(effectWave44)
        try #require(output.count == Int(ceil((88_200.0 - 512) * 48_000 / 44_100)))
        var error: Float = 0
        for i in output.indices {
            let x = Double(i) * 44_100 / 48_000
            let frame = 512 + Int(x)
            func mono(_ index: Int) -> Float { (input[index * 2] + input[index * 2 + 1]) / 2 }
            let a = mono(frame), b = mono(min(88_199, frame + 1))
            error = max(error, abs(output[i] - (a + (b - a) * Float(x - floor(x)))))
        }
        #expect(error < 1e-7)
    }

    @Test("换路和非整比采样到达精确终点，双声道无重复帧或越界")
    func exactMediaEnd() throws {
        try verifyResampling(rate: 32_000, frames: 512, routes: [96_000, 48_000], expected: 1024)
        try verifyResampling(rate: 8001, frames: 10_668, routes: [48_000], expected: 64_000)
    }

    @Test("连续换路保留分数相位，源耗尽后仅送零排空 EQ")
    func fractionalRoutes() throws {
        let routes = [96_000, 32_000, 48_000, 96_000, 32_000, 48_000]
        try verifyResampling(rate: 32_000, frames: 2048, routes: routes, expected: 3072)
        var settings = SoundEffects()
        settings.equalizer = .builtIn[0]
        var wav = OnlineWAV()
        try wav.append(signal(rate: 32_000, frames: 512))
        let first = try OnlineEffectPipeline(settings, output: effectRoute(96_000), directory: nil)
        try #require(try first.pull(&wav)?.frames == 512)
        let second = try first.rerouted(to: effectRoute())
        try #require(try second.pull(&wav)?.frames == 512)
        #expect(wav.available == 0)
        var tail = 0
        while let block = try second.pull(&wav) { tail += block.frames }
        #expect(tail == 36_000)
        #expect(wav.pcm.frames == 512)
    }

    private func verifyResampling(rate: Int, frames: Int, routes: [Int], expected: Int) throws {
        let data = signal(rate: rate, frames: frames)
        var wav = OnlineWAV()
        try wav.append(data)
        let input = reference(data)
        var pipeline = try OnlineEffectPipeline(.init(), output: effectRoute(Double(routes[0])), directory: nil)
        var delivered = 0
        var error: Float = 0
        // 输出采样率均整除 96 kHz，以整数时钟独立计算插值位置。
        var ticks = 0
        for (index, output) in routes.enumerated() {
            if index > 0 { pipeline = try pipeline.rerouted(to: effectRoute(Double(output))) }
            while let block = try pipeline.pull(&wav) {
                for i in 0..<block.frames {
                    let frame = ticks / 96_000
                    guard frame < frames else {
                        Issue.record("在媒体终点后多输出了一帧")
                        return
                    }
                    let fraction = Float(ticks % 96_000) / 96_000
                    for ch in 0..<2 {
                        let a = input[frame * 2 + ch]
                        let b = input[min(frames - 1, frame + 1) * 2 + ch]
                        error = max(error, abs(block.samples[i * 2 + ch] - (a + (b - a) * fraction)))
                    }
                    ticks += rate * (96_000 / output)
                }
                delivered += block.frames
                if index < routes.count - 1 { break }
            }
        }
        #expect(error < 1e-7)
        #expect(delivered == expected)
        #expect(wav.available == 0)
        #expect(wav.pcm.frames == Int64(frames))
    }

    @Test("损坏、超限声明、缺失 IR、非法 PCM 与不可满足的水位可诊断")
    func invalid() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let settings = combined()
        await #expect(throws: SoundEffectError.missingImpulse(settings.reverb!.fileName)) {
            try await player.begin(settings, directory: nil)
        }
        var options = OnlinePlaybackOptions()
        options.highWaterFrames = 32_769
        await #expect(throws: ScriptHTTPError.invalidOptions) { try await player.begin(options: options) }
        #expect(http.requests.isEmpty)
        let cases: [(String, OnlinePlaybackError)] = [
            ("/media.wav?effectsBad", .invalidWAV), ("/media.wav?effectsLimit", .request(.tooLarge)),
            ("/media.wav?large", .request(.tooLarge)), ("/media.wav?truncated", .invalidWAV),
        ]
        for (path, error) in cases {
            try await player.begin(settings, path: path)
            await #expect(throws: error) { try await player.readEffects(waitForInput: true) }
            #expect(await player.state == .failed)
        }
        for bad in [Float.nan, .infinity, -.infinity] {
            let buffer = try stereo(right: bad)
            #expect(throws: LocalAudioError.invalidPCM) {
                try OnlineEffectPipeline.interleave(buffer, frames: 512, output: effectRoute())
            }
        }
    }
}
#endif
