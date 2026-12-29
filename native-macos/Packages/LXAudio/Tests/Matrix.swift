import AVFoundation
import Testing
import os
@testable import LXAudio

let fixtures = ProcessInfo.processInfo.environment["LX_AUDIO_FIXTURES_DIR"].map { URL(fileURLWithPath: $0) }
private let compatibility = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("Tests/Compatibility/Audio")

struct Fixture: Codable {
    let path: String
    let codec: String
    let rate: Int
    let channels: Int
    let frames: Int64
}

struct Measurement: Encodable {
    var frames: Int64 = 0
    var paddingFrames: Int64?
    var integrity: String?
    var initialHz: Double?
    var toneHz: Double?
    var positionMatched: Bool?
    var rms: Double?
    var peak: Float?
    var rate: Double?
    var channels: Int?
    var pcmSeconds: Double?
    var firstTime: Double?
    var matchesFixture: Bool?
    var end: String?
    var error: String?
    var pcmError: String?
    var delta: Double?
    var clockStart: Double?
    var clockEnd: Double?
    var clockAdvanced: Bool?
    var seekMatched: Bool?

    mutating func record(_ pcm: PCMStatistics) {
        frames = pcm.frames
        guard frames > 0 else { return }
        toneHz = pcm.toneHz
        rms = pcm.rms
        peak = pcm.peak
        rate = pcm.sampleRate
        channels = pcm.channels
        pcmSeconds = pcm.duration
    }

    var audibleSignal: Bool { (rms ?? 0) > 0.001 && (peak ?? 0) > 0.01 }

    static func reader(_ read: AssetDecode, from start: Double, error: String? = nil) -> Self {
        var result = Measurement(firstTime: read.firstTime, end: error == nil ? "completed" : nil, error: error)
        result.record(read.pcm)
        if start > 0 {
            result.positionMatched = error == nil && read.pcm.sampleRate > 0 &&
                read.firstTime.map { abs($0 - start) <= 1 / read.pcm.sampleRate } == true
        }
        return result
    }
}

struct Probe: Encodable {
    var length: Int64?
    var duration: Double?
    var durationError: String?
    var ready: Bool?
    var full = Measurement()
    var seek = Measurement()

    func checked(_ sample: Fixture, reader: Bool = false) -> Self {
        var result = self
        let extra = full.frames - sample.frames
        let acceptsPadding = reader && (sample.path.hasSuffix(".mp3") || sample.path.hasSuffix(".flac"))
        if acceptsPadding && extra > 0 { result.full.paddingFrames = extra }
        result.full.matchesFixture = full.error == nil && full.pcmError == nil && full.audibleSignal &&
            full.rate == Double(sample.rate) && full.channels == sample.channels &&
            (extra == 0 || (acceptsPadding && (1...4096).contains(extra))) &&
            full.toneHz.map { abs($0 - 440) < 25 } == true
        result.seek.matchesFixture = seek.error == nil && seek.pcmError == nil &&
            seek.frames == sample.frames / 2 && seek.channels == sample.channels && seek.rate == Double(sample.rate) &&
            seek.audibleSignal && seek.toneHz.map { abs($0 - 440) < 25 } == true
        if reader || seek.end == "renderOffline" {
            result.seek.seekMatched = (!reader || seek.positionMatched == true) && result.seek.matchesFixture == true
        } else if seek.delta != nil {
            // AVAudioFile 原生 Seek 只读 2048 帧，按顺序解码的同区间逐采样比较。
            result.seek.matchesFixture = seek.seekMatched
        }
        return result
    }
}

struct Row: Encodable {
    let sample: Fixture
    let oggFLAC: OggFLACTiming?
    let file: Probe
    let reader: Probe
    let player: Probe
    var localPlayer: Probe?
    let engine: Probe
    var tap: Probe?
    let device: Probe?
}

func seekFile(_ url: URL, sample: Fixture) throws -> Measurement {
    let process = Process()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/swift")
    process.arguments = [compatibility.appendingPathComponent("Seek.swift").path, url.path, String(sample.frames / 2)]
    process.standardOutput = output
    process.standardError = output
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    let parts = text.split(separator: " ")
    guard process.terminationStatus == 0, parts.count == 9, let position = Double(parts[0]),
          let count = Int64(parts[1]), let rms = Double(parts[2]), let peak = Float(parts[3]),
          let delta = Double(parts[4]), let rate = Double(parts[5]), let channels = Int(parts[6]),
          let initial = Double(parts[7]), let tone = Double(parts[8]),
          rate > 0, rms.isFinite, peak.isFinite, delta.isFinite else {
        let reason = text.split(separator: "\n").first(where: { $0.contains("reason:") }) ?? text.prefix(180)
        throw LocalAudioError.failed("Seek 进程 \(process.terminationStatus) \(reason)")
    }
    return Measurement(frames: count, initialHz: initial, toneHz: tone, positionMatched: position == Double(sample.frames / 2),
                       rms: rms, peak: peak, rate: rate, channels: channels,
                       pcmSeconds: Double(count) / rate, firstTime: position / rate, delta: delta,
                       seekMatched: position == Double(sample.frames / 2) && delta < 0.001 && rms > 0.001 && peak > 0.01)
}

private func probeFile(_ audio: LocalAudio, _ sample: Fixture) -> Probe {
    var probe = Probe()
    var pcm = PCMStatistics()
    do {
        let file = try audio.open()
        probe.length = file.length
        if file.length > 0 { probe.duration = Double(file.length) / file.processingFormat.sampleRate }
        let result = try audio.decode(file, into: &pcm)
        probe.full.end = result.end.rawValue
        probe.full.integrity = result.integrity.rawValue
    } catch { probe.full.error = String(describing: error) }
    probe.full.record(pcm)
    if probe.length == nil {
        probe.seek.error = "打开失败"
    } else {
        do { probe.seek = try seekFile(audio.url, sample: sample) }
        catch { probe.seek.error = String(describing: error) }
    }
    return probe
}

private func probeReader(_ audio: LocalAudio) async -> Probe {
    var probe = Probe()
    let asset = AVURLAsset(url: audio.url)
    do {
        let duration = try await asset.load(.duration)
        if duration.isNumeric { probe.duration = duration.seconds }
        else { probe.durationError = "时长无效" }
    } catch { probe.durationError = String(describing: LocalAudioError.system("时长", error)) }
    for start in [0.0, 0.5] {
        var read = AssetDecode()
        let result: Measurement
        do {
            try await audio.readAsset(asset, from: start, into: &read)
            result = .reader(read, from: start)
        } catch {
            result = .reader(read, from: start, error: String(describing: error))
        }
        if start == 0 { probe.full = result } else { probe.seek = result }
    }
    return probe
}

@MainActor private func progress(_ player: LocalPlayer, tap: PlayerTap?, seek: Bool) async -> Measurement {
    var result = Measurement()
    let terminal = OSAllocatedUnfairLock<String?>(initialState: nil)
    let center = NotificationCenter.default
    let ended = center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification,
                                   object: player.item, queue: nil) { _ in
        terminal.withLock { $0 = "didPlayToEnd" }
    }
    let failed = center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification,
                                    object: player.item, queue: nil) { note in
        let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
        let reason = error.map { String(describing: LocalAudioError.system("failedToPlayToEnd", $0)) }
        terminal.withLock { $0 = reason ?? "failedToPlayToEnd" }
    }
    defer {
        center.removeObserver(ended)
        center.removeObserver(failed)
    }
    do {
        if seek {
            result.firstTime = try await player.seek(to: 0.5)
            result.positionMatched = result.firstTime.map { abs($0 - 0.5) <= 0.02 }
        }
        result.clockStart = player.currentTime
        try await player.play()
        let deadline = ContinuousClock.now + .milliseconds(tap == nil ? 650 : 1450)
        while ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(25))
            try player.checkFailure()
            if let event = terminal.withLock({ $0 }) {
                result.end = event
                if event != "didPlayToEnd" { result.error = event }
                break
            }
            if tap == nil, let start = result.clockStart, let now = player.currentTime, now - start > 0.08 {
                result.end = "clockAdvanced"
                break
            }
        }
        if result.end == nil { result.error = "播放超时" }
    } catch { result.error = String(describing: error) }
    player.pause()
    result.clockEnd = player.currentTime
    if let start = result.clockStart, let end = result.clockEnd { result.clockAdvanced = end - start > 0.05 }
    if let tap {
        let snapshot = tap.snapshot(reset: true)
        result.record(snapshot.pcm)
        result.pcmError = snapshot.error ?? (result.frames == 0 ? "Tap 未收到 PCM" : nil)
    }
    if seek {
        result.seekMatched = result.positionMatched == true && result.clockAdvanced == true && result.error == nil
    }
    return result
}

@MainActor private func probeLocalPlayer(_ audio: LocalAudio, audible: Bool) async -> Probe {
    var probe = Probe()
    let player = LocalPlayer(audio, timeout: .milliseconds(1200))
    defer { player.stop() }
    player.player.isMuted = !audible
    player.player.automaticallyWaitsToMinimizeStalling = false
    do {
        try await player.prepare()
        probe.ready = true
        probe.duration = player.duration
        for seek in [false, true] {
            var result = Measurement()
            do {
                if seek {
                    result.firstTime = try await player.seek(to: 0.5)
                    result.positionMatched = result.firstTime.map { abs($0 - 0.5) <= 0.02 }
                }
                result.clockStart = player.currentTime
                try await player.play()
                let deadline = ContinuousClock.now + .milliseconds(800)
                while ContinuousClock.now < deadline {
                    try await Task.sleep(for: .milliseconds(25))
                    try player.checkFailure()
                    if let start = result.clockStart, let now = player.currentTime, now - start > 0.08 {
                        result.end = "clockAdvanced"
                        break
                    }
                }
                try player.checkFailure()
                if result.end == nil { result.error = "播放超时" }
            } catch { result.error = String(describing: error) }
            player.pause()
            result.clockEnd = player.currentTime
            if let start = result.clockStart, let end = result.clockEnd { result.clockAdvanced = end - start > 0.05 }
            if seek {
                result.seekMatched = result.positionMatched == true && result.clockAdvanced == true && result.error == nil
            }
            if seek { probe.seek = result } else { probe.full = result }
        }
    } catch {
        probe.ready = false
        probe.full.error = String(describing: error)
        probe.seek.error = "未就绪"
    }
    return probe
}

@MainActor private func probePlayer(_ audio: LocalAudio, audible: Bool, withTap: Bool = false) async -> Probe {
    var probe = Probe()
    // 保留原始 AVPlayer 行为对照，不受 LocalPlayer OGG/OGA 路由修复影响。
    let player = LocalPlayer(audio, timeout: .milliseconds(800), output: .init(), backend: nil, forceAVPlayer: true)
    defer { player.stop() }
    player.player.isMuted = !audible
    player.player.automaticallyWaitsToMinimizeStalling = false
    do {
        let tap = try withTap ? PlayerTap() : nil
        try await tap?.install(player.item)
        try await player.prepare()
        probe.ready = true
        probe.duration = player.duration
        probe.full = await progress(player, tap: tap, seek: false)
        if withTap && probe.full.error != nil {
            probe.seek.error = "Tap 首次播放失败，跳过复测"
        } else {
            probe.seek = await progress(player, tap: tap, seek: true)
        }
    } catch {
        probe.ready = false
        probe.full.error = String(describing: LocalAudioError.system(withTap ? "Tap" : "AVPlayer", error))
        probe.seek.error = "未就绪"
    }
    return probe
}

private func probeEngine(_ audio: LocalAudio, offline: Bool) async -> Probe {
    var probe = Probe()
    do {
        let engine = try await LocalPCMPlayer(audio, offline: offline)
        for frame in [Int64(0), engine.frames / 2] {
            var result = Measurement()
            do {
                if offline {
                    result.record(try await engine.render(from: frame))
                    result.end = "renderOffline"
                } else {
                    try await engine.play(from: frame)
                    try await Task.sleep(for: .milliseconds(200))
                    guard let position = await engine.renderedPosition, position > 0
                    else { throw LocalAudioError.failed("设备节点未推进") }
                    result.frames = position
                    result.clockAdvanced = true
                }
            } catch { result.error = String(describing: error) }
            if frame == 0 { probe.full = result } else { probe.seek = result }
        }
        await engine.stop()
        if !offline { try await Task.sleep(for: .milliseconds(120)) }
    } catch {
        probe.full.error = String(describing: error)
        probe.seek.error = "初始化失败"
    }
    return probe
}

struct Matrix: Encodable {
    let schemaVersion = 2
    let os = ProcessInfo.processInfo.operatingSystemVersionString
    #if arch(arm64)
    let arch = "arm64"
    #else
    let arch = "x86_64"
    #endif
    let audible: Bool
    let deviceRequested: Bool
    let physicalOutputVerified = false
    let rows: [Row]
}

extension AudioIntegration {
    @Test("P0-03 本地音频矩阵", .enabled(if: fixtures != nil))
    func localFormatMatrix() async throws {
        let root = try #require(fixtures)
        let data = try Data(contentsOf: root.appendingPathComponent("audio/index.json"))
        let samples = try JSONDecoder().decode([Fixture].self, from: data).filter {
            $0.path.hasPrefix("audio/") && $0.path != "audio/内嵌.flac"
        }
        var expected = Set<String>()
        let rates = [44_100, 48_000, 96_000]
        for (ext, codec, frequencies) in [
            ("wav", "pcm_s16le", rates), ("mp3", "mp3", [44_100, 48_000]),
            ("flac", "flac", rates), ("m4a", "aac", rates),
            ("ogg", "vorbis", rates), ("ogg", "opus", [48_000]), ("ogg", "flac", rates),
            ("oga", "vorbis", rates), ("oga", "opus", [48_000]), ("oga", "flac", rates),
        ] {
            for rate in frequencies { expected.insert("audio/\(codec)-\(rate).\(ext)") }
        }
        let deviceRequested = ProcessInfo.processInfo.environment["LX_AUDIO_DEVICE"] == "1"
        var audible = deviceRequested
        if deviceRequested {
            do { try LocalPCMPlayer.requireComponents(offline: false) }
            catch LocalAudioError.outputUnavailable { audible = false }
            #expect(audible, "已请求设备验证，但输出组件不可用")
        }
        var rows: [Row] = []
        try #require(samples.count == 25 && Set(samples.map(\.path)) == expected)
        for sample in samples {
            let audio = try LocalAudio(root.appendingPathComponent(sample.path))
            let file = probeFile(audio, sample).checked(sample)
            let reader = await probeReader(audio).checked(sample, reader: true)
            let player = await probePlayer(audio, audible: audible)
            let local = audible ? await probeLocalPlayer(audio, audible: audible) : nil
            let engine = await probeEngine(audio, offline: true).checked(sample)
            let device = deviceRequested ? await probeEngine(audio, offline: false) : nil
            let timing = try audio.oggFLACTiming()
            if sample.codec == "flac" && audio.ext != "flac" {
                #expect(timing?.frames == sample.frames && timing?.rate == sample.rate && timing?.duration == 1)
            }
            rows.append(Row(sample: sample, oggFLAC: timing, file: file, reader: reader, player: player, localPlayer: local, engine: engine, device: device))
            for probe in [file, reader, engine] {
                if probe.full.error == nil {
                    #expect(probe.full.matchesFixture == true, "\(sample.path) \(probe.full)")
                }
            }
            if audible {
                #expect(file.full.matchesFixture == true, "\(sample.path) \(file.full)")
                #expect(engine.full.matchesFixture == true && engine.seek.seekMatched == true, "\(sample.path) \(engine)")
                #expect(device?.full.clockAdvanced == true && device?.seek.clockAdvanced == true, "\(sample.path) \(String(describing: device))")
                #expect(local?.ready == true && local?.full.clockAdvanced == true && local?.seek.seekMatched == true,
                        "\(sample.path) LocalPlayer \(String(describing: local))")
                if timing != nil { #expect(file.seek.seekMatched == true) }
                else { #expect(reader.full.matchesFixture == true, "\(sample.path) \(reader.full)") }
            }
            if sample.codec == "pcm_s16le" {
                #expect(reader.full.error == nil && reader.seek.seekMatched == true)
                #expect(reader.seek.frames == sample.frames / 2)
                #expect(file.full.error == nil)
                #expect(file.seek.seekMatched == true, "\(file.seek)")
                if audible {
                    #expect(player.ready == true && player.full.clockAdvanced == true && player.seek.seekMatched == true,
                            "\(sample.path) \(player)")
                }
            }
            print(sample.path, "PCM 帧数", file.full.frames, reader.full.frames, engine.full.frames,
                  "AVPlayer 推进", player.full.clockAdvanced == true, "中点命中", player.seek.seekMatched == true,
                  "LocalPlayer 中点命中", local?.seek.seekMatched == true)
        }
        func saveReport() throws {
            guard ProcessInfo.processInfo.environment["LX_AUDIO_REPORT"] == "1" else { return }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            try encoder.encode(Matrix(audible: audible, deviceRequested: deviceRequested, rows: rows))
                .write(to: compatibility.appendingPathComponent("local-format-matrix.json"), options: .atomic)
        }
        try saveReport()
        if ProcessInfo.processInfo.environment["LX_AUDIO_TAP"] == "1" {
            for i in rows.indices {
                let sample = rows[i].sample
                let audio = try LocalAudio(root.appendingPathComponent(sample.path))
                let tap = await probePlayer(audio, audible: audible, withTap: true)
                rows[i].tap = tap.checked(sample)
                print(sample.path, "Tap 帧数", tap.full.frames, tap.seek.frames,
                      tap.full.error ?? tap.full.pcmError ?? tap.full.end ?? "未知")
                try saveReport()
            }
        }
    }
}
