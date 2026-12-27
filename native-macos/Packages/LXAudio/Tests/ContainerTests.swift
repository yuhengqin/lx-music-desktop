import AVFoundation
import Testing
@testable import LXAudio

extension AudioIntegration.MetadataTests {
    @Test("FLAC 多艺术家、专辑与本地发行身份", .enabled(if: fixtures != nil))
    func credits() async throws {
        let root = try #require(fixtures).appendingPathComponent("audio")
        let url = root.appendingPathComponent(UUID().uuidString + ".flac")
        var data = try Data(contentsOf: root.appendingPathComponent("flac-48000.flac"))
        // 仅在临时副本的 Vorbis comment 块加入三项标签，保留原始音频。
        try #require(data[42] == 4 && data[45] == 14 && data[59] == 0)
        var fields = Data()
        for text in ["ARTIST= 甲 ", "ARTIST=乙", "ALBUM= 专辑 "] {
            fields.append(contentsOf: [UInt8(text.utf8.count), 0, 0, 0])
            fields.append(contentsOf: text.utf8)
        }
        data[45] += UInt8(fields.count)
        data[56] = 3
        data.insert(contentsOf: fields, at: 60)
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let result = try await LocalAudio(url).metadata()
        #expect(result.singer == "甲、乙")
        #expect(result.albumName == "专辑")
        #expect(result.release.songId?.value == url.path && result.ext == "flac")
    }

    @Test("Ogg FLAC 容器时长", .enabled(if: fixtures != nil))
    func oggDuration() async throws {
        let root = try #require(fixtures)
        let audio = try LocalAudio(root.appendingPathComponent("audio/flac-48000.oga"))
        let metadata = try await audio.metadata()
        #expect(metadata.duration == 1)
    }
}

extension AudioIntegration.BoundaryTests {
    @Test("Ogg FLAC 末页截断", .enabled(if: fixtures != nil))
    func truncatedOgg() throws {
        let root = try #require(fixtures).appendingPathComponent("audio")
        let copy = root.appendingPathComponent(UUID().uuidString + ".ogg")
        let data = try Data(contentsOf: root.appendingPathComponent("flac-48000.ogg"))
        try data.dropLast().write(to: copy)
        defer { try? FileManager.default.removeItem(at: copy) }
        let audio = try LocalAudio(copy)
        #expect(throws: LocalAudioError.truncated) { try audio.oggFLACTiming() }
    }
}

extension AudioIntegration.BoundaryTests {
    // 慢速逐位参考算法，修改语义字段后重算 CRC，防止仅靠校验和拦截。
    private func checksum(_ data: inout Data, page: Int) {
        let end = page + 27 + Int(data[page + 26])
        let size = data[(page + 27)..<end].reduce(0) { $0 + Int($1) }
        var crc: UInt32 = 0
        data[(page + 22)..<(page + 26)] = Data(repeating: 0, count: 4)
        for byte in data[page..<(end + size)] {
            crc ^= UInt32(byte) << 24
            for _ in 0..<8 { crc = (crc << 1) ^ (crc >> 31 == 1 ? 0x04C11DB7 : 0) }
        }
        for i in 0..<4 { data[page + 22 + i] = UInt8(truncatingIfNeeded: crc >> (8 * i)) }
    }

    @Test("拒绝伪造 EOS、坏 CRC、页序、流号、granule 与异常 STREAMINFO", .enabled(if: fixtures != nil))
    func forged() async throws {
        let root = try #require(fixtures).appendingPathComponent("audio")
        let url = root.appendingPathComponent(UUID().uuidString + ".ogg")
        defer { try? FileManager.default.removeItem(at: url) }
        let source = try Data(contentsOf: root.appendingPathComponent("flac-48000.ogg"))
        let last = try #require(source.range(of: Data("OggS".utf8), options: .backwards)).lowerBound
        var forged = source
        forged.append(source[last..<(last + 27)])
        forged[source.count + 26] = 0
        forged[source.count + 6] = 1
        forged[source.count + 18] += 1
        checksum(&forged, page: source.count)
        try forged.write(to: url)
        let audio = try LocalAudio(url)
        #expect(throws: LocalAudioError.invalidContainer("Ogg FLAC EOS")) { try audio.oggFLACTiming() }
        await #expect(throws: LocalAudioError.invalidContainer("Ogg FLAC EOS")) { try await audio.metadata() }

        var crc = source
        crc[crc.count - 1] ^= 1
        try crc.write(to: url)
        #expect(throws: LocalAudioError.invalidContainer("Ogg CRC")) { try audio.oggFLACTiming() }

        for offset in [last + 14, last + 18, last + 6, last + 12, 28 + 16, 28 + 17, 28 + 29] {
            var changed = source
            changed[offset] ^= offset == 57 ? 2 : 1
            checksum(&changed, page: offset >= last ? last : 0)
            try changed.write(to: url)
            #expect(throws: LocalAudioError.self) { try audio.oggFLACTiming() }
        }
        var zeroRate = source
        zeroRate[55] = 0
        zeroRate[56] = 0
        zeroRate[57] &= 15
        checksum(&zeroRate, page: 0)
        try zeroRate.write(to: url)
        #expect(throws: LocalAudioError.invalidContainer("FLAC 采样格式")) { try audio.oggFLACTiming() }

        var unknown = source
        unknown[28] = 0
        checksum(&unknown, page: 0)
        try unknown.write(to: url)
        #expect(throws: LocalAudioError.unsupportedCodec("ogg")) { try LocalAudio(url) }
    }

    @Test("首页 CRC 正确仍拒绝与音频帧矛盾的 STREAMINFO", .enabled(if: fixtures != nil))
    func forgedStreamInfo() throws {
        let root = try #require(fixtures).appendingPathComponent("audio")
        let url = root.appendingPathComponent(UUID().uuidString + ".ogg")
        defer { try? FileManager.default.removeItem(at: url) }
        let source = try Data(contentsOf: root.appendingPathComponent("flac-48000.ogg"))
        try source.write(to: url)
        let audio = try LocalAudio(url)
        let original = try #require(try audio.oggFLACTiming())
        #expect(original.rate == 48_000 && original.duration == 1)
        let packet = 27 + Int(source[26])
        var slower = source
        // 20 位采样率，保留与声道和位深共享的低四位。
        slower[packet + 27] = UInt8(24_000 >> 12)
        slower[packet + 28] = UInt8(truncatingIfNeeded: 24_000 >> 4)
        slower[packet + 29] &= 0x0f
        checksum(&slower, page: 0)
        try slower.write(to: url)
        #expect(throws: LocalAudioError.invalidContainer("FLAC 帧采样率")) { try audio.oggFLACTiming() }

        var larger = source
        try #require(source[(packet + 17)..<(packet + 21)].elementsEqual([4, 0, 4, 0]))
        larger[(packet + 17)..<(packet + 21)] = Data([8, 0, 8, 0])
        checksum(&larger, page: 0)
        try larger.write(to: url)
        #expect(throws: LocalAudioError.invalidContainer("FLAC 块长")) { try audio.oggFLACTiming() }
    }

    @Test("合法容器签名与损坏载荷", .enabled(if: fixtures != nil))
    func payload() throws {
        let root = try #require(fixtures)
        let url = root.appendingPathComponent(UUID().uuidString + ".flac")
        defer { try? FileManager.default.removeItem(at: url) }
        try Data("fLaCbad".utf8).write(to: url)
        let audio = try LocalAudio(url)
        do {
            _ = try audio.decode()
            Issue.record("损坏文件不应解码成功")
        } catch let error as LocalAudioError {
            guard case .decodeFailed = error else { throw error }
        }
    }

    @Test("仅视频的 M4A 没有音轨", .enabled(if: fixtures != nil))
    @MainActor func videoOnly() async throws {
        let url = try #require(fixtures).appendingPathComponent(UUID().uuidString + ".m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        try synthesize(["-f", "lavfi", "-i", "color=black:s=32x32", "-frames:v", "1",
                        "-c:v", "mpeg4", "-f", "mp4"], to: url)
        let audio = try LocalAudio(url)
        #expect(throws: LocalAudioError.noAudioTrack) { try audio.decode() }
        await #expect(throws: LocalAudioError.noAudioTrack) { try await audio.readAsset() }
        await #expect(throws: LocalAudioError.noAudioTrack) { try await LocalPlayer(audio).prepare() }
    }

    @Test("仅 Reader 全量 MP3 和原生 FLAC 允许至多 4096 帧填充")
    func padding() {
        for path in ["a.mp3", "a.flac", "a.wav", "a.ogg", "a.oga", "a.m4a"] {
            let sample = Fixture(path: path, codec: "", rate: 48_000, channels: 2, frames: 48_000)
            for extra: Int64 in [-1, 0, 1, 4096, 4097] {
                var probe = Probe()
                probe.full = Measurement(frames: 48_000 + extra, toneHz: 440, rms: 0.06, peak: 0.09, rate: 48_000, channels: 2)
                let reader = probe.checked(sample, reader: true)
                let accepts = ["a.mp3", "a.flac"].contains(path)
                #expect(reader.full.matchesFixture == (extra == 0 || (accepts && (1...4096).contains(extra))))
                #expect(probe.checked(sample).full.matchesFixture == (extra == 0))
            }
        }
    }
}

extension AudioIntegration.BoundaryTests {
    @Test("实际缓冲复制达到 64 MiB 后拒绝下一帧", .enabled(if: fixtures != nil))
    func clipLimit() throws {
        let root = try #require(fixtures)
        let url = root.appendingPathComponent(UUID().uuidString + ".wav")
        defer { try? FileManager.default.removeItem(at: url) }
        let original = try Data(contentsOf: root.appendingPathComponent("audio/pcm_s16le-48000.wav"))
        let payload = try #require(original.range(of: Data("data".utf8))).upperBound + 4
        let limit: Int64 = 8_388_608
        for frames in [limit, limit + 1] {
            var header = Data(original.prefix(payload))
            let bytes = UInt32(frames * 4)
            header.replaceSubrange(4..<8, with: withUnsafeBytes(of: (bytes + UInt32(payload - 8)).littleEndian, Array.init))
            header.replaceSubrange((payload - 4)..<payload, with: withUnsafeBytes(of: bytes.littleEndian, Array.init))
            try header.write(to: url)
            let file = try FileHandle(forWritingTo: url)
            try file.truncate(atOffset: UInt64(payload) + UInt64(bytes))
            try file.close()
            let audio = try LocalAudio(url)
            if frames == limit {
                let clip = try LocalPCMPlayer.decodeClip(audio)
                #expect(clip.frames == limit)
                #expect(clip.buffers.reduce(0) { $0 + Int64($1.frameLength) } == limit)
            } else {
                #expect(throws: LocalAudioError.clipTooLarge) { try LocalPCMPlayer.decodeClip(audio) }
            }
        }
    }
}
