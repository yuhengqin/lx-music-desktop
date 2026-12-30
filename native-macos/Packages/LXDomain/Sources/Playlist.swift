public struct PlaylistCoordinate: Codable, Equatable, Sendable {
    public let order: Int64
    public let rowid: Int64

    public init(order: Int64, rowid: Int64) {
        self.order = order
        self.rowid = rowid
    }

    var isSafeForJS: Bool {
        order.magnitude <= 9_007_199_254_740_991 && rowid.magnitude <= 9_007_199_254_740_991
    }
}

public enum PlaylistPositionStatus: String, Codable, Sendable {
    case valid, staleVersion, invalidCursor, anchorMissing, needsRelocation
}

public struct PlaylistCursor: Codable, Equatable, Sendable {
    public let listId: RawID
    public let version: String
    public let offset: Int
    public let coordinate: PlaylistCoordinate

    public init(listId: RawID, version: String, offset: Int, coordinate: PlaylistCoordinate) {
        self.listId = listId
        self.version = version
        self.offset = offset
        self.coordinate = coordinate
    }

    /// totalCount 与 offset - 1 行的 previous 必须取自同一当前快照。
    public func status(
        listId: RawID, version: String, offset: Int, previous: PlaylistCoordinate?, totalCount: Int
    ) -> PlaylistPositionStatus {
        guard self.listId == listId else { return .invalidCursor }
        guard self.version == version, !version.isEmpty else { return .staleVersion }
        guard offset > 0, offset < totalCount, offset <= 9_007_199_254_740_991,
              self.offset == offset, coordinate.isSafeForJS, previous == coordinate
        else { return .invalidCursor }
        return .valid
    }
}

/// 已停用的历史平台（xm、bd）歌单行摘要。保留原始标识供展示与管理，不进入活跃播放源。
public struct LegacyTrackSummary: Codable, Hashable, Sendable {
    public let source: String
    public let id: RawID
    public let songId: RawID?
    public let albumId: RawID?
    public let albumName: String?

    public init(
        source: String, id: RawID, songId: RawID? = nil, albumId: RawID? = nil, albumName: String? = nil
    ) throws {
        guard source == "xm" || source == "bd" else { throw ContractError.invalidField("source") }
        self.source = source
        self.id = id
        self.songId = songId
        self.albumId = albumId
        self.albumName = albumName
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            source: fields.decode(String.self, forKey: .source),
            id: fields.decode(RawID.self, forKey: .id),
            songId: fields.decodeIfPresent(RawID.self, forKey: .songId),
            albumId: fields.decodeIfPresent(RawID.self, forKey: .albumId),
            albumName: fields.decodeIfPresent(String.self, forKey: .albumName)
        )
    }
}

public struct PlaylistPage: Codable, Equatable, Sendable {
    public struct Row: Codable, Equatable, Sendable {
        public let release: ReleaseIdentity?
        public let legacy: LegacyTrackSummary?
        public let name: String
        public let singer: String
        public let interval: String?
        public let coordinate: PlaylistCoordinate?

        public var trackID: RawID? { release?.track.id ?? legacy?.id }
        public var sourceName: String { release?.track.source.rawValue ?? legacy?.source ?? "" }
        public var albumName: String? { release?.albumName ?? legacy?.albumName }
        public var isPlayableSource: Bool { release != nil }

        public init(
            release: ReleaseIdentity, name: String, singer: String, interval: String?,
            coordinate: PlaylistCoordinate?
        ) {
            self.release = release
            self.legacy = nil
            self.name = name
            self.singer = singer
            self.interval = interval
            self.coordinate = coordinate
        }

        public init(
            legacy: LegacyTrackSummary, name: String, singer: String, interval: String?,
            coordinate: PlaylistCoordinate?
        ) {
            self.release = nil
            self.legacy = legacy
            self.name = name
            self.singer = singer
            self.interval = interval
            self.coordinate = coordinate
        }

        private enum CodingKeys: String, CodingKey {
            case release, legacy, name, singer, interval, coordinate
        }

        public init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            let release = try fields.decodeIfPresent(ReleaseIdentity.self, forKey: .release)
            let legacy = try fields.decodeIfPresent(LegacyTrackSummary.self, forKey: .legacy)
            guard (release != nil) != (legacy != nil) else {
                throw ContractError.invalidField("release/legacy")
            }
            self.release = release
            self.legacy = legacy
            self.name = try fields.decode(String.self, forKey: .name)
            self.singer = try fields.decode(String.self, forKey: .singer)
            self.interval = try fields.decodeIfPresent(String.self, forKey: .interval)
            self.coordinate = try fields.decodeIfPresent(PlaylistCoordinate.self, forKey: .coordinate)
        }

        public func encode(to encoder: any Encoder) throws {
            var fields = encoder.container(keyedBy: CodingKeys.self)
            if let release { try fields.encode(release, forKey: .release) }
            if let legacy { try fields.encode(legacy, forKey: .legacy) }
            try fields.encode(name, forKey: .name)
            try fields.encode(singer, forKey: .singer)
            try fields.encodeIfPresent(interval, forKey: .interval)
            try fields.encodeIfPresent(coordinate, forKey: .coordinate)
        }
    }

    public let listId: RawID
    public let version: String
    public let totalCount: Int
    public let offset: Int
    public let rows: [Row]
    public let cursor: PlaylistCursor?

    public init(
        listId: RawID, version: String, totalCount: Int, offset: Int, rows: [Row], cursor: PlaylistCursor?
    ) throws {
        guard !version.isEmpty, offset >= 0, offset <= totalCount, rows.count <= totalCount - offset
        else { throw ContractError.invalidField("version/offset/totalCount") }
        if let cursor {
            let end = offset + rows.count
            guard cursor.status(
                listId: listId, version: version, offset: end, previous: rows.last?.coordinate, totalCount: totalCount
            ) == .valid else { throw ContractError.invalidField("cursor") }
        }
        self.listId = listId
        self.version = version
        self.totalCount = totalCount
        self.offset = offset
        self.rows = rows
        self.cursor = cursor
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            listId: fields.decode(RawID.self, forKey: .listId),
            version: fields.decode(String.self, forKey: .version),
            totalCount: fields.decode(Int.self, forKey: .totalCount),
            offset: fields.decode(Int.self, forKey: .offset),
            rows: fields.decode([Row].self, forKey: .rows),
            cursor: fields.decodeIfPresent(PlaylistCursor.self, forKey: .cursor)
        )
    }
}

public struct PlaybackAnchor: Codable, Equatable, Sendable {
    public let listId: RawID
    public let id: RawID
    public let orderRevision: String
    public let coordinate: PlaylistCoordinate

    public init(listId: RawID, id: RawID, orderRevision: String, coordinate: PlaylistCoordinate) {
        self.listId = listId
        self.id = id
        self.orderRevision = orderRevision
        self.coordinate = coordinate
    }

    /// current 是全单按成员 id 定位的结果，不能用一页中未找到代替。
    public func status(
        listId: RawID, orderRevision: String, current: PlaylistCoordinate?
    ) -> PlaylistPositionStatus {
        guard self.listId == listId, coordinate.isSafeForJS else { return .needsRelocation }
        guard self.orderRevision == orderRevision, !orderRevision.isEmpty else { return .staleVersion }
        guard let current else { return .anchorMissing }
        return current == coordinate ? .valid : .needsRelocation
    }
}
