import Foundation
import LXDomain

/// id 使用 v7 已落盘的成员文本键，meta 内的发行标识独立保留 JSON 原文。
public struct LibraryTrackInput: Sendable {
    public let id: String
    public let name: String
    public let singer: String
    public let source: String
    public let interval: String?
    public let meta: LegacyJSON

    public init(id: String, name: String, singer: String, source: String, interval: String? = nil, meta: LegacyJSON) {
        self.id = id
        self.name = name
        self.singer = singer
        self.source = source
        self.interval = interval
        self.meta = meta
    }
}

public enum LibraryTrackLocation: Sendable {
    case top, bottom
}

extension LibraryDatabaseStore {
    private static let builtins = ["default", "love", "temp"]
    private static let directoryQuery = """
        SELECT l.id, l.name, l.source, l.sourceListId, l.position, l.locationUpdateTime, s.sourceListId
        FROM my_list l LEFT JOIN my_list_source_sync s ON s.listId = l.id AND s.source = l.source
        """

    // 旧端将数值写入 TEXT 列时可能附带 .0。只处理来源编号，不能转换歌单或歌曲主键。
    private static func legacyNumericSourceID(_ value: String) -> String? {
        guard value.hasSuffix(".0"), value.wholeMatch(of: /-?[0-9]+\.0/) != nil else { return nil }
        return String(value.dropLast(2))
    }

    private static func directoryRow(_ row: SQLiteRow) throws -> LibraryList {
        var sourceListId = try row.optionalText(3)
        if let raw = sourceListId, let numeric = legacyNumericSourceID(raw), try row.optionalText(6) != raw {
            sourceListId = numeric
        }
        return try LibraryList(
            id: row.text(0), name: row.text(1), source: row.optionalText(2), sourceListId: sourceListId,
            position: row.integer(4), locationUpdateTime: row.optionalInteger(5)
        )
    }

    private func directory() throws -> [LibraryList] {
        try db.rows(Self.directoryQuery + " ORDER BY l.position, l.rowid", [], Self.directoryRow)
    }

    func directoryEntry(_ id: String) throws -> LibraryList? {
        try db.rows(Self.directoryQuery + " WHERE l.id = ?", [.text(id)], Self.directoryRow).first
    }

    func directoryEntry(source: String, sourceListId: String) throws -> LibraryList? {
        let candidates = try db.rows("""
            \(Self.directoryQuery)
            WHERE l.source = ?1 AND l.sourceListId IN (?2, ?2 || '.0')
            ORDER BY l.sourceListId = ?2 DESC, l.position, l.rowid
            """, [.text(source), .text(sourceListId)], Self.directoryRow)
        return candidates.first { $0.sourceListId?.utf8.elementsEqual(sourceListId.utf8) == true }
    }

    public func listPlaylists() throws -> [LibraryList] {
        try read { try directory() }
    }

    static func validateID(_ id: String) throws {
        guard !id.isEmpty, !id.utf8.contains(0) else { throw LibraryError.invalidValue("id") }
    }

    private static func validateName(_ name: String) throws {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw LibraryError.invalidValue("歌单名称")
        }
    }

    /// 内置歌单没有目录行。即使本次批次为空，也要核对目标与预期版本。
    @discardableResult
    func requirePlaylist(_ id: String, expectedVersion: String? = nil) throws -> LibraryList? {
        try Self.validateID(id)
        let entry = try directoryEntry(id)
        guard entry != nil || Self.builtins.contains(id) else { throw LibraryError.playlistNotFound }
        if let expectedVersion, expectedVersion != revisions.version(id) { throw LibraryError.staleVersion }
        return entry
    }

    public func createPlaylist(
        id: String, name: String, position: Int = -1, source: String? = nil, sourceListId: String? = nil
    ) throws {
        try Self.validateID(id)
        try Self.validateName(name)
        guard (source == nil && sourceListId == nil) ||
                (source?.isEmpty == false && sourceListId?.isEmpty == false) else {
            throw LibraryError.invalidValue("source/sourceListId")
        }
        try write {
            guard !Self.builtins.contains(id), try directoryEntry(id) == nil else {
                throw LibraryError.playlistAlreadyExists
            }
            let lists = try directory()
            let index: Int64
            if lists.indices.contains(position) {
                index = Int64(position)
                var ids = lists.map(\.id)
                ids.insert(id, at: position)
                try assignPositions(ids, current: lists)
            } else {
                let last = lists.last?.position ?? -1
                guard last < Int64.max else { throw LibraryError.invalidValue("position") }
                index = last + 1
            }
            try db.run("""
                INSERT INTO my_list (id, name, position, source, sourceListId) VALUES (?, ?, ?, ?, ?)
                """, [.text(id), .text(name), .integer(index), .text(source), .text(sourceListId)], expecting: 1)
            if let source, let sourceListId, Self.legacyNumericSourceID(sourceListId) != nil {
                try recordExplicitSourceID(id, source: source, sourceListId: sourceListId)
            }
            return .identity(id)
        }
    }

    public func renamePlaylist(id: String, name: String) throws {
        try Self.validateName(name)
        try write {
            guard let list = try directoryEntry(id) else { throw LibraryError.playlistNotFound }
            guard !list.name.utf8.elementsEqual(name.utf8) else { return nil }
            try db.run("UPDATE my_list SET name = ? WHERE id = ?", [.text(name), .text(id)], expecting: 1)
            return .directoryOnly
        }
    }

    public func removePlaylist(id: String) throws {
        try write {
            guard try directoryEntry(id) != nil else { throw LibraryError.playlistNotFound }
            try deletePlaylist(id)
            return .identity(id)
        }
    }

    func deletePlaylist(_ id: String) throws {
        try clearRows(in: "my_list_music_info_order", listId: id)
        try clearRows(in: "my_list_music_info", listId: id)
        try clearRows(in: "my_list_source_sync", listId: id)
        try db.run("DELETE FROM my_list WHERE id = ?", [.text(id)], expecting: 1)
    }

    func clearRows(in table: StaticString, listId: String) throws {
        let count = try db.scalar("SELECT count(*) FROM \(table) WHERE listId = ?", [.text(listId)])
        try db.run("DELETE FROM \(table) WHERE listId = ?", [.text(listId)], expecting: Int(count))
    }

    /// 拖动时传入实际选区。仅有最终顺序时，按最少的移除与插入推断移动项。
    public func reorderPlaylists(orderedIds: [String], movedIds: [String]? = nil) throws {
        try write {
            let lists = try directory()
            let current = lists.map { LibraryKey($0.id) }
            let requested = orderedIds.map(LibraryKey.init)
            guard current.count == requested.count, Set(current) == Set(requested) else {
                throw LibraryError.invalidValue("歌单顺序")
            }
            let moved: Set<LibraryKey>
            if let movedIds {
                moved = Set(movedIds.map(LibraryKey.init))
                guard moved.count == movedIds.count, moved.isSubset(of: current),
                      current.filter({ !moved.contains($0) }) == requested.filter({ !moved.contains($0) }) else {
                    throw LibraryError.invalidValue("移动歌单标识")
                }
            } else {
                moved = Set(requested.difference(from: current).insertions.compactMap {
                    if case .insert(_, let key, _) = $0 { return key }
                    return nil
                })
            }
            guard current != requested else { return nil }
            try assignPositions(orderedIds, current: lists, moved: moved)
            return .directoryOnly
        }
    }

    private func assignPositions(_ ids: [String], current: [LibraryList], moved: Set<LibraryKey> = []) throws {
        let positions = Dictionary(uniqueKeysWithValues: current.map { (LibraryKey($0.id), $0.position) })
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        try db.statement("""
            UPDATE my_list SET position = ?, locationUpdateTime = coalesce(?, locationUpdateTime) WHERE id = ?
            """) { statement in
            for (index, id) in ids.enumerated() {
                let key = LibraryKey(id)
                let active = moved.contains(key)
                guard let old = positions[key], old != index || active else { continue }
                try db.run(statement, [.integer(Int64(index)), active ? .integer(now) : .text(nil), .text(id)], expecting: 1)
            }
        }
    }

    static func distinctTracks(_ tracks: [LibraryTrackInput]) throws -> [LibraryTrackInput] {
        var seen = Set<LibraryKey>()
        return try tracks.filter {
            try validateID($0.id)
            return seen.insert(LibraryKey($0.id)).inserted
        }
    }

    private func matchingIDs(_ listId: String, ids: [String]) throws -> [String] {
        var seen = Set<LibraryKey>()
        return try db.statement("SELECT 1 FROM my_list_music_info WHERE listId = ? AND id = ?") { statement in
            try ids.filter {
                try Self.validateID($0)
                guard seen.insert(LibraryKey($0)).inserted else { return false }
                return try db.next(statement, [.text(listId), .text($0)]) != nil
            }
        }
    }

    @discardableResult
    public func addTracks(
        to listId: String, tracks: [LibraryTrackInput], location: LibraryTrackLocation = .bottom,
        expectedVersion: String? = nil
    ) throws -> Bool {
        try write {
            let list = try requirePlaylist(listId, expectedVersion: expectedVersion)
            return try addMissing(tracks, to: listId, list: list, location: location)
        }
    }

    private func addMissing(
        _ tracks: [LibraryTrackInput], to listId: String, list: LibraryList?, location: LibraryTrackLocation
    ) throws -> Change? {
        let added = try db.statement("SELECT 1 FROM my_list_music_info WHERE listId = ? AND id = ?") { statement in
            try Self.distinctTracks(tracks).filter {
                try db.next(statement, [.text(listId), .text($0.id)]) == nil
            }
        }
        // 全部命中时连排序检查和来源状态写入也跳过。
        guard !added.isEmpty else { return nil }
        let top = location == .top
        let summary = try ensureOrder(listId, prependCount: top ? added.count : 0)
        let before = try sourceOrder(list)
        let bound = try db.rows("""
            SELECT "order" FROM my_list_music_info_order WHERE listId = ?
            ORDER BY "order" \(top ? "ASC" : "DESC") LIMIT 1
            """, [.text(listId)]) { try $0.integer(0) }.first
        let orders = SparseOrderPlanner.allocateOrders(
            count: added.count, prev: top ? nil : bound, next: top ? bound : nil
        )
        try insertMusic(listId, tracks: added)
        let ids = added.map(\.id)
        if let orders {
            try insertOrders(listId, ids: ids, orders: orders)
        } else {
            let current = try orderedIDs(listId)
            try recenter(listId, ids: top ? ids + current : current + ids)
        }
        try recordSourceEdit(list, before: before, location: location)
        return Change(
            listId: listId, rewrite: !summary.reliable || orders == nil || bound == nil,
            verifiedCount: summary.count + added.count
        )
    }

    func insertMusic(_ listId: String, tracks: [LibraryTrackInput]) throws {
        try db.statement("""
            INSERT INTO my_list_music_info(id, listId, name, singer, source, interval, meta)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """) { statement in
            for track in tracks { try db.run(statement, track.bindings(listId), expecting: 1) }
        }
    }

    @discardableResult
    public func updateTracks(
        in listId: String, tracks: [LibraryTrackInput], expectedVersion: String? = nil
    ) throws -> Bool {
        try write {
            try requirePlaylist(listId, expectedVersion: expectedVersion)
            var changes = 0
            let differs = """
                WHERE id = ?1 AND listId = ?2 AND
                    (name IS NOT ?3 OR singer IS NOT ?4 OR source IS NOT ?5 OR interval IS NOT ?6 OR meta IS NOT ?7)
                """
            try db.statement("""
                UPDATE my_list_music_info SET name = ?3, singer = ?4, source = ?5, interval = ?6, meta = ?7
                \(differs)
                """) { statement in
                try db.statement("SELECT 1 FROM my_list_music_info \(differs)") { check in
                    for track in tracks {
                        let values = try track.bindings(listId)
                        let changed = try db.run(statement, values)
                        if changed == 0, try db.next(check, values) != nil {
                            throw LibraryError.unexpectedRowCount(expected: 1, actual: 0)
                        }
                        changes += changed
                    }
                }
            }
            return changes > 0 ? Change(listId: listId) : nil
        }
    }

    @discardableResult
    public func removeTracks(
        from listId: String, ids: [String], expectedVersion: String? = nil
    ) throws -> Bool {
        try write {
            let list = try requirePlaylist(listId, expectedVersion: expectedVersion)
            let matched = try matchingIDs(listId, ids: ids)
            guard !matched.isEmpty else { return nil }
            return try removeMatched(matched, from: listId, list: list)
        }
    }

    private func removeMatched(_ matched: [String], from listId: String, list: LibraryList?) throws -> Change {
        let summary = try ensureOrder(listId)
        let before = try sourceOrder(list)
        try deleteMusic(listId, ids: matched)
        try recordSourceEdit(list, before: before)
        return Change(listId: listId, rewrite: !summary.reliable, verifiedCount: summary.count - matched.count)
    }

    func deleteMusic(_ listId: String, ids: [String], rebuildingOrder: Bool = false) throws {
        var statements = ["DELETE FROM my_list_music_info WHERE listId = ? AND id = ?"]
        if !rebuildingOrder {
            statements.append("DELETE FROM my_list_music_info_order WHERE listId = ? AND musicInfoId = ?")
        }
        for sql in statements {
            try db.statement(sql) { statement in
                for id in ids { try db.run(statement, [.text(listId), .text(id)], expecting: 1) }
            }
        }
    }

    @discardableResult
    public func deduplicate(in listId: String, expectedVersion: String? = nil) throws -> Bool {
        try write {
            try requirePlaylist(listId, expectedVersion: expectedVersion)
            let summary = try ensureOrder(listId)
            return summary.reliable ? nil : Change(listId: listId, rewrite: true, verifiedCount: summary.count)
        }
    }

    /// 只在写事务中修复。按旧版左连接顺序取首次出现的成员，缺行在前，忽略孤立行。
    private func ensureOrder(_ listId: String, prependCount: Int = 0) throws -> PlaylistOrderSummary {
        let summary = try orderSummary(listId)
        if !summary.reliable {
            try recenter(listId, ids: legacyIDs(listId), offset: prependCount)
        }
        return summary
    }

    func orderedIDs(_ listId: String) throws -> [String] {
        try db.rows("""
            SELECT musicInfoId FROM my_list_music_info_order WHERE listId = ? ORDER BY "order", rowid
            """, [.text(listId)]) { try $0.text(0) }
    }

    func recenter(_ listId: String, ids: [String], offset: Int = 0) throws {
        guard offset >= 0, ids.count <= Int(SparseOrderPlanner.orderLimit / SparseOrderPlanner.step) - offset else {
            throw LibraryError.invalidValue("可分配的排序范围")
        }
        try clearRows(in: "my_list_music_info_order", listId: listId)
        let orders = ids.indices.map { SparseOrderPlanner.initialOrder(index: $0 + offset) }
        try insertOrders(listId, ids: ids, orders: orders)
    }

    private func insertOrders(_ listId: String, ids: [String], orders: [Int64]) throws {
        try db.statement("""
            INSERT INTO my_list_music_info_order(listId, musicInfoId, "order") VALUES (?, ?, ?)
            """) { statement in
            for (id, order) in zip(ids, orders) {
                try db.run(statement, [.text(listId), .text(id), .integer(order)], expecting: 1)
            }
        }
    }

    /// 只从当前事务中取选中的完整行。目标已有的成员保留原位置和发行，仍从来源移除。
    @discardableResult
    public func moveTracks(
        from source: String, to destination: String, ids: [String], location: LibraryTrackLocation,
        expectedSourceVersion: String, expectedDestinationVersion: String
    ) throws -> Bool {
        try writeChanges {
            let from = try requirePlaylist(source, expectedVersion: expectedSourceVersion)
            let to = try requirePlaylist(destination, expectedVersion: expectedDestinationVersion)
            guard !source.utf8.elementsEqual(destination.utf8), !ids.isEmpty else { return (false, []) }
            var selected = Set<LibraryKey>()
            let tracks = try db.statement("""
                SELECT name, singer, source, interval, meta FROM my_list_music_info WHERE listId = ? AND id = ?
                """) { statement in
                try ids.compactMap { id -> LibraryTrackInput? in
                    try Self.validateID(id)
                    guard selected.insert(LibraryKey(id)).inserted,
                          let row = try db.next(statement, [.text(source), .text(id)]) else { return nil }
                    return try LibraryTrackInput(
                        id: id, name: row.text(0), singer: row.text(1), source: row.text(2),
                        interval: row.optionalText(3), meta: row.json(4, "my_list_music_info.meta")
                    )
                }
            }
            guard !tracks.isEmpty else { return (false, []) }
            let added = try addMissing(tracks, to: destination, list: to, location: location)
            let destinationState = try sourceStateBytes(destination)
            let moved = tracks.map(\.id)
            let removed = try removeMatched(moved, from: source, list: from)
            // 第二端的触发器也可能改写第一端。提交前复核目标快照、选中成员及排序行。
            guard try sourceStateBytes(destination) == destinationState else {
                throw LibraryError.invalidValue("跨歌单移动")
            }
            try db.statement("""
                SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM my_list_music_info WHERE listId = ?1 AND id = ?3)
                  AND NOT EXISTS (SELECT 1 FROM my_list_music_info_order WHERE listId = ?1 AND musicInfoId = ?3)
                  AND EXISTS (SELECT 1 FROM my_list_music_info WHERE listId = ?2 AND id = ?3)
                  AND (SELECT count(*) FROM my_list_music_info_order WHERE listId = ?2 AND musicInfoId = ?3) = 1
                """) { statement in
                for id in moved {
                    guard try db.next(statement, [.text(source), .text(destination), .text(id)]) != nil else {
                        throw LibraryError.invalidValue("跨歌单移动")
                    }
                }
            }
            return (true, [added, removed].compactMap { $0 })
        }
    }

    @discardableResult
    public func moveTracks(
        in listId: String, ids: [String], to position: Int, expectedVersion: String? = nil
    ) throws -> Bool {
        try write {
            let list = try requirePlaylist(listId, expectedVersion: expectedVersion)
            let selected = try matchingIDs(listId, ids: ids)
            guard !selected.isEmpty else { return nil }
            let summary = try ensureOrder(listId)
            let remaining = summary.count - selected.count
            let index = SparseOrderPlanner.insertionIndex(position: position, length: remaining)
            let reverse = index > remaining - index
            let slice = try db.rows("""
                SELECT musicInfoId FROM my_list_music_info_order WHERE listId = ?
                ORDER BY \(reverse ? #""order" DESC, rowid DESC"# : #""order", rowid"#) LIMIT ? OFFSET ?
                """, [.text(listId), .integer(Int64(selected.count)), .integer(Int64(reverse ? remaining - index : index))]) {
                try LibraryKey($0.text(0))
            }
            let change = Change(listId: listId, rewrite: true, verifiedCount: summary.count)
            if slice == (reverse ? Array(selected.reversed()) : selected).map(LibraryKey.init) {
                return summary.reliable ? nil : change
            }
            let before = try sourceOrder(list)
            let moved = try db.statement("""
                SELECT "order" FROM my_list_music_info_order WHERE listId = ? AND musicInfoId = ?
                """) { statement in
                try selected.map { id in
                    guard let row = try db.next(statement, [.text(listId), .text(id)]) else {
                        throw LibraryError.invalidValue("歌曲排序")
                    }
                    return try OrderRow(id: id, order: row.integer(0))
                }
            }
            let selection = String(decoding: try JSONEncoder().encode(selected), as: UTF8.self)
            let updates = try SparseOrderPlanner.planOrderMove(
                moved: moved, position: index, remaining: remaining
            ) { offset, count in
                try db.rows("""
                    SELECT musicInfoId, "order" FROM my_list_music_info_order
                    WHERE listId = ? AND musicInfoId NOT IN (SELECT value FROM json_each(?))
                    ORDER BY "order", rowid LIMIT ? OFFSET ?
                    """, [.text(listId), .text(selection), .integer(Int64(count)), .integer(Int64(offset))]) {
                    try OrderRow(id: $0.text(0), order: $0.integer(1))
                }
            }
            if let updates {
                try db.statement("""
                    UPDATE my_list_music_info_order SET "order" = ? WHERE listId = ? AND musicInfoId = ?
                    """) { statement in
                    for update in updates {
                        try db.run(statement, [.integer(update.order), .text(listId), .text(update.id)], expecting: 1)
                    }
                }
            } else {
                let keys = Set(selected.map(LibraryKey.init))
                var all = try (before ?? orderedIDs(listId)).filter { !keys.contains(LibraryKey($0)) }
                all.insert(contentsOf: selected, at: index)
                try recenter(listId, ids: all)
            }
            try recordSourceEdit(list, before: before, moved: true)
            return change
        }
    }
}

private extension LibraryTrackInput {
    func bindings(_ listId: String) throws -> [SQLiteValue] {
        _ = try LibraryReleaseFields(id: id, source: source, meta: meta)
        return [
            .text(id), .text(listId), .text(name), .text(singer), .text(source), .text(interval),
            .text(String(decoding: meta.bytes, as: UTF8.self)),
        ]
    }
}
