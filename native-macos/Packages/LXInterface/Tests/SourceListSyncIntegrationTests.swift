import Foundation
import LXDomain
@testable import LXInterface
import LXLibrary
import LXNetwork
import LXPlatformJS
import os
import SQLite3
import Testing

struct FixedPlatformTransport: PlatformHTTPTransport, Sendable {
    private let table = OSAllocatedUnfairLock<[String: [PlatformHTTPResponse]]>(initialState: [:])
    private let fallback = OSAllocatedUnfairLock<(@Sendable (PlatformHTTPRequest) async throws -> PlatformHTTPResponse)?>(initialState: nil)

    func setResponses(for substring: String, _ responses: [PlatformHTTPResponse]) {
        table.withLock { $0[substring] = responses }
    }

    func setHandler(_ handler: @escaping @Sendable (PlatformHTTPRequest) async throws -> PlatformHTTPResponse) {
        fallback.withLock { $0 = handler }
    }

    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        try Task.checkCancellation()
        let urlString = request.url
        let queued: PlatformHTTPResponse? = table.withLock { map in
            guard let key = map.keys.first(where: { urlString.contains($0) }),
                  var list = map[key], !list.isEmpty else { return nil }
            let next = list.removeFirst()
            if list.isEmpty { map.removeValue(forKey: key) } else { map[key] = list }
            return next
        }
        if let queued { return queued }
        if let handler = fallback.withLock({ $0 }) { return try await handler(request) }
        throw PlatformError.httpStatus(404, "missing fixture for \(urlString)")
    }
}

private func kwPageJSON(total: Int, pageZeroBased: Int, pageSize: Int) -> String {
    let start = pageZeroBased * pageSize
    let end = min(total, start + pageSize)
    let items = (start..<end).map { index in
        let id = index + 1
        return """
        {"id":"\(id)","name":"远端\(id)","artist":"歌手\(id % 5)","album":"联调专辑","albumid":"900","duration":"200","N_MINFO":"level:l,bitrate:128,format:mp3,size:2Mb"}
        """
    }.joined(separator: ",")
    return """
    {"result":"ok","pn":\(pageZeroBased),"rn":\(pageSize),"total":\(total),"title":"分页歌单","pic":"","uname":"tester","info":"desc","playnum":"10","musiclist":[\(items)]}
    """
}

private func kwCustomJSON(ids: [(Int, String, String)]) -> String {
    let items = ids.map { id, name, singer in
        """
        {"id":\(id),"name":"\(name)","artist":"\(singer)","album":"联调专辑","albumid":900,"duration":200,"N_MINFO":"level:l,bitrate:128,format:mp3,size:2Mb"}
        """
    }.joined(separator: ",")
    return """
    {"result":"ok","pn":0,"rn":50,"total":\(ids.count),"title":"联调歌单","pic":"","uname":"tester","info":"desc","playnum":"10","musiclist":[\(items)]}
    """
}

func makeTempDB(_ label: String) throws -> (URL, URL) {
    let root = FileManager.default.temporaryDirectory
        .appending(path: "lx-sync-\(label)-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    return (root, root.appending(path: "sync.db"))
}

private func execRawSQLite(_ url: URL, _ sql: String) throws {
    var handle: OpaquePointer?
    let openResult = sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READWRITE, nil)
    guard openResult == SQLITE_OK, let handle else {
        sqlite3_close_v2(handle)
        throw LibraryError.sqlite("open raw", openResult)
    }
    defer { sqlite3_close(handle) }
    var errmsg: UnsafeMutablePointer<CChar>?
    let execResult = sqlite3_exec(handle, sql, nil, nil, &errmsg)
    if let errmsg { sqlite3_free(errmsg) }
    guard execResult == SQLITE_OK else { throw LibraryError.sqlite("exec raw", execResult) }
}

private func openRawWriterHoldingLock(_ url: URL) throws -> OpaquePointer {
    var handle: OpaquePointer?
    let openResult = sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READWRITE, nil)
    guard openResult == SQLITE_OK, let handle else {
        sqlite3_close_v2(handle)
        throw LibraryError.sqlite("open lock holder", openResult)
    }
    let res = sqlite3_exec(handle, "BEGIN IMMEDIATE;", nil, nil, nil)
    guard res == SQLITE_OK else {
        sqlite3_close(handle)
        throw LibraryError.sqlite("begin lock holder", res)
    }
    return handle
}

@Suite("F03 与 D02 生产适配器 SQLite 联调与对抗回归")
struct SourceListSyncIntegrationTests {
    @Test("无精确快照的旧数值来源可查重、更新和冷重开，明确的文本来源不合并")
    func legacyNumericSourceID() async throws {
        let (root, url) = try makeTempDB("legacy-numeric")
        defer { try? FileManager.default.removeItem(at: root) }
        let seed = try LibraryDatabaseStore(at: url)
        try await seed.close()
        try execRawSQLite(url, """
            INSERT INTO my_list VALUES
                ('legacy','旧单','kw',42.0,0,NULL),
                ('text','文本','kw','43.0',1,NULL),
                ('plain','非数字','kw','group.0',2,NULL);
            INSERT INTO my_list_source_sync VALUES ('text','kw','43.0',
                '{"source":"kw","sourceListId":"43.0","updatedAt":1,"remoteIds":["kw_1"],"appliedIds":[],
                  "localAddedIds":[],"localRemovedIds":["kw_1"],"preserveLocalOrder":false}');
            INSERT INTO my_list_music_info VALUES ('kw_1','legacy','原曲','甲','kw',NULL,'{"songId":1}');
            INSERT INTO my_list_music_info_order VALUES ('legacy','kw_1',1024);
            """)
        let db = try LibraryDatabaseStore(at: url)
        let http = FixedPlatformTransport()
        let body = kwPageJSON(total: 2, pageZeroBased: 0, pageSize: 50)
        http.setResponses(for: "pid=42&", [.init(body: Data(body.utf8))])
        let bridge = PlatformJSEngine()
        let sync = SourceListSyncCoordinator(store: SQLiteSourceListStore(db: db),
            leaderboards: .init(transport: http, bridge: bridge), songLists: .init(transport: http, bridge: bridge))
        #expect(try await db.listPlaylists().map(\.sourceListId) == ["42", "43.0", "group.0"])
        #expect(try await sync.collected(source: .kw, sourceListId: "42")?.id == "legacy")
        #expect(try await sync.collected(source: .kw, sourceListId: "digest-8__42")?.id == "legacy")
        #expect(try await sync.collected(source: .kw, sourceListId: "43") == nil)
        #expect(try await sync.collected(source: .kw, sourceListId: "43.0")?.snapshot?.localRemovedIds == ["kw_1"])
        #expect(try await sync.collect(source: .kw, sourceListId: "42", name: "重复") == nil)
        let result = try await sync.update(listId: "legacy", mode: .merge)
        #expect(result.sourceListId == "42" && result.musicIds == ["kw_1", "kw_2"])
        try await db.close()

        let cold = try LibraryDatabaseStore(at: url)
        let saved = try await SQLiteSourceListStore(db: cold).sourceList(source: .kw, sourceListId: "42")
        #expect(saved?.id == "legacy" && saved?.snapshot == result.snapshot)
        #expect(try await cold.listPlaylists().map(\.id) == ["legacy", "text", "plain"])
        try await cold.close()
    }

    @Test("收藏 -> 本地增删重排 -> 手动合并(保留完整 remoteIds) -> 冷重开 -> 覆盖 -> 取消收藏冲突与删除")
    func endToEndSourceListSync() async throws {
        let (root, dbURL) = try makeTempDB("e2e")
        defer { try? FileManager.default.removeItem(at: root) }

        let transport = FixedPlatformTransport()
        transport.setHandler { _ in
            PlatformHTTPResponse(body: Data(kwCustomJSON(ids: [(101, "远端一", "甲"), (102, "远端二", "乙"), (103, "远端三", "丙")]).utf8))
        }
        let jsEngine = PlatformJSEngine()
        let songLists = PlatformSongListService(transport: transport, bridge: jsEngine)
        let leaderboards = PlatformLeaderboardService(transport: transport, bridge: jsEngine)
        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let coordinator = SourceListSyncCoordinator(store: store, leaderboards: leaderboards, songLists: songLists, location: .bottom)

        let collected = try #require(try await coordinator.collect(source: .kw, sourceListId: "digest-8__123456", name: "联调歌单"))
        #expect(collected.musicIds == ["kw_101", "kw_102", "kw_103"])
        #expect(!collected.isIncomplete)

        // 本地删除 102、新增 local_custom、重排 103 到首位；远端仍返回 101/102/103 时 remoteIds 必须保留全部 3 首。
        try await db.removeTracks(from: collected.id, ids: ["kw_102"])
        let localMeta = try LegacyJSON(Data(#"{"filePath":"/synthetic/local_custom.flac","songId":"/synthetic/local_custom.flac"}"#.utf8))
        try await db.addTracks(
            to: collected.id,
            tracks: [LibraryTrackInput(id: "local_custom", name: "本地加歌", singer: "本地", source: "local", meta: localMeta)],
            location: .bottom
        )
        try await db.moveTracks(in: collected.id, ids: ["kw_103"], to: 0)

        let mergedSame = try await coordinator.update(listId: collected.id, mode: .merge)
        #expect(mergedSame.musicIds == ["kw_103", "kw_101", "local_custom"])
        #expect(mergedSame.snapshot?.remoteIds == ["kw_101", "kw_102", "kw_103"])
        #expect(mergedSame.snapshot?.localRemovedIds == ["kw_102"])
        #expect(mergedSame.snapshot?.localAddedIds == ["local_custom"])
        #expect(mergedSame.snapshot?.preserveLocalOrder == true)

        transport.setHandler { _ in
            PlatformHTTPResponse(body: Data(kwCustomJSON(ids: [(101, "远端一", "甲"), (102, "远端二", "乙"), (103, "远端三", "丙"), (104, "远端四", "丁")]).utf8))
        }
        let merged = try await coordinator.update(listId: collected.id, mode: .merge)
        #expect(merged.musicIds == ["kw_103", "kw_101", "local_custom", "kw_104"])
        #expect(merged.snapshot?.remoteIds == ["kw_101", "kw_102", "kw_103", "kw_104"])

        try await db.close()
        let reopened = try LibraryDatabaseStore(at: dbURL)
        let coldStore = SQLiteSourceListStore(db: reopened)
        let coldCoord = SourceListSyncCoordinator(store: coldStore, leaderboards: leaderboards, songLists: songLists, location: .bottom)
        let coldRecord = try #require(try await coldCoord.collected(source: .kw, sourceListId: "digest-8__123456"))
        #expect(coldRecord.musicIds == ["kw_103", "kw_101", "local_custom", "kw_104"])
        #expect(coldRecord.snapshot?.remoteIds == ["kw_101", "kw_102", "kw_103", "kw_104"])

        transport.setHandler { _ in
            PlatformHTTPResponse(body: Data(kwCustomJSON(ids: [(101, "远端一", "甲"), (105, "远端五", "戊")]).utf8))
        }
        let overwritten = try await coldCoord.update(coldRecord, mode: .overwrite)
        #expect(overwritten.musicIds == ["kw_101", "kw_105"])
        #expect(overwritten.snapshot?.resetId != nil)
        #expect(overwritten.snapshot?.localRemovedIds.isEmpty == true)

        await #expect(throws: SourceListError.changed) {
            try await coldCoord.uncollect(overwritten, mode: .remove(expectedMusicIds: ["kw_101"]))
        }
        #expect(try await coldStore.sourceList(id: overwritten.id)?.musicIds == ["kw_101", "kw_105"])
        try await coldCoord.uncollect(overwritten, mode: .remove(expectedMusicIds: ["kw_101", "kw_105"]))
        #expect(try await coldStore.sourceList(id: overwritten.id) == nil)
        try await reopened.close()

        let verifyDB = try LibraryDatabaseStore(at: dbURL)
        #expect(try await verifyDB.listPlaylists().isEmpty)
        try await verifyDB.close()
    }

    @Test("触发器修改实际提交的时间和名称后可用返回记录继续同步，冷重开一致", arguments: [false, true])
    func persistedSourceRecord(overwrite: Bool) async throws {
        let (root, url) = try makeTempDB("persisted")
        defer { try? FileManager.default.removeItem(at: root) }
        let seed = try LibraryDatabaseStore(at: url)
        _ = try await seed.createIncompleteSourcePlaylist(preferredId: "x", name: "原名", source: "kw", sourceListId: "42")
        try await seed.close()
        try execRawSQLite(url, """
            CREATE TRIGGER stamp AFTER UPDATE OF state ON my_list_source_sync
            WHEN json_extract(NEW.state,'$.updatedAt') != 777
            BEGIN
                UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.updatedAt',777) WHERE listId=NEW.listId;
                UPDATE my_list SET name='已保存' WHERE id=NEW.listId;
            END;
            """)
        let db = try LibraryDatabaseStore(at: url)
        let store = SQLiteSourceListStore(db: db)
        let before = try #require(try await store.sourceList(id: "x"))
        let directory = await db.directoryRevision
        let song = PlatformTrack(source: .kw, songmid: "1", name: "甲")
        let sync = SourceListSyncCoordinator(store: store) { _, _ in try SourceListRemote(tracks: [song], total: 1) }
        let written = try await sync.update(before, mode: overwrite ? .overwrite : .merge)
        let actual = try #require(try await store.sourceList(id: "x"))
        #expect(actual.updatedAt == 777 && actual.name == "已保存" && actual.musicIds == ["kw_1"])
        #expect(written == actual)
        #expect(written.revision != before.revision)
        #expect(await db.directoryRevision != directory)
        let next = try await sync.update(written, mode: .merge)
        #expect(try await store.sourceList(id: "x") == next)
        try await db.close()
        let cold = try LibraryDatabaseStore(at: url)
        let record = try #require(try await SQLiteSourceListStore(db: cold).sourceList(id: "x"))
        #expect(record.updatedAt == 777 && record.name == "已保存")
        #expect(record.musicIds == written.musicIds && record.snapshot == written.snapshot && !record.isIncomplete)
        try await cold.close()
    }

    @Test("触发器不能清除删后重加的意图，拒绝后冷重开仍能合并保留", arguments: [false, true])
    func sourceEditIntentRollback(duringEdit: Bool) async throws {
        let (root, url) = try makeTempDB("intent")
        defer { try? FileManager.default.removeItem(at: root) }
        let one = PlatformTrack(source: .kw, songmid: "1", name: "甲")
        let two = PlatformTrack(source: .kw, songmid: "2", name: "乙")
        let remote = try SourceListRemote(tracks: [one, two], total: 2)
        let seed = try LibraryDatabaseStore(at: url)
        let initial = SQLiteSourceListStore(db: seed)
        let sync = SourceListSyncCoordinator(store: initial, location: .bottom) { _, _ in remote }
        let list = try #require(try await sync.collect(source: .kw, sourceListId: "42", name: "单"))
        try await seed.removeTracks(from: list.id, ids: ["kw_1"])
        if !duringEdit {
            try await seed.addTracks(to: list.id, tracks: [one.toLibraryTrackInput()], location: .bottom)
            let edited = try #require(try await initial.sourceList(id: list.id))
            let snapshot = try #require(edited.snapshot)
            #expect(snapshot.localAddedIds == ["kw_1"])
        }
        try await seed.close()
        try execRawSQLite(url, """
            UPDATE my_list_source_sync SET state=json_set(state,'$.updatedAt',5);
            CREATE TRIGGER erase_add AFTER UPDATE OF state ON my_list_source_sync
            WHEN json_array_length(NEW.state,'$.localAddedIds') > 0 BEGIN
                UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.localAddedIds',json('[]')) WHERE listId=NEW.listId;
            END;
            """)
        let db = try LibraryDatabaseStore(at: url)
        let store = SQLiteSourceListStore(db: db)
        let before = try #require(try await store.sourceList(id: list.id))
        let coordinator = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in remote }
        await #expect(throws: LibraryError.invalidValue("my_list_source_sync.state")) {
            if duringEdit {
                try await db.addTracks(to: list.id, tracks: [one.toLibraryTrackInput()], location: .bottom)
            } else {
                try await coordinator.update(before, mode: .merge)
            }
        }
        #expect(try await store.sourceList(id: list.id) == before)
        try await db.close()
        try execRawSQLite(url, "DROP TRIGGER erase_add")
        let cold = try LibraryDatabaseStore(at: url)
        let reopened = SQLiteSourceListStore(db: cold)
        let record = try #require(try await reopened.sourceList(id: list.id))
        #expect(record.snapshot == before.snapshot && record.updatedAt == before.updatedAt && record.musicIds == before.musicIds)
        if duringEdit {
            try await cold.addTracks(to: list.id, tracks: [one.toLibraryTrackInput()], location: .bottom)
        }
        let next = SourceListSyncCoordinator(store: reopened, location: .bottom) { _, _ in
            try SourceListRemote(tracks: [two], total: 1)
        }
        let merged = try await next.update(listId: list.id, mode: .merge)
        #expect(merged.musicIds == ["kw_2", "kw_1"] && merged.snapshot?.localAddedIds == ["kw_1"])
        try await cold.close()
    }

    @Test("来源写入被触发器改成坏快照、错序或缺曲时必须在提交前回滚", arguments: [
        "UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.remoteIds',json('[]')) WHERE listId=NEW.listId",
        "UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.localRemovedIds',json_array('kw_2')) WHERE listId=NEW.listId",
        "UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.preserveLocalOrder',json('true')) WHERE listId=NEW.listId",
        "UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.hasRemoteSnapshot',json('false')) WHERE listId=NEW.listId",
        "UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.resetId','other') WHERE listId=NEW.listId",
        "UPDATE my_list_source_sync SET state='{}' WHERE listId=NEW.listId",
        "UPDATE my_list_source_sync SET state=json_set(NEW.state,'$.appliedIds',json('[]')) WHERE listId=NEW.listId",
        "DELETE FROM my_list_music_info_order WHERE listId=NEW.listId",
        "DELETE FROM my_list_music_info WHERE listId=NEW.listId"
    ])
    func invalidPersistedSourceRollback(effect: String) async throws {
        let (root, url) = try makeTempDB("invalid-persisted")
        defer { try? FileManager.default.removeItem(at: root) }
        let seed = try LibraryDatabaseStore(at: url)
        _ = try await seed.createIncompleteSourcePlaylist(preferredId: "x", name: "单", source: "kw", sourceListId: "42")
        try await seed.close()
        try execRawSQLite(url, """
            CREATE TRIGGER corrupt AFTER UPDATE OF state ON my_list_source_sync
            WHEN json_array_length(NEW.state,'$.appliedIds') > 0 BEGIN \(effect); END;
            """)
        let db = try LibraryDatabaseStore(at: url)
        let store = SQLiteSourceListStore(db: db)
        let before = try #require(try await store.sourceList(id: "x"))
        let sync = SourceListSyncCoordinator(store: store) { _, _ in
            try SourceListRemote(tracks: [.init(source: .kw, songmid: "1", name: "甲")], total: 1)
        }
        await #expect(throws: LibraryError.invalidValue("my_list_source_sync.state")) {
            try await sync.update(before, mode: .overwrite)
        }
        #expect(try await db.totalCount(listId: "x") == 0)
        #expect(try await db.playlistVersion(listId: "x") == before.revision)
        try await db.close()
        let cold = try LibraryDatabaseStore(at: url)
        let record = try #require(try await SQLiteSourceListStore(db: cold).sourceList(id: "x"))
        #expect(record.musicIds.isEmpty && record.snapshot == before.snapshot && record.isIncomplete)
        #expect(record.updatedAt == before.updatedAt)
        try await cold.close()
    }

    @Test("500 与 501 首来源歌单经完整离线链路多次合并与冷重开零丢失", arguments: [500, 501])
    func largeSourceListSyncNoTruncation(total: Int) async throws {
        let (root, dbURL) = try makeTempDB("large-\(total)")
        defer { try? FileManager.default.removeItem(at: root) }

        let transport = FixedPlatformTransport()
        transport.setHandler { request in
            let pn = URLComponents(string: request.url)?.queryItems?.first(where: { $0.name == "pn" })?.value.flatMap(Int.init) ?? 0
            return PlatformHTTPResponse(body: Data(kwPageJSON(total: total, pageZeroBased: pn, pageSize: 50).utf8))
        }
        let jsEngine = PlatformJSEngine()
        let songLists = PlatformSongListService(transport: transport, bridge: jsEngine)
        let leaderboards = PlatformLeaderboardService(transport: transport, bridge: jsEngine)
        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let coord = SourceListSyncCoordinator(store: store, leaderboards: leaderboards, songLists: songLists, location: .bottom)

        let collected = try #require(try await coord.collect(source: .kw, sourceListId: "digest-8__777", name: "大歌单"))
        #expect(collected.musicIds.count == total)
        let merged = try await coord.update(listId: collected.id, mode: .merge)
        #expect(merged.musicIds.count == total)
        #expect(merged.snapshot?.remoteIds.count == total)
        #expect(merged.musicIds.last == "kw_\(total)")
        try await db.close()

        let reopened = try LibraryDatabaseStore(at: dbURL)
        #expect(try await reopened.totalCount(listId: collected.id) == total)
        #expect(try await reopened.locateTrack(listId: collected.id, trackId: "kw_\(total)")?.rowIndex == total - 1)
        try await reopened.close()
    }

    @Test("50000 首来源歌单经生产适配器读取与合并无截断")
    func fiftyThousandSourceListMerge() async throws {
        let (root, dbURL) = try makeTempDB("50k")
        defer { try? FileManager.default.removeItem(at: root) }

        let total = 50_000
        let remoteTracks = (1...total).map { index in
            PlatformTrack(source: .kw, songmid: "\(index)", name: "曲\(index)", singer: "甲", albumId: "1")
        }
        let remote = try SourceListRemote(tracks: remoteTracks, total: total)
        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let coord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in remote }

        let collected = try #require(try await coord.collect(source: .kw, sourceListId: "digest-8__50000", name: "五万首"))
        #expect(collected.musicIds.count == total)
        let merged = try await coord.update(listId: collected.id, mode: .merge)
        #expect(merged.musicIds.count == total)
        #expect(merged.snapshot?.remoteIds.count == total)
        #expect(merged.musicIds.last == "kw_50000")
        try await db.close()

        let reopened = try LibraryDatabaseStore(at: dbURL)
        #expect(try await reopened.totalCount(listId: collected.id) == total)
        #expect(try await reopened.locateTrack(listId: collected.id, trackId: "kw_50000")?.rowIndex == total - 1)
        try await reopened.close()
    }

    @Test("双连接写锁竞争与等待写锁期间取消：拒绝过期覆盖、删除、保留与取消后提交")
    func concurrentWriteLockAndCancellation() async throws {
        let (root, dbURL) = try makeTempDB("race")
        defer { try? FileManager.default.removeItem(at: root) }

        let remoteInitial = try SourceListRemote(
            tracks: [PlatformTrack(source: .kw, songmid: "1", name: "原曲", singer: "甲")], total: 1
        )
        let remoteUpdated = try SourceListRemote(
            tracks: [PlatformTrack(source: .kw, songmid: "2", name: "新曲", singer: "乙")], total: 1
        )
        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let coord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in remoteInitial }
        let record = try #require(try await coord.collect(source: .kw, sourceListId: "digest-8__88", name: "竞争测试"))

        // 1. 外部连接持写锁并修改歌曲元数据后提交 -> 覆盖更新必须在事务内检测到 data_version 变化并拒绝。
        let lock1 = try openRawWriterHoldingLock(dbURL)
        let overwriteCoord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in remoteUpdated }
        let overwriteTask = Task { try await overwriteCoord.update(record, mode: .overwrite) }
        try await Task.sleep(for: .milliseconds(80))
        sqlite3_exec(lock1, "UPDATE my_list_music_info SET name = '外部编辑' WHERE listId = '\(record.id)'; COMMIT;", nil, nil, nil)
        sqlite3_close(lock1)
        await #expect(throws: SourceListError.changed) { try await overwriteTask.value }

        // 2. 取消收藏（移除）同样在事务内拒绝过期版本。
        let fresh1 = try #require(try await store.sourceList(id: record.id))
        let lock2 = try openRawWriterHoldingLock(dbURL)
        let removeTask = Task { try await store.uncollect(.remove(expectedMusicIds: fresh1.musicIds), expected: fresh1) }
        try await Task.sleep(for: .milliseconds(80))
        sqlite3_exec(lock2, "UPDATE my_list_music_info SET name = '外部再编辑' WHERE listId = '\(record.id)'; COMMIT;", nil, nil, nil)
        sqlite3_close(lock2)
        await #expect(throws: SourceListError.changed) { try await removeTask.value }
        #expect(try await store.sourceList(id: record.id) != nil)

        // 3. 取消收藏（保留）同样在事务内拒绝过期版本。
        let fresh2 = try #require(try await store.sourceList(id: record.id))
        let lock3 = try openRawWriterHoldingLock(dbURL)
        let keepTask = Task { try await store.uncollect(.keep, expected: fresh2) }
        try await Task.sleep(for: .milliseconds(80))
        sqlite3_exec(lock3, "UPDATE my_list_music_info SET name = '外部三编辑' WHERE listId = '\(record.id)'; COMMIT;", nil, nil, nil)
        sqlite3_close(lock3)
        await #expect(throws: SourceListError.changed) { try await keepTask.value }
        #expect(try await store.sourceList(id: record.id)?.source == .kw)

        // 4. 等待写锁期间取消覆盖任务 -> 释放写锁后不得提交，且无新 resetId。
        let fresh3 = try #require(try await store.sourceList(id: record.id))
        let oldResetId = fresh3.snapshot?.resetId
        let lock4 = try openRawWriterHoldingLock(dbURL)
        let cancelTask = Task { try await overwriteCoord.update(fresh3, mode: .overwrite) }
        try await Task.sleep(for: .milliseconds(80))
        cancelTask.cancel()
        try await Task.sleep(for: .milliseconds(40))
        sqlite3_exec(lock4, "COMMIT;", nil, nil, nil)
        sqlite3_close(lock4)
        await #expect(throws: CancellationError.self) { try await cancelTask.value }
        let after = try #require(try await store.sourceList(id: record.id))
        #expect(after.snapshot?.resetId == oldResetId)
        #expect(after.musicIds == ["kw_1"])
        try await db.close()
    }

    @Test("首次收藏来源快照写入失败时整事务回滚不留空歌单，冷重开后重试成功")
    func atomicIncompleteCreateRollback() async throws {
        let (root, dbURL) = try makeTempDB("atomic-create")
        defer { try? FileManager.default.removeItem(at: root) }

        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        try execRawSQLite(dbURL, """
            CREATE TRIGGER block_sync_insert BEFORE INSERT ON my_list_source_sync
            BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;
            """)
        await #expect(throws: LibraryError.self) {
            try await store.createIncomplete(preferredId: "kw_atomic", name: "原子测试", source: .kw, sourceListId: "digest-8__99")
        }
        try await db.close()

        // 冷重开后不得遗留空歌单；移除触发器后重新收藏应成功。
        let reopened = try LibraryDatabaseStore(at: dbURL)
        #expect(try await reopened.listPlaylists().isEmpty)
        try execRawSQLite(dbURL, "DROP TRIGGER block_sync_insert;")
        let remote = try SourceListRemote(
            tracks: [PlatformTrack(source: .kw, songmid: "99", name: "曲99", singer: "甲")], total: 1
        )
        let retryCoord = SourceListSyncCoordinator(store: SQLiteSourceListStore(db: reopened), location: .bottom) { _, _ in remote }
        let created = try #require(try await retryCoord.collect(source: .kw, sourceListId: "digest-8__99", name: "原子测试"))
        #expect(created.musicIds == ["kw_99"])
        try await reopened.close()
    }

    @Test("五平台黄金夹具经真实 PlatformJSEngine 收藏入库并冷重开，ReleaseIdentity 与标识类型完整保真")
    func fivePlatformReleaseIdentityRoundTrip() async throws {
        let rootFixtures = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "Tests/Compatibility/PlatformSDK/f03-golden-fixtures.json")
        let fixtureJSON = try JSONSerialization.jsonObject(with: Data(contentsOf: rootFixtures)) as! [String: Any]
        let input = fixtureJSON["input"] as! [String: Any]

        let (root, dbURL) = try makeTempDB("five-identity")
        defer { try? FileManager.default.removeItem(at: root) }
        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let jsEngine = PlatformJSEngine()

        func jsonBytes(_ obj: Any) throws -> Data {
            if let text = obj as? String { return Data(text.utf8) }
            return try JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes])
        }

        // kw（detail 共 2 页，rn=1, total=2，使用 limit=1 拉取完整快照）
        do {
            let pages = try ((input["kw"] as! [String: Any])["detail"] as! [Any]).map {
                PlatformHTTPResponse(body: try jsonBytes($0))
            }
            let http = FixedPlatformTransport()
            http.setResponses(for: "nplserver.kuwo.cn", pages)
            let service = PlatformSongListService(transport: http, bridge: jsEngine)
            let detail = try await service.getAllSongListDetail(platform: .kw, id: "digest-8__1", limit: 1)
            let remote = try SourceListRemote(tracks: detail.list, total: detail.total, hasVerifiedTotal: detail.hasVerifiedTotal)
            let coord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in remote }
            _ = try await coord.collect(source: .kw, sourceListId: "digest-8__1", name: "KW")
        }
        // kg（board 共 2 页，total=2，使用 limit=1 拉取完整快照）
        do {
            let pages = try ((input["kg"] as! [String: Any])["board"] as! [Any]).map {
                PlatformHTTPResponse(body: try jsonBytes($0))
            }
            let http = FixedPlatformTransport()
            http.setResponses(for: "mobilecdnbj.kugou.com", pages)
            let service = PlatformLeaderboardService(transport: http, bridge: jsEngine)
            let tracks = try await service.getAllLeaderboardTracks(platform: .kg, boardId: "8888", limit: 1)
            let remote = try SourceListRemote(tracks: tracks, total: tracks.count, hasVerifiedTotal: true)
            let coord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in remote }
            _ = try await coord.collect(source: .kg, sourceListId: "board__kg__8888", name: "KG")
        }
        // tx
        do {
            let txData = try jsonBytes(((input["tx"] as! [String: Any])["detail"] as! [Any])[0])
            let http = FixedPlatformTransport()
            http.setHandler { _ in PlatformHTTPResponse(body: txData) }
            let coord = SourceListSyncCoordinator(
                store: store,
                leaderboards: .init(transport: http, bridge: jsEngine),
                songLists: .init(transport: http, bridge: jsEngine)
            )
            _ = try await coord.collect(source: .tx, sourceListId: "1", name: "TX")
        }
        // wy
        do {
            let wyData = try jsonBytes(((input["wy"] as! [String: Any])["detail"] as! [Any])[0])
            let http = FixedPlatformTransport()
            http.setHandler { _ in PlatformHTTPResponse(body: wyData) }
            let coord = SourceListSyncCoordinator(
                store: store,
                leaderboards: .init(transport: http, bridge: jsEngine),
                songLists: .init(transport: http, bridge: jsEngine)
            )
            _ = try await coord.collect(source: .wy, sourceListId: "1", name: "WY")
        }
        // mg
        do {
            let mgData = try jsonBytes(((input["mg"] as! [String: Any])["board"] as! [Any])[0])
            let http = FixedPlatformTransport()
            http.setHandler { _ in PlatformHTTPResponse(body: mgData) }
            let coord = SourceListSyncCoordinator(
                store: store,
                leaderboards: .init(transport: http, bridge: jsEngine),
                songLists: .init(transport: http, bridge: jsEngine)
            )
            _ = try await coord.collect(source: .mg, sourceListId: "board__mg__1", name: "MG")
        }
        try await db.close()

        let reopened = try LibraryDatabaseStore(at: dbURL)
        let lists = try await reopened.listPlaylists()
        let bySource = Dictionary(uniqueKeysWithValues: lists.map { ($0.source ?? "", $0.id) })

        let kwId = try #require(bySource["kw"])
        let kwFirst = try #require(try await reopened.loadPage(listId: kwId, limit: 1).rows.first?.release)
        #expect(kwFirst.songId?.value == "1" && kwFirst.songId?.kind == .integer)
        #expect(kwFirst.albumId?.value == "8" && kwFirst.albumId?.kind == .integer)

        let kgId = try #require(bySource["kg"])
        let kgFirst = try #require(try await reopened.loadPage(listId: kgId, limit: 1).rows.first?.release)
        #expect(kgFirst.songId?.value == "1" && kgFirst.songId?.kind == .integer)
        #expect(kgFirst.hash == "h1")
        #expect(kgFirst.albumAudioId?.value == "6" && kgFirst.albumAudioId?.kind == .integer)

        let txId = try #require(bySource["tx"])
        let txFirst = try #require(try await reopened.loadPage(listId: txId, limit: 1).rows.first?.release)
        #expect(txFirst.songId?.value == "s1" && txFirst.songId?.kind == .text)
        #expect(txFirst.strMediaMid == "media1")
        #expect(txFirst.txSongId?.value == "1" && txFirst.txSongId?.kind == .integer)
        #expect(txFirst.albumMid == "a8")

        let wyId = try #require(bySource["wy"])
        let wyFirst = try #require(try await reopened.loadPage(listId: wyId, limit: 1).rows.first?.release)
        #expect(wyFirst.songId?.value == "1" && wyFirst.songId?.kind == .integer)
        #expect(wyFirst.albumId?.value == "8" && wyFirst.albumId?.kind == .integer)

        let mgId = try #require(bySource["mg"])
        let mgFirst = try #require(try await reopened.loadPage(listId: mgId, limit: 1).rows.first?.release)
        #expect(mgFirst.songId?.value == "1" && mgFirst.songId?.kind == .text)
        #expect(mgFirst.copyrightId == "c1")
        #expect(mgFirst.albumId?.value == "8" && mgFirst.albumId?.kind == .integer)

        try await reopened.close()
    }

    @Test("无独立总数的截断响应不得覆盖或删除既有网易、QQ、酷狗收藏")
    func truncatedResponsesRejectedForUpdates() async throws {
        let (root, dbURL) = try makeTempDB("truncated")
        defer { try? FileManager.default.removeItem(at: root) }

        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let jsEngine = PlatformJSEngine()

        // 网易云
        let wyInit = PlatformHTTPResponse(body: Data(#"{"code":200,"playlist":{"name":"WY","trackCount":2,"trackIds":[{"id":1},{"id":2}],"tracks":[{"id":1,"name":"曲1","ar":[{"name":"甲"}],"al":{"name":"专","id":8},"dt":125000},{"id":2,"name":"曲2","ar":[{"name":"甲"}],"al":{"name":"专","id":8},"dt":125000}]},"privileges":[{"id":1},{"id":2}]}"#.utf8))
        let wyTruncated = PlatformHTTPResponse(body: Data(#"{"code":200,"playlist":{"name":"WY","trackIds":[{"id":1}],"tracks":[{"id":1,"name":"曲1","ar":[{"name":"甲"}],"al":{"name":"专","id":8},"dt":125000}]},"privileges":[{"id":1}]}"#.utf8))
        let wyHTTP = FixedPlatformTransport()
        wyHTTP.setResponses(for: "interface.music.163.com", [wyInit, wyTruncated])
        let wyCoord = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: wyHTTP, bridge: jsEngine), songLists: .init(transport: wyHTTP, bridge: jsEngine))
        let wyRecord = try #require(try await wyCoord.collect(source: .wy, sourceListId: "42", name: "WY"))
        let incompleteError = PlatformError.invalidResponse("来源列表不完整，已停止收藏或更新")
        await #expect(throws: incompleteError) { try await wyCoord.update(listId: wyRecord.id, mode: .merge) }
        #expect(try await store.sourceList(id: wyRecord.id)?.musicIds == ["wy_1", "wy_2"])

        // QQ 音乐
        let txInit = PlatformHTTPResponse(body: Data(#"{"code":0,"subcode":0,"cdlist":[{"dissname":"TX","songnum":2,"songlist":[{"id":1,"mid":"s1","title":"曲1","album":{"name":"专","mid":"a8"},"singer":[{"name":"甲"}],"interval":125,"file":{"media_mid":"m1"}},{"id":2,"mid":"s2","title":"曲2","album":{"name":"专","mid":"a8"},"singer":[{"name":"甲"}],"interval":125,"file":{"media_mid":"m2"}}]}]}"#.utf8))
        let txTruncated = PlatformHTTPResponse(body: Data(#"{"code":0,"subcode":0,"cdlist":[{"dissname":"TX","songlist":[{"id":1,"mid":"s1","title":"曲1","album":{"name":"专","mid":"a8"},"singer":[{"name":"甲"}],"interval":125,"file":{"media_mid":"m1"}}]}]}"#.utf8))
        let txHTTP = FixedPlatformTransport()
        txHTTP.setResponses(for: "fcg_ucc_getcdinfo_byids_cp.fcg", [txInit, txTruncated])
        let txCoord = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: txHTTP, bridge: jsEngine), songLists: .init(transport: txHTTP, bridge: jsEngine))
        let txRecord = try #require(try await txCoord.collect(source: .tx, sourceListId: "42", name: "TX"))
        await #expect(throws: incompleteError) { try await txCoord.update(listId: txRecord.id, mode: .merge) }
        #expect(try await store.sourceList(id: txRecord.id)?.musicIds == ["tx_s1", "tx_s2"])

        // 酷狗普通页缺 songcount：先有完整基线时，无总数截断响应必须拒收。
        let kgSeed = try SourceListRemote(
            tracks: [
                PlatformTrack(source: .kg, songmid: "1", name: "曲1", singer: "甲", hash: "h1"),
                PlatformTrack(source: .kg, songmid: "2", name: "曲2", singer: "甲", hash: "h2"),
            ], total: 2, hasVerifiedTotal: true
        )
        let kgSeedCoord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in kgSeed }
        let kgRecord = try #require(try await kgSeedCoord.collect(source: .kg, sourceListId: "id_42", name: "KG"))
        let kgHTML = PlatformHTTPResponse(body: Data(#"global = { name: "入夜", pic: "封面" }; global.data = [{"hash":"h1"}];"#.utf8))
        let kgAudio = PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"audio_group_id":6,"hash":"h1","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲1"}]]}"#.utf8))
        let kgHTTP = FixedPlatformTransport()
        kgHTTP.setResponses(for: "special/single/42", [kgHTML])
        kgHTTP.setResponses(for: "gateway.kugou.com", [kgAudio])
        let kgCoord = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: kgHTTP, bridge: jsEngine), songLists: .init(transport: kgHTTP, bridge: jsEngine))
        await #expect(throws: SourceListError.incompleteRemote) { try await kgCoord.update(listId: kgRecord.id, mode: .merge) }
        #expect(try await store.sourceList(id: kgRecord.id)?.musicIds == ["1_h1", "2_h2"])

        try await db.close()
    }

    @Test("P0-1 酷狗普通分享四组双层页码/总数矛盾均拒收，冷重开保留两首")
    func kgOrdinaryShareDoubleLayerContradictions() async throws {
        let cases: [(name: String, body: String)] = [
            ("外层 page=2", #"{"errcode":0,"page":2,"data":{"info":[{"hash":"h2"}]}}"#),
            ("内层 data.page=2", #"{"errcode":0,"data":{"page":2,"info":[{"hash":"h2"}]}}"#),
            ("外层 total=2", #"{"errcode":0,"total":2,"data":{"info":[{"hash":"h2"}]}}"#),
            ("内层 data.total=2", #"{"errcode":0,"data":{"total":2,"info":[{"hash":"h2"}]}}"#),
        ]
        let shareURL = "https://www.kugou.com/share/abc.html"
        let incompleteError = PlatformError.invalidResponse("来源列表不完整，已停止收藏或更新")

        for item in cases {
            let (root, dbURL) = try makeTempDB("kg-share-\(UUID().uuidString.prefix(8))")
            defer { try? FileManager.default.removeItem(at: root) }

            let db = try LibraryDatabaseStore(at: dbURL)
            let store = SQLiteSourceListStore(db: db)
            let jsEngine = PlatformJSEngine()
            let seed = try SourceListRemote(
                tracks: [
                    PlatformTrack(source: .kg, songmid: "1", name: "曲1", singer: "甲", hash: "h1"),
                    PlatformTrack(source: .kg, songmid: "2", name: "曲2", singer: "甲", hash: "h2"),
                ], total: 2, hasVerifiedTotal: true
            )
            let seedCoord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in seed }
            let record = try #require(try await seedCoord.collect(source: .kg, sourceListId: shareURL, name: "普通分享"))
            #expect(record.musicIds == ["1_h1", "2_h2"])

            let http = FixedPlatformTransport()
            http.setResponses(for: "schain/transfer", [
                PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":{"id":42,"info":{"name":"普通分享"}}}"#.utf8)),
            ])
            http.setResponses(for: "m.kugou.com/share/", [
                PlatformHTTPResponse(body: Data(#"var phpParam = {"specialname":"普通分享"};"#.utf8)),
            ])
            http.setResponses(for: "get_other_list_file", [
                PlatformHTTPResponse(body: Data(item.body.utf8)),
            ])
            let coord = SourceListSyncCoordinator(
                store: store,
                leaderboards: .init(transport: http, bridge: jsEngine),
                songLists: .init(transport: http, bridge: jsEngine)
            )
            await #expect(throws: incompleteError, "\(item.name)") {
                try await coord.update(listId: record.id, mode: .merge)
            }
            try await db.close()

            let reopened = try LibraryDatabaseStore(at: dbURL)
            let coldStore = SQLiteSourceListStore(db: reopened)
            let persisted = try #require(try await coldStore.sourceList(id: record.id))
            #expect(persisted.musicIds == ["1_h1", "2_h2"], "\(item.name)")
            try await reopened.close()
        }
    }

    @Test("P1-1 酷狗普通页无独立总数时拒绝首次收藏，补齐独立总数后可完成收藏并更新")
    func kgUnverifiedFirstCollectAndRetryInSQLite() async throws {
        let (root, dbURL) = try makeTempDB("kg-first-collect")
        defer { try? FileManager.default.removeItem(at: root) }

        let db = try LibraryDatabaseStore(at: dbURL)
        let store = SQLiteSourceListStore(db: db)
        let jsEngine = PlatformJSEngine()

        let truncatedNoCount = PlatformHTTPResponse(body: Data(#"global = { name: "入夜", pic: "封面" }; global.data = [{"hash":"h1"}];"#.utf8))
        let oneAudio = PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"audio_group_id":6,"hash":"h1","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲1"}]]}"#.utf8))
        let completeWithCount = PlatformHTTPResponse(body: Data(#"global = { name: "入夜", pic: "封面", songcount: 2 }; global.data = [{"hash":"h1"},{"hash":"h2"}];"#.utf8))
        let twoAudio = PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"audio_group_id":6,"hash":"h1","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲1"}],[{"audio_info":{"audio_id":2,"audio_group_id":7,"hash":"h2","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲2"}]]}"#.utf8))

        let http = FixedPlatformTransport()
        http.setResponses(for: "special/single/42", [truncatedNoCount, truncatedNoCount, completeWithCount, completeWithCount])
        http.setResponses(for: "gateway.kugou.com", [oneAudio, oneAudio, twoAudio, twoAudio])
        let coord = SourceListSyncCoordinator(
            store: store,
            leaderboards: .init(transport: http, bridge: jsEngine),
            songLists: .init(transport: http, bridge: jsEngine)
        )

        // 首次收藏无独立总数 -> 拒绝且不建单。
        await #expect(throws: SourceListError.incompleteRemote) {
            try await coord.collect(source: .kg, sourceListId: "id_42", name: "入夜")
        }
        #expect(try await coord.collected(source: .kg, sourceListId: "id_42") == nil)
        #expect(try await db.listPlaylists().isEmpty)

        // 占位记录用无总数重试仍拒绝且保持未完成。
        let pending = try await store.createIncomplete(preferredId: "kg_id_42", name: "入夜", source: .kg, sourceListId: "id_42")
        await #expect(throws: SourceListError.incompleteRemote) {
            try await coord.collect(source: .kg, sourceListId: "id_42", name: "入夜")
        }
        #expect(try await store.sourceList(id: pending.id)?.isIncomplete == true)

        // 补齐 songcount 后完成收藏，并可继续按同格式合并更新。
        let done = try #require(try await coord.collect(source: .kg, sourceListId: "id_42", name: "入夜"))
        #expect(!done.isIncomplete && done.musicIds == ["1_h1", "2_h2"])
        let merged = try await coord.update(listId: done.id, mode: .merge)
        #expect(merged.musicIds == ["1_h1", "2_h2"])

        try await db.close()
        let reopened = try LibraryDatabaseStore(at: dbURL)
        let cold = try #require(try await SQLiteSourceListStore(db: reopened).sourceList(id: done.id))
        #expect(!cold.isIncomplete && cold.musicIds == ["1_h1", "2_h2"])
        try await reopened.close()
    }

    @Test("P0-1 酷狗转接响应页码错误在合并、覆盖、自动更新中均拒收且冷重开保留两首")
    func kgTransferWrongPagePreservesSQLitePlaylist() async throws {
        let oneAudio = PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"audio_group_id":6,"hash":"h1","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲1"}]]}"#.utf8))
        let shareURL = "https://www.kugou.com/share/abc.html"
        let incompleteError = PlatformError.invalidResponse("来源列表不完整，已停止收藏或更新")

        let cases: [(name: String, setup: (FixedPlatformTransport) -> Void)] = [
            ("直返外层 page=2 一首", { http in
                http.setResponses(for: "schain/transfer", [.init(body: Data(#"{"errcode":0,"page":2,"data":{"info":{"name":"t","count":1},"list":[{"hash":"h1"}]}}"#.utf8))])
                http.setResponses(for: "gateway.kugou.com", [oneAudio])
            }),
            ("直返内层 data.page=2 一首", { http in
                http.setResponses(for: "schain/transfer", [.init(body: Data(#"{"errcode":0,"page":1,"data":{"page":2,"info":{"name":"t","count":1},"list":[{"hash":"h1"}]}}"#.utf8))])
                http.setResponses(for: "gateway.kugou.com", [oneAudio])
            }),
            ("直返内层 data.page=2 声明零首", { http in
                http.setResponses(for: "schain/transfer", [.init(body: Data(#"{"errcode":0,"page":1,"data":{"page":2,"info":{"name":"t","count":0},"list":[]}}"#.utf8))])
            }),
            ("转接普通歌单但转接页码错", { http in
                http.setResponses(for: "schain/transfer", [.init(body: Data(#"{"errcode":0,"page":2,"data":{"id":42,"info":{"name":"t","count":1}}}"#.utf8))])
                http.setResponses(for: "m.kugou.com/share/", [.init(body: Data(#"var phpParam = {"specialname":"t","songcount":1};"#.utf8))])
                http.setResponses(for: "get_other_list_file", [.init(body: Data(#"{"errcode":0,"page":1,"data":{"info":[{"hash":"h1"}]}}"#.utf8))])
                http.setResponses(for: "gateway.kugou.com", [oneAudio])
            }),
            ("转接全局歌单但转接页码错", { http in
                http.setResponses(for: "schain/transfer", [.init(body: Data(#"{"errcode":0,"data":{"page":2,"global_collection_id":"gcid_1","info":{"name":"t","count":1}}}"#.utf8))])
                http.setResponses(for: "v2/zlist/list", [.init(body: Data(#"{"errcode":0,"page":1,"data":{"info":[{"name":"t","count":1}],"list":{"info":[{"hash":"h1"}],"page":1}}}"#.utf8))])
                http.setResponses(for: "gateway.kugou.com", [oneAudio])
            }),
        ]

        for item in cases {
            let (root, dbURL) = try makeTempDB("kg-transfer-\(UUID().uuidString.prefix(8))")
            defer { try? FileManager.default.removeItem(at: root) }
            let db = try LibraryDatabaseStore(at: dbURL)
            let store = SQLiteSourceListStore(db: db)
            let jsEngine = PlatformJSEngine()
            let seed = try SourceListRemote(
                tracks: [
                    PlatformTrack(source: .kg, songmid: "1", name: "曲1", singer: "甲", hash: "h1"),
                    PlatformTrack(source: .kg, songmid: "2", name: "曲2", singer: "甲", hash: "h2"),
                ], total: 2, hasVerifiedTotal: true
            )
            let seedCoord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in seed }
            let record = try #require(try await seedCoord.collect(source: .kg, sourceListId: shareURL, name: "转接"))
            let originalSnapshot = record.snapshot

            for mode in [LXNetwork.SourceListUpdateMode.merge, .overwrite] {
                let http = FixedPlatformTransport()
                item.setup(http)
                let coord = SourceListSyncCoordinator(
                    store: store,
                    leaderboards: .init(transport: http, bridge: jsEngine),
                    songLists: .init(transport: http, bridge: jsEngine)
                )
                await #expect(throws: incompleteError, "\(item.name) mode=\(mode)") {
                    try await coord.update(listId: record.id, mode: mode)
                }
            }
            let autoHTTP = FixedPlatformTransport()
            item.setup(autoHTTP)
            let autoCoord = SourceListSyncCoordinator(
                store: store,
                leaderboards: .init(transport: autoHTTP, bridge: jsEngine),
                songLists: .init(transport: autoHTTP, bridge: jsEngine)
            )
            let failures = try await autoCoord.autoUpdate(listIds: [record.id])
            #expect(failures.count == 1, "\(item.name)")
            try await db.close()

            let reopened = try LibraryDatabaseStore(at: dbURL)
            let cold = try #require(try await SQLiteSourceListStore(db: reopened).sourceList(id: record.id))
            #expect(cold.musicIds == ["1_h1", "2_h2"], "\(item.name)")
            #expect(cold.snapshot == originalSnapshot, "\(item.name)")
            try await reopened.close()
        }
    }

    @Test("P0-2 酷狗全局歌单与酷狗码矛盾总数拒收首次收藏及全部更新，合法零首可完成")
    func kgGlobalAndCodeContradictionsInSQLite() async throws {
        let incompleteError = PlatformError.invalidResponse("来源列表不完整，已停止收藏或更新")
        let cases: [(name: String, listId: String, matcher: String, body: String)] = [
            ("全局 raw.total=2 songcount=0", "https://m.kugou.com/share/?global_collection_id=gcid_test", "special/info_v2",
             #"{"errcode":0,"total":2,"data":{"specialname":"全球","songcount":0}}"#),
            ("全局 data.total=2 songcount=0", "https://m.kugou.com/share/?global_collection_id=gcid_test", "special/info_v2",
             #"{"errcode":0,"data":{"specialname":"全球","total":2,"songcount":0}}"#),
            ("酷狗码 raw.total=2 info.count=0", "酷狗码:123456", "t.kugou.com/command/",
             #"{"errcode":0,"total":2,"data":{"info":{"name":"码","count":0},"list":[]}}"#),
            ("酷狗码 data.total=2 info.count=0", "酷狗码:123456", "t.kugou.com/command/",
             #"{"errcode":0,"data":{"total":2,"info":{"name":"码","count":0},"list":[]}}"#),
        ]

        for item in cases {
            // 1. 首次收藏拒绝写入为已完成空单。
            let (firstRoot, firstDBURL) = try makeTempDB("kg-p02-first-\(UUID().uuidString.prefix(8))")
            defer { try? FileManager.default.removeItem(at: firstRoot) }
            let firstDB = try LibraryDatabaseStore(at: firstDBURL)
            let firstStore = SQLiteSourceListStore(db: firstDB)
            let jsEngine = PlatformJSEngine()
            let firstHTTP = FixedPlatformTransport()
            firstHTTP.setResponses(for: item.matcher, [PlatformHTTPResponse(body: Data(item.body.utf8))])
            let firstCoord = SourceListSyncCoordinator(
                store: firstStore,
                leaderboards: .init(transport: firstHTTP, bridge: jsEngine),
                songLists: .init(transport: firstHTTP, bridge: jsEngine)
            )
            await #expect(throws: incompleteError, "首次收藏 \(item.name)") {
                try await firstCoord.collect(source: .kg, sourceListId: item.listId, name: "矛盾测试")
            }
            #expect(try await firstDB.listPlaylists().isEmpty, "\(item.name)")
            try await firstDB.close()

            // 2. 已有两首歌曲时 merge / overwrite / autoUpdate 均拒收且冷重开保留原歌曲和快照。
            let (root, dbURL) = try makeTempDB("kg-p02-update-\(UUID().uuidString.prefix(8))")
            defer { try? FileManager.default.removeItem(at: root) }
            let db = try LibraryDatabaseStore(at: dbURL)
            let store = SQLiteSourceListStore(db: db)
            let seed = try SourceListRemote(
                tracks: [
                    PlatformTrack(source: .kg, songmid: "1", name: "曲1", singer: "甲", hash: "h1"),
                    PlatformTrack(source: .kg, songmid: "2", name: "曲2", singer: "甲", hash: "h2"),
                ], total: 2, hasVerifiedTotal: true
            )
            let seedCoord = SourceListSyncCoordinator(store: store, location: .bottom) { _, _ in seed }
            let record = try #require(try await seedCoord.collect(source: .kg, sourceListId: item.listId, name: "矛盾测试"))
            let originalSnapshot = record.snapshot

            for mode in [LXNetwork.SourceListUpdateMode.merge, .overwrite] {
                let http = FixedPlatformTransport()
                http.setResponses(for: item.matcher, [PlatformHTTPResponse(body: Data(item.body.utf8))])
                let coord = SourceListSyncCoordinator(
                    store: store,
                    leaderboards: .init(transport: http, bridge: jsEngine),
                    songLists: .init(transport: http, bridge: jsEngine)
                )
                await #expect(throws: incompleteError, "\(item.name) mode=\(mode)") {
                    try await coord.update(listId: record.id, mode: mode)
                }
            }
            let autoHTTP = FixedPlatformTransport()
            autoHTTP.setResponses(for: item.matcher, [PlatformHTTPResponse(body: Data(item.body.utf8))])
            let autoCoord = SourceListSyncCoordinator(
                store: store,
                leaderboards: .init(transport: autoHTTP, bridge: jsEngine),
                songLists: .init(transport: autoHTTP, bridge: jsEngine)
            )
            let failures = try await autoCoord.autoUpdate(listIds: [record.id])
            #expect(failures.count == 1, "\(item.name)")
            try await db.close()

            let reopened = try LibraryDatabaseStore(at: dbURL)
            let cold = try #require(try await SQLiteSourceListStore(db: reopened).sourceList(id: record.id))
            #expect(cold.musicIds == ["1_h1", "2_h2"], "\(item.name)")
            #expect(cold.snapshot == originalSnapshot, "\(item.name)")
            try await reopened.close()
        }

        // 3. 合法零首对照组正常完成收藏并持久化为空单。
        let (okRoot, okDBURL) = try makeTempDB("kg-p02-empty-ok")
        defer { try? FileManager.default.removeItem(at: okRoot) }
        let okDB = try LibraryDatabaseStore(at: okDBURL)
        let okStore = SQLiteSourceListStore(db: okDB)
        let jsEngine = PlatformJSEngine()
        let okHTTP = FixedPlatformTransport()
        okHTTP.setResponses(for: "special/info_v2", [PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":{"specialname":"空全球","songcount":0}}"#.utf8))])
        okHTTP.setResponses(for: "t.kugou.com/command/", [PlatformHTTPResponse(body: Data(#"{"errcode":0,"data":{"info":{"name":"空码","count":0},"list":[]}}"#.utf8))])
        let okCoord = SourceListSyncCoordinator(
            store: okStore,
            leaderboards: .init(transport: okHTTP, bridge: jsEngine),
            songLists: .init(transport: okHTTP, bridge: jsEngine)
        )
        let emptyGlobal = try #require(try await okCoord.collect(source: .kg, sourceListId: "https://m.kugou.com/share/?global_collection_id=gcid_empty", name: "空全球"))
        let emptyCode = try #require(try await okCoord.collect(source: .kg, sourceListId: "酷狗码:000001", name: "空码"))
        #expect(!emptyGlobal.isIncomplete && emptyGlobal.musicIds.isEmpty)
        #expect(!emptyCode.isIncomplete && emptyCode.musicIds.isEmpty)
        try await okDB.close()
    }

    @Test("QQ 旧格式字段（songmid/songid/albummid）经 toLibraryTrackInput 落库往返不丢失")
    func legacyTXFieldsRoundTrip() throws {
        let raw = try LegacyJSON(Data(#"{"songmid":"legacy_mid_1","songid":987654,"albummid":"legacy_alb_1","media_mid":"m_1"}"#.utf8))
        let track = PlatformTrack(
            source: .tx,
            songmid: "legacy_mid_1",
            songId: "987654",
            name: "旧 QQ 歌曲",
            singer: "歌手",
            albumId: nil,
            albumName: "旧专辑",
            strMediaMid: "m_1",
            albumMid: nil,
            raw: raw
        )
        let input = try track.toLibraryTrackInput()
        #expect(input.id == "tx_legacy_mid_1")
        #expect(input.meta["songId"]?.bytes == Data(#""legacy_mid_1""#.utf8))
        #expect(input.meta["id"]?.bytes == Data("987654".utf8))
        #expect(input.meta["albumId"]?.bytes == Data(#""legacy_alb_1""#.utf8))
        #expect(input.meta["albumMid"]?.bytes == Data(#""legacy_alb_1""#.utf8))
        #expect(input.meta["strMediaMid"]?.bytes == Data(#""m_1""#.utf8))
    }

    @Test("来源歌单本地增删期间触发器在不改 state 时删除曲目或排序行必须回滚", arguments: [false, true])
    func sourceEditTriggerTrackDesyncRollback(remove: Bool) async throws {
        let (root, url) = try makeTempDB("edit-desync-\(remove)")
        defer { try? FileManager.default.removeItem(at: root) }
        let one = PlatformTrack(source: .kw, songmid: "1", name: "甲")
        let two = PlatformTrack(source: .kw, songmid: "2", name: "乙")
        let remote = try SourceListRemote(tracks: [one, two], total: 2)
        let seed = try LibraryDatabaseStore(at: url)
        let seedStore = SQLiteSourceListStore(db: seed)
        let sync = SourceListSyncCoordinator(store: seedStore, location: .bottom) { _, _ in remote }
        let list = try #require(try await sync.collect(source: .kw, sourceListId: "42", name: "单"))
        if !remove {
            try await seed.removeTracks(from: list.id, ids: ["kw_1"])
        }
        try await seed.close()
        let targetTrack = remove ? "kw_2" : "kw_1"
        try execRawSQLite(url, """
            CREATE TRIGGER steal_track AFTER UPDATE OF state ON my_list_source_sync
            BEGIN
                DELETE FROM my_list_music_info WHERE listId = NEW.listId AND id = '\(targetTrack)';
                DELETE FROM my_list_music_info_order WHERE listId = NEW.listId AND musicInfoId = '\(targetTrack)';
            END;
            """)
        let db = try LibraryDatabaseStore(at: url)
        let store = SQLiteSourceListStore(db: db)
        let before = try #require(try await store.sourceList(id: list.id))
        await #expect(throws: LibraryError.invalidValue("my_list_source_sync.state")) {
            if remove {
                try await db.removeTracks(from: list.id, ids: ["kw_1"])
            } else {
                try await db.addTracks(to: list.id, tracks: [one.toLibraryTrackInput()], location: .bottom)
            }
        }
        #expect(try await store.sourceList(id: list.id) == before)
        try await db.close()
        let cold = try LibraryDatabaseStore(at: url)
        let reopened = try #require(try await SQLiteSourceListStore(db: cold).sourceList(id: list.id))
        #expect(reopened.musicIds == before.musicIds)
        #expect(reopened.snapshot == before.snapshot)
        #expect(reopened.updatedAt == before.updatedAt)
        try await cold.close()
    }
}
