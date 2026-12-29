import AVFoundation
import Testing
import LXDomain
@testable import LXAudio

func synthesize(_ arguments: [String], to url: URL) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/opt/homebrew/bin/ffmpeg")
    process.arguments = ["-nostdin", "-v", "error", "-n"] + arguments + [url.path]
    try process.run()
    process.waitUntilExit()
    try #require(process.terminationStatus == 0)
}

private func knownReaderFailure(_ error: LocalAudioError, ext: String, encoder: String) -> Bool {
    guard ext == "ogg", encoder == "flac",
          case .decodeFailed(_, AVFoundationErrorDomain, -11800, -12780) = error else { return false }
    return true
}

// 仅适用于 48 kHz 双音调夹具，不放宽单音矩阵的 Seek 余量判据。
private func knownAlignment(_ delta: Int64, ext: String, encoder: String) -> Bool {
    switch (ext, encoder, delta) {
    case ("flac", "flac", 128), ("mp3", "libmp3lame", 576),
         ("ogg", "vorbis", -2512), ("ogg", "libopus", -1272): true
    default: false
    }
}

extension AudioIntegration {
    @Test("旧版节点未连接时把 Objective-C 异常转为播放错误")
    func legacyNodeFailure() {
        let node = AVAudioPlayerNode()
        #expect(throws: AudioDeviceError.nodePlaybackException) {
            try AudioNodePlayback.playLegacy(node)
        }
        #expect(!node.isPlaying)
    }

    @Test("旧版节点桥接可在离线图中起播，不连接物理设备")
    func legacyNodeOffline() throws {
        let engine = AVAudioEngine(), node = AVAudioPlayerNode()
        engine.attach(node)
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 512)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 512))
        buffer.frameLength = 512
        for channel in 0..<2 { buffer.floatChannelData![channel].update(repeating: 0.125, count: 512) }
        node.scheduleBuffer(buffer)
        try engine.start()
        defer { node.stop(); engine.stop() }
        try AudioNodePlayback.playLegacy(node)
        let output = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 512))
        #expect(try engine.renderOffline(512, to: output) == .success)
        #expect(output.frameLength == 512 && output.floatChannelData![0][256] > 0)
    }

    @Test("双音调 Reader 帧差按容器和编码隔离")
    func readerAlignment() {
        for (ext, encoder, frames) in [("flac", "flac", 24_128), ("mp3", "libmp3lame", 24_576),
                                       ("ogg", "vorbis", 21_488), ("ogg", "libopus", 22_728)] {
            let delta = Int64(frames - 24_000)
            #expect(knownAlignment(delta, ext: ext, encoder: encoder))
            #expect(!knownAlignment(delta + 1, ext: ext, encoder: encoder))
            #expect(!knownAlignment(delta, ext: "ogg", encoder: "flac"))
            #expect(!knownAlignment(delta, ext: "wav", encoder: "pcm_s16le"))
        }
    }

    @Test("双音调 Reader 仅放行 Ogg FLAC 的已知错误组合")
    func readerErrors() {
        func failure(_ domain: String, _ code: Int, _ cause: Int?) -> LocalAudioError {
            .decodeFailed(stage: "启动读取", domain: domain, code: code, underlying: cause)
        }
        let known = failure(AVFoundationErrorDomain, -11800, -12780)
        #expect(knownReaderFailure(known, ext: "ogg", encoder: "flac"))
        #expect(!knownReaderFailure(known, ext: "flac", encoder: "flac"))
        #expect(!knownReaderFailure(known, ext: "ogg", encoder: "vorbis"))
        for error in [failure(NSOSStatusErrorDomain, -11800, -12780), failure(AVFoundationErrorDomain, -11801, -12780),
                      failure(AVFoundationErrorDomain, -11800, -66681), failure(AVFoundationErrorDomain, -11800, nil),
                      .noFrames, .invalidPCM] {
            #expect(!knownReaderFailure(error, ext: "ogg", encoder: "flac"))
        }
    }

    @Test("双音调中点定位", .enabled(if: fixtures != nil), arguments: [
        ("wav", "pcm_s16le"), ("flac", "flac"), ("m4a", "aac"), ("mp3", "libmp3lame"),
        ("ogg", "vorbis"), ("ogg", "libopus"), ("ogg", "flac"),
    ])
    func segmented(_ ext: String, _ encoder: String) async throws {
        let url = try #require(fixtures).appendingPathComponent(UUID().uuidString + "." + ext)
        defer { try? FileManager.default.removeItem(at: url) }
        try synthesize([
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
            "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=0.5",
            "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1", "-ac", "2", "-threads", "1", "-c:a", encoder,
        ] + (encoder == "vorbis" ? ["-strict", "experimental"] : []), to: url)
        let audio = try LocalAudio(url)
        if ext == "ogg" && encoder == "flac" { #expect(try audio.oggFLACTiming()?.frames == 48_000) }
        let sample = Fixture(path: url.path, codec: encoder, rate: 48_000, channels: 2, frames: 48_000)
        let offlineAvailable: Bool
        do {
            try LocalPCMPlayer.requireComponents(offline: true)
            offlineAvailable = true
        } catch LocalAudioError.outputUnavailable { offlineAvailable = false }

        do {
            let decoded = try audio.decode()
            #expect(decoded.pcm.frames == sample.frames)
        } catch let error as LocalAudioError {
            guard ext != "wav", !offlineAvailable else { throw error }
            // 仅识别受限沙盒中已复现的组件缺失表现。宿主机原生路径不能用参考文件替代。
            switch error {
            case .unsupportedCodec(let stage, "com.apple.coreaudio.avfaudio", Int(kAudioFileUnsupportedDataFormatError), _)
                where stage == "AVAudioFile.open" || stage == "AVAudioFile.read": break
            case .decodeFailed("AVAudioFile.open", "com.apple.coreaudio.avfaudio", Int(kAudioFileInvalidFileError), _)
                where encoder == "vorbis": break
            default: throw error
            }
            // 仍核实每个临时编码文件的内容，参考解码结果不计入系统 API 成功率。
            let reference = url.appendingPathExtension("wav")
            defer { try? FileManager.default.removeItem(at: reference) }
            try synthesize(["-i", url.path, "-c:a", "pcm_s16le"], to: reference)
            let check = try seekFile(reference, sample: sample)
            #expect(abs(try #require(check.initialHz) - 440) < 55)
            #expect(abs(try #require(check.toneHz) - 880) < 55)
            print("双音调", ext, encoder, "系统解码不可用", error, "参考 WAV", check.initialHz ?? 0, check.toneHz ?? 0)
            return
        }
        let native = try seekFile(url, sample: sample)
        #expect(native.positionMatched == true)
        #expect(abs(try #require(native.initialHz) - 440) < 55)
        #expect(abs(try #require(native.toneHz) - 880) < 55)
        print("双音调", ext, encoder, "AVAudioFile", native.initialHz ?? 0, native.toneHz ?? 0)
        if offlineAvailable {
            let engine = try await LocalPCMPlayer(audio)
            let tail = try await engine.render(from: 24_000)
            #expect(tail.frames == 24_000)
            #expect(abs(try #require(tail.toneHz) - 880) < 25)
            let unaligned = try await engine.render(from: 24_001)
            #expect(unaligned.frames == 23_999)
            #expect(abs(try #require(unaligned.toneHz) - 880) < 25)
        }
        let read: AssetDecode
        do {
            read = try await audio.readAsset(from: 0.5)
        } catch let error as LocalAudioError {
            guard knownReaderFailure(error, ext: ext, encoder: encoder) else { throw error }
            print("双音调", ext, encoder, "Reader 已知不支持", error)
            return
        }
        let reader = Measurement.reader(read, from: 0.5)
        let tone = try #require(reader.toneHz)
        let start = try #require(reader.firstTime)
        let delta = reader.frames - sample.frames / 2
        print("双音调", ext, encoder, "Reader 帧数", reader.frames, "差额", delta, "首帧秒", start, "主频 Hz", tone)
        #expect(reader.audibleSignal && reader.rate == 48_000 && reader.channels == 2)
        if delta == 0 {
            #expect(reader.positionMatched == true)
            #expect(abs(tone - 880) < 25)
        } else {
            #expect(knownAlignment(delta, ext: ext, encoder: encoder))
            // MP3 首窗可能混入前段，仍要求过零率落在以 880 Hz 为中心、两音调间距一半以内。
            #expect(abs(tone - 880) < (880 - 440) / 2)
        }
    }

    @Test("B01 10 秒双音调 OGG FLAC 时长、定位与实际渲染频段")
    @MainActor
    func oggFLACTenSecondSeek() async throws {
        let dir = FileManager.default.temporaryDirectory
        let url = dir.appendingPathComponent("b01-10s-" + UUID().uuidString + ".ogg")
        defer { try? FileManager.default.removeItem(at: url) }
        try synthesize([
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5",
            "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=5",
            "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1", "-ac", "2", "-threads", "1", "-c:a", "flac",
        ], to: url)
        let audio = try LocalAudio(url)
        let decoder = try OggFLACDecoder(audio)
        defer { decoder.close() }
        var totalFrames: Int64 = 0
        let buf = try #require(AVAudioPCMBuffer(pcmFormat: decoder.format, frameCapacity: 4096))
        while try decoder.read(into: buf) {
            totalFrames += Int64(buf.frameLength)
        }
        #expect(totalFrames == 480_000)

        let player = LocalPlayer(audio, timeout: .seconds(2))
        defer { player.stop() }
        try await player.prepare()
        let duration = try #require(player.duration)
        #expect(abs(duration - 10.0) < 0.05)
        let seeked = try await player.seek(to: 5.0)
        #expect(abs(seeked - 5.0) < 0.02)
        player.player.isMuted = true
        try await player.play()
        let pcm = try #require(player.scheduledFilePCM)
        #expect(pcm.frames >= 4096)
        let toneHz = try #require(pcm.toneHz)
        #expect(abs(toneHz - 880) < 25)
        if ProcessInfo.processInfo.environment["LX_AUDIO_DEVICE"] == "1" {
            try await Task.sleep(for: .milliseconds(250))
            let after = try #require(player.currentTime)
            #expect(after > 5.05 && after < 6.0)
        }
    }

    @Test("B04 AudioDeviceManager.start 同步起播前校验原样透传业务错误且阻止起播")
    @MainActor
    func deviceManagerSyncBeforePlay() async throws {
        final class StubBackend: AudioDeviceBackend {
            let device = AudioOutputDevice(id: 42, uid: "stub-uid", name: "Stub", outputChannels: 2,
                                           sampleRate: 48_000, transport: .virtual, isSystemDefault: true)
            func devices() throws -> [AudioOutputDevice] { [device] }
            func observe(_ receive: @escaping @MainActor @Sendable (AudioDeviceEvent) async -> Void) throws {}
            func pause() {}
            func bind(_ binding: AudioOutputBinding) throws {}
            func confirm(_ binding: AudioOutputBinding) async throws {}
            func verify(_ binding: AudioOutputBinding) throws {}
        }
        let manager = AudioDeviceManager(backend: StubBackend(), preference: .init(selection: .device(uid: "stub-uid")))
        let gen = try await manager.prepareForPlayback()
        var played = false
        #expect(throws: OnlinePlaybackError.expiredAddress) {
            try manager.start(generation: gen, beforePlay: {
                throw OnlinePlaybackError.expiredAddress
            }, play: {
                played = true
            })
        }
        #expect(!played)
        #expect(manager.state != .failed(.notReady))
    }

    @Test("B01 OGG FLAC 停止后可重新准备和起播")
    @MainActor
    func oggFLACStopAndReplay() async throws {
        let dir = FileManager.default.temporaryDirectory
        let url = dir.appendingPathComponent("b01-replay-" + UUID().uuidString + ".ogg")
        defer { try? FileManager.default.removeItem(at: url) }
        try synthesize([
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
            "-ac", "2", "-threads", "1", "-c:a", "flac",
        ], to: url)
        let player = LocalPlayer(try LocalAudio(url), timeout: .seconds(2))
        defer { player.stop() }
        player.player.isMuted = true
        try await player.play()
        player.stop()
        try await player.prepare()
        try await player.play()
        let pcm = try #require(player.scheduledFilePCM)
        #expect(pcm.frames >= 4096)
    }

    @Test("B01 OGG FLAC 预填充失败、异步解码失败与正常 EOF 传播")
    @MainActor
    func oggFLACStreamErrorPropagation() async throws {
        let dir = FileManager.default.temporaryDirectory
        let prefillURL = dir.appendingPathComponent("b01-err-prefill-" + UUID().uuidString + ".ogg")
        let asyncURL = dir.appendingPathComponent("b01-err-async-" + UUID().uuidString + ".ogg")
        let eofURL = dir.appendingPathComponent("b01-eof-" + UUID().uuidString + ".ogg")
        let vorbisURL = dir.appendingPathComponent("b01-vorbis-eof-" + UUID().uuidString + ".ogg")
        defer {
            for u in [prefillURL, asyncURL, eofURL, vorbisURL] { try? FileManager.default.removeItem(at: u) }
        }
        try synthesize([
            "-f", "lavfi", "-i", "anoisesrc=sample_rate=48000:duration=2",
            "-ac", "2", "-threads", "1", "-c:a", "flac", "-compression_level", "0",
        ], to: prefillURL)
        try FileManager.default.copyItem(at: prefillURL, to: asyncURL)

        #if DEBUG
        // 1. 首个缓冲（4096 帧）成功后注入第 2 块解码失败（inFlight == 1）：play() 必须抛出错误且不得起播。
        let prefillPlayer = LocalPlayer(try LocalAudio(prefillURL), timeout: .seconds(2))
        defer { prefillPlayer.stop() }
        prefillPlayer.player.isMuted = true
        prefillPlayer.debugFailOggReadAfterChunks = 1
        try await prefillPlayer.prepare()
        var prefillFailed = false
        do {
            try await prefillPlayer.play()
        } catch {
            prefillFailed = true
        }
        #expect(prefillFailed)
        #expect((prefillPlayer.scheduledFilePCM?.frames ?? 0) == 4096)
        #expect(throws: (any Error).self) { try prefillPlayer.checkFailure() }
        #endif

        // 2. 打开完整 2s 文件后截断至 120 KB（远大于 3x4096 预填充）：
        //    play() 成功起播后，异步回填命中截断错误，checkFailure() 必须抛出错误。
        let asyncPlayer = LocalPlayer(try LocalAudio(asyncURL), timeout: .seconds(2))
        defer { asyncPlayer.stop() }
        asyncPlayer.player.isMuted = true
        try await asyncPlayer.prepare()
        let asyncHandle = try FileHandle(forUpdating: asyncURL)
        try asyncHandle.truncate(atOffset: 120_000)
        try asyncHandle.close()
        try await asyncPlayer.play()
        var asyncFailed = false
        let deadline = ContinuousClock.now + .milliseconds(2500)
        while ContinuousClock.now < deadline {
            do {
                try asyncPlayer.checkFailure()
            } catch {
                asyncFailed = true
                break
            }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(asyncFailed)

        // 3. 正常短文件播放至 EOF：确认 isPlaying 收敛至 false、进度到达末尾且 checkFailure() 不报错。
        try synthesize([
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.2",
            "-ac", "2", "-threads", "1", "-c:a", "flac",
        ], to: eofURL)
        let eofPlayer = LocalPlayer(try LocalAudio(eofURL), timeout: .seconds(2))
        defer { eofPlayer.stop() }
        eofPlayer.player.isMuted = true
        try await eofPlayer.play()
        let eofDeadline = ContinuousClock.now + .milliseconds(1500)
        while eofPlayer.isFilePlaying == true && ContinuousClock.now < eofDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(eofPlayer.isFilePlaying == false)
        #expect((eofPlayer.currentTime ?? 0) >= 0.19)
        try eofPlayer.checkFailure()

        // 4. 正常 OGG Vorbis 定位至中点后播放至 EOF：不得因 granule 舍入误差误判为 .incomplete。
        try synthesize([
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
            "-ac", "2", "-threads", "1", "-c:a", "vorbis", "-strict", "-2",
        ], to: vorbisURL)
        let vorbisPlayer = LocalPlayer(try LocalAudio(vorbisURL), timeout: .seconds(2))
        defer { vorbisPlayer.stop() }
        vorbisPlayer.player.isMuted = true
        _ = try await vorbisPlayer.seek(to: 0.5)
        try await vorbisPlayer.play()
        let vorbisDeadline = ContinuousClock.now + .milliseconds(2000)
        while vorbisPlayer.isFilePlaying == true && ContinuousClock.now < vorbisDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(vorbisPlayer.isFilePlaying == false)
        try vorbisPlayer.checkFailure()
    }

    @Test("B01 OGG 三编码播放中重调 play() 不回退且 beforeStart 内 stop() 不重新起播")
    @MainActor
    func oggReplayAndBeforeStartStop() async throws {
        let codecs: [(String, [String])] = [
            ("flac", ["-c:a", "flac"]),
            ("opus", ["-c:a", "libopus"]),
            ("vorbis", ["-c:a", "vorbis", "-strict", "-2"]),
        ]
        for (name, flags) in codecs {
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent("b01-edge-\(name)-\(UUID().uuidString).ogg")
            defer { try? FileManager.default.removeItem(at: url) }
            try synthesize([
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
                "-ac", "2", "-threads", "1",
            ] + flags, to: url)

            let player = LocalPlayer(try LocalAudio(url), timeout: .seconds(2))
            defer { player.stop() }
            player.player.isMuted = true
            try await player.play()
            try await Task.sleep(for: .milliseconds(450))
            let before = try #require(player.currentTime)
            #expect(before > 0.2)
            // 播放中再次调用 play() 应保持幂等，不得回退到旧 pausedFrame。
            try await player.play()
            try await Task.sleep(for: .milliseconds(150))
            let after = try #require(player.currentTime)
            #expect(after >= before - 0.02)
            #expect(after > before)

            // beforeStart 内调用 stop() 必须取消起播并保持停止状态，不得重新起播。
            player.stop()
            try await player.prepare()
            await #expect(throws: CancellationError.self) {
                try await player.play(beforeStart: { player.stop() })
            }
            #expect(player.isFilePlaying == false)
            try await Task.sleep(for: .milliseconds(150))
            #expect(player.isFilePlaying == false)
            #expect((player.currentTime ?? -1) == 0)
        }
    }

    #if DEBUG
    @Test("C05 OnlineAudioDevicePlayer 直接消费网络 PCM16 流并支持幂等起播与 beforeStart 取消")
    @MainActor
    func onlineAudioDevicePlayerStreamsWithoutLocalFile() async throws {
        final class ToneWAVProtocol: URLProtocol, @unchecked Sendable {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let sampleRate = 8000
                let frames = 8000
                let dataSize = frames * 2
                var wav = Data()
                wav.append(contentsOf: "RIFF".utf8)
                wav.append(contentsOf: withUnsafeBytes(of: UInt32(36 + dataSize).littleEndian) { Array($0) })
                wav.append(contentsOf: "WAVEfmt ".utf8)
                wav.append(contentsOf: [16, 0, 0, 0, 1, 0, 1, 0, 64, 31, 0, 0, 128, 62, 0, 0, 2, 0, 16, 0])
                wav.append(contentsOf: "data".utf8)
                wav.append(contentsOf: withUnsafeBytes(of: UInt32(dataSize).littleEndian) { Array($0) })
                for i in 0..<frames {
                    let s = Int16(sin(2.0 * .pi * 440.0 * Double(i) / Double(sampleRate)) * 12000.0)
                    wav.append(contentsOf: withUnsafeBytes(of: s.littleEndian) { Array($0) })
                }
                let rangeHeader = request.value(forHTTPHeaderField: "Range")
                let offset = rangeHeader.flatMap { header -> Int? in
                    guard header.hasPrefix("bytes="),
                          let start = header.dropFirst(6).split(separator: "-").first else { return nil }
                    return Int(start)
                } ?? 0
                let slice = wav.subdata(in: offset..<wav.count)
                guard let url = request.url,
                      let response = HTTPURLResponse(url: url, statusCode: 206, httpVersion: "HTTP/1.1",
                                                     headerFields: [
                                                        "Content-Length": "\(slice.count)",
                                                        "Content-Range": "bytes \(offset)-\(wav.count - 1)/\(wav.count)",
                                                        "ETag": "\"direct-tone\"",
                                                     ]) else {
                    client?.urlProtocol(self, didFailWithError: OnlinePlaybackError.invalidResponse)
                    return
                }
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: slice)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        final class NullBackend: AudioDeviceBackend {
            let device = AudioOutputDevice(id: 7, uid: "null-uid", name: "Null", outputChannels: 2,
                                           sampleRate: 48_000, transport: .virtual, isSystemDefault: true)
            func devices() throws -> [AudioOutputDevice] { [device] }
            func observe(_ receive: @escaping @MainActor @Sendable (AudioDeviceEvent) async -> Void) throws {}
            func pause() {}
            func bind(_ binding: AudioOutputBinding) throws {}
            func confirm(_ binding: AudioOutputBinding) async throws {}
            func verify(_ binding: AudioOutputBinding) throws {}
        }

        let stream = OnlineStreamPlayer { _, config in
            config.protocolClasses = [ToneWAVProtocol.self]
        }
        let song = try OnlineSong("kw_0")
        let result = try song.result("/media.wav")
        var options = OnlinePlaybackOptions()
        options.startWithRange = true
        options.timeoutMs = 5000
        await stream.select(song.intent, primary: song.request, options: options) { _ in result }
        let readyDeadline = ContinuousClock.now + .seconds(3)
        while await stream.state != .ready {
            if let error = await stream.failure { throw error }
            try #require(ContinuousClock.now < readyDeadline)
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await stream.totalFrames == 8000)

        // 保留设备时钟与 dataPlayedBack 回调，静音仅施加到本次测试的混音器。
        let engine = AVAudioEngine()
        engine.mainMixerNode.outputVolume = 0
        let player = try OnlineAudioDevicePlayer(stream: stream, sampleRate: 8000, channels: 1, totalFrames: 8000,
                                                 output: .init(selection: .device(uid: "null-uid")),
                                                 backend: NullBackend(), engine: engine)
        defer { player.stop() }
        try player.prepare()
        // 准备阶段不得提前消费网络流。
        #expect(player.consumedFrames == 0)
        // beforeStart 内调用 stop() 必须抛 CancellationError 且不得起播。
        await #expect(throws: CancellationError.self) {
            try await player.play(beforeStart: { player.stop() })
        }
        #expect(!player.isPlaying)
        #expect((player.currentTime ?? -1) == 0)

        // 直接从网络流播放，确认暂停/恢复推进、定位中停止不重起播及完整 EOF。
        try await player.play()
        try await player.play() // 幂等
        #expect(engine.mainMixerNode.outputVolume == 0)
        let toneHz = try #require(player.scheduledPCM.toneHz)
        #expect(abs(toneHz - 440) < 25)

        try await Task.sleep(for: .milliseconds(150))
        player.pause()
        #expect(!player.isPlaying)
        try await player.play()
        #expect(player.isPlaying)

        // 定位期间并发 stop() 必须抛 CancellationError 且不得重新起播。
        let seekTask = Task { try await player.seek(to: 0.25) }
        try await Task.sleep(for: .milliseconds(1))
        player.stop()
        do {
            _ = try await seekTask.value
        } catch is CancellationError {
            // 预期取消
        }
        #expect(!player.isPlaying)

        // 重新从头播放至 EOF。
        _ = try await player.seek(to: 0)
        try await player.play()
        let eofDeadline = ContinuousClock.now + .seconds(3)
        while !player.reachedEOF && ContinuousClock.now < eofDeadline {
            try player.checkFailure()
            try await Task.sleep(for: .milliseconds(25))
        }
        try player.checkFailure()
        #expect(player.consumedFrames >= 8000)
        #expect(player.reachedEOF)
        #expect(!player.isPlaying)
        #expect(player.peakInt16 > 10000)
        player.pause()
        #expect(player.reachedEOF)
        _ = try await player.seek(to: 0.25)
        #expect(!player.isPlaying && !player.reachedEOF)
        try await player.play()
        let clockDeadline = ContinuousClock.now + .seconds(3)
        while (player.currentTime ?? 0) < player.duration && ContinuousClock.now < clockDeadline {
            try player.checkFailure()
            try await Task.sleep(for: .milliseconds(5))
        }
        player.pause()
        #expect(player.reachedEOF)
    }
    #endif
}
