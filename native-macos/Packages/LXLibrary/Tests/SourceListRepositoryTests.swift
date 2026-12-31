import Foundation
import LXDomain
@testable import LXLibrary
import SQLite3
import Testing

private func stateIDs(_ state: LegacyJSON?, _ key: String) throws -> [String] {
    guard case .array(let items) = state?[key]?.value else { throw LibraryError.invalidValue(key) }
    return try items.map {
        guard case .string(let id) = $0.value else { throw LibraryError.invalidValue(key) }
        return id
    }
}

private extension LibraryDatabaseStore {
    func updateSample(
        _ ids: [String], mode: SourceListUpdateMode = .merge, base: [String]? = nil,
        location: LibraryTrackLocation = .bottom, sourceListId: String = "42.0"
    ) throws {
        try updateSourceList(
            listId: "收藏", source: "kw", sourceListId: sourceListId,
            musicInfos: libraryTracks(ids), mode: mode, baseIds: base, location: location,
            expectedVersion: playlistVersion(listId: "收藏")
        )
    }

    func uncollectSample(_ mode: SourceListUncollectMode, name: String = "歌单", source: String = "kw") throws {
        try uncollectSourceList(
            listId: "收藏", expectedSource: source, expectedSourceListId: "42.0", expectedName: name, mode: mode,
            expectedVersion: playlistVersion(listId: "收藏")
        )
    }
}

private extension LibraryDatabaseStore {
    // 在 SQLite 已恢复自动提交、写入不可回滚时精确取消当前任务。
    func cancelAfterCommit<T>(_ operation: @Sendable (isolated LibraryDatabaseStore) throws -> T) throws -> T {
        let rc = sqlite3_trace_v2(db.handle, UInt32(SQLITE_TRACE_PROFILE), { _, _, stmt, _ in
            guard let stmt, let sql = sqlite3_sql(OpaquePointer(stmt)), String(cString: sql) == "COMMIT",
                  let handle = sqlite3_db_handle(OpaquePointer(stmt)), sqlite3_get_autocommit(handle) == 1 else { return 0 }
            withUnsafeCurrentTask { $0?.cancel() }
            return 0
        }, nil)
        try #require(rc == SQLITE_OK)
        defer { sqlite3_trace_v2(db.handle, 0, nil, nil) }
        return try operation(self)
    }
}

private enum SourceCommit: CaseIterable { case create, merge, overwrite }

@Test("显式创建数字外观的文本来源保留原键，冷读无远端基线，不能与整数键串单")
func legacyNumericSourceExplicitText() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "文本单", source: "kw", sourceListId: "42.0")
    try await store.createPlaylist(id: "整数", name: "整数单", source: "kw", sourceListId: "42")
    try await store.close()
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let text = try #require(try await cold.readSourceListRecord(source: "kw", sourceListId: "42.0"))
    #expect(text.list.id == "收藏" && !text.isIncomplete)
    #expect(text.state?["hasRemoteSnapshot"]?.bytes == Data("false".utf8))
    #expect(try await cold.readSourceListRecord(source: "kw", sourceListId: "42")?.list.id == "整数")
    await #expect(throws: LibraryError.sourceListConflict) {
        try await cold.updateSample(["乙"], sourceListId: "42")
    }
    try await cold.updateSample(["甲"])
    #expect(try await cold.loadPage(listId: "收藏").memberIDs == ["甲"])
    #expect(try await cold.totalCount(listId: "整数") == 0)
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

@Test("旧数值来源按有效身份原子查重，返回原记录且不改原库中的文本")
func legacyNumericSourceLookup() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list VALUES
            ('一','甲','kg','0012.0',0,NULL), ('二','乙','kw','-7.0',1,NULL),
            ('三','丙','kw','3.00',2,NULL), ('四','丁','kw','000.0x',3,NULL);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let version = await store.libraryRevision
    #expect(try await store.listPlaylists().map(\.sourceListId) == ["0012", "-7", "3.00", "000.0x"])
    let existing = try await store.createIncompleteSourcePlaylist(
        preferredId: "新单", name: "新单", source: "kg", sourceListId: "0012"
    )
    #expect(existing.list.id == "一" && !existing.isIncomplete)
    #expect(await store.libraryRevision == version)
    try await store.close()
    let raw = try fixture.readStoreSnapshot()
    #expect(raw.lists.map(\.sourceListId) == ["0012.0", "-7.0", "3.00", "000.0x"])
    #expect(raw.sourceSync.isEmpty)
}

@Test("旧数值目录与规范编号的同步快照能关联，首次本地编辑后仍可按有效编号更新", arguments: [true, false])
func legacyNumericSourceEdit(hasSnapshot: Bool) async throws {
    let fixture = try LibraryFixture()
    let state = """
        INSERT INTO my_list_source_sync VALUES ('收藏','kw','42',
            '{"source":"kw","sourceListId":"42","updatedAt":4,"remoteIds":["甲","乙"],"appliedIds":["甲"],
              "localAddedIds":[],"localRemovedIds":["乙"],"preserveLocalOrder":false}');
        """
    try fixture.seed("""
        INSERT INTO my_list VALUES ('收藏','旧单','kw','42.0',0,NULL);
        INSERT INTO my_list_music_info VALUES ('甲','收藏','甲','','kw',NULL,'{"songId":1}');
        INSERT INTO my_list_music_info_order VALUES ('收藏','甲',1024);
        \(hasSnapshot ? state : "")
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let before = try #require(try await store.readSourceListRecord(listId: "收藏"))
    #expect(before.list.sourceListId == "42")
    #expect((before.state != nil) == hasSnapshot)
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["本地"]))
    try await store.close()
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let current = try #require(try await cold.readSourceListRecord(source: "kw", sourceListId: "42"))
    #expect(current.state?["sourceListId"]?.bytes == Data(#""42""#.utf8))
    #expect(try stateIDs(current.state, "localAddedIds") == ["本地"])
    try await cold.updateSourceList(listId: "收藏", source: "kw", sourceListId: "42",
                                    musicInfos: libraryTracks(["甲", "乙"]), mode: .merge,
                                    expectedVersion: current.version)
    let members = try await cold.loadPage(listId: "收藏").memberIDs
    #expect(members.contains("本地") && members.contains("甲"))
    #expect(members.contains("乙") == !hasSnapshot)
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

@Test("来源写事务提交后的取消仍返回本次提交的成员、快照与版本", arguments: SourceCommit.allCases)
private func librarySourceCommitCancellation(operation: SourceCommit) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let state = try LegacyJSON(Data("""
        {"source":"kw","sourceListId":"42.0","updatedAt":10,"remoteIds":["乙"],"appliedIds":["乙"],
        "localAddedIds":[],"localRemovedIds":[],"preserveLocalOrder":false}
        """.utf8))
    if operation != .create {
        try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
        try await store.updateSample(["甲"])
    }
    let old = try await store.readSourceListRecord(listId: "收藏")
    let task = Task {
        try await store.cancelAfterCommit { db in
            if operation == .create {
                return try db.createIncompleteSourcePlaylist(
                    preferredId: "收藏", name: "歌单", source: "kw", sourceListId: "42.0"
                )
            }
            return try db.applySourceListSync(
                listId: "收藏", expectedVersion: #require(old).version, expectedSource: "kw",
                expectedSourceListId: "42.0", expectedName: "歌单", mode: operation == .merge ? .merge : .overwrite,
                state: state, insertTracks: libraryTracks(["乙"])
            )
        }
    }
    let outcome = await task.result
    try #require(task.isCancelled)
    let current = try #require(try await store.readSourceListRecord(listId: "收藏"))
    #expect(current.version != old?.version)
    try await store.close()
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let saved = try #require(try await cold.readSourceListRecord(listId: "收藏"))
    #expect(saved.musicIds == (operation == .create ? [] : ["乙"]))
    #expect(saved.isIncomplete == (operation == .create))
    if operation != .create { #expect(saved.state == state) }
    try await cold.close()
    let result = try outcome.get()
    #expect(result.version == current.version)
    #expect(result.musicIds == saved.musicIds && result.state == saved.state)
    #expect(result.isIncomplete == saved.isIncomplete)
    withExtendedLifetime(fixture) {}
}

@Test("直接保存来源快照、来源更新及本地编辑都核对触发器写入后的状态", arguments: ["save", "update", "edit"])
func libraryPersistedSnapshotRollback(operation: String) async throws {
    let fixture = try LibraryFixture()
    let db = try LibraryDatabaseStore(at: fixture.source)
    try await db.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await db.updateSample(["甲"])
    let before = try #require(try await db.readSourceListRecord(listId: "收藏"))
    let json = try LegacyJSON(Data("""
        {"source":"kw","sourceListId":"42.0","updatedAt":5,"remoteIds":["甲"],"appliedIds":["甲"],
        "localAddedIds":[],"localRemovedIds":[],"preserveLocalOrder":false}
        """.utf8))
    try await db.executeTestSQL("""
        CREATE TEMP TRIGGER corrupt AFTER UPDATE OF state ON main.my_list_source_sync
        WHEN NEW.state != '{}' BEGIN UPDATE my_list_source_sync SET state='{}' WHERE listId=NEW.listId; END;
        """)
    await #expect(throws: LibraryError.invalidValue("my_list_source_sync.state")) {
        switch operation {
        case "save":
            try await db.saveSourceListSync(
                listId: "收藏", source: "kw", sourceListId: "42.0", state: json, expectedVersion: before.version
            )
        case "update": try await db.updateSample(["乙"], mode: .overwrite)
        default: try await db.addTracks(to: "收藏", tracks: libraryTracks(["乙"]))
        }
    }
    #expect(try await db.playlistVersion(listId: "收藏") == before.version)
    try await db.close()
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let record = try #require(try await cold.readSourceListRecord(listId: "收藏"))
    #expect(record.musicIds == before.musicIds && record.state == before.state)
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

private enum SourceWrite: CaseIterable { case merge, overwrite, keep, remove, save }

@Test("来源仓储的所有写入都拒绝同名同曲的重建歌单上的旧请求", arguments: SourceWrite.allCases)
private func libraryStaleSourceWrite(operation: SourceWrite) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let repository: any SourceListRepository = store
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲"], mode: .overwrite)
    let old = try #require(try await repository.readSourceListRecord(listId: "收藏"))
    let state = try #require(old.state)
    try await store.removePlaylist(id: "收藏")
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲"], mode: .overwrite)
    let current = try #require(try await repository.readSourceListRecord(listId: "收藏"))
    try #require(current.version != old.version && current.musicIds == old.musicIds)
    try #require(current.state != state)
    await #expect(throws: LibraryError.staleVersion) {
        switch operation {
        case .merge, .overwrite:
            try await repository.updateSourceList(
                listId: old.list.id, source: "kw", sourceListId: "42.0", musicInfos: libraryTracks(["乙"]),
                mode: operation == .merge ? .merge : .overwrite, expectedVersion: old.version
            )
        case .keep, .remove:
            try await repository.uncollectSourceList(
                listId: old.list.id, expectedSource: "kw", expectedSourceListId: "42.0", expectedName: old.list.name,
                mode: operation == .keep ? .keep : .remove(expectedMusicIds: old.musicIds), expectedVersion: old.version
            )
        case .save:
            try await repository.saveSourceListSync(
                listId: old.list.id, source: "kw", sourceListId: "42.0", state: state, expectedVersion: old.version
            )
        }
    }
    #expect(try await repository.readSourceListRecord(listId: "收藏")?.version == current.version)
    try await store.close()
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let saved = try await cold.readSourceListRecord(listId: "收藏")
    #expect(saved?.musicIds == current.musicIds)
    #expect(saved?.state == current.state)
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

@Test("旧单删后再加的显式意图优先于首次传入的远端基线")
func librarySourceExplicitReadd() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list VALUES ('收藏','歌单','kw','42.0',0,NULL);
        INSERT INTO my_list_music_info VALUES
            ('A','收藏','A','','kw',NULL,'{"songId":1}'), ('B','收藏','B','','kw',NULL,'{"songId":2}');
        INSERT INTO my_list_music_info_order VALUES ('收藏','A',0), ('收藏','B',1);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.removeTracks(from: "收藏", ids: ["B"])
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["B"]))
    let before = try await store.readSourceListState(listId: "收藏")
    #expect(before?["hasRemoteSnapshot"]?.bytes == Data("false".utf8))
    #expect(try stateIDs(before, "localAddedIds") == ["B"])
    try await store.close()

    let cold = try LibraryDatabaseStore(at: fixture.source)
    #expect(try await cold.readSourceListRecord(listId: "收藏")?.list.sourceListId == "42")
    try await cold.updateSample(["A"], base: ["A", "B"], sourceListId: "42")
    #expect(try await cold.loadPage(listId: "收藏").memberIDs == ["A", "B"])
    let saved = try await cold.readSourceListState(listId: "收藏")
    #expect(try stateIDs(saved, "localAddedIds") == ["B"])
    #expect(try stateIDs(saved, "remoteIds") == ["A"])
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

@Test("来源合并分别按置顶和追加处理本地独有、远端独有成员及手动调序", arguments: [LibraryTrackLocation.top, .bottom])
func librarySourceLocation(location: LibraryTrackLocation) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let repository: any SourceListRepository = store
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲", "乙"])
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["本地"]))
    try await repository.updateSourceList(
        listId: "收藏", source: "kw", sourceListId: "42.0", musicInfos: libraryTracks(["乙", "甲"]), mode: .merge,
        expectedVersion: store.playlistVersion(listId: "收藏")
    )
    #expect(try await store.loadPage(listId: "收藏").memberIDs == ["本地", "乙", "甲"])
    try await store.updateSample(["甲", "乙"], location: location)
    let remoteOrder = location == .top ? ["本地", "甲", "乙"] : ["甲", "乙", "本地"]
    #expect(try await store.loadPage(listId: "收藏").memberIDs == remoteOrder)
    try await store.moveTracks(in: "收藏", ids: ["乙", "本地", "甲"], to: 0)
    try await store.updateSample(["甲", "新一", "乙", "新二"], location: location)
    let localOrder = location == .top ? ["新一", "新二", "乙", "本地", "甲"] : ["乙", "本地", "甲", "新一", "新二"]
    #expect(try await store.loadPage(listId: "收藏").memberIDs == localOrder)
    let state = try await store.readSourceListState(listId: "收藏")
    #expect(try stateIDs(state, "appliedIds") == localOrder)
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("保存缺字段、重复成员或意图矛盾的快照均失败，原快照可继续编辑")
func libraryInvalidSourceSnapshot() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲"])
    let original = try await store.readSourceListState(listId: "收藏")
    let version = try await store.playlistVersion(listId: "收藏")
    let valid = """
        {"source":"kw","sourceListId":"42.0","updatedAt":1,"remoteIds":["甲"],"appliedIds":["甲"],
        "localAddedIds":[],"localRemovedIds":[],"preserveLocalOrder":false}
        """
    for raw in [
        "{}", valid.replacingOccurrences(of: #""updatedAt":1"#, with: #""updatedAt":0"#),
        valid.replacingOccurrences(of: #"["甲"]"#, with: #"["甲","甲"]"#),
        valid.replacingOccurrences(of: #""localAddedIds":[]"#, with: #""localAddedIds":["乙"]"#),
        valid.replacingOccurrences(of: #""localRemovedIds":[]"#, with: #""localRemovedIds":["甲"]"#),
    ] {
        let json = try LegacyJSON(Data(raw.utf8))
        await #expect(throws: LibraryError.invalidValue("my_list_source_sync.state")) {
            try await store.saveSourceListSync(
                listId: "收藏", source: "kw", sourceListId: "42.0", state: json, expectedVersion: version
            )
        }
    }
    #expect(try await store.playlistVersion(listId: "收藏") == version)
    #expect(try await store.readSourceListState(listId: "收藏") == original)
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["乙"]), expectedVersion: version)
    #expect(try await store.loadPage(listId: "收藏").memberIDs == ["甲", "乙"])
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("本地编辑与三方合并保留元数据、删除及重新加入意图，重开可继续合并，覆盖清除意图")
func librarySourceMerge() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    let directory = await store.directoryRevision
    try await store.updateSample(["甲", "乙", "丙", "丁", "乙"])
    try await store.updateTracks(in: "收藏", tracks: [libraryTrack("甲", name: "本地改名")])
    try await store.removeTracks(from: "收藏", ids: ["乙", "丁"])
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["本地", "丁"]))
    let before = try await store.readSourceListState(listId: "收藏")
    #expect(try stateIDs(before, "remoteIds") == ["甲", "乙", "丙", "丁"])
    #expect(try stateIDs(before, "localRemovedIds") == ["乙"])
    #expect(try stateIDs(before, "localAddedIds") == ["丁", "本地"])
    try await store.installWriteCounters()
    let version = try await store.playlistVersion(listId: "收藏")
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["本地", "甲"]), location: .top)
    try await store.removeTracks(from: "收藏", ids: ["无"])
    #expect(try await store.readWriteCounts() == [0, 0, 0])
    #expect(try await store.playlistVersion(listId: "收藏") == version)
    #expect(await store.directoryRevision == directory)
    try await store.close()

    let cold = try LibraryDatabaseStore(at: fixture.source)
    #expect(try await cold.readSourceListState(listId: "收藏") == before)
    try await cold.updateSample(["甲", "乙", "远端"])
    let merged = try await cold.loadPage(listId: "收藏")
    #expect(merged.memberIDs == ["甲", "远端", "本地", "丁"])
    #expect(merged.rows.first?.name == "本地改名")
    try await cold.moveTracks(in: "收藏", ids: ["丁"], to: 0)
    try await cold.updateSample(["远端", "甲", "乙", "新"])
    #expect(try await cold.loadPage(listId: "收藏").memberIDs == ["丁", "甲", "远端", "本地", "新"])
    let manual = try await cold.readSourceListState(listId: "收藏")
    #expect(manual?["preserveLocalOrder"]?.bytes == Data("true".utf8))
    try await cold.updateSample(["乙", "甲", "乙"], mode: .overwrite)
    let overwritten = try await cold.loadPage(listId: "收藏")
    #expect(overwritten.memberIDs == ["乙", "甲"])
    #expect(overwritten.rows.last?.name == "甲")
    let after = try await cold.readSourceListState(listId: "收藏")
    #expect(try stateIDs(after, "localAddedIds").isEmpty)
    #expect(try stateIDs(after, "localRemovedIds").isEmpty)
    #expect(try stateIDs(after, "remoteIds") == ["乙", "甲"])
    #expect(try stateIDs(after, "appliedIds") == ["乙", "甲"])
    #expect(after?["resetId"] != nil)
    try await cold.close()
    #expect(try fixture.readStoreSnapshot().sourceSync.first?.state == after)
}

@Test("旧单首次合并保留原顺序，显式基线区分本地删除与远端新增", arguments: [false, true])
func librarySourceLegacy(withBase: Bool) async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list VALUES ('收藏','歌单','kw','42.0',0,NULL);
        INSERT INTO my_list_music_info VALUES
            ('本地','收藏','本地','','kw',NULL,'{"songId":1}'), ('甲','收藏','甲','','kw',NULL,'{"songId":2}');
        INSERT INTO my_list_music_info_order VALUES ('收藏','本地',0), ('收藏','甲',1);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    #expect(try await store.readSourceListState(listId: "收藏") == nil)
    #expect(try await store.readSourceListRecord(listId: "收藏")?.list.sourceListId == "42")
    try await store.updateSample(["甲", "乙", "新"], base: withBase ? ["甲", "乙"] : nil, sourceListId: "42")
    let first = try await store.loadPage(listId: "收藏")
    #expect(first.memberIDs == (withBase ? ["本地", "甲", "新"] : ["本地", "甲", "乙", "新"]))
    try await store.updateSample(["乙", "丙"], sourceListId: "42")
    #expect(try await store.loadPage(listId: "收藏").memberIDs == (withBase ? ["本地", "丙"] : ["本地", "乙", "丙"]))
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("发行字段不满足分页契约时拒绝添加、更新、来源合并和覆盖，保留旧单")
func librarySourceInvalidRelease() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲", "乙"])
    let original = try await store.loadPage(listId: "收藏")
    let state = try await store.readSourceListState(listId: "收藏")
    let invalid = #"{"songId":1,"albumName":42}"#
    let incoming = try [libraryTrack("丙"), libraryTrack("丁", meta: invalid)]
    let error = LibraryError.invalidValue("meta.albumName")
    await #expect(throws: error) { try await store.addTracks(to: "收藏", tracks: incoming) }
    await #expect(throws: error) {
        try await store.updateTracks(in: "收藏", tracks: [libraryTrack("甲", name: "已变"), libraryTrack("乙", meta: invalid)])
    }
    for mode in [SourceListUpdateMode.merge, .overwrite] {
        await #expect(throws: error) {
            try await store.updateSourceList(
                listId: "收藏", source: "kw", sourceListId: "42.0", musicInfos: incoming, mode: mode, location: .top,
                expectedVersion: original.version
            )
        }
        #expect(try await store.loadPage(listId: "收藏") == original)
        #expect(try await store.readSourceListState(listId: "收藏") == state)
    }
    try await store.close()
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.musicInfo.map(\.name) == ["甲", "乙"])
    #expect(snapshot.sourceSync.first?.state == state)
}

@Test("目录删除被触发器忽略时回滚歌曲、排序和来源快照")
func libraryIgnoredPlaylistDeletion() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲", "乙"])
    let page = try await store.loadPage(listId: "收藏")
    let state = try await store.readSourceListState(listId: "收藏")
    let directory = await store.directoryRevision
    try await store.executeTestSQL("""
        CREATE TEMP TRIGGER ignore_delete BEFORE DELETE ON main.my_list BEGIN SELECT RAISE(IGNORE); END
        """)
    let ignored = LibraryError.unexpectedRowCount(expected: 1, actual: 0)
    await #expect(throws: ignored) { try await store.removePlaylist(id: "收藏") }
    await #expect(throws: ignored) { try await store.uncollectSample(.remove(expectedMusicIds: page.memberIDs)) }
    #expect(try await store.loadPage(listId: "收藏") == page)
    #expect(try await store.readSourceListState(listId: "收藏") == state)
    #expect(await store.directoryRevision == directory)
    try await store.close()
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.lists.map(\.id) == ["收藏"])
    #expect(snapshot.sourceSync.first?.state == state)
    #expect(snapshot.orders.map(\.musicInfoId) == page.memberIDs)
    #expect(snapshot.musicInfo.map(\.id) == page.memberIDs)
}

@Test("保存来源原文只改内容版本，快照写入失败连同歌曲和顺序一起回滚")
func librarySourceSnapshotRollback() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲", "乙"])
    let repository: any SourceListRepository = store
    let expected = try LegacyJSON(Data("""
        {"source":"kw", "sourceListId":"42.0","updatedAt":1,"appliedIds":["甲","乙"],"remoteIds":["甲","乙"],
        "localAddedIds":[],"localRemovedIds":[], "preserveLocalOrder":false}
        """.utf8))
    let order = try await store.orderRevision(listId: "收藏")
    let directory = await store.directoryRevision
    let before = try await store.playlistVersion(listId: "收藏")
    try await repository.saveSourceListSync(
        listId: "收藏", source: "kw", sourceListId: "42.0", state: expected, expectedVersion: before
    )
    #expect(try await repository.readSourceListState(listId: "收藏") == expected)
    let original = try await store.loadPage(listId: "收藏")
    #expect(original.version != before)
    #expect(await store.directoryRevision == directory)
    #expect(try await store.orderRevision(listId: "收藏") == order)
    await #expect(throws: LibraryError.sourceListConflict) {
        try await repository.saveSourceListSync(
            listId: "收藏", source: "kw", sourceListId: "42", state: expected, expectedVersion: original.version
        )
    }
    let broken = try libraryTrack("坏记录", meta: "{}")
    await #expect(throws: LibraryError.invalidValue("meta.songId")) {
        try await repository.updateSourceList(
            listId: "收藏", source: "kw", sourceListId: "42.0",
            musicInfos: [libraryTrack("先插入"), broken], mode: .overwrite, baseIds: nil, expectedVersion: original.version
        )
    }
    #expect(try await store.loadPage(listId: "收藏") == original)
    #expect(try await repository.readSourceListState(listId: "收藏") == expected)
    try await store.executeTestSQL("""
        CREATE TEMP TRIGGER abort_sync BEFORE UPDATE ON main.my_list_source_sync
        BEGIN SELECT RAISE(ABORT, '模拟快照失败'); END;
        """)
    await #expect(throws: LibraryError.sqlite("写入曲库", SQLITE_CONSTRAINT)) {
        try await store.updateSample(["远端"], mode: .overwrite)
    }
    #expect(try await store.loadPage(listId: "收藏") == original)
    #expect(try await repository.readSourceListState(listId: "收藏") == expected)
    #expect(try await store.orderRevision(listId: "收藏") == order)
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("取消收藏先复核来源、名称及待删除的完整有序成员，保留时只解除关联", arguments: [false, true])
func libraryUncollect(remove: Bool) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "收藏", name: "歌单", source: "kw", sourceListId: "42.0")
    try await store.updateSample(["甲", "乙"])
    let confirmation = SourceListUncollectMode.remove(expectedMusicIds: ["甲", "乙"])
    await #expect(throws: LibraryError.sourceListConflict) { try await store.uncollectSample(.keep, name: "旧名称") }
    await #expect(throws: LibraryError.sourceListConflict) { try await store.uncollectSample(confirmation, source: "tx") }
    try await store.moveTracks(in: "收藏", ids: ["乙"], to: 0)
    await #expect(throws: LibraryError.sourceListConflict) { try await store.uncollectSample(confirmation) }
    try await store.addTracks(to: "收藏", tracks: libraryTracks(["后加"]))
    let current = try await store.loadPage(listId: "收藏")
    await #expect(throws: LibraryError.sourceListConflict) {
        try await store.uncollectSample(.remove(expectedMusicIds: ["乙", "甲"]))
    }
    #expect(try await store.loadPage(listId: "收藏") == current)
    #expect(try await store.readSourceListState(listId: "收藏") != nil)
    try await store.uncollectSample(remove ? .remove(expectedMusicIds: current.memberIDs) : .keep)
    #expect(try await store.readSourceListState(listId: "收藏") == nil)
    await #expect(throws: LibraryError.sourceListConflict) {
        try await store.updateSourceList(
            listId: "收藏", source: "kw", sourceListId: "42.0", musicInfos: libraryTracks(["迟到"]),
            mode: .overwrite, expectedVersion: current.version
        )
    }
    if !remove {
        let kept = try await store.loadPage(listId: "收藏")
        #expect(kept.rows == current.rows)
        #expect(kept.version != current.version)
    }
    try await store.close()
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.sourceSync.isEmpty)
    #expect(snapshot.lists.map(\.id) == (remove ? [] : ["收藏"]))
    #expect(snapshot.lists.first?.source == nil)
    #expect(snapshot.lists.first?.sourceListId == nil)
    #expect(snapshot.orders.map(\.musicInfoId) == (remove ? [] : ["乙", "甲", "后加"]))
    #expect(snapshot.musicInfo.count == (remove ? 0 : 3))
}
