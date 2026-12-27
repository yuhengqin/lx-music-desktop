import AVFoundation
import Testing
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
}
