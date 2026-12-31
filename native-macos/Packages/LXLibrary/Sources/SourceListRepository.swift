import Foundation
import LXDomain

public enum SourceListUpdateMode: Sendable {
    case merge, overwrite
}

public enum SourceListUncollectMode: Sendable {
    case keep
    case remove(expectedMusicIds: [String])
}

/// 单一事务内读取的来源歌单完整快照（含全量有序成员键，不受分页上限截断）。
public struct LibrarySourceListRecord: Sendable {
    public let list: LibraryList
    public let version: String
    public let musicIds: [String]
    public let state: LegacyJSON?
    public let isIncomplete: Bool

    public init(list: LibraryList, version: String, musicIds: [String], state: LegacyJSON?, isIncomplete: Bool) {
        self.list = list
        self.version = version
        self.musicIds = musicIds
        self.state = state
        self.isIncomplete = isIncomplete
    }
}

/// 调用方只提交完整的远端结果。网络请求和用户确认均在数据库事务之外进行。
public protocol SourceListRepository: Actor {
    func readSourceListState(listId: String) throws -> LegacyJSON?
    func readSourceListRecord(listId: String) throws -> LibrarySourceListRecord?
    func readSourceListRecord(source: String, sourceListId: String) throws -> LibrarySourceListRecord?
    func createIncompleteSourcePlaylist(
        preferredId: String, name: String, source: String, sourceListId: String
    ) throws -> LibrarySourceListRecord
    func saveSourceListSync(
        listId: String, source: String, sourceListId: String, state: LegacyJSON, expectedVersion: String
    ) throws
    func applySourceListSync(
        listId: String, expectedVersion: String, expectedSource: String, expectedSourceListId: String,
        expectedName: String, mode: SourceListUpdateMode, state: LegacyJSON, insertTracks: [LibraryTrackInput]
    ) throws -> LibrarySourceListRecord
    func updateSourceList(
        listId: String, source: String, sourceListId: String, musicInfos: [LibraryTrackInput],
        mode: SourceListUpdateMode, baseIds: [String]?, location: LibraryTrackLocation,
        expectedVersion: String
    ) throws
    func uncollectSourceList(
        listId: String, expectedSource: String, expectedSourceListId: String, expectedName: String,
        mode: SourceListUncollectMode, expectedVersion: String
    ) throws
}

public extension SourceListRepository {
    /// 未提供应用设置时沿用旧版默认的置顶策略。
    func updateSourceList(
        listId: String, source: String, sourceListId: String, musicInfos: [LibraryTrackInput],
        mode: SourceListUpdateMode, baseIds: [String]? = nil, expectedVersion: String
    ) throws {
        try updateSourceList(
            listId: listId, source: source, sourceListId: sourceListId, musicInfos: musicInfos,
            mode: mode, baseIds: baseIds, location: .top, expectedVersion: expectedVersion
        )
    }
}

extension LibraryDatabaseStore: SourceListRepository {
    public func readSourceListState(listId: String) throws -> LegacyJSON? {
        try read { try sourceState(listId) }
    }

    public func readSourceListRecord(listId: String) throws -> LibrarySourceListRecord? {
        try read {
            guard let list = try directoryEntry(listId),
                  let source = list.source, !source.isEmpty,
                  let sourceListId = list.sourceListId, !sourceListId.isEmpty else { return nil }
            return try sourceRecord(list, source: source, sourceListId: sourceListId)
        }
    }

    public func readSourceListRecord(source: String, sourceListId: String) throws -> LibrarySourceListRecord? {
        try read {
            guard !source.isEmpty, !sourceListId.isEmpty else { return nil }
            guard let list = try db.rows("""
                SELECT id, name, source, sourceListId, position, locationUpdateTime
                FROM my_list WHERE source = ? AND sourceListId = ? ORDER BY position, rowid LIMIT 1
                """, [.text(source), .text(sourceListId)], { row in
                try LibraryList(
                    id: row.text(0), name: row.text(1), source: row.optionalText(2), sourceListId: row.optionalText(3),
                    position: row.integer(4), locationUpdateTime: row.optionalInteger(5)
                )
            }).first else { return nil }
            return try sourceRecord(list, source: source, sourceListId: sourceListId)
        }
    }

    private func sourceRecord(
        _ list: LibraryList, source: String, sourceListId: String
    ) throws -> LibrarySourceListRecord {
        let state = try sourceState(list.id)
        let decoded = try state.map { try validatedSnapshot($0, source, sourceListId) }
        let ids = try orderSummary(list.id).reliable ? orderedIDs(list.id) : legacyIDs(list.id)
        let incomplete = decoded?.incomplete == true
        return LibrarySourceListRecord(
            list: list, version: revisions.version(list.id), musicIds: ids, state: state, isIncomplete: incomplete
        )
    }

    public func createIncompleteSourcePlaylist(
        preferredId: String, name: String, source: String, sourceListId: String
    ) throws -> LibrarySourceListRecord {
        try Self.validateID(preferredId)
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw LibraryError.invalidValue("歌单名称")
        }
        guard !source.isEmpty, !sourceListId.isEmpty else {
            throw LibraryError.invalidValue("source/sourceListId")
        }
        let builtins = Set(["default", "love", "temp"])
        func record(_ id: String) throws -> LibrarySourceListRecord {
            guard let list = try directoryEntry(id) else { throw LibraryError.playlistNotFound }
            return try sourceRecord(list, source: source, sourceListId: sourceListId)
        }
        let saved = try writeReturning {
            if let existing = try db.rows(
                "SELECT id FROM my_list WHERE source = ? AND sourceListId = ? ORDER BY position, rowid LIMIT 1",
                [.text(source), .text(sourceListId)], { try $0.text(0) }
            ).first {
                return (try record(existing), nil)
            }
            var targetId = preferredId
            if try builtins.contains(targetId) || directoryEntry(targetId) != nil {
                repeat {
                    targetId = "\(preferredId)_\(UUID().uuidString.prefix(8))"
                } while try builtins.contains(targetId) || directoryEntry(targetId) != nil
            }
            let last = try db.rows("SELECT position FROM my_list ORDER BY position DESC LIMIT 1") {
                try $0.integer(0)
            }.first ?? -1
            guard last < Int64.max else { throw LibraryError.invalidValue("position") }
            try db.run("""
                INSERT INTO my_list (id, name, position, source, sourceListId) VALUES (?, ?, ?, ?, ?)
                """, [.text(targetId), .text(name), .integer(last + 1), .text(source), .text(sourceListId)], expecting: 1)
            let marker = SourceSnapshot(
                source: source, sourceListId: sourceListId,
                updatedAt: max(1, Int64(Date().timeIntervalSince1970 * 1000)),
                remoteIds: [], appliedIds: [], preserveLocalOrder: false,
                hasRemoteSnapshot: false, incomplete: true
            )
            try persist(targetId, marker)
            return (try record(targetId), .identity(targetId))
        }
        return LibrarySourceListRecord(
            list: saved.list, version: revisions.version(saved.list.id), musicIds: saved.musicIds,
            state: saved.state, isIncomplete: saved.isIncomplete
        )
    }

    public func applySourceListSync(
        listId: String, expectedVersion: String, expectedSource: String, expectedSourceListId: String,
        expectedName: String, mode: SourceListUpdateMode, state: LegacyJSON, insertTracks: [LibraryTrackInput]
    ) throws -> LibrarySourceListRecord {
        let (list, ids, stored) = try writeReturning {
            let list = try requireSource(listId, expectedSource, expectedSourceListId, expectedVersion: expectedVersion)
            guard list.name.utf8.elementsEqual(expectedName.utf8) else { throw LibraryError.sourceListConflict }
            let validated = try validatedSnapshot(state, expectedSource, expectedSourceListId)
            guard validated.incomplete == nil else { throw LibraryError.invalidValue("my_list_source_sync.state") }
            let uniqueInsert = try Self.distinctTracks(insertTracks)
            let insertById = Dictionary(uniqueKeysWithValues: uniqueInsert.map { (LibraryKey($0.id), $0) })
            let targetIds = validated.appliedIds
            var rewrite = true
            switch mode {
            case .overwrite:
                guard targetIds.allSatisfy({ insertById[$0] != nil }) else {
                    throw LibraryError.invalidValue("insertTracks")
                }
                let ordered = targetIds.compactMap { insertById[$0] }
                try clearRows(in: "my_list_music_info", listId: listId)
                try insertMusic(listId, tracks: ordered)
            case .merge:
                let valid = try orderSummary(listId).reliable
                let local = try (valid ? orderedIDs(listId) : legacyIDs(listId)).map(LibraryKey.init)
                // 同成员同顺序不构造两份差集。排序缺行仍须修复，落库后仍复核实际成员。
                if local == targetIds {
                    rewrite = !valid
                    break
                }
                let retained = Set(targetIds)
                let existing = Set(local)
                let missing = targetIds.filter { !existing.contains($0) }
                guard Set(missing).isSubset(of: insertById.keys) else {
                    throw LibraryError.invalidValue("insertTracks")
                }
                try deleteMusic(listId, ids: local.filter { !retained.contains($0) }.map(\.value), rebuildingOrder: true)
                try insertMusic(listId, tracks: missing.compactMap { insertById[$0] })
            }
            if rewrite { try recenter(listId, ids: targetIds.map(\.value)) }
            let saved = try storeState(listId, validated, bytes: state.bytes)
            // AFTER 触发器可能改写目录或快照。只在当前写事务内核对最终值，不使用提交前的分页缓存。
            let actual = try requireSource(listId, expectedSource, expectedSourceListId, expectedVersion: expectedVersion)
            let ids = try verifiedSourceIDs(listId, expected: targetIds)
            let directoryChanged = !actual.name.utf8.elementsEqual(list.name.utf8) ||
                actual.position != list.position || actual.locationUpdateTime != list.locationUpdateTime
            let change = rewrite || saved.changed || directoryChanged
                ? Change(listId: listId, directory: directoryChanged, rewrite: rewrite, verifiedCount: ids.count) : nil
            return ((actual, ids, saved.rewritten ?? state), change)
        }
        return LibrarySourceListRecord(
            list: list, version: revisions.version(listId), musicIds: ids, state: stored, isIncomplete: false
        )
    }

    private func verifiedSourceIDs(_ id: String, expected: [LibraryKey]) throws -> [String] {
        let rows = try db.rows("""
            SELECT m.id FROM my_list_music_info_order o
            LEFT JOIN my_list_music_info m ON m.listId = o.listId AND m.id = o.musicInfoId
            WHERE o.listId = ? ORDER BY o."order", o.rowid
            """, [.text(id)]) { row in
            guard let key = try row.optionalText(0) else { throw LibraryError.invalidValue("my_list_source_sync.state") }
            return key
        }
        guard rows.elementsEqual(expected, by: { $0.utf8.elementsEqual($1.value.utf8) }),
              try db.scalar("SELECT count(*) FROM my_list_music_info WHERE listId = ?", [.text(id)]) == expected.count else {
            throw LibraryError.invalidValue("my_list_source_sync.state")
        }
        return rows
    }

    private func sourceStateBytes(_ id: String) throws -> Data? {
        try db.rows("""
            SELECT s.state FROM my_list_source_sync s JOIN my_list l
                ON l.id = s.listId AND l.source = s.source AND l.sourceListId = s.sourceListId
            WHERE s.listId = ?
            """, [.text(id)]) { row in
            do { return Data(try row.text(0).utf8) }
            catch { throw LibraryError.invalidValue("my_list_source_sync.state") }
        }.first
    }

    private func sourceState(_ id: String) throws -> LegacyJSON? {
        try sourceStateBytes(id).map(decodeSourceState)
    }

    private func decodeSourceState(_ bytes: Data) throws -> LegacyJSON {
        do { return try LegacyJSON(bytes) }
        catch { throw LibraryError.invalidValue("my_list_source_sync.state") }
    }

    private func requireSource(
        _ id: String, _ source: String, _ sourceListId: String, expectedVersion: String
    ) throws -> LibraryList {
        try Self.validateID(id)
        guard !source.isEmpty, !sourceListId.isEmpty, let list = try directoryEntry(id),
              list.source?.utf8.elementsEqual(source.utf8) == true,
              list.sourceListId?.utf8.elementsEqual(sourceListId.utf8) == true else {
            throw LibraryError.sourceListConflict
        }
        guard revisions.version(id) == expectedVersion else { throw LibraryError.staleVersion }
        return list
    }

    public func saveSourceListSync(
        listId: String, source: String, sourceListId: String, state: LegacyJSON, expectedVersion: String
    ) throws {
        try write {
            _ = try requireSource(listId, source, sourceListId, expectedVersion: expectedVersion)
            let snapshot = try validatedSnapshot(state, source, sourceListId)
            let saved = try storeState(listId, snapshot, bytes: state.bytes)
            return saved.changed ? Change(listId: listId) : nil
        }
    }

    private func storeState(
        _ id: String, _ snapshot: SourceSnapshot, bytes: Data
    ) throws -> (changed: Bool, rewritten: LegacyJSON?) {
        let changed = try db.run("""
            INSERT INTO my_list_source_sync(listId, source, sourceListId, state) VALUES (?, ?, ?, ?)
            ON CONFLICT(listId) DO UPDATE SET
                source = excluded.source, sourceListId = excluded.sourceListId, state = excluded.state
            WHERE source IS NOT excluded.source OR sourceListId IS NOT excluded.sourceListId OR state IS NOT excluded.state
            """, [.text(id), .text(snapshot.source), .text(snapshot.sourceListId), .text(String(decoding: bytes, as: UTF8.self))])
        guard let stored = try sourceStateBytes(id), changed > 0 || stored == bytes else {
            throw LibraryError.unexpectedRowCount(expected: 1, actual: 0)
        }
        // 逐字节相同即可复用已校验快照。允许触发器校正时间，不能改变下一次合并的基线和本地意图。
        if stored == bytes { return (changed > 0, nil) }
        let rewritten = try decodeSourceState(stored)
        let actual = try validatedSnapshot(rewritten, snapshot.source, snapshot.sourceListId)
        guard actual.remoteIds == snapshot.remoteIds, actual.appliedIds == snapshot.appliedIds,
              Set(actual.localAddedIds) == Set(snapshot.localAddedIds),
              Set(actual.localRemovedIds) == Set(snapshot.localRemovedIds),
              actual.preserveLocalOrder == snapshot.preserveLocalOrder,
              actual.hasRemoteSnapshot == snapshot.hasRemoteSnapshot,
              actual.resetId.map(LibraryKey.init) == snapshot.resetId.map(LibraryKey.init),
              actual.incomplete == snapshot.incomplete else {
            throw LibraryError.invalidValue("my_list_source_sync.state")
        }
        return (true, rewritten)
    }

    private func snapshot(_ id: String, _ source: String, _ sourceListId: String) throws -> SourceSnapshot? {
        guard let json = try sourceState(id) else { return nil }
        return try validatedSnapshot(json, source, sourceListId)
    }

    private func validatedSnapshot(_ json: LegacyJSON, _ source: String, _ sourceListId: String) throws -> SourceSnapshot {
        let state: SourceSnapshot
        do {
            state = try JSONDecoder().decode(SourceSnapshot.self, from: json.bytes)
        } catch {
            throw LibraryError.invalidValue("my_list_source_sync.state")
        }
        guard state.source.utf8.elementsEqual(source.utf8), state.sourceListId.utf8.elementsEqual(sourceListId.utf8) else {
            throw LibraryError.sourceListConflict
        }
        let applied = Set(state.appliedIds)
        guard state.updatedAt > 0,
              applied.count == state.appliedIds.count,
              [state.remoteIds, state.localAddedIds, state.localRemovedIds].allSatisfy({
                  Set($0).count == $0.count
              }),
              state.localAddedIds.allSatisfy(applied.contains), applied.isDisjoint(with: state.localRemovedIds) else {
            throw LibraryError.invalidValue("my_list_source_sync.state")
        }
        return state
    }

    @discardableResult
    private func persist(_ id: String, _ state: SourceSnapshot) throws -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try storeState(id, state, bytes: encoder.encode(state)).changed
    }

    func sourceOrder(_ list: LibraryList?) throws -> [String]? {
        guard let list, list.source?.isEmpty == false, list.sourceListId?.isEmpty == false else { return nil }
        return try orderedIDs(list.id)
    }

    // 增删与移动的意图必须随本地编辑落盘，不能等下一次更新时才根据净差额推断。
    func recordSourceEdit(
        _ list: LibraryList?, before: [String]?, location: LibraryTrackLocation = .bottom, moved: Bool = false
    ) throws {
        guard let list, let source = list.source, let sourceListId = list.sourceListId, let before else { return }
        let previous = before.map(LibraryKey.init)
        var state = try snapshot(list.id, source, sourceListId) ?? SourceSnapshot(
            source: source, sourceListId: sourceListId, appliedIds: previous,
            preserveLocalOrder: !before.isEmpty, hasRemoteSnapshot: false
        )
        let after = try orderedIDs(list.id).map(LibraryKey.init)
        state.account(previous, location: location)
        state.account(after, location: location)
        if moved { state.preserveLocalOrder = true }
        try persist(list.id, state)
        _ = try verifiedSourceIDs(list.id, expected: after)
    }

    public func updateSourceList(
        listId: String, source: String, sourceListId: String, musicInfos: [LibraryTrackInput],
        mode: SourceListUpdateMode, baseIds: [String]? = nil, location: LibraryTrackLocation,
        expectedVersion: String
    ) throws {
        try write {
            _ = try requireSource(listId, source, sourceListId, expectedVersion: expectedVersion)
            let remote = try Self.distinctTracks(musicInfos)
            let remoteIDs = remote.map { LibraryKey($0.id) }
            var state: SourceSnapshot
            var rewrite = true
            switch mode {
            case .overwrite:
                state = SourceSnapshot(
                    source: source, sourceListId: sourceListId, remoteIds: remoteIDs, appliedIds: remoteIDs,
                    resetId: UUID().uuidString
                )
                try clearRows(in: "my_list_music_info", listId: listId)
                try insertMusic(listId, tracks: remote)
            case .merge:
                let valid = try orderSummary(listId).reliable
                let local = try (valid ? orderedIDs(listId) : legacyIDs(listId)).map(LibraryKey.init)
                let saved = try snapshot(listId, source, sourceListId)
                state = saved ?? SourceSnapshot(
                    source: source, sourceListId: sourceListId, appliedIds: local, hasRemoteSnapshot: false
                )
                if let baseIds {
                    for id in baseIds { try Self.validateID(id) }
                    let base = baseIds.map(LibraryKey.init)
                    guard base.count == Set(base).count else { throw LibraryError.invalidValue("baseIds") }
                    if state.hasRemoteSnapshot == false {
                        // 基线只用于补推差异。即便成员也在基线中，删后重新加入的意图仍有效。
                        state.appliedIds = base
                    }
                    state.hasRemoteSnapshot = nil
                    state.remoteIds = base
                }
                state.merge(local: local, remote: remoteIDs, location: location)
                let retained = Set(state.appliedIds)
                let existing = Set(local)
                // 保留共有歌曲的本地元数据，不解析也不回写整单旧歌曲。
                try deleteMusic(listId, ids: local.filter { !retained.contains($0) }.map(\.value), rebuildingOrder: true)
                try insertMusic(listId, tracks: remote.filter {
                    let id = LibraryKey($0.id)
                    return retained.contains(id) && !existing.contains(id)
                })
                rewrite = !valid || local != state.appliedIds
            }
            if rewrite { try recenter(listId, ids: state.appliedIds.map(\.value)) }
            state.updatedAt = Int64(Date().timeIntervalSince1970 * 1000)
            let saved = try persist(listId, state)
            _ = try verifiedSourceIDs(listId, expected: state.appliedIds)
            guard rewrite || saved else { return nil }
            return Change(listId: listId, rewrite: rewrite, verifiedCount: state.appliedIds.count)
        }
    }

    public func uncollectSourceList(
        listId: String, expectedSource: String, expectedSourceListId: String, expectedName: String,
        mode: SourceListUncollectMode, expectedVersion: String
    ) throws {
        try write {
            let list = try requireSource(listId, expectedSource, expectedSourceListId, expectedVersion: expectedVersion)
            guard list.name.utf8.elementsEqual(expectedName.utf8) else { throw LibraryError.sourceListConflict }
            switch mode {
            case .keep:
                try db.run("UPDATE my_list SET source = NULL, sourceListId = NULL WHERE id = ?", [.text(listId)], expecting: 1)
                try clearRows(in: "my_list_source_sync", listId: listId)
                return Change(listId: listId, directory: true)
            case .remove(let expectedMusicIds):
                let actual = try orderSummary(listId).reliable ? orderedIDs(listId) : legacyIDs(listId)
                guard actual.elementsEqual(expectedMusicIds, by: { $0.utf8.elementsEqual($1.utf8) }) else {
                    throw LibraryError.sourceListConflict
                }
                try deletePlaylist(listId)
                return .identity(listId)
            }
        }
    }
}

private struct SourceSnapshot: Codable {
    let source: String
    let sourceListId: String
    var updatedAt: Int64 = 1
    var remoteIds: [LibraryKey] = []
    var appliedIds: [LibraryKey]
    var localAddedIds: [LibraryKey] = []
    var localRemovedIds: [LibraryKey] = []
    var preserveLocalOrder = false
    var hasRemoteSnapshot: Bool?
    var resetId: String?
    var incomplete: Bool? = nil

    mutating func account(_ local: [LibraryKey], location: LibraryTrackLocation = .bottom) {
        if appliedIds == local { return }
        let previous = Set(appliedIds)
        let current = Set(local)
        let additions = local.filter { !previous.contains($0) }
        let removals = previous.subtracting(current)
        localAddedIds = Self.sorted(Set(localAddedIds).union(additions).subtracting(removals))
        localRemovedIds = Self.sorted(Set(localRemovedIds).union(removals).subtracting(additions))
        let retained = appliedIds.filter(current.contains)
        let expected = location == .top ? additions + retained : retained + additions
        preserveLocalOrder = preserveLocalOrder || local != expected
        appliedIds = local
    }

    mutating func merge(local: [LibraryKey], remote: [LibraryKey], location: LibraryTrackLocation) {
        account(local, location: location)
        let cloud = Set(remote)
        if hasRemoteSnapshot == false {
            // 无远端基线时不能把旧单独有的成员当作远端删除。
            localAddedIds = Self.sorted(Set(localAddedIds).union(local.filter { !cloud.contains($0) }))
            preserveLocalOrder = preserveLocalOrder || !local.isEmpty
        }
        let baseline = hasRemoteSnapshot == false ? [] : Set(remoteIds).subtracting(localAddedIds)
        let removed = Set(localRemovedIds)
        let current = Set(local)
        let retained = local.filter { !baseline.contains($0) || cloud.contains($0) }
        let eligible = remote.filter { !removed.contains($0) && (!baseline.contains($0) || current.contains($0)) }
        if preserveLocalOrder {
            let remoteOnly = eligible.filter { !current.contains($0) }
            appliedIds = location == .top ? remoteOnly + retained : retained + remoteOnly
        } else {
            let localOnly = retained.filter { !cloud.contains($0) }
            appliedIds = location == .top ? localOnly + eligible : eligible + localOnly
        }
        remoteIds = remote
        hasRemoteSnapshot = nil
    }

    private static func sorted(_ ids: Set<LibraryKey>) -> [LibraryKey] {
        ids.sorted { $0.value.utf16.lexicographicallyPrecedes($1.value.utf16) }
    }
}
