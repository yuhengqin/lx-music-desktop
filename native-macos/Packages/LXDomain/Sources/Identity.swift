import Foundation

/// token 是完整 JSON 标量的原文，不能先经 JS Number 或 Double 中转。
public struct RawID: Codable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case integer, floating, text }
    public let kind: Kind
    public let value: String
    public let token: String

    public init(token: String) throws {
        let json = try LegacyJSON(Data(token.utf8))
        switch json.value {
        case .string(let text):
            guard !text.isEmpty else { throw ContractError.invalidField("id") }
            kind = .text
            value = text
        case .number(let number):
            kind = number.contains(where: { ".eE".contains($0) }) ? .floating : .integer
            value = number
        default:
            throw ContractError.invalidField("id")
        }
        self.token = token
    }

    public init(text: String) throws {
        try self.init(token: String(decoding: JSONEncoder().encode(text), as: UTF8.self))
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.kind == rhs.kind && lhs.value.utf8.elementsEqual(rhs.value.utf8)
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(kind)
        hasher.combine(Data(value.utf8))
    }

    private enum CodingKeys: CodingKey { case token }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(token: fields.decode(String.self, forKey: .token))
    }
}

public enum MusicSource: String, Codable, Sendable, CaseIterable {
    case kw, kg, tx, wy, mg, local
}

public enum Quality: String, Codable, Sendable, CaseIterable {
    case k128 = "128k", k192 = "192k", k320 = "320k"
    case flac, flac24bit, ape, wav
}

public struct TrackIdentity: Codable, Hashable, Sendable {
    public let source: MusicSource
    public let id: RawID?
    public let filePath: String?

    public init(source: MusicSource, id: RawID? = nil, filePath: String? = nil) throws {
        if source == .local {
            guard let filePath, !filePath.isEmpty else { throw ContractError.invalidField("filePath") }
        } else {
            guard id != nil, filePath == nil else { throw ContractError.invalidField("id/filePath") }
        }
        self.source = source
        self.id = id
        self.filePath = filePath
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            source: fields.decode(MusicSource.self, forKey: .source),
            id: fields.decodeIfPresent(RawID.self, forKey: .id),
            filePath: fields.decodeIfPresent(String.self, forKey: .filePath)
        )
    }
}

public struct ReleaseIdentity: Codable, Hashable, Sendable {
    public let track: TrackIdentity
    public let songId: RawID?
    public let albumId: RawID?
    public let albumName: String?
    public let hash: String?
    public let albumAudioId: RawID?
    public let copyrightId: String?
    public let strMediaMid: String?
    public let txSongId: RawID?
    public let albumMid: String?
    public let quality: Quality?
    public let qualityHash: String?
    public let downloadId: String?
    /// 完整 MusicInfo 的发行判定值。摘要缺少完整 meta，不能单独作为取址缓存键。
    public let releaseKey: LegacyJSON?

    public init(
        track: TrackIdentity, songId: RawID? = nil, albumId: RawID? = nil, albumName: String? = nil,
        hash: String? = nil, albumAudioId: RawID? = nil, copyrightId: String? = nil,
        strMediaMid: String? = nil, txSongId: RawID? = nil, albumMid: String? = nil, quality: Quality? = nil,
        qualityHash: String? = nil, downloadId: String? = nil, releaseKey: LegacyJSON? = nil
    ) {
        self.track = track
        self.songId = songId
        self.albumId = albumId
        self.albumName = albumName
        self.hash = hash
        self.albumAudioId = albumAudioId
        self.copyrightId = copyrightId
        self.strMediaMid = strMediaMid
        self.txSongId = txSongId
        self.albumMid = albumMid
        self.quality = quality
        self.qualityHash = qualityHash
        self.downloadId = downloadId
        self.releaseKey = releaseKey
    }

    private struct ProjectedFields: Equatable {
        let track: TrackIdentity
        let songId: RawID
        let albumId: RawID?
        let albumName: String?
        let hash: String?
        let albumAudioId: RawID?
        let copyrightId: String?
        let strMediaMid: String?
        let txSongId: RawID?
        let albumMid: String?
        let qualityHash: String?
    }

    private static func project(source: MusicSource, id: RawID?, meta: LegacyJSON, quality: Quality?) throws -> ProjectedFields {
        var songId = try meta.rawID("songId")
        let path = try meta.text("filePath") ?? (source == .local && songId?.kind == .text ? songId?.value : nil)
        let track = try TrackIdentity(source: source, id: id, filePath: path)
        if source == .local, meta["songId"] == nil, let path {
            songId = try RawID(text: path)
        }
        guard let songId else { throw ContractError.invalidField("meta.songId") }
        var selectedHash: String?
        if let quality {
            selectedHash = try meta["_qualitys"]?[quality.rawValue]?.text("hash")
            if selectedHash == nil, case .array(let entries) = meta["qualitys"]?.value {
                selectedHash = try entries.first { try $0.text("type") == quality.rawValue }?.text("hash")
            }
        }
        return ProjectedFields(
            track: track, songId: songId, albumId: try meta.optionalMetadataID("albumId"),
            albumName: try meta.text("albumName"), hash: try meta.text("hash"),
            albumAudioId: try meta.optionalMetadataID("albumAudioId"), copyrightId: try meta.text("copyrightId"),
            strMediaMid: try meta.text("strMediaMid"), txSongId: source == .tx ? try meta.optionalMetadataID("id") : nil,
            albumMid: try meta.text("albumMid"), qualityHash: selectedHash
        )
    }

    /// 分页摘要可省略发行键，取址和播放必须携带与成员身份及派生字段完全一致的完整键。
    public func validateCompleteReleaseKey() throws {
        guard case .array(let fields) = releaseKey?.value, fields.count == 6,
              case .string(let sourceName) = fields[1].value, sourceName == track.source.rawValue,
              case .object = fields[5].value,
              fields[5]["picUrl"] == nil, fields[5]["toggleMusicInfo"] == nil
        else { throw ContractError.invalidField("releaseKey") }
        let projected: ProjectedFields
        do {
            let id = try fields[0].idValue()
            projected = try Self.project(source: track.source, id: id, meta: fields[5], quality: quality)
        } catch {
            throw ContractError.invalidField("releaseKey")
        }
        let actual = ProjectedFields(
            track: track, songId: projected.songId, albumId: albumId, albumName: albumName,
            hash: hash, albumAudioId: albumAudioId, copyrightId: copyrightId,
            strMediaMid: strMediaMid, txSongId: txSongId, albumMid: albumMid, qualityHash: qualityHash
        )
        guard songId == projected.songId, actual == projected else {
            throw ContractError.invalidField("releaseKey")
        }
    }

    /// 与 musicRelease() 使用相同的字段范围，数字保留原始拼法。
    public init(musicInfo: LegacyJSON, quality: Quality? = nil, downloadId: String? = nil) throws {
        guard let name = try musicInfo.text("source"), let source = MusicSource(rawValue: name),
              let meta = musicInfo["meta"], case .object(let members) = meta.value
        else { throw ContractError.invalidField("source/meta") }
        let projected = try Self.project(source: source, id: try musicInfo.rawID("id"), meta: meta, quality: quality)
        self.init(
            track: projected.track, songId: projected.songId, albumId: projected.albumId, albumName: projected.albumName,
            hash: projected.hash, albumAudioId: projected.albumAudioId, copyrightId: projected.copyrightId,
            strMediaMid: projected.strMediaMid, txSongId: projected.txSongId, albumMid: projected.albumMid,
            quality: quality, qualityHash: projected.qualityHash, downloadId: downloadId,
            releaseKey: try musicInfo.releaseKey(meta: members)
        )
    }
}

extension LegacyJSON {
    public func rawID(_ key: String) throws -> RawID? {
        try self[key]?.idValue()
    }

    fileprivate func idValue() throws -> RawID? {
        if case .null = value { return nil }
        return try RawID(token: String(decoding: bytes, as: UTF8.self))
    }

    // 历史空串代表没有可用的专辑等标识，原字段仍在信封和发行键中。
    fileprivate func optionalMetadataID(_ key: String) throws -> RawID? {
        if case .string("") = self[key]?.value { return nil }
        return try rawID(key)
    }

    fileprivate func releaseKey(meta: [Member]) throws -> LegacyJSON {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        func quoted(_ text: String) throws -> String {
            String(decoding: try encoder.encode(text), as: UTF8.self)
        }
        // 统一空白和转义，保留嵌套成员顺序，不经过字典或浮点数。
        func compact(_ value: Value) throws -> String {
            switch value {
            case .object(let members):
                let fields = try members.map { try quoted($0.key) + ":" + compact($0.value.value) }
                return "{" + fields.joined(separator: ",") + "}"
            case .array(let items):
                return try "[" + items.map { try compact($0.value) }.joined(separator: ",") + "]"
            case .string(let text): return try quoted(text)
            case .number(let token): return token
            case .boolean(let flag): return flag ? "true" : "false"
            case .null: return "null"
            }
        }
        var fields = try ["id", "source", "name", "singer", "interval"].map { try compact(self[$0]?.value ?? .null) }
        fields.append(try compact(.object(meta.filter { $0.key != "picUrl" && $0.key != "toggleMusicInfo" })))
        return try LegacyJSON(Data(("[" + fields.joined(separator: ",") + "]").utf8))
    }

    func text(_ key: String) throws -> String? {
        switch self[key]?.value {
        case .none, .null: return nil
        case .string(let text): return text
        default: throw ContractError.invalidField(key)
        }
    }
}
