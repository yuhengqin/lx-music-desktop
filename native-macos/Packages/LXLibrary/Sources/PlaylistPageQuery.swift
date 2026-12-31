import Foundation
import LXDomain

public struct LibraryTrackPosition: Sendable, Equatable {
    public let rowIndex: Int
    public let version: String
    public let coordinate: PlaylistCoordinate?
    public let anchor: PlaybackAnchor?
}

struct PlaylistOrderSummary {
    let count: Int
    let reliable: Bool
}

extension LibraryDatabaseStore {
    /// 版本和排序可靠性来自同一快照。兼容查询能展示旧行，但不能给它承诺可用的播放锚点。
    package func playlistReadContext(listId: String) throws -> (version: String, orderRevision: String?) {
        try read {
            try requirePlaylist(listId)
            let reliable = try orderSummary(listId).reliable
            return (revisions.version(listId), reliable ? revisions.order(listId) : nil)
        }
    }

    public func playlistVersion(listId: String) throws -> String {
        try read {
            try requirePlaylist(listId)
            return revisions.version(listId)
        }
    }

    public func orderRevision(listId: String) throws -> String {
        try read {
            try requirePlaylist(listId)
            return revisions.order(listId)
        }
    }

    public func totalCount(listId: String) throws -> Int {
        try read {
            try requirePlaylist(listId)
            return try memberCount(listId)
        }
    }

    private func memberCount(_ id: String) throws -> Int {
        if let known = orderSummaries[LibraryKey(id)] { return known.count }
        return try Int(db.scalar("SELECT count(*) FROM my_list_music_info WHERE listId = ?", [.text(id)]))
    }

    // 同数目仍可能同时有缺行和多余行。用两个覆盖索引归并检查，受控写入可沿用已知结果。
    func orderSummary(_ id: String) throws -> PlaylistOrderSummary {
        let key = LibraryKey(id)
        if let known = orderSummaries[key] { return known }
        let count = try memberCount(id)
        let bound = SparseOrderPlanner.orderLimit
        let invalid = try db.scalar("""
            SELECT (SELECT count(*) FROM my_list_music_info_order WHERE listId = ?1) != ?2
                OR EXISTS (
                    SELECT id FROM my_list_music_info WHERE listId = ?1
                    EXCEPT SELECT musicInfoId FROM my_list_music_info_order WHERE listId = ?1
                    ORDER BY 1 LIMIT 1
                ) OR EXISTS (
                    SELECT 1 FROM my_list_music_info_order WHERE listId = ?1 AND
                    (typeof("order") != 'integer' OR "order" NOT BETWEEN ?3 AND ?4
                      OR rowid NOT BETWEEN -9007199254740991 AND 9007199254740991)
                )
            """, [.text(id), .integer(Int64(count)), .integer(-bound), .integer(bound)])
        let summary = PlaylistOrderSummary(count: count, reliable: invalid == 0)
        orderSummaries[key] = summary
        return summary
    }

    // 旧库缺少排序时按歌曲 rowid 排在前面。重复关联只取最早的真实坐标。
    private static let legacyJoin = """
        FROM my_list_music_info m
        LEFT JOIN my_list_music_info_order o ON o.rowid = (
            SELECT x.rowid FROM my_list_music_info_order x INDEXED BY index_my_list_music_info_order
            WHERE x.listId = m.listId AND x.musicInfoId = m.id ORDER BY x."order", x.rowid LIMIT 1
        )
        WHERE m.listId = ?
        """
    private static let legacySort = #"o."order", o.rowid, m.rowid"#

    func legacyIDs(_ id: String) throws -> [String] {
        try db.rows("SELECT m.id \(Self.legacyJoin) ORDER BY \(Self.legacySort)", [.text(id)]) { try $0.text(0) }
    }

    public func loadPage(
        listId: String, expectedVersion: String? = nil, offset: Int = 0, limit: Int = 100,
        cursor: PlaylistCursor? = nil
    ) throws -> PlaylistPage {
        try read {
            try requirePlaylist(listId, expectedVersion: expectedVersion)
            guard offset >= 0, (1...500).contains(limit) else { throw LibraryError.invalidCursor }
            let id = try RawID(text: listId)
            let version = revisions.version(listId)
            let summary = try orderSummary(listId)
            let total = summary.count
            let previous: PlaylistCoordinate?
            if summary.reliable && offset > 0 && offset < total {
                previous = try previousCoordinate(id, version: version, offset: offset, total: total)
            } else {
                previous = nil
            }
            if let cursor {
                switch cursor.status(listId: id, version: version, offset: offset, previous: previous, totalCount: total) {
                case .valid: break
                case .staleVersion: throw LibraryError.staleVersion
                default: throw LibraryError.invalidCursor
                }
            }
            guard offset <= total else { throw LibraryError.invalidCursor }
            let count = min(limit, total - offset)
            let rows: [PlaylistPage.Row]
            if count == 0 {
                rows = []
            } else if summary.reliable {
                rows = try pageRows(listId, after: previous, count: count)
            } else {
                // 不修改异常旧库，也不把整单传到 Swift。没有可靠的分界时只能用偏移续读。
                rows = try db.rows("""
                    SELECT CASE WHEN typeof(o."order") = 'integer' THEN o."order" END, o.rowid,
                           m.id, m.name, m.singer, m.source, m.interval, m.meta
                    \(Self.legacyJoin) ORDER BY \(Self.legacySort) LIMIT ? OFFSET ?
                    """, [.text(listId), .integer(Int64(count)), .integer(Int64(offset))]) {
                    try Self.pageRow($0)
                }
            }
            guard rows.count == count else { throw LibraryError.invalidValue("歌单排序") }
            let end = offset + count
            var next: PlaylistCursor?
            if summary.reliable, end < total, let coordinate = rows.last?.coordinate {
                let candidate = PlaylistCursor(listId: id, version: version, offset: end, coordinate: coordinate)
                if candidate.status(listId: id, version: version, offset: end, previous: coordinate, totalCount: total) == .valid {
                    next = candidate
                    recentCursors.append(candidate)
                    if recentCursors.count > 64 { recentCursors.removeFirst() }
                }
            }
            return try PlaylistPage(
                listId: id, version: version, totalCount: total, offset: offset, rows: rows, cursor: next
            )
        }
    }

    private func previousCoordinate(
        _ id: RawID, version: String, offset: Int, total: Int
    ) throws -> PlaylistCoordinate {
        if let known = recentCursors.last(where: { $0.offset == offset && $0.listId == id && $0.version == version }) {
            return known.coordinate
        }
        // 随机跳页或分页分界已淘汰时，只从较近一端查排序索引，不读取跳过的歌曲。
        let reverse = total - offset < offset - 1
        let skip = reverse ? total - offset : offset - 1
        let coordinate = try db.rows("""
            SELECT "order", rowid FROM my_list_music_info_order INDEXED BY idx_playlist_order_range
            WHERE listId = ? ORDER BY \(reverse ? #""order" DESC, rowid DESC"# : #""order", rowid"#)
            LIMIT 1 OFFSET ?
            """, [.text(id.value), .integer(Int64(skip))]) { try $0.coordinate() }.first
        guard let coordinate else { throw LibraryError.invalidCursor }
        return coordinate
    }

    private func pageRows(_ listId: String, after: PlaylistCoordinate?, count: Int) throws -> [PlaylistPage.Row] {
        var values: [SQLiteValue] = [.text(listId)]
        let range = after == nil ? "" : #"AND (o."order", o.rowid) > (?, ?)"#
        if let after { values += [.integer(after.order), .integer(after.rowid)] }
        values.append(.integer(Int64(count)))
        return try db.rows("""
            SELECT o."order", o.rowid, m.id, m.name, m.singer, m.source, m.interval, m.meta
            FROM my_list_music_info_order o INDEXED BY idx_playlist_order_range
            CROSS JOIN my_list_music_info m ON m.listId = o.listId AND m.id = o.musicInfoId
            WHERE o.listId = ? \(range) ORDER BY o."order", o.rowid LIMIT ?
            """, values, Self.pageRow)
    }

    private static func pageRow(_ row: SQLiteRow) throws -> PlaylistPage.Row {
        let fields = try LibraryReleaseFields(id: row.text(2), source: row.text(5), meta: row.json(7, "my_list_music_info.meta"))
        return try fields.makeRow(
            name: row.text(3), singer: row.text(4), interval: row.optionalText(6), coordinate: row.optionalCoordinate()
        )
    }

    package func searchPlaylist(
        listId: String, expectedVersion: String, keyword: String, reusing previous: LibraryPlaylistSearch?
    ) throws -> LibraryPlaylistSearch {
        return try read {
            try requirePlaylist(listId, expectedVersion: expectedVersion)
            guard !keyword.isEmpty else { throw LibraryError.invalidValue("keyword") }
            let ids: [String]
            var index: PlaylistSearchIndex
            if let previous, previous.listId.utf8.elementsEqual(listId.utf8), previous.version == expectedVersion {
                index = previous.index
                ids = previous.ids
            } else {
                let summary = try orderSummary(listId)
                let source = summary.reliable ? """
                    FROM my_list_music_info_order o INDEXED BY idx_playlist_order_range
                    CROSS JOIN my_list_music_info m ON m.listId = o.listId AND m.id = o.musicInfoId
                    WHERE o.listId = ? ORDER BY o."order", o.rowid
                    """ : "\(Self.legacyJoin) ORDER BY \(Self.legacySort)"
                index = PlaylistSearchIndex(capacity: summary.count)
                ids = try db.rows("SELECT m.id, m.name, m.singer, m.source, m.meta \(source)", [.text(listId)]) { row in
                    let id = try row.text(0)
                    do {
                        let fields = try LibraryReleaseFields(
                            id: id, source: row.text(3), meta: row.json(4, "my_list_music_info.meta")
                        )
                        try index.append(name: row.text(1), singer: row.text(2), album: fields.albumName)
                    } catch LibraryError.invalidValue {
                        // 仅隔离当前成员的坏字段。保留原位置，选中锚点和后续页面仍按原始序号定位。
                        try index.skipInvalidRow()
                    }
                    return id
                }
                guard ids.count == summary.count else { throw LibraryError.invalidValue("歌单排序") }
            }
            return try LibraryPlaylistSearch(listId: listId, version: expectedVersion, index: index,
                                             ids: ids, positions: index.matches(keyword))
        }
    }

    package func loadSearchPage(_ search: LibraryPlaylistSearch, offset: Int, limit: Int) throws -> PlaylistPage {
        try read {
            let listId = search.listId
            try requirePlaylist(listId, expectedVersion: search.version)
            let total = search.positions.count
            guard (0...total).contains(offset), (1...500).contains(limit) else { throw LibraryError.invalidCursor }
            // 匹配位置已经有序，直接按主键读取。保留旧库缺失坐标及重复排序的读法。
            let rows = try db.statement("""
                SELECT CASE WHEN typeof(o."order") = 'integer' THEN o."order" END, o.rowid,
                       m.id, m.name, m.singer, m.source, m.interval, m.meta
                \(Self.legacyJoin) AND m.id = ?
                """) { statement in
                try search.positions[offset..<min(offset + limit, total)].map { index in
                    guard let row = try db.next(statement, [.text(listId), .text(search.ids[index])]) else {
                        throw LibraryError.invalidValue("歌单成员")
                    }
                    return try Self.pageRow(row)
                }
            }
            return try PlaylistPage(listId: RawID(text: listId), version: search.version, totalCount: total,
                                    offset: offset, rows: rows, cursor: nil)
        }
    }

    public func locateTrack(
        listId: String, trackId: String, expectedVersion: String? = nil
    ) throws -> LibraryTrackPosition? {
        try read {
            try requirePlaylist(listId, expectedVersion: expectedVersion)
            try Self.validateID(trackId)
            return try position(in: listId, id: trackId)
        }
    }

    public func validateAnchor(_ anchor: PlaybackAnchor) throws -> (status: PlaylistPositionStatus, position: LibraryTrackPosition?) {
        try read {
            let listId = anchor.listId.value
            guard anchor.listId.kind == .text, anchor.id.kind == .text else { return (.needsRelocation, nil) }
            let position: LibraryTrackPosition?
            do {
                try requirePlaylist(listId)
                position = try self.position(in: listId, id: anchor.id.value)
            } catch LibraryError.playlistNotFound {
                position = nil
            }
            var status = anchor.status(
                listId: anchor.listId, orderRevision: revisions.order(listId), current: position?.coordinate
            )
            if position != nil && position?.anchor == nil && status != .staleVersion { status = .needsRelocation }
            return (status, position)
        }
    }

    private func position(in listId: String, id: String) throws -> LibraryTrackPosition? {
        let version = revisions.version(listId)
        if try !orderSummary(listId).reliable {
            return try db.rows("""
                SELECT ord, rid, idx FROM (
                    SELECT CASE WHEN typeof(o."order") = 'integer' THEN o."order" END AS ord, o.rowid AS rid,
                           m.id, row_number() OVER (ORDER BY \(Self.legacySort)) - 1 AS idx
                    \(Self.legacyJoin)
                ) WHERE id = ?
                """, [.text(listId), .text(id)]) {
                try LibraryTrackPosition(
                    rowIndex: Int($0.integer(2)), version: version, coordinate: $0.optionalCoordinate(), anchor: nil
                )
            }.first
        }
        guard let coordinate = try db.rows("""
            SELECT "order", rowid FROM my_list_music_info_order WHERE listId = ? AND musicInfoId = ? LIMIT 1
            """, [.text(listId), .text(id)], { try $0.coordinate() }).first else { return nil }
        let index = try db.scalar("""
            SELECT count(*) FROM my_list_music_info_order INDEXED BY idx_playlist_order_range
            WHERE listId = ? AND ("order", rowid) < (?, ?)
            """, [.text(listId), .integer(coordinate.order), .integer(coordinate.rowid)])
        let anchor: PlaybackAnchor?
        if coordinate.rowid.magnitude <= 9_007_199_254_740_991 && coordinate.order.magnitude <= 9_007_199_254_740_991 {
            anchor = try PlaybackAnchor(
                listId: RawID(text: listId), id: RawID(text: id), orderRevision: revisions.order(listId), coordinate: coordinate
            )
        } else {
            anchor = nil
        }
        return LibraryTrackPosition(rowIndex: Int(index), version: version, coordinate: coordinate, anchor: anchor)
    }
}

// 批量写入和分页共用字段校验。写入时保留已解析的标量，避免为每首歌重新编解码标识。
struct LibraryReleaseFields {
    private let id: String
    private let source: MusicSource?
    private let legacySource: String?
    private let filePath: String?
    private let songId, albumId, albumAudioId, txSongId: LegacyJSON?
    fileprivate let albumName: String?
    private let hash, copyrightId, strMediaMid, albumMid: String?

    init(id: String, source: String, meta: LegacyJSON) throws {
        try LibraryDatabaseStore.validateID(id)
        guard case .object = meta.value else {
            throw LibraryError.invalidValue("source/meta")
        }
        let platform = MusicSource(rawValue: source)
        let isLegacy = platform == nil && (source == "xm" || source == "bd")
        guard platform != nil || isLegacy else {
            throw LibraryError.invalidValue("source/meta")
        }
        func text(_ key: String) throws -> String? {
            switch meta[key]?.value {
            case .none, .null: return nil
            case .string(let value): return value
            default: throw LibraryError.invalidValue("meta.\(key)")
            }
        }
        func identifier(_ key: String) throws -> LegacyJSON? {
            guard let field = meta[key] else { return nil }
            switch field.value {
            case .null, .string(""): return nil
            case .number, .string: return field
            default: throw LibraryError.invalidValue("meta.\(key)")
            }
        }
        self.id = id
        self.source = platform
        self.legacySource = isLegacy ? source : nil
        songId = try identifier("songId")
        var path = try text("filePath")
        if platform == .local {
            if path == nil, case .string(let value) = songId?.value { path = value }
            guard path?.isEmpty == false else { throw LibraryError.invalidValue("meta.filePath") }
        } else if path != nil {
            throw LibraryError.invalidValue("meta.filePath")
        }
        // 旧本地歌曲仅在 songId 缺省时可用路径补齐，显式 null 或空串仍然无效。
        // 已停用历史平台（xm/bd）允许保留缺失 songId 的记录供只读浏览与管理。
        if !isLegacy {
            guard songId != nil || (platform == .local && meta["songId"] == nil) else {
                throw LibraryError.invalidValue("meta.songId")
            }
        }
        filePath = path
        albumId = try identifier("albumId")
        albumAudioId = try identifier("albumAudioId")
        txSongId = platform == .tx ? try identifier("id") : nil
        albumName = try text("albumName")
        hash = try text("hash")
        copyrightId = try text("copyrightId")
        strMediaMid = try text("strMediaMid")
        albumMid = try text("albumMid")
    }

    func makeRow(
        name: String, singer: String, interval: String?, coordinate: PlaylistCoordinate?
    ) throws -> PlaylistPage.Row {
        func raw(_ field: LegacyJSON?) throws -> RawID? {
            try field.map { try RawID(token: String(decoding: $0.bytes, as: UTF8.self)) }
        }
        if let legacySource {
            let summary = try LegacyTrackSummary(
                source: legacySource, id: RawID(text: id), songId: raw(songId),
                albumId: raw(albumId), albumName: albumName
            )
            return PlaylistPage.Row(
                legacy: summary, name: name, singer: singer, interval: interval, coordinate: coordinate
            )
        }
        return PlaylistPage.Row(
            release: try summary(), name: name, singer: singer, interval: interval, coordinate: coordinate
        )
    }

    func summary() throws -> ReleaseIdentity {
        guard let source else { throw LibraryError.invalidValue("source/meta") }
        func raw(_ field: LegacyJSON?) throws -> RawID? {
            try field.map { try RawID(token: String(decoding: $0.bytes, as: UTF8.self)) }
        }
        let song = try raw(songId) ?? filePath.map { try RawID(text: $0) }
        return try ReleaseIdentity(
            track: TrackIdentity(source: source, id: RawID(text: id), filePath: filePath), songId: song,
            albumId: raw(albumId), albumName: albumName, hash: hash, albumAudioId: raw(albumAudioId),
            copyrightId: copyrightId, strMediaMid: strMediaMid, txSongId: raw(txSongId), albumMid: albumMid
        )
    }
}

private extension SQLiteRow {
    func coordinate() throws -> PlaylistCoordinate {
        try PlaylistCoordinate(order: integer(0), rowid: integer(1))
    }

    func optionalCoordinate() throws -> PlaylistCoordinate? {
        guard try optionalInteger(0) != nil else { return nil }
        return try coordinate()
    }
}
