import Foundation
import LXDomain
import Testing

func fixture(_ name: String, extension suffix: String = "json") throws -> Data {
    let root = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
    return try Data(contentsOf: root.appendingPathComponent("Tests/Compatibility/Contracts/\(name).\(suffix)"))
}

@discardableResult
func roundTrip<T: Sendable & Codable & Equatable>(_ original: T) throws -> T {
    let encoded = try JSONEncoder().encode(original)
    let decoded = try JSONDecoder().decode(T.self, from: encoded)
    #expect(decoded == original)
    return decoded
}

func golden<T: Sendable & Codable & Equatable>(_ type: T.Type, _ name: String) throws -> T {
    let bytes = try fixture(name)
    let value = try JSONDecoder().decode(type, from: bytes)
    let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? NSDictionary
    let expected = try JSONSerialization.jsonObject(with: bytes) as? NSDictionary
    #expect(object == expected)
    return try roundTrip(value)
}

func elements(_ node: LegacyJSON?) throws -> [LegacyJSON] {
    guard case .array(let items) = node?.value else { throw ContractError.invalidField("array") }
    return items
}

@Test("旧版原文经跨模块 Codable 传递后逐字节一致", arguments: [
    "legacy-sync", "legacy-music", "legacy-empty-album", "legacy-source", "legacy-playback", "legacy-page", "legacy-anchor",
])
func envelopeBytes(name: String) throws {
    let input = try fixture(name)
    let decoded = try roundTrip(LegacyJSON(input))
    #expect(decoded.bytes == input)
}

@Test("同步信封的原始键序、缺省、零时长与四种身份")
func syncLayout() throws {
    let root = try roundTrip(LegacyJSON(fixture("legacy-sync")))
    let lists = try elements(root["userList"])
    #expect(try lists[0].rawID("id") == RawID(token: "7"))
    #expect(try lists[1].rawID("id") == RawID(text: "7.0"))
    #expect(lists[0]["sourceListId"] == nil)
    #expect(lists[1]["sourceListId"]?.bytes == Data("null".utf8))
    let songs = try lists.flatMap { try elements($0["list"]) }
    guard case .object(let fields) = songs[0].value,
          case .object(let nested) = songs[0]["meta"]?["extra"]?.value
    else { throw ContractError.invalidField("meta.extra") }
    #expect(fields.map(\.key) == ["name", "id", "singer", "source", "interval", "meta"])
    #expect(nested.map(\.key) == ["二", "a"])
    #expect(songs[0]["interval"]?.bytes == Data("0".utf8))
    #expect(songs[1]["interval"] == nil)
    #expect(songs[2]["interval"]?.bytes == Data("null".utf8))
    let releases = try songs.map { try roundTrip(ReleaseIdentity(musicInfo: $0)) }
    for release in releases { try release.validateCompleteReleaseKey() }
    let tracks = releases.map(\.track)
    let tokens = ["123", #""123""#, #""123.0""#, "123.0"]
    #expect(tracks.map { $0.id?.token } == tokens)
    #expect(releases.map { $0.songId?.token } == tokens)
    #expect(tracks.map { $0.id?.kind } == [.integer, .text, .text, .floating])
    #expect(releases.last?.albumId?.token == "1.20e+2")
    let sameSource = try tokens.map { try TrackIdentity(source: .kw, id: RawID(token: $0)) }
    #expect(Set(sameSource).count == 4)
    for (index, track) in sameSource.enumerated() {
        let decoded = try roundTrip(track)
        #expect(decoded.id?.token == tokens[index])
    }
}

@Test("显式空值、缺省、空白、转义键及多语言原文")
func presence() throws {
    let explicit = try roundTrip(LegacyJSON(Data(#"{"a": null}"#.utf8)))
    let omitted = try roundTrip(LegacyJSON(Data("{}".utf8)))
    #expect(explicit["a"]?.bytes == Data("null".utf8))
    #expect(omitted["a"] == nil)
    let original = Data(" \r\n{\"\\u0061\": [\"é\", \"e\\u0301\", \"音楽\", \"\\\"\"], \"b\": 1.00}\t".utf8)
    let envelope = try roundTrip(LegacyJSON(original))
    #expect(envelope.bytes == original)
    #expect(try elements(envelope["a"]).count == 4)
    #expect(try envelope.rawID("b")?.token == "1.00")
}

@Test("身份不经浮点中转", arguments: ["-0", "9007199254740993123456789", "1.2300E-09", #""\u0031""#])
func arbitraryIDs(token: String) throws {
    let decoded = try roundTrip(RawID(token: token))
    #expect(decoded.token == token)
}

@Test("歌单元数据保留原始 UTF-8 与转义值，拒绝未转义控制字节并报告相对位置")
func playlistMetadataStrings() throws {
    let raw = "\u{FEFF}专辑 e\u{301} \u{1D11E}"
    let prefix = Data("前缀".utf8)
    let bytes = prefix + Data(#"{"albumName":"\#(raw)","\u0069d":"a\\b\"c\u0000","":""}"#.utf8)
    let json = try roundTrip(LegacyJSON(bytes.dropFirst(prefix.count)))
    guard case .string(let name) = json["albumName"]?.value,
          case .string(let id) = json["id"]?.value, case .string("") = json[""]?.value
    else { throw ContractError.invalidField("meta") }
    #expect(name.utf8.elementsEqual(raw.utf8))
    #expect(id == "a\\b\"c\0")
    let nested = Data(#"{"K":"字母","K":"符号","名":[2,{"id":"7"}]}"#.utf8)
    let padded = prefix + nested + prefix
    let sliced = try LegacyJSON(padded.dropFirst(prefix.count).dropLast(prefix.count))
    #expect(sliced["K"]?.bytes == Data(#""字母""#.utf8))
    #expect(sliced["K"]?.bytes == Data(#""符号""#.utf8))
    #expect(try elements(sliced["名"]).last?["id"]?.bytes == Data(#""7""#.utf8))
    for control in UInt8(0)...31 {
        let input = prefix + Data([34, 65, control, 34])
        #expect(throws: ContractError.invalidJSON(byteOffset: 2)) {
            try LegacyJSON(input.dropFirst(prefix.count))
        }
    }
}

@Test("无效 JSON 与歧义键被拒绝", arguments: [
    "", "null false", "[1,]", #"{"a":2,}"#, #"{"a":1,"\u0061":2}"#, #"{"a":"\q"}"#,
    "01", "1.", ".1", "1e+", "NaN", "truex",
])
func malformedJSON(input: String) {
    #expect(throws: (any Error).self) { try LegacyJSON(Data(input.utf8)) }
}

@Test("无效标量不能作为 ID", arguments: ["true", "null", "\"\"", "{}", "[]", "01"])
func malformedID(input: String) {
    #expect(throws: (any Error).self) { try RawID(token: input) }
}

@Test("六平台、同曲异版、本地历史变体和下载身份")
func releases() throws {
    let music = try elements(LegacyJSON(fixture("legacy-music")))
    let releases = try music.map { try roundTrip(ReleaseIdentity(musicInfo: $0)) }
    #expect(Set(releases.map(\.track.source)) == Set(MusicSource.allCases))
    #expect(releases[0].track == releases[7].track)
    #expect(releases[0] != releases[7])
    #expect(releases[1].hash == "hash-2")
    #expect(releases[1].albumAudioId?.value == "2")
    #expect(releases[2].strMediaMid == "3")
    #expect(releases[3].copyrightId == "4")
    #expect(releases[4].track.filePath == "/synthetic/5.flac")
    #expect(releases[5].track.filePath == "/synthetic/11.flac")
    #expect(releases[6].albumName == nil)
    let chosen = try ReleaseIdentity(musicInfo: music[1], quality: .k128)
    #expect(chosen.qualityHash == "hash-2")
    #expect(try chosen != ReleaseIdentity(musicInfo: music[1], quality: .flac))
    #expect(try chosen != ReleaseIdentity(musicInfo: music[1], quality: .k128, downloadId: "d1"))
    let local = try LegacyJSON(Data(#"{"source":"local","meta":{"filePath":"/合成 路径/曲.flac"}}"#.utf8))
    let track = try roundTrip(ReleaseIdentity(musicInfo: local).track)
    #expect(track.id == nil)
    #expect(track.filePath == "/合成 路径/曲.flac")
    #expect(throws: ContractError.self) { try TrackIdentity(source: .local) }
    #expect(throws: ContractError.self) { try TrackIdentity(source: .wy) }
}

@Test("发行投影区分平台字段并保留本地缺省键")
func releaseProjection() throws {
    let local = try LegacyJSON(Data(#"{"source":"local","meta":{"filePath":"/synthetic/1.flac"}}"#.utf8))
    let release = try ReleaseIdentity(musicInfo: local)
    #expect(release.songId?.value == release.track.filePath)
    #expect(local["meta"]?["songId"] == nil)
    let tx = try LegacyJSON(Data(#"{"id":"tx_a","source":"tx","meta":{"id":123,"songId":"a","albumMid":"A","strMediaMid":"M"}}"#.utf8))
    let item = try roundTrip(ReleaseIdentity(musicInfo: tx))
    #expect(item.txSongId?.kind == .integer)
    #expect(item.songId?.value == "a")
    #expect(item.albumMid == "A")
    let invalid = try LegacyJSON(Data(#"{"id":"kg_a","source":"kg","meta":{}}"#.utf8))
    #expect(throws: ContractError.invalidField("meta.songId")) { try ReleaseIdentity(musicInfo: invalid) }
    let unknown = try LegacyJSON(Data(#"{"id":"x","source":"xm","meta":{"songId":1}}"#.utf8))
    try roundTrip(unknown)
    #expect(throws: ContractError.self) { try ReleaseIdentity(musicInfo: unknown) }
}

@Test("根节点深度 0，闭合数组的叶节点深度最多 128")
func jsonDepthBoundary() throws {
    func nested(_ depth: Int) -> Data {
        Data((String(repeating: "[", count: depth) + "0" + String(repeating: "]", count: depth)).utf8)
    }
    try roundTrip(LegacyJSON(nested(128)))
    #expect(throws: ContractError.invalidJSON(byteOffset: 129)) { try LegacyJSON(nested(129)) }
}

@Test("合法代理对解码，孤立代理项与非法 UTF-8 拒绝，正负零身份分离")
func unicodeAndSignedZero() throws {
    let pair = try roundTrip(LegacyJSON(Data(#""\uD834\uDD1E""#.utf8)))
    guard case .string(let decoded) = pair.value else { throw ContractError.invalidField("string") }
    #expect(decoded == "\u{1D11E}")
    for bytes in [Data(#""\uD834""#.utf8), Data(#""\uDD1E""#.utf8), Data([0x22, 0xc0, 0xaf, 0x22])] {
        #expect(throws: (any Error).self) { try LegacyJSON(bytes) }
    }
    #expect(try Set([RawID(token: "-0"), RawID(token: "0")]).count == 2)
}

@Test("酷我与 QQ 音乐缺少专辑时允许空字段，成员 ID 仍必填")
func emptyAlbumProjection() throws {
    let records = try elements(roundTrip(LegacyJSON(fixture("legacy-empty-album"))))
    let releases = try records.map { try roundTrip(ReleaseIdentity(musicInfo: $0)) }
    #expect(releases.map(\.track.source) == [.kw, .tx])
    for (music, release) in zip(records, releases) {
        #expect(release.albumId == nil)
        #expect(release.albumName == "")
        #expect(music["meta"]?["albumId"]?.bytes == Data("\"\"".utf8))
        #expect(try elements(release.releaseKey).last?["albumId"]?.bytes == Data("\"\"".utf8))
    }
    let invalid = try LegacyJSON(Data(#"{"id":"","source":"kw","meta":{"songId":123,"albumId":""}}"#.utf8))
    #expect(throws: ContractError.invalidField("id")) { try ReleaseIdentity(musicInfo: invalid) }
}

@Test("发行包含显示字段和完整有序元数据，仅排除顶层动态补全")
func musicReleaseScope() throws {
    let original = try #require(LegacyJSON(fixture("legacy-playback"))["musicInfo"])
    let reference = try ReleaseIdentity(musicInfo: original, quality: .k128)
    let text = String(decoding: original.bytes, as: UTF8.self)
    func replacing(_ old: String, _ new: String) throws -> ReleaseIdentity {
        let music = try LegacyJSON(Data(text.replacingOccurrences(of: old, with: new).utf8))
        return try roundTrip(ReleaseIdentity(musicInfo: music, quality: .k128))
    }
    for (old, new) in [
        ("Track 2", "Track 2 现场版"), ("歌手", "另一歌手"), ("03:30", "03:45"),
        (#""size": null"#, #""size":"3M""#),
        (#""songId":"#, #""extra":{"picUrl":"nested"},"songId":"#),
    ] {
        let changed = try replacing(old, new)
        try changed.validateCompleteReleaseKey()
        #expect(changed.track == reference.track)
        #expect(changed.albumName == reference.albumName)
        #expect(changed.quality == reference.quality)
        #expect(changed != reference)
    }
    let dynamic = try replacing(#""songId":"#, #""picUrl":"cover","toggleMusicInfo":{"id":"wy_2"},"songId":"#)
    let escaped = try replacing("Track 2", #"Tr\u0061ck 2"#)
    #expect(Set([reference, dynamic, escaped]).count == 1)
    let descending = try replacing(#""songId":"#, #""extra":{"2":"y","1":"x"},"songId":"#)
    let ascending = try replacing(#""songId":"#, #""extra":{"1":"x","2":"y"},"songId":"#)
    #expect(descending.releaseKey != ascending.releaseKey)
}
