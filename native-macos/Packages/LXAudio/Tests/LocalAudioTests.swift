import AVFoundation
import Testing
import zlib
@testable import LXAudio

private func fixture(_ name: String) throws -> URL {
    try #require(fixtures).appendingPathComponent("audio").appendingPathComponent(name)
}

private let line = "[00:00.00]这是用于检测中文编码的本地合成测试文字，包含文件名称、歌曲信息和时间标记。"
private let plain = "[00:00.000]测试"
private let words = "[00:00.000]<0,500>测<500,500>试"

// 避免多组测试同时初始化系统音频组件或争用同一默认设备。
@Suite(.serialized)
struct AudioIntegration {
    @Suite("本地元数据与歌词")
    struct MetadataTests {
        @Test("UTF-8、JPEG、路径身份和文件名回退", .enabled(if: fixtures != nil))
        func utf8() async throws {
            let url = try fixture("中文 空格 #1.wav")
            let metadata = try await LocalAudio(url).metadata()
            #expect(metadata.name == "中文 空格 #1")
            #expect(metadata.interval == "00:01")
            #expect(metadata.singer == "" && metadata.albumName == "")
            #expect(metadata.identity.source == .local)
            #expect(metadata.identity.filePath == url.path && metadata.identity.id?.value == url.path)
            #expect(metadata.lyrics?.lyric == line)
            #expect(metadata.cover == .file(try fixture("中文 空格 #1.jpg")))
        }

        @Test("GBK 与 PNG", .enabled(if: fixtures != nil))
        func gbk() async throws {
            let metadata = try await LocalAudio(fixture("编码.wav")).metadata()
            #expect(metadata.cover == .file(try fixture("编码.png")))
            #expect(metadata.lyrics?.lyric == line)
        }

        @Test("GB18030 四字节与 UTF-8 BOM")
        func encodings() {
            #expect(LocalLyrics.decodeLRC(Data([0x90, 0x30, 0x81, 0x30])) == "\u{10000}")
            #expect(LocalLyrics.decodeLRC(Data([0xef, 0xbb, 0xbf]) + Data(line.utf8)) == line)
        }

        @Test("内嵌 FLAC 标题、封面、复合歌词与特殊字符", .enabled(if: fixtures != nil))
        func embedded() async throws {
            let directory = try fixture(UUID().uuidString)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            defer { try? FileManager.default.removeItem(at: directory) }
            let url = directory.appendingPathComponent("曲目 #1 (测试)&.flac")
            try FileManager.default.copyItem(at: fixture("内嵌.flac"), to: url)
            let metadata = try await LocalAudio(url).metadata()
            #expect(metadata.name == "内嵌测试")
            #expect(metadata.identity.filePath == url.path && metadata.duration == 1)
            let png = try Data(contentsOf: fixture("编码.png"))
            #expect(metadata.cover == .embedded(png))
            #expect(metadata.lyrics?.lyric == plain && metadata.lyrics?.lxlyric == words)
        }

        @Test("父目录不可枚举时仍读取内嵌元数据", .enabled(if: fixtures != nil))
        func inaccessibleDirectory() async throws {
            let directory = try fixture(UUID().uuidString)
            let manager = FileManager.default
            try manager.createDirectory(at: directory, withIntermediateDirectories: false)
            defer {
                try? manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
                try? manager.removeItem(at: directory)
            }
            let url = directory.appendingPathComponent("test.flac")
            try manager.copyItem(at: fixture("内嵌.flac"), to: url)
            try manager.setAttributes([.posixPermissions: 0o100], ofItemAtPath: directory.path)
            #expect(throws: CocoaError.self) { try manager.contentsOfDirectory(atPath: directory.path) }
            let metadata = try await LocalAudio(url).metadata()
            #expect(metadata.name == "内嵌测试" && metadata.duration == 1)
            #expect(metadata.lyrics?.lyric == plain)
            #expect(metadata.cover == .embedded(try Data(contentsOf: fixture("编码.png"))))
        }

        @Test("外挂优先级与损坏 KRC 回退", .enabled(if: fixtures != nil))
        func priority() async throws {
            let stem = UUID().uuidString
            let url = try fixture(stem + ".flac")
            let paths = try ["jpg", "png", "lrc", "krc"].map { try fixture(stem + "." + $0) }
            try FileManager.default.copyItem(at: fixture("内嵌.flac"), to: url)
            defer { for path in paths + [url] { try? FileManager.default.removeItem(at: path) } }
            for (name, path) in zip(["中文 空格 #1.jpg", "编码.png", "编码.lrc", "逐字.krc"], paths) {
                try FileManager.default.copyItem(at: fixture(name), to: path)
            }
            let audio = try LocalAudio(url)
            let first = try await audio.metadata()
            #expect(first.cover == .file(paths[0]) && first.lyrics?.lyric == line)
            try FileManager.default.removeItem(at: paths[2])
            try Data("krc1broken".utf8).write(to: paths[3])
            let fallback = try await audio.metadata()
            #expect(fallback.lyrics?.lyric == plain && fallback.lyrics?.lxlyric == words)
        }

        @Test("同名复合 LRC", .enabled(if: fixtures != nil))
        func composite() async throws {
            let metadata = try await LocalAudio(fixture("复合.wav")).metadata()
            #expect(metadata.lyrics?.lyric == plain && metadata.lyrics?.lxlyric == words)
        }

        @Test("复合标签覆盖、翻译、罗马音与无效字段")
        func tags() throws {
            let text = ["lrc": plain, "tlrc": line, "rlrc": "[00:01.00]shi", "awlrc": words]
            let content = text.map { "\($0.key):\(Data($0.value.utf8).base64EncodedString())" }.joined(separator: ",")
            let parsed = try LocalLyrics.parse("旧文本\r\n[AWLRC:\(content),tlrc:?,awlrc:dGVzdA==]")
            #expect(parsed.lyric == plain && parsed.lxlyric == words)
            #expect(parsed.tlyric == line && parsed.rlyric == text["rlrc"])
        }

        @Test("KRC 解压与逐字标签", .enabled(if: fixtures != nil))
        func krc() async throws {
            let metadata = try await LocalAudio(fixture("逐字.wav")).metadata()
            #expect(metadata.lyrics?.lyric == plain + "\n" && metadata.lyrics?.lxlyric == words + "\n")
        }

        @Test("KRC 时间换算、语言轨与实体")
        func language() throws {
            let json = #"{"content":[{"type":0,"lyricContent":[["ce","shi"]]},{"type":1,"lyricContent":[["A&amp;B"]]}]}"#
            let body = "[id:$abc]\r\n[language:\(Data(json.utf8).base64EncodedString())]\n[61452,50]<0,50,1>&lt;"
            let parsed = try LocalLyrics.parseKRC(body)
            #expect(parsed.lxlyric == "[01:01.452]<0,50><")
            #expect(parsed.lyric == "[01:01.452]<")
            #expect(parsed.rlyric == "[01:01.452]ceshi" && parsed.tlyric == "[01:01.452]A&B")
        }
    }

    @Suite("音频边界")
    struct BoundaryTests {
        @Test("错误分类", .enabled(if: fixtures != nil), arguments: [
            ("missing.wav", LocalAudioError.missing), ("truncated.wav", .truncated),
            ("broken.flac", .invalidContainer("flac")), ("empty.wav", .empty),
            ("unsupported.ape", .unsupportedExtension("ape")),
        ])
        func invalid(_ name: String, expected: LocalAudioError) throws {
            let url = try fixture(name)
            #expect(throws: expected) { try LocalAudio(url) }
        }

        @Test("扩展名与实际容器不符", .enabled(if: fixtures != nil))
        func mismatch() throws {
            let url = try fixture(UUID().uuidString + ".mp3")
            try FileManager.default.copyItem(at: fixture("编码.wav"), to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            #expect(throws: LocalAudioError.invalidContainer("mp3")) { try LocalAudio(url) }
        }

        @Test("仅接受音频域 EOF")
        func eof() {
            #expect(LocalAudio.isEOF(NSError(domain: NSOSStatusErrorDomain, code: -39)))
            #expect(LocalAudio.isEOF(NSError(domain: "com.apple.coreaudio.avfaudio", code: -39)))
            #expect(!LocalAudio.isEOF(NSError(domain: NSCocoaErrorDomain, code: -39)))
            #expect(!LocalAudio.isEOF(NSError(domain: NSOSStatusErrorDomain, code: -50)))
        }

        @Test("不支持的编码保留来源、阶段与错误码")
        func codecErrors() {
            for domain in [NSOSStatusErrorDomain, "com.apple.coreaudio.avfaudio"] {
                for code in [1718449215, 1954115647] {
                    let error = NSError(domain: domain, code: code)
                    #expect(LocalAudioError.decoding("AVAudioFile.open", error) ==
                            .unsupportedCodec("AVAudioFile.open", domain: domain, code: code))
                    let wrapped = NSError(domain: AVFoundationErrorDomain, code: -11800,
                                          userInfo: [NSUnderlyingErrorKey: error])
                    #expect(LocalAudioError.decoding("读取 PCM", wrapped) ==
                            .unsupportedCodec("读取 PCM", domain: AVFoundationErrorDomain, code: -11800, underlying: code))
                }
            }
            let code = AVError.decoderNotFound.rawValue
            let missing = NSError(domain: AVFoundationErrorDomain, code: code)
            #expect(LocalAudioError.decoding("音轨", missing) ==
                    .unsupportedCodec("音轨", domain: AVFoundationErrorDomain, code: code))
            let other = NSError(domain: NSCocoaErrorDomain, code: 1718449215)
            #expect(LocalAudioError.decoding("读取", other) ==
                    .decodeFailed(stage: "读取", domain: NSCocoaErrorDomain, code: other.code, underlying: nil))
            let device = NSError(domain: AVFoundationErrorDomain, code: -11800,
                                 userInfo: [NSUnderlyingErrorKey: NSError(domain: NSOSStatusErrorDomain, code: -66681)])
            #expect(LocalAudioError.decoding("AVPlayer", device) ==
                    .decodeFailed(stage: "AVPlayer", domain: AVFoundationErrorDomain, code: -11800, underlying: -66681))
        }

        @Test("未知长度、零帧和提前 EOF")
        func length() throws {
            #expect(try LocalAudio.validateEnd(frames: 48_000, length: 0) == .unverified)
            #expect(throws: LocalAudioError.noFrames) { try LocalAudio.validateEnd(frames: 0, length: 0) }
            #expect(throws: LocalAudioError.incomplete(expected: 48_000, actual: 100)) {
                try LocalAudio.validateEnd(frames: 100, length: 48_000)
            }
        }

        @Test("损坏 KRC")
        func krc() {
            #expect(throws: LocalAudioError.self) { try LocalLyrics.decodeKRC(Data("krc1bad".utf8)) }
            #expect(throws: LocalAudioError.self) { try LocalLyrics.decodeKRC(Data()) }
        }

        @Test("非有限和负数定位", .enabled(if: fixtures != nil))
        @MainActor func invalidSeek() async throws {
            let audio = try LocalAudio(fixture("编码.wav"))
            let player = LocalPlayer(audio)
            await #expect(throws: LocalAudioError.invalidSeek) { try await player.seek(to: .nan) }
            await #expect(throws: LocalAudioError.invalidSeek) { try await audio.readAsset(from: -1) }
        }
    }

    @Test("WAV 全量 PCM、时长与中点", .enabled(if: fixtures != nil))
    func decodeWAV() async throws {
        let audio = try LocalAudio(fixture("中文 空格 #1.wav"))
        let file = try audio.decode()
        let reader = try await audio.readAsset()
        let tail = try await audio.readAsset(from: 0.5)
        #expect(file.pcm.frames == 48_000 && file.pcm.duration == 1)
        #expect(file.pcm.rms == reader.pcm.rms && file.pcm.peak == reader.pcm.peak)
        #expect(abs(try #require(file.pcm.rms) - 0.0625) < 0.0001)
        #expect(abs(file.pcm.peak - 0.0884) < 0.0001)
        #expect(tail.firstTime == 0.5 && tail.pcm.frames == 24_000)
        #expect((tail.pcm.rms ?? 0) > 0.06)
    }
}

extension AudioIntegration.MetadataTests {
    @Test("UTF-16 双端 BOM、截断与 GBK 歧义")
    func ambiguous() throws {
        for (bom, encoding) in [(Data([0xff, 0xfe]), String.Encoding.utf16LittleEndian),
                                (Data([0xfe, 0xff]), .utf16BigEndian)] {
            let bytes = bom + (try #require(line.data(using: encoding)))
            #expect(LocalLyrics.decodeLRC(bytes) == line)
            #expect(LocalLyrics.decodeLRC(bytes.dropLast()) == nil)
        }
        // 旧版 jschardet 4.1.0 对三个短样本均检测为 UTF-8。
        for (bytes, text) in [(Data([0xc2, 0xa9]), "©"), (Data([0xc3, 0xa9]), "é"), (Data([0xc2, 0xb7]), "·")] {
            #expect(LocalLyrics.decodeLRC(bytes) == text)
        }
        #expect(LocalLyrics.decodeLRC(Data([0xc2, 0xa9, 0xd6, 0xd0])) == "漏中")
        #expect(LocalLyrics.decodeLRC(Data([0xef, 0xbb, 0xbf, 0xd6, 0xd0])) == nil)
    }

    @Test("大写附件与有界读取", .enabled(if: fixtures != nil))
    func uppercase() async throws {
        let directory = try fixture(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        func path(_ ext: String) -> URL { directory.appendingPathComponent("a." + ext) }
        for (ext, source) in [("flac", "内嵌.flac"), ("JPG", "中文 空格 #1.jpg"), ("Png", "编码.png"),
                              ("LRC", "编码.lrc"), ("KRC", "逐字.krc")] {
            try FileManager.default.copyItem(at: fixture(source), to: path(ext))
        }
        let audio = try LocalAudio(path("flac"))
        let first = try await audio.metadata()
        #expect(first.cover == .file(path("JPG")) && first.lyrics?.lyric == line)
        try FileManager.default.removeItem(at: path("JPG"))
        try Data(repeating: 32, count: LocalLyrics.limit).write(to: path("LRC"))
        #expect(try LocalAudio.readLyrics(path("LRC")) == nil)
        let second = try await audio.metadata()
        #expect(second.cover == .file(path("Png")) && second.lyrics?.lxlyric == words + "\n")
    }

    @Test("KRC 每行首个时间、异常语言与缺失填充")
    func tolerant() throws {
        let json = #"{"content":[null,{"type":2,"lyricContent":42},{"type":1,"lyricContent":["bad"]},{"type":0,"lyricContent":[["ni"],["hao"],["a","b"]]}]}"#
        let encoded = Data(json.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
        let parsed = try LocalLyrics.parseKRC("[language:\(encoded)]\n[1,2]甲[3,4]\n[5,6]乙")
        #expect(parsed.lyric == "[00:00.001]甲[3,4]\n[00:00.005]乙")
        #expect(parsed.rlyric == "[00:00.001]ni\n[00:00.005]hao\na,b")
        #expect(parsed.tlyric == nil)
        let content = Data(plain.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
        let split = content.prefix(4) + " \t" + content.dropFirst(4)
        let tags = try LocalLyrics.parse("[awlrc:lrc:\(split),tlrc:\(content)!,rlrc:A]")
        #expect(tags.lyric == plain && tags.tlyric == nil && tags.rlyric == nil)
    }

    @Test("压缩 KRC 解压后拒绝密集重复时间标签")
    func compressedTags() throws {
        let raw = Array(String(repeating: "[0,0]", count: 500_000).utf8)
        var count = compressBound(uLong(raw.count))
        var compressed = [UInt8](repeating: 0, count: Int(count))
        let status = compress(&compressed, &count, raw, uLong(raw.count))
        try #require(status == Z_OK)
        let key: [UInt8] = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
                            0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69]
        var data = Data("krc1".utf8)
        for i in 0..<Int(count) { data.append(compressed[i] ^ key[i % key.count]) }
        #expect(throws: LocalAudioError.lyricsTooLarge) { try LocalLyrics.decodeKRC(data) }
    }

    @Test("KRC 行数、时间、语言和输出预算")
    func budgets() {
        #expect(throws: LocalAudioError.lyricsTooLarge) {
            try LocalLyrics.parseKRC(String(repeating: "\n", count: 20_000))
        }
        let json = #"{"content":["# + String(repeating: "{},", count: 16) + "{}]}"
        let language = Data(json.utf8).base64EncodedString()
        #expect(throws: LocalAudioError.lyricsTooLarge) { try LocalLyrics.parseKRC("[language:\(language)]") }
        #expect(throws: LocalAudioError.lyricsTooLarge) {
            try LocalLyrics.parse(String(repeating: "x", count: LocalLyrics.limit))
        }
        #expect(throws: LocalAudioError.lyricsTooLarge) {
            try LocalLyrics.parseKRC(String(repeating: "a", count: LocalLyrics.limit / 2 + 1))
        }
    }
}

extension AudioIntegration.BoundaryTests {
    @Test("64 MiB PCM 精确边界与多一帧", arguments: [UInt32(1), 2, 4, 8])
    func pcmBudget(_ channels: UInt32) throws {
        let frames = 16_777_216 / Int64(channels)
        try LocalPCMPlayer.checkBudget(frames: frames, channels: channels)
        #expect(throws: LocalAudioError.clipTooLarge) {
            try LocalPCMPlayer.checkBudget(frames: frames + 1, channels: channels)
        }
    }

    @Test("Tap 重置错误与 PCM")
    @MainActor func tapReset() throws {
        let tap = try PlayerTap()
        tap.publish(status: -66681, list: nil, frames: 0)
        #expect(tap.snapshot(reset: true).error == "Tap OSStatus -66681")
        #expect(tap.snapshot().error == nil && tap.snapshot().pcm.frames == 0)
    }

    // 两个任务都在 MainActor，调用方只能在被测操作首次挂起后继续。
    @MainActor private func started<T: Sendable>(_ operation: @escaping @MainActor () async throws -> T)
        async -> Task<T, any Error> {
        let (stream, signal) = AsyncStream<Void>.makeStream()
        let task = Task {
            signal.finish()
            return try await operation()
        }
        for await _ in stream {}
        return task
    }

    @Test("准备中暂停或停止会取消起播", .enabled(if: fixtures != nil), arguments: [false, true])
    @MainActor func pausePending(_ stop: Bool) async throws {
        let local = LocalPlayer(try LocalAudio(fixture("编码.wav")))
        local.player.isMuted = true
        defer { local.stop() }
        let pending = await started { try await local.play() }
        if stop { local.stop() } else { local.pause() }
        await #expect(throws: CancellationError.self) { try await pending.value }
        #expect(local.player.rate == 0)
        if stop { #expect(local.player.currentItem == nil) }
    }

    @Test("旧 Seek 取消或被取代时不影响新请求", .enabled(if: fixtures != nil), arguments: [false, true])
    @MainActor func superseded(_ cancel: Bool) async throws {
        let local = LocalPlayer(try LocalAudio(fixture("编码.wav")))
        local.player.isMuted = true
        defer { local.stop() }
        try await local.prepare()
        let old = await started { try await local.seek(to: 0.13) }
        if cancel { old.cancel() }
        let latest = try await local.seek(to: 0.57)
        await #expect(throws: CancellationError.self) { try await old.value }
        #expect(abs(latest - 0.57) < 0.001)
    }
}
