import Foundation
import LXDomain
import LXLibrary
import LXNetwork

private struct PersistedSourceSyncState: Codable, Sendable {
    let source: String
    let sourceListId: String
    let updatedAt: Int64
    let remoteIds: [String]
    let appliedIds: [String]
    let localAddedIds: [String]
    let localRemovedIds: [String]
    let preserveLocalOrder: Bool
    let hasRemoteSnapshot: Bool?
    let resetId: String?
    let incomplete: Bool?
}

public extension PlatformTrack {
    /// 与旧版 `toNewMusicInfo` 对齐，保留发行标识、音质信息与原始 JSON 标识类型（整数/文本）。
    func toLibraryTrackInput() throws -> LibraryTrackInput {
        let id = try sourceMusicId
        let rawRoot = raw

        func rawNode(_ candidates: [LegacyJSON?]) -> LegacyJSON? {
            for item in candidates {
                guard let item else { continue }
                switch item.value {
                case .null: continue
                case .string(let text) where text.isEmpty: continue
                default: return item
                }
            }
            return nil
        }

        func tokenString(_ value: String) -> String {
            let data = (try? JSONEncoder().encode(value)) ?? Data("\"\"".utf8)
            return String(decoding: data, as: UTF8.self)
        }

        func jsonValue(_ value: Any) throws -> String {
            let data = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes, .sortedKeys])
            return String(decoding: data, as: UTF8.self)
        }

        func rawToken(_ node: LegacyJSON?, fallback: String?) -> String? {
            if let node {
                switch node.value {
                case .number, .string: return String(decoding: node.bytes, as: UTF8.self)
                default: break
                }
            }
            guard let fallback, !fallback.isEmpty else { return nil }
            return tokenString(fallback)
        }

        let songIdNode: LegacyJSON?
        let albumIdNode: LegacyJSON?
        switch source {
        case .kw:
            let musicRidToken: LegacyJSON? = rawRoot?["MUSICRID"].flatMap { node in
                guard case .string(let value) = node.value else { return nil }
                let stripped = value.replacingOccurrences(of: "MUSIC_", with: "")
                return try? LegacyJSON(Data(tokenString(stripped).utf8))
            }
            songIdNode = rawNode([rawRoot?["id"], rawRoot?["rid"], musicRidToken])
            albumIdNode = rawNode([rawRoot?["ALBUMID"], rawRoot?["albumid"], rawRoot?["albumId"]])
        case .kg:
            songIdNode = rawNode([rawRoot?["audio_info"]?["audio_id"], rawRoot?["Audioid"], rawRoot?["audio_id"]])
            albumIdNode = rawNode([rawRoot?["album_info"]?["album_id"], rawRoot?["AlbumID"], rawRoot?["album_id"]])
        case .tx:
            songIdNode = rawNode([rawRoot?["mid"], rawRoot?["songmid"]])
            albumIdNode = rawNode([rawRoot?["album"]?["mid"], rawRoot?["albummid"]])
        case .wy:
            songIdNode = rawNode([rawRoot?["id"]])
            albumIdNode = rawNode([rawRoot?["al"]?["id"]])
        case .mg:
            songIdNode = rawNode([rawRoot?["songId"]])
            albumIdNode = rawNode([rawRoot?["albumId"]])
        }

        var fields = [(String, String)]()
        guard let songIdToken = rawToken(songIdNode, fallback: songmid) else {
            throw SourceListError.incompleteRemote
        }
        fields.append(("songId", songIdToken))
        if let albumName { fields.append(("albumName", tokenString(albumName))) }
        if let img { fields.append(("picUrl", tokenString(img))) }
        if let albumToken = rawToken(albumIdNode, fallback: albumId) {
            fields.append(("albumId", albumToken))
        }

        // 与 toNewMusicInfo 一致：存在 flac32bit 且缺少 flac24bit 时归一为 flac24bit。
        var normalizedQualities = types.map { quality -> [String: Any] in
            var dict: [String: Any] = ["type": quality.type]
            if let size = quality.size { dict["size"] = source == .kw ? size.uppercased() : size }
            if let hash = quality.hash { dict["hash"] = hash }
            return dict
        }
        var qualityMap = [String: [String: Any]]()
        for quality in types {
            var entry = [String: Any]()
            if let size = quality.size { entry["size"] = source == .kw ? size.uppercased() : size }
            if let hash = quality.hash { entry["hash"] = hash }
            qualityMap[quality.type] = entry
        }
        if let flac32 = qualityMap["flac32bit"], qualityMap["flac24bit"] == nil {
            qualityMap["flac24bit"] = flac32
            qualityMap.removeValue(forKey: "flac32bit")
            normalizedQualities = normalizedQualities.map { item in
                var copy = item
                if (copy["type"] as? String) == "flac32bit" { copy["type"] = "flac24bit" }
                return copy
            }
        }
        fields.append(("qualitys", try jsonValue(normalizedQualities)))
        fields.append(("_qualitys", try jsonValue(qualityMap)))

        switch source {
        case .kw, .wy:
            break
        case .kg:
            if let hash { fields.append(("hash", tokenString(hash))) }
            let audioIdNode = rawNode([
                rawRoot?["audio_info"]?["audio_group_id"],
                rawRoot?["MixSongID"],
                rawRoot?["album_audio_id"],
            ])
            if let token = rawToken(audioIdNode, fallback: albumAudioId) {
                fields.append(("albumAudioId", token))
            }
        case .tx:
            if let strMediaMid { fields.append(("strMediaMid", tokenString(strMediaMid))) }
            let txIdNode = rawNode([rawRoot?["id"], rawRoot?["songid"]])
            if let token = rawToken(txIdNode, fallback: songId) {
                fields.append(("id", token))
            }
            if let resolvedAlbumMid = albumMid ?? rawRoot?["album"]?["mid"]?.value.stringValue ?? rawRoot?["albummid"]?.value.stringValue {
                fields.append(("albumMid", tokenString(resolvedAlbumMid)))
            }
        case .mg:
            if let copyrightId { fields.append(("copyrightId", tokenString(copyrightId))) }
            if let lrcUrl { fields.append(("lrcUrl", tokenString(lrcUrl))) }
            if let mrcUrl { fields.append(("mrcUrl", tokenString(mrcUrl))) }
            if let trcUrl { fields.append(("trcUrl", tokenString(trcUrl))) }
        }

        let metaJSON = "{" + fields.map { "\(tokenString($0.0)):\($0.1)" }.joined(separator: ",") + "}"
        return try LibraryTrackInput(
            id: id,
            name: name,
            singer: singer,
            source: source.rawValue,
            interval: interval,
            meta: LegacyJSON(Data(metaJSON.utf8))
        )
    }
}

private extension LegacyJSON.Value {
    var stringValue: String? {
        if case .string(let text) = self { return text }
        return nil
    }
}

/// 将 F03 的 `SourceListStore` 协议桥接到 D02 正式 `LibraryDatabaseStore` 事务接口。
public final class SQLiteSourceListStore: SourceListStore, Sendable {
    public let db: LibraryDatabaseStore

    public init(db: LibraryDatabaseStore) {
        self.db = db
    }

    public func sourceList(id: String) async throws -> SourceListRecord? {
        do {
            guard let record = try await db.readSourceListRecord(listId: id) else { return nil }
            return try Self.convert(record)
        } catch LibraryError.cancelled {
            throw CancellationError()
        }
    }

    public func sourceList(source: PlatformID, sourceListId: String) async throws -> SourceListRecord? {
        do {
            guard let record = try await db.readSourceListRecord(
                source: source.rawValue, sourceListId: sourceListId
            ) else { return nil }
            return try Self.convert(record)
        } catch LibraryError.cancelled {
            throw CancellationError()
        }
    }

    public func createIncomplete(
        preferredId: String, name: String, source: PlatformID, sourceListId: String
    ) async throws -> SourceListRecord {
        do {
            let record = try await db.createIncompleteSourcePlaylist(
                preferredId: preferredId, name: name, source: source.rawValue, sourceListId: sourceListId
            )
            return try Self.convert(record)
        } catch LibraryError.cancelled {
            throw CancellationError()
        }
    }

    public func apply(_ update: SourceListUpdate, expected: SourceListRecord) async throws -> SourceListRecord {
        let mode: LXLibrary.SourceListUpdateMode = update.mode == .merge ? .merge : .overwrite
        let insertTracks = try update.tracks.map { try $0.toLibraryTrackInput() }
        let state = PersistedSourceSyncState(
            source: expected.source.rawValue,
            sourceListId: expected.sourceListId,
            updatedAt: max(1, update.updatedAt),
            remoteIds: update.snapshot.remoteIds,
            appliedIds: update.snapshot.appliedIds,
            localAddedIds: update.snapshot.localAddedIds,
            localRemovedIds: update.snapshot.localRemovedIds,
            preserveLocalOrder: update.snapshot.preserveLocalOrder,
            hasRemoteSnapshot: update.snapshot.hasRemoteSnapshot,
            resetId: update.snapshot.resetId,
            incomplete: nil
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let stateJSON = try LegacyJSON(encoder.encode(state))
        do {
            let updated = try await db.applySourceListSync(
                listId: expected.id,
                expectedVersion: expected.revision,
                expectedSource: expected.source.rawValue,
                expectedSourceListId: expected.sourceListId,
                expectedName: expected.name,
                mode: mode,
                state: stateJSON,
                insertTracks: insertTracks
            )
            return try Self.convert(updated)
        } catch LibraryError.cancelled {
            throw CancellationError()
        } catch LibraryError.staleVersion, LibraryError.sourceListConflict, LibraryError.playlistNotFound {
            throw SourceListError.changed
        }
    }

    public func uncollect(_ mode: SourceListRemoval, expected: SourceListRecord) async throws {
        let libMode: SourceListUncollectMode = switch mode {
        case .keep: .keep
        case .remove(let ids): .remove(expectedMusicIds: ids)
        }
        do {
            try await db.uncollectSourceList(
                listId: expected.id,
                expectedSource: expected.source.rawValue,
                expectedSourceListId: expected.sourceListId,
                expectedName: expected.name,
                mode: libMode,
                expectedVersion: expected.revision
            )
        } catch LibraryError.cancelled {
            throw CancellationError()
        } catch LibraryError.staleVersion, LibraryError.sourceListConflict, LibraryError.playlistNotFound {
            throw SourceListError.changed
        }
    }

    private static func convert(_ record: LibrarySourceListRecord) throws -> SourceListRecord {
        guard let rawSource = record.list.source,
              let source = PlatformID(rawValue: rawSource),
              let sourceListId = record.list.sourceListId else {
            throw SourceListError.invalidSnapshot
        }
        let decoded = try record.state.map { try JSONDecoder().decode(PersistedSourceSyncState.self, from: $0.bytes) }
        let snapshot = decoded.map {
            SourceListSnapshot(
                remoteIds: $0.remoteIds,
                appliedIds: $0.appliedIds,
                localAddedIds: $0.localAddedIds,
                localRemovedIds: $0.localRemovedIds,
                preserveLocalOrder: $0.preserveLocalOrder,
                hasRemoteSnapshot: $0.hasRemoteSnapshot,
                resetId: $0.resetId
            )
        }
        return SourceListRecord(
            id: record.list.id,
            revision: record.version,
            name: record.list.name,
            source: source,
            sourceListId: sourceListId,
            musicIds: record.musicIds,
            snapshot: snapshot,
            isIncomplete: record.isIncomplete,
            updatedAt: decoded?.updatedAt
        )
    }
}
