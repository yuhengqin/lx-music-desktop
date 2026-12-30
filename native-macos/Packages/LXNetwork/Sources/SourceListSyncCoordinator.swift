import CryptoKit
import Foundation

public struct SourceListRecord: Sendable, Equatable {
    public let id: String
    /// 每次编辑和删除重建都必须换版，不能只用歌曲数或更新时间。
    public let revision: String
    public let name: String
    public let source: PlatformID
    public let sourceListId: String
    public let musicIds: [String]
    public let snapshot: SourceListSnapshot?
    public let isIncomplete: Bool
    public let updatedAt: Int64?

    public init(id: String, revision: String, name: String, source: PlatformID, sourceListId: String,
                musicIds: [String], snapshot: SourceListSnapshot? = nil, isIncomplete: Bool = false, updatedAt: Int64? = nil) {
        self.id = id
        self.revision = revision
        self.name = name
        self.source = source
        self.sourceListId = sourceListId
        self.musicIds = musicIds
        self.snapshot = snapshot
        self.isIncomplete = isIncomplete
        self.updatedAt = updatedAt
    }
}

public struct SourceListUpdate: Sendable {
    public let mode: SourceListUpdateMode
    public let snapshot: SourceListSnapshot
    /// 合并仅写新增歌曲，覆盖写全部歌曲。最终顺序取 snapshot.appliedIds。
    public let tracks: [PlatformTrack]
    public let updatedAt: Int64
}

/// 由曲库适配器执行事务。所有写入都要在事务内复核版本、来源和取消状态。
public protocol SourceListStore: Sendable {
    func sourceList(id: String) async throws -> SourceListRecord?
    func sourceList(source: PlatformID, sourceListId: String) async throws -> SourceListRecord?
    /// 原子查重并建立未完成记录。已有同源记录时返回它，本地键已被保留的普通单占用时分配独立键。
    func createIncomplete(preferredId: String, name: String, source: PlatformID, sourceListId: String) async throws -> SourceListRecord
    /// 歌曲、快照、完成标志和更新时间一起提交，失败时全部回滚。
    func apply(_ update: SourceListUpdate, expected: SourceListRecord) async throws -> SourceListRecord
    /// 保留时清除来源、基线和自动更新，移除时再核对有序歌曲键。冲突抛出 SourceListError.changed。
    func uncollect(_ mode: SourceListRemoval, expected: SourceListRecord) async throws
}

public struct SourceListFailure: Sendable {
    public let listId: String
    public let error: any Error
}

public actor SourceListSyncCoordinator {
    private struct Target: Hashable {
        let id: String
        let revision: String

        init(_ record: SourceListRecord) {
            id = record.id
            revision = record.revision
        }
    }

    public typealias Fetch = @Sendable (PlatformID, String) async throws -> SourceListRemote
    private let store: any SourceListStore
    private let fetch: Fetch
    private let location: SourceListLocation
    private var collecting = Set<String>()
    private var updating = Set<Target>()

    public init(store: any SourceListStore, location: SourceListLocation = .bottom, fetch: @escaping Fetch) {
        self.store = store
        self.location = location
        self.fetch = fetch
    }

    public init(store: any SourceListStore, leaderboards: PlatformLeaderboardService, songLists: PlatformSongListService,
                location: SourceListLocation = .bottom) {
        self.init(store: store, location: location) { source, id in
            if id.hasPrefix("board__") {
                let tracks = try await leaderboards.getAllLeaderboardTracks(platform: source, boardId: String(id.dropFirst(7)))
                return try SourceListRemote(tracks: tracks, total: tracks.count)
            }
            let detail = try await songLists.getAllSongListDetail(platform: source, id: id)
            return try SourceListRemote(tracks: detail.list, total: detail.total, hasVerifiedTotal: detail.hasVerifiedTotal)
        }
    }

    private func lookup(_ source: PlatformID, _ id: String) async throws -> SourceListRecord? {
        if let exact = try await store.sourceList(source: source, sourceListId: id) { return exact }
        if source == .kg, let code = id.firstGroup(#"^酷狗码:([0-9]+)$"#) {
            return try await store.sourceList(source: source, sourceListId: code)
        }
        guard source == .kw else { return nil }
        if id.isOnlineNumber { return try await store.sourceList(source: source, sourceListId: "digest-8__" + id) }
        if let alias = id.firstGroup(#"^digest-8__([1-9]\d*)$"#) {
            return try await store.sourceList(source: source, sourceListId: alias)
        }
        return nil
    }

    public func collected(source: PlatformID, sourceListId: String) async throws -> SourceListRecord? {
        let record = try await lookup(source, sourceListId)
        return record?.isIncomplete == false ? record : nil
    }

    /// 首次成功或原地补写才返回新收藏。已有完整收藏由界面另行选择更新模式。
    @discardableResult
    public func collect(source: PlatformID, sourceListId: String, name: String) async throws -> SourceListRecord? {
        let id = try required(sourceListId, "sourceListId")
        if source == .kg && id.utf8.allSatisfy({ (48...57).contains($0) }) { throw SongListLinkError.kugouID }
        _ = try required(name, "name")
        let alias = source == .kw ? id.firstGroup(#"^digest-8__([1-9]\d*)$"#) : nil
        let key = source.rawValue + "__" + (alias ?? id)
        guard collecting.insert(key).inserted else { return nil }
        defer { collecting.remove(key) }
        try Task.checkCancellation()
        let existing = try await lookup(source, id)
        if existing?.isIncomplete == false { return nil }
        if let existing {
            return try await update(existing, mode: .merge)
        }
        let remote = try await fetch(source, id)
        try check(remote, source: source)
        // 加载期间可能已有设备同步创建同源歌单，创建事务也必须检查同一约束。
        let current: SourceListRecord
        if let found = try await lookup(source, id) {
            current = found
        } else {
            let input = id.hasPrefix("board__") ? id : source.rawValue + "__" + id
            let hash = Insecure.MD5.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined()
            try Task.checkCancellation()
            current = try await store.createIncomplete(preferredId: source.rawValue + "_" + hash, name: name,
                                                       source: source, sourceListId: id)
        }
        guard current.isIncomplete else { return nil }
        return try await write(current, mode: .merge, initial: remote)
    }

    @discardableResult
    public func update(listId: String, mode: SourceListUpdateMode) async throws -> SourceListRecord {
        try Task.checkCancellation()
        guard let record = try await store.sourceList(id: listId) else { throw SourceListError.missing }
        return try await write(record, mode: mode, initial: nil)
    }

    /// 手动确认使用对话框打开前的记录。写入事务仍须按同一记录复核版本和来源。
    @discardableResult
    public func update(_ record: SourceListRecord, mode: SourceListUpdateMode) async throws -> SourceListRecord {
        try Task.checkCancellation()
        guard try await store.sourceList(id: record.id) == record else { throw SourceListError.changed }
        return try await write(record, mode: mode, initial: nil)
    }

    private func check(_ remote: SourceListRemote, source: PlatformID) throws {
        try Task.checkCancellation()
        guard remote.tracks.allSatisfy({ $0.source == source }) else { throw SourceListError.incompleteRemote }
    }

    private func write(_ record: SourceListRecord, mode: SourceListUpdateMode,
                       initial: SourceListRemote?) async throws -> SourceListRecord {
        let target = Target(record)
        guard updating.insert(target).inserted else { throw SourceListError.busy }
        defer { updating.remove(target) }
        try Task.checkCancellation()
        let remote: SourceListRemote
        if let initial { remote = initial }
        else {
            let id = ExternalSongListLink.storedID(source: record.source, id: record.sourceListId)
            remote = try await fetch(record.source, id)
        }
        try check(remote, source: record.source)
        if (!record.isIncomplete || mode == .overwrite) && !remote.hasVerifiedTotal {
            throw SourceListError.incompleteRemote
        }
        let base = try SourceListMerge.merge(base: record.snapshot, local: record.musicIds, remote: remote,
                                             mode: mode, location: location)
        var snapshot = SourceListSnapshot(
            remoteIds: base.remoteIds,
            appliedIds: base.appliedIds,
            localAddedIds: base.localAddedIds,
            localRemovedIds: base.localRemovedIds,
            preserveLocalOrder: base.preserveLocalOrder,
            hasRemoteSnapshot: remote.hasVerifiedTotal ? base.hasRemoteSnapshot : false,
            resetId: base.resetId
        )
        if mode == .overwrite { snapshot.resetId = UUID().uuidString }
        let needed = Set(snapshot.appliedIds).subtracting(mode == .merge ? record.musicIds : [])
        let tracks = zip(remote.musicIds, remote.tracks).compactMap { needed.contains($0) ? $1 : nil }
        let change = SourceListUpdate(mode: mode, snapshot: snapshot, tracks: tracks,
                                      updatedAt: Int64(Date.now.timeIntervalSince1970 * 1000))
        try Task.checkCancellation()
        return try await store.apply(change, expected: record)
    }

    @discardableResult
    public func autoUpdate(listIds: [String]) async throws -> [SourceListFailure] {
        var failures = [SourceListFailure]()
        for id in listIds {
            try Task.checkCancellation()
            do { try await update(listId: id, mode: .merge) }
            catch {
                try Task.checkCancellation()
                failures.append(SourceListFailure(listId: id, error: error))
            }
        }
        try Task.checkCancellation()
        return failures
    }

    public func uncollect(_ record: SourceListRecord, mode: SourceListRemoval) async throws {
        let target = Target(record)
        guard updating.insert(target).inserted else { throw SourceListError.busy }
        defer { updating.remove(target) }
        try Task.checkCancellation()
        if case .remove(let expected) = mode, expected != record.musicIds { throw SourceListError.changed }
        guard try await store.sourceList(id: record.id) == record else { throw SourceListError.changed }
        try Task.checkCancellation()
        try await store.uncollect(mode, expected: record)
    }
}
