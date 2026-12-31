import AVFAudio
import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

private func temporaryAudioDirectory() throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    return folder
}

/// 一秒单声道静音，8 kHz、16 位小端 PCM。
private func writeSilentWAV(_ url: URL) throws {
    var data = Data("RIFF".utf8)
    func append(_ value: UInt32) {
        withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
    append(16_036)
    data.append(contentsOf: "WAVEfmt ".utf8)
    append(16)
    data.append(contentsOf: [1, 0, 1, 0])
    append(8_000)
    append(16_000)
    data.append(contentsOf: [2, 0, 16, 0])
    data.append(contentsOf: "data".utf8)
    append(16_000)
    data.append(Data(repeating: 0, count: 16_000))
    try data.write(to: url, options: .withoutOverwriting)
}

@MainActor
@Suite("本地音频、封面与歌词")
struct LocalTrackLoaderTests {
    @Test("真实 WAV 与同名附件通过默认加载器挂载到当前意图", arguments: ["普通", "复合", "逐字"])
    func localPlayback(kind: String) async throws {
        let folder = try temporaryAudioDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let stem = folder.appendingPathComponent("本地 测试 #1")
        let wav = stem.appendingPathExtension("wav")
        try writeSilentWAV(wav)
        let cover = stem.appendingPathExtension(kind == "普通" ? "jpg" : "png")
        // 此处只校验同名文件的路径选择，封面像素由展示层读取。
        try Data().write(to: cover)
        let line = "[00:00.000]测试"
        let words = "[00:00.000]<0,500>测<500,500>试"
        let translation = "[00:00.000]译文"
        let romanized = "[00:00.000]ce shi"
        switch kind {
        case "普通":
            var utf16 = Data([0xff, 0xfe])
            utf16.append(try #require(line.data(using: .utf16LittleEndian)))
            try utf16.write(to: stem.appendingPathExtension("lrc"))
        case "复合":
            let fields = [("lrc", line), ("tlrc", translation), ("rlrc", romanized), ("awlrc", words)]
            let encoded = fields.map { "\($0.0):\(Data($0.1.utf8).base64EncodedString())" }.joined(separator: ",")
            try Data("原文\n[awlrc:\(encoded)]".utf8).write(to: stem.appendingPathExtension("lrc"))
        default:
            // 沿用 Tests/Fixtures/audio.mjs 的合成逐字样本。
            let krc = try #require(Data(base64Encoded: "a3JjMTjb6kGOA0B3Yb6EHB7jW1mQdtEM6IevQZW0wXNiTaRsQONXfXs="))
            try krc.write(to: stem.appendingPathExtension("krc"))
        }
        let driver = MachineDriver()
        let machine = PlaybackStateMachine(resolver: driver, driver: driver)
        let intent = try machine.play(target: localRelease(wav.path), outputDevice: "usb", queueVersion: 5)
        await machine.settle()
        #expect(machine.phases(for: intent) == [.selected, .buffering, .mediaReady, .started])
        #expect(driver.requests.isEmpty)
        #expect(driver.sources == [ResolvedMediaSource(url: wav)])
        #expect(driver.starts == [intent])
        let metadata = try #require(machine.snapshot.currentMetadata)
        #expect(metadata.title == "本地 测试 #1")
        #expect(metadata.singer.isEmpty && metadata.album.isEmpty)
        #expect(metadata.interval == "00:01" && metadata.durationSeconds == 1)
        #expect(machine.snapshot.durationSeconds == 1)
        #expect(metadata.cover == .file(cover))
        let lyrics = try #require(machine.snapshot.currentLyrics)
        #expect(lyrics == metadata.lyrics)
        let ending = kind == "逐字" ? "\n" : ""
        #expect(lyrics.lyric == line + ending)
        #expect(lyrics.lxlyric == (kind == "普通" ? nil : words + ending))
        #expect(lyrics.tlyric == (kind == "复合" ? translation : nil))
        #expect(lyrics.rlyric == (kind == "复合" ? romanized : nil))
        machine.stop()
        #expect(machine.snapshot.currentMetadata == nil && machine.snapshot.currentLyrics == nil)
    }

    // 用 FFmpeg 的 anullsrc 合成一秒 8 kHz 单声道静音，移除填充。测试运行时无需外部编码器。
    private let flac = """
        ZkxhQwAAACIEAAQAAAALAAANAfQA8AAAH0Ae4Bk2cWCcfWPP6JuSCtMThAAADgYAAABmZm1wZWcAAAAA//ikCADBAAAA2nb/
        +KQIAcYAAAC2Dv/4pAgCzwAAAAKG//ikCAPIAAAAbv7/+KQIBN0AAADrk//4pAgF2gAAAIfr//ikCAbTAAAAM2P/+HQIBwM/
        AQAAAPqg
        """

    @Test("同名歌词不可读且 FLAC 未声明帧数时仍按实际解码时长播放")
    func unknownFrameCount() async throws {
        let folder = try temporaryAudioDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("未声明帧数.flac")
        var bytes = try #require(Data(base64Encoded: flac, options: .ignoreUnknownCharacters))
        // FLAC STREAMINFO 低 36 位为总帧数，零表示未知。
        bytes[21] &= 0xf0
        bytes.replaceSubrange(22..<26, with: [0, 0, 0, 0])
        try bytes.write(to: url)
        let sidecar = url.deletingPathExtension().appendingPathExtension("lrc")
        let created = FileManager.default.createFile(atPath: sidecar.path, contents: Data("不可读".utf8),
                                                     attributes: [.posixPermissions: 0o000])
        try #require(created && !FileManager.default.isReadableFile(atPath: sidecar.path))
        #expect(try AVAudioFile(forReading: url).length == 0)
        #expect(try LocalAudio(url).decode().pcm.duration == 1)
        let track = try await DefaultLocalTrackLoader().load(filePath: url.path)
        #expect(track.title == "未声明帧数" && track.durationSeconds == 1 && track.interval == "00:01")
        #expect(track.lyrics == nil)
    }

    @Test("原生 FLAC 和 Ogg FLAC 均保留媒体时长")
    func losslessTiming() async throws {
        let folder = try temporaryAudioDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let ogg = """
        T2dnUwACAAAAAAAAAADUtv7FAAAAAE4rPVgBM39GTEFDAQAAAWZMYUMAAAAiBAAEAAAAAAAIFQH0APAAAAAAAAAAAAAAAAAA
        AAAAAAAAAE9nZ1MAAAAAAAAAAAAA1Lb+xQEAAAC/xXtDASeEAAAjBgAAAGZmbXBlZwEAAAARAAAAZW5jb2Rlcj1MYXZjIGZs
        YWNPZ2dTAARAHwAAAAAAANS2/sUCAAAAd5AI7wgLCwsLCwsLDf/4pAgAwQAAANp2//ikCAHGAAAAtg7/+KQIAs8AAAAChv/4
        pAgDyAAAAG7+//ikCATdAAAA65P/+KQIBdoAAACH6//4pAgG0wAAADNj//h0CAcDPwEAAAD6oA==
        """
        for (ext, sample) in [("flac", flac), ("ogg", ogg)] {
            let url = folder.appendingPathComponent("静音." + ext)
            let bytes = try #require(Data(base64Encoded: sample, options: .ignoreUnknownCharacters))
            try bytes.write(to: url)
            let track = try await DefaultLocalTrackLoader().load(filePath: url.path)
            #expect(track.durationSeconds == 1 && track.interval == "00:01")
        }
    }

    @Test("同名歌词无读取权限时仍可播放可读的音频本体", arguments: ["lrc", "krc"])
    func unreadableLyrics(ext: String) async throws {
        let folder = try temporaryAudioDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let wav = folder.appendingPathComponent("附件测试.wav")
        try writeSilentWAV(wav)
        let sidecar = wav.deletingPathExtension().appendingPathExtension(ext)
        let created = FileManager.default.createFile(atPath: sidecar.path, contents: Data("不可读".utf8),
                                                     attributes: [.posixPermissions: 0o000])
        try #require(created && !FileManager.default.isReadableFile(atPath: sidecar.path))
        let driver = MachineDriver()
        let machine = PlaybackStateMachine(resolver: driver, driver: driver)
        let intent = try machine.play(target: localRelease(wav.path), outputDevice: "usb", queueVersion: 1)
        await machine.settle()
        #expect(machine.snapshot.currentMetadata?.title == "附件测试")
        #expect(machine.snapshot.durationSeconds == 1 && machine.snapshot.currentLyrics == nil)
        #expect(driver.starts == [intent] && machine.snapshot.phase == .started)
        #expect(!machine.snapshot.isAutoSkipRecommended && machine.snapshot.lastFailure == nil)
    }

    @Test("空路径、文件缺失或损坏给出明确错误且从不重试")
    func fileErrors() async throws {
        let folder = try temporaryAudioDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let missing = folder.appendingPathComponent("缺失.wav")
        let damaged = folder.appendingPathComponent("损坏.wav")
        try Data("无效容器".utf8).write(to: damaged)
        await #expect(throws: PlaybackEngineError.self) {
            try await DefaultLocalTrackLoader().load(filePath: "")
        }
        let driver = MachineDriver()
        let machine = driver.machine()
        let cases: [(String, PlaybackFailureReason)] = [
            ("  ", .sourceResolveFailed), (missing.path, .sourceResolveFailed), (damaged.path, .decodeFailed),
        ]
        for (path, reason) in cases {
            let intent = try machine.play(target: localRelease(path), outputDevice: "usb", queueVersion: 1)
            await machine.settle()
            #expect(machine.phases(for: intent) == [.selected, .buffering, .failed])
            #expect(machine.snapshot.lastFailure?.reason == reason)
            #expect(machine.snapshot.retryCount == 0 && machine.snapshot.isAutoSkipRecommended)
            #expect(machine.snapshot.currentMetadata == nil && machine.snapshot.currentLyrics == nil)
        }
        #expect(driver.requests.isEmpty && driver.sleeps.isEmpty)
        #expect(driver.prepared.isEmpty && driver.startCalls.isEmpty)
    }

    @Test("同一路径重新点播后，首轮迟到的元数据、歌词或错误均不得覆盖新选择", arguments: [true, false])
    func lateMetadata(fail: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let pending = Gate(.buffering, respondsToCancellation: false)
        let local = try localRelease("/合成/同名.wav")
        var count = 0
        driver.loader = { _ in
            count += 1
            let old = count == 1
            if old {
                try await pending.pause()
                if fail { throw LocalAudioError.truncated }
            }
            let title = old ? "旧" : "新"
            return try LocalTrackSnapshot(title: title, singer: "歌手", album: "专辑", durationSeconds: 30,
                                          interval: "00:30", cover: nil, lyrics: LocalLyrics.parse("[00:00.00]" + title))
        }
        let first = try machine.play(target: local, outputDevice: "usb", queueVersion: 1)
        await pending.entered.wait()
        let obsolete = try #require(machine.work)
        let middle = try machine.select("B")
        let last = try machine.play(target: local, outputDevice: "usb", queueVersion: 1)
        await machine.settle()
        let current = machine.snapshot
        pending.resume.send()
        await obsolete.value
        #expect(pending.cancelled && first.attemptId != last.attemptId)
        #expect(machine.phases(for: first).last == .superseded)
        #expect(machine.phases(for: middle).last == .superseded)
        #expect(machine.snapshot == current && current.activeIntent == last)
        #expect(current.currentMetadata?.title == "新")
        #expect(current.currentLyrics?.lyric == "[00:00.00]新")
        #expect(driver.prepared == [last] && driver.starts == [last])
    }
}
