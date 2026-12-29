import Foundation
import LXDomain
@testable import LXInterface
import LXLibrary
import LXNetwork
import LXPlatformJS
import os
import Testing

private struct FixedKWTransport: PlatformHTTPTransport, Sendable {
    private let state: OSAllocatedUnfairLock<[String: Data]>

    init(responses: [String: Data] = [:]) {
        state = OSAllocatedUnfairLock(initialState: responses)
    }

    func setResponse(for substring: String, json: String) {
        state.withLock { $0[substring] = Data(json.utf8) }
    }

    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        try Task.checkCancellation()
        let urlString = request.url
        let body = state.withLock { map in
            map.first(where: { urlString.contains($0.key) })?.value
        }
        guard let body else {
            throw PlatformError.httpStatus(404, "missing fixture for \(urlString)")
        }
        return PlatformHTTPResponse(
            statusCode: 200,
            headers: ["content-type": "application/json; charset=utf-8"],
            body: body
        )
    }
}

private struct PersistedSyncState: Codable, Sendable {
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
}

private func trackInput(from track: PlatformTrack) throws -> LibraryTrackInput {
    let id = try track.sourceMusicId
    let encoder = JSONEncoder()
    func quote(_ value: String?) throws -> String {
        String(decoding: try encoder.encode(value), as: UTF8.self)
    }
    let meta = try LegacyJSON(Data("""
        {"songId":\(quote(track.songId ?? track.songmid)),"albumId":\(quote(track.albumId)),"albumName":\(quote(track.albumName))}
        """.utf8))
    return LibraryTrackInput(
        id: id,
        name: track.name,
        singer: track.singer,
        source: track.source.rawValue,
        interval: track.interval,
        meta: meta
    )
}

/// 将 F03 的 SourceListStore 协议桥接到 D02 真实 SQLite 曲库。
private final class SQLiteSourceListStore: SourceListStore, Sendable {
    let db: LibraryDatabaseStore
    private let location: LibraryTrackLocation

    init(db: LibraryDatabaseStore, location: LibraryTrackLocation = .bottom) {
        self.db = db
        self.location = location
    }

    func sourceList(id: String) async throws -> SourceListRecord? {
        let lists = try await db.listPlaylists()
        guard let entry = lists.first(where: { $0.id == id }),
              let rawSource = entry.source,
              let source = PlatformID(rawValue: rawSource),
              let sourceListId = entry.sourceListId else {
            return nil
        }
        return try await makeRecord(entry, source: source, sourceListId: sourceListId)
    }

    func sourceList(source: PlatformID, sourceListId: String) async throws -> SourceListRecord? {
        let lists = try await db.listPlaylists()
        guard let entry = lists.first(where: { $0.source == source.rawValue && $0.sourceListId == sourceListId }) else {
            return nil
        }
        return try await makeRecord(entry, source: source, sourceListId: sourceListId)
    }

    private func makeRecord(_ entry: LibraryList, source: PlatformID, sourceListId: String) async throws -> SourceListRecord {
        let revision = try await db.playlistVersion(listId: entry.id)
        let page = try await db.loadPage(listId: entry.id, offset: 0, limit: 500)
        let musicIds = page.rows.compactMap { $0.release.track.id?.value }
        let rawState = try await db.readSourceListState(listId: entry.id)
        let decoded = try rawState.map { try JSONDecoder().decode(PersistedSyncState.self, from: $0.bytes) }
        let isIncomplete = decoded?.hasRemoteSnapshot == false && (decoded?.remoteIds.isEmpty ?? true) && musicIds.isEmpty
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
            id: entry.id,
            revision: revision,
            name: entry.name,
            source: source,
            sourceListId: sourceListId,
            musicIds: musicIds,
            snapshot: snapshot,
            isIncomplete: isIncomplete,
            updatedAt: decoded?.updatedAt
        )
    }

    func createIncomplete(
        preferredId: String, name: String, source: PlatformID, sourceListId: String
    ) async throws -> SourceListRecord {
        if let existing = try await sourceList(source: source, sourceListId: sourceListId) {
            return existing
        }
        let lists = try await db.listPlaylists()
        let id = lists.contains(where: { $0.id == preferredId })
            ? "\(preferredId)_\(UUID().uuidString.prefix(8))"
            : preferredId
        try await db.createPlaylist(id: id, name: name, source: source.rawValue, sourceListId: sourceListId)
        let marker = PersistedSyncState(
            source: source.rawValue,
            sourceListId: sourceListId,
            updatedAt: 1,
            remoteIds: [],
            appliedIds: [],
            localAddedIds: [],
            localRemovedIds: [],
            preserveLocalOrder: false,
            hasRemoteSnapshot: false,
            resetId: nil
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let json = try LegacyJSON(encoder.encode(marker))
        try await db.saveSourceListSync(listId: id, source: source.rawValue, sourceListId: sourceListId, state: json)
        return try #require(await sourceList(id: id))
    }

    func apply(_ update: SourceListUpdate, expected: SourceListRecord) async throws -> SourceListRecord {
        guard let current = try await sourceList(id: expected.id), current == expected else {
            throw SourceListError.changed
        }
        let mode: LXLibrary.SourceListUpdateMode = update.mode == .merge ? .merge : .overwrite
        let incoming: [LibraryTrackInput]
        if mode == .merge {
            // 传入远端完整成员以保持 D02 与 F03 对同一远端集合执行合并校验。
            // 仅将本次需要的曲目转换为 LibraryTrackInput，既有曲目元数据由 D02 保留。
            var existingByID = [String: PlaylistPage.Row]()
            let page = try await db.loadPage(listId: expected.id, offset: 0, limit: 500)
            for row in page.rows {
                if let id = row.release.track.id?.value { existingByID[id] = row }
            }
            let encoder = JSONEncoder()
            func quote(_ value: String?) throws -> String {
                String(decoding: try encoder.encode(value), as: UTF8.self)
            }
            let addedByID = try Dictionary(uniqueKeysWithValues: update.tracks.map { (try $0.sourceMusicId, $0) })
            incoming = try update.snapshot.remoteIds.compactMap { id in
                if let added = addedByID[id] { return try trackInput(from: added) }
                guard let row = existingByID[id] else { return nil }
                let src = row.release.track.source
                let meta = try LegacyJSON(Data("""
                    {"songId":\(quote(row.release.songId?.value ?? id)),"albumName":\(quote(row.release.albumName ?? ""))}
                    """.utf8))
                return LibraryTrackInput(
                    id: id, name: row.name, singer: row.singer, source: src.rawValue, interval: row.interval, meta: meta
                )
            }
        } else {
            incoming = try update.tracks.map(trackInput(from:))
        }
        do {
            try await db.updateSourceList(
                listId: expected.id,
                source: expected.source.rawValue,
                sourceListId: expected.sourceListId,
                musicInfos: incoming,
                mode: mode,
                baseIds: nil,
                location: location
            )
        } catch LibraryError.sourceListConflict {
            throw SourceListError.changed
        }
        return try #require(await sourceList(id: expected.id))
    }

    func uncollect(_ mode: SourceListRemoval, expected: SourceListRecord) async throws {
        guard let current = try await sourceList(id: expected.id), current == expected else {
            throw SourceListError.changed
        }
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
                mode: libMode
            )
        } catch LibraryError.sourceListConflict {
            throw SourceListError.changed
        }
    }
}

private func kwSongListJSON(ids: [(String, String, String)]) -> String {
    let items = ids.map { id, name, singer in
        """
        {"id":"\(id)","name":"\(name)","artist":"\(singer)","album":"联调专辑","albumid":"900","duration":"200","formats":"MP3128|FLAC"}
        """
    }.joined(separator: ",")
    return """
    {"result":"ok","pn":0,"rn":50,"total":\(ids.count),"title":"联调歌单","pic":"","uname":"tester","info":"desc","playnum":"10","musiclist":[\(items)]}
    """
}

@Suite("F03 与 D02 真实 SQLite 来源歌单联调")
struct SourceListSyncIntegrationTests {
    @Test("收藏 -> 本地增删重排 -> 手动合并 -> 冷重开 -> 覆盖 -> 取消收藏冲突与删除")
    func endToEndSourceListSync() async throws {
        let root = FileManager.default.temporaryDirectory
            .appending(path: "lx-f03-d02-sync-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let dbURL = root.appending(path: "sync.db")

        let transport = FixedKWTransport()
        transport.setResponse(
            for: "pid=123456",
            json: kwSongListJSON(ids: [
                ("101", "远端一", "歌手甲"),
                ("102", "远端二", "歌手乙"),
                ("103", "远端三", "歌手丙"),
            ])
        )
        let jsEngine = PlatformJSEngine()
        let songLists = PlatformSongListService(transport: transport, bridge: jsEngine)
        let leaderboards = PlatformLeaderboardService(transport: transport, bridge: jsEngine)

        let db = try LibraryDatabaseStore(at: dbURL)
        let adapter = SQLiteSourceListStore(db: db, location: .bottom)
        let coordinator = SourceListSyncCoordinator(
            store: adapter,
            leaderboards: leaderboards,
            songLists: songLists,
            location: .bottom
        )

        // 1. 首次收藏：经由 LXPlatformJS + PlatformSongListService + SourceListSyncCoordinator 写入真实 SQLite。
        let collected = try #require(
            try await coordinator.collect(source: .kw, sourceListId: "digest-8__123456", name: "联调歌单")
        )
        #expect(collected.musicIds == ["kw_101", "kw_102", "kw_103"])
        #expect(!collected.isIncomplete)

        // 2. 本地编辑：删除 kw_102，新增本地曲目 local_custom，重排将 kw_103 移到首位。
        try await db.removeTracks(from: collected.id, ids: ["kw_102"])
        let localMeta = try LegacyJSON(Data(#"{"filePath":"/synthetic/local_custom.flac","songId":"/synthetic/local_custom.flac"}"#.utf8))
        try await db.addTracks(
            to: collected.id,
            tracks: [LibraryTrackInput(id: "local_custom", name: "本地加歌", singer: "本地", source: "local", meta: localMeta)],
            location: .bottom
        )
        try await db.moveTracks(in: collected.id, ids: ["kw_103"], to: 0)

        // 3. 手动合并：远端恢复 kw_102 并新增 kw_104；应保留本地删除、本地加歌与本地顺序，仅追加 kw_104。
        transport.setResponse(
            for: "pid=123456",
            json: kwSongListJSON(ids: [
                ("101", "远端一", "歌手甲"),
                ("102", "远端二", "歌手乙"),
                ("103", "远端三", "歌手丙"),
                ("104", "远端四", "歌手丁"),
            ])
        )
        let merged = try await coordinator.update(listId: collected.id, mode: .merge)
        #expect(merged.musicIds == ["kw_103", "kw_101", "local_custom", "kw_104"])
        #expect(merged.snapshot?.localRemovedIds == ["kw_102"])
        #expect(merged.snapshot?.localAddedIds == ["local_custom"])
        #expect(merged.snapshot?.preserveLocalOrder == true)

        // 4. 关闭并冷重开核对状态一致。
        try await db.close()
        let reopened = try LibraryDatabaseStore(at: dbURL)
        let coldAdapter = SQLiteSourceListStore(db: reopened, location: .bottom)
        let coldCoordinator = SourceListSyncCoordinator(
            store: coldAdapter,
            leaderboards: leaderboards,
            songLists: songLists,
            location: .bottom
        )
        let coldRecord = try #require(try await coldCoordinator.collected(source: .kw, sourceListId: "digest-8__123456"))
        #expect(coldRecord.musicIds == ["kw_103", "kw_101", "local_custom", "kw_104"])
        #expect(coldRecord.snapshot?.localRemovedIds == ["kw_102"])

        // 5. 覆盖更新：远端仅剩 101、105，完全覆盖并生成 resetId。
        transport.setResponse(
            for: "pid=123456",
            json: kwSongListJSON(ids: [
                ("101", "远端一", "歌手甲"),
                ("105", "远端五", "歌手戊"),
            ])
        )
        let overwritten = try await coldCoordinator.update(coldRecord, mode: .overwrite)
        #expect(overwritten.musicIds == ["kw_101", "kw_105"])
        #expect(overwritten.snapshot?.resetId != nil)
        #expect(overwritten.snapshot?.localRemovedIds.isEmpty == true)
        #expect(overwritten.snapshot?.localAddedIds.isEmpty == true)

        // 6. 取消收藏：错误曲目快照被冲突拦截且不删库；正确快照彻底删除。
        do {
            try await coldCoordinator.uncollect(overwritten, mode: .remove(expectedMusicIds: ["kw_101"]))
            Issue.record("expected SourceListError.changed")
        } catch let error as SourceListError {
            #expect(error == .changed)
        }
        #expect(try await coldAdapter.sourceList(id: overwritten.id)?.musicIds == ["kw_101", "kw_105"])

        try await coldCoordinator.uncollect(overwritten, mode: .remove(expectedMusicIds: ["kw_101", "kw_105"]))
        #expect(try await coldAdapter.sourceList(id: overwritten.id) == nil)
        try await reopened.close()

        // 7. 再次冷重开确认无残留。
        let verifyDB = try LibraryDatabaseStore(at: dbURL)
        #expect(try await verifyDB.listPlaylists().isEmpty)
        try await verifyDB.close()
    }
}
