import Foundation

public enum SourceListUpdateMode: Sendable { case merge, overwrite }
public enum SourceListLocation: Sendable { case top, bottom }
public enum SourceListRemoval: Sendable, Equatable {
    case keep
    case remove(expectedMusicIds: [String])
}

public enum SourceListError: Error, LocalizedError, Sendable, Equatable {
    case busy, changed, missing, invalidSnapshot, incompleteRemote

    public var errorDescription: String? {
        switch self {
        case .busy: "此歌单正在更新，请稍后再试"
        case .changed: "歌单已发生变化，请重新确认"
        case .missing: "找不到该来源歌单"
        case .invalidSnapshot: "本地歌单或合并基线无效"
        case .incompleteRemote: "来源歌曲不完整，未改动本地歌单"
        }
    }
}

public struct SourceListSnapshot: Codable, Equatable, Sendable {
    public let remoteIds: [String]
    public let appliedIds: [String]
    public let localAddedIds: [String]
    public let localRemovedIds: [String]
    public let preserveLocalOrder: Bool
    public let hasRemoteSnapshot: Bool?
    public var resetId: String?

    public init(remoteIds: [String], appliedIds: [String], localAddedIds: [String] = [],
                localRemovedIds: [String] = [], preserveLocalOrder: Bool = false,
                hasRemoteSnapshot: Bool? = nil, resetId: String? = nil) {
        self.remoteIds = remoteIds
        self.appliedIds = appliedIds
        self.localAddedIds = localAddedIds
        self.localRemovedIds = localRemovedIds
        self.preserveLocalOrder = preserveLocalOrder
        self.hasRemoteSnapshot = hasRemoteSnapshot
        self.resetId = resetId
    }
}

/// 必须带远端确认的总数。只有明确的零首才能构造空快照。
public struct SourceListRemote: Sendable {
    public let tracks: [PlatformTrack]
    public let musicIds: [String]
    public let hasVerifiedTotal: Bool

    public init(tracks: [PlatformTrack], total: Int, hasVerifiedTotal: Bool = true) throws {
        guard hasVerifiedTotal, total == tracks.count,
              tracks.allSatisfy({ $0.source == tracks.first?.source && $0.hasSourceIdentifiers }) else {
            throw SourceListError.incompleteRemote
        }
        let ids = try tracks.map { try $0.sourceMusicId }
        guard Set(ids).count == total else { throw SourceListError.incompleteRemote }
        self.tracks = tracks
        self.musicIds = ids
        self.hasVerifiedTotal = hasVerifiedTotal
    }
}

/// 仅合并成员键。相同键的本地元数据留在曲库，支持本地文件及历史来源混排。
public enum SourceListMerge {
    private static func valid(_ ids: [String]) -> Bool {
        Set(ids).count == ids.count && ids.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// 曲库可在每次编辑后调用，保留两次更新之间删除再加入的意图。
    public static func accountEdits(_ base: SourceListSnapshot, local: [String],
                                    location: SourceListLocation = .bottom) throws -> SourceListSnapshot {
        let applied = Set(base.appliedIds)
        guard [base.remoteIds, base.appliedIds, base.localAddedIds, base.localRemovedIds, local].allSatisfy(valid),
              applied.isSuperset(of: base.localAddedIds), applied.isDisjoint(with: base.localRemovedIds) else {
            throw SourceListError.invalidSnapshot
        }
        let localSet = Set(local)
        let additions = local.filter { !applied.contains($0) }
        let deletions = applied.subtracting(localSet)
        let remaining = base.appliedIds.filter(localSet.contains)
        let expected = location == .top ? additions + remaining : remaining + additions
        return SourceListSnapshot(remoteIds: base.remoteIds, appliedIds: local,
            localAddedIds: Set(base.localAddedIds).union(additions).subtracting(deletions).sorted(),
            localRemovedIds: Set(base.localRemovedIds).union(deletions).subtracting(additions).sorted(),
            preserveLocalOrder: base.preserveLocalOrder || expected != local,
            hasRemoteSnapshot: base.hasRemoteSnapshot, resetId: base.resetId)
    }

    public static func merge(base: SourceListSnapshot?, local: [String], remote: SourceListRemote,
                             mode: SourceListUpdateMode = .merge, location: SourceListLocation = .bottom) throws -> SourceListSnapshot {
        let ids = remote.musicIds
        if mode == .overwrite { return SourceListSnapshot(remoteIds: ids, appliedIds: ids) }
        let state = try base.map { try accountEdits($0, local: local, location: location) }
        if state == nil && !valid(local) { throw SourceListError.invalidSnapshot }
        let known = state != nil && state?.hasRemoteSnapshot != false
        let remoteSet = Set(ids)
        var added = Set(state?.localAddedIds ?? [])
        if !known { added.formUnion(local.filter { !remoteSet.contains($0) }) }
        let removed = Set(state?.localRemovedIds ?? [])
        let preserve = state?.preserveLocalOrder == true || (!known && !local.isEmpty)
        let baseline = known ? Set(state?.remoteIds ?? []).subtracting(added) : []
        let localSet = Set(local)
        let retained = local.filter { !baseline.contains($0) || remoteSet.contains($0) }
        let incoming = ids.filter { !removed.contains($0) && (!baseline.contains($0) || localSet.contains($0)) }
        let order: [String]
        if preserve {
            let extra = incoming.filter { !localSet.contains($0) }
            order = location == .top ? extra + retained : retained + extra
        } else {
            let localOnly = retained.filter { !remoteSet.contains($0) }
            order = location == .top ? localOnly + incoming : incoming + localOnly
        }
        return SourceListSnapshot(remoteIds: ids, appliedIds: order, localAddedIds: added.sorted(),
            localRemovedIds: removed.sorted(), preserveLocalOrder: preserve, resetId: state?.resetId)
    }
}
