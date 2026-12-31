import Foundation
import LXDomain
@testable import LXLibrary
import SQLite3
import Testing

@Suite("跨歌单批量移动")
struct CrossPlaylistMoveTests {
    private func seeded(_ fixture: LibraryFixture) async throws -> LibraryDatabaseStore {
        let store = try LibraryDatabaseStore(at: fixture.source)
        for (id, key, tracks) in [("from", "42", ["1", "2", "3", "4"]), ("to", "43", ["first", "2"])] {
            try await store.createPlaylist(id: id, name: id, source: "kw", sourceListId: key)
            try await store.updateSourceList(listId: id, source: "kw", sourceListId: key, musicInfos: libraryTracks(tracks),
                                             mode: .merge, expectedVersion: store.playlistVersion(listId: id))
        }
        try await store.updateTracks(in: "from", tracks: [
            libraryTrack("2", name: "同键的另一发行"),
            libraryTrack("3", name: "第三首", meta: #"{"songId":3,"albumId":"42.0","ext":null}"#)
        ])
        return store
    }

    @Test("沿用旧端选中顺序，目标保留同键原曲，同时发布双端版本和来源意图", arguments: [true, false])
    func orderedMove(top: Bool) async throws {
        let fixture = try LibraryFixture()
        let db = try await seeded(fixture)
        let from = try await db.loadPage(listId: "from", limit: 2)
        let to = try await db.loadPage(listId: "to", limit: 1)
        let order = try await db.orderRevision(listId: "to")
        let directory = await db.directoryRevision
        try await db.installWriteCounters()
        let changed = try await db.moveTracks(from: "from", to: "to", ids: ["3", "2", "1", "3", "missing"],
            location: top ? .top : .bottom, expectedSourceVersion: from.version, expectedDestinationVersion: to.version)
        #expect(changed)
        #expect(try await db.readWriteCounts() == [5, 5, 2])
        #expect(await db.directoryRevision == directory)
        #expect(try await db.orderRevision(listId: "to") == order)
        let expected = top ? ["3", "1", "first", "2"] : ["first", "2", "3", "1"]
        let destination = try await db.loadPage(listId: "to")
        #expect(destination.memberIDs == expected)
        #expect(destination.rows.first { $0.trackID?.value == "2" }?.name == "2")
        #expect(destination.rows.first { $0.trackID?.value == "3" }?.name == "第三首")
        #expect(destination.rows.compactMap { $0.coordinate?.order } == (top ? [-1024, 0, 1024, 2048] : [1024, 2048, 3072, 4096]))
        #expect(try await db.loadPage(listId: "from").memberIDs == ["4"])
        for page in [from, to] {
            let cursor = try #require(page.cursor)
            await #expect(throws: LibraryError.staleVersion) {
                try await db.loadPage(listId: page.listId.value, offset: cursor.offset, cursor: cursor)
            }
        }
        try await db.close()
        let snapshot = try fixture.readStoreSnapshot()
        let track = try #require(snapshot.musicInfo.first { $0.listId == "to" && $0.id == "3" })
        #expect(track.meta.bytes == Data(#"{"songId":3,"albumId":"42.0","ext":null}"#.utf8))
        let cold = try LibraryDatabaseStore(at: fixture.source)
        let sourceState = try await cold.readSourceListState(listId: "from")
        let targetState = try await cold.readSourceListState(listId: "to")
        #expect(try stateIDs(sourceState, "localRemovedIds") == ["1", "2", "3"])
        #expect(try stateIDs(targetState, "localAddedIds") == ["1", "3"])
        #expect(try stateIDs(sourceState, "appliedIds") == ["4"])
        #expect(try stateIDs(targetState, "appliedIds") == expected)
        #expect(try await cold.loadPage(listId: "to").memberIDs == expected)
        try await cold.close()
    }

    @Test("目标添加或来源移除任一环节失败均回滚双端内容、排序、快照和版本",
          arguments: ["insert", "delete", "sync", "silent", "late", "lateState"])
    func rollback(_ point: String) async throws {
        let fixture = try LibraryFixture()
        let db = try await seeded(fixture)
        let from = try await db.loadPage(listId: "from")
        let to = try await db.loadPage(listId: "to")
        let sourceState = try await db.readSourceListState(listId: "from")
        let targetState = try await db.readSourceListState(listId: "to")
        let version = await db.libraryRevision
        let trigger: String = switch point {
        case "insert": "BEFORE INSERT ON my_list_music_info WHEN NEW.listId='to' AND NEW.id='1' BEGIN SELECT RAISE(ABORT,'test'); END"
        case "delete": "BEFORE DELETE ON my_list_music_info WHEN OLD.listId='from' AND OLD.id='2' BEGIN SELECT RAISE(ABORT,'test'); END"
        case "sync": "BEFORE UPDATE ON my_list_source_sync WHEN NEW.listId='from' BEGIN SELECT RAISE(ABORT,'test'); END"
        case "silent": "BEFORE DELETE ON my_list_music_info_order WHEN OLD.listId='from' BEGIN SELECT RAISE(IGNORE); END"
        case "lateState":
            """
            AFTER DELETE ON my_list_music_info WHEN OLD.listId='from'
            BEGIN UPDATE my_list_source_sync SET state=json_set(state,'$.localAddedIds',json('[]')) WHERE listId='to'; END
            """
        default: "AFTER DELETE ON my_list_music_info WHEN OLD.listId='from' BEGIN DELETE FROM my_list_music_info_order WHERE listId='to' AND musicInfoId='3'; END"
        }
        try await db.executeTestSQL("CREATE TEMP TRIGGER rejectMove " + trigger)
        let failure: LibraryError = switch point {
        case "silent": .unexpectedRowCount(expected: 1, actual: 0)
        case "late", "lateState": .invalidValue("跨歌单移动")
        default: .sqlite("写入曲库", SQLITE_CONSTRAINT)
        }
        await #expect(throws: failure) {
            try await db.moveTracks(from: "from", to: "to", ids: ["3", "2", "1"], location: .top,
                                    expectedSourceVersion: from.version, expectedDestinationVersion: to.version)
        }
        #expect(try await db.loadPage(listId: "from") == from)
        #expect(try await db.loadPage(listId: "to") == to)
        #expect(await db.libraryRevision == version)
        try await db.close()
        let cold = try LibraryDatabaseStore(at: fixture.source)
        #expect(try await cold.loadPage(listId: "from").rows == from.rows)
        #expect(try await cold.loadPage(listId: "to").rows == to.rows)
        #expect(try await cold.readSourceListState(listId: "from") == sourceState)
        #expect(try await cold.readSourceListState(listId: "to") == targetState)
        try await cold.close()
    }

    @Test("跨越 500 行仍按 UTF-8 主键区分歌单和曲目，其他连接改动后拒绝旧批次")
    func batchAndIdentity() async throws {
        let fixture = try LibraryFixture()
        let db = try LibraryDatabaseStore(at: fixture.source)
        let a = "\u{00e9}", b = "e\u{0301}"
        for id in [a, b] { try await db.createPlaylist(id: id, name: "同名") }
        let ids = [a, b] + (1...501).map(String.init)
        try await db.addTracks(to: a, tracks: libraryTracks(ids), location: .bottom)
        let original = try await db.playlistVersion(listId: a)
        let empty = try await db.playlistVersion(listId: b)
        let writer = try LibraryDatabaseStore(at: fixture.source)
        try await writer.addTracks(to: b, tracks: libraryTracks(["first"]), location: .bottom)
        try await writer.close()
        await #expect(throws: LibraryError.staleVersion) {
            try await db.moveTracks(from: a, to: b, ids: ids, location: .top,
                                    expectedSourceVersion: original, expectedDestinationVersion: empty)
        }
        #expect(try await db.totalCount(listId: a) == ids.count)
        try await db.moveTracks(from: a, to: b, ids: ids.reversed(), location: .bottom,
                                expectedSourceVersion: db.playlistVersion(listId: a),
                                expectedDestinationVersion: db.playlistVersion(listId: b))
        try await db.close()
        let cold = try LibraryDatabaseStore(at: fixture.source)
        #expect(try await cold.totalCount(listId: a) == 0)
        #expect(try await cold.totalCount(listId: b) == ids.count + 1)
        let last = try await cold.loadPage(listId: b, offset: 500)
        #expect(last.memberIDs.map(LibraryKey.init) == ["2", "1", b, a].map(LibraryKey.init))
        try await cold.close()
    }

    @Test("同单、空批和全缺失不写入，两端版本必须有效，全部重复只改动来源")
    func conflictsAndNoOps() async throws {
        let fixture = try LibraryFixture()
        let db = try await seeded(fixture)
        let from = try await db.playlistVersion(listId: "from")
        let to = try await db.playlistVersion(listId: "to")
        try await db.installWriteCounters()
        for (a, b) in [("stale", to), (from, "stale")] {
            await #expect(throws: LibraryError.staleVersion) {
                try await db.moveTracks(from: "from", to: "to", ids: [], location: .top,
                                        expectedSourceVersion: a, expectedDestinationVersion: b)
            }
        }
        for (dst, version, ids) in [("from", from, ["1"]), ("to", to, []), ("to", to, ["missing"])] {
            let changed = try await db.moveTracks(from: "from", to: dst, ids: ids, location: .top,
                                                  expectedSourceVersion: from, expectedDestinationVersion: version)
            #expect(!changed)
        }
        #expect(try await db.readWriteCounts() == [0, 0, 0])
        try await db.moveTracks(from: "from", to: "to", ids: ["2"], location: .bottom,
                                expectedSourceVersion: from, expectedDestinationVersion: to)
        #expect(try await db.readWriteCounts() == [1, 1, 1])
        #expect(try await db.playlistVersion(listId: "to") == to)
        #expect(try await db.loadPage(listId: "from").memberIDs == ["1", "3", "4"])
        try await db.close()
    }
}
