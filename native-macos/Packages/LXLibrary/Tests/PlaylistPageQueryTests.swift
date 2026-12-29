import Foundation
import LXDomain
@testable import LXLibrary
import Testing

@Test("同序号、负位置、文本成员键与原始数字身份跨页稳定，伪造游标被拒绝")
func libraryPageIdentity() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES
            ('7','love','一','甲','kg',NULL,'{"songId":9007199254740993,"hash":"样本","albumAudioId":7.0}'),
            ('7.0','love','二','乙','tx','','{"songId":"7.0","id":1.20e+2}'),
            ('本地','love','三','','local',NULL,'{"filePath":"/合成样本.flac"}'),
            ('末尾','love','四','丁','kw',NULL,'{"songId":4}');
        INSERT INTO my_list_music_info_order VALUES
            ('love','7',0), ('love','7.0',0), ('love','本地',-1024), ('love','末尾',0);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let first = try await store.loadPage(listId: "love", limit: 2)
    #expect(first.memberIDs == ["本地", "7"])
    #expect(first.rows[0].release.track.filePath == "/合成样本.flac")
    #expect(first.rows[1].release.track.id == (try RawID(text: "7")))
    #expect(first.rows[1].release.songId?.token == "9007199254740993")
    #expect(first.rows[1].release.albumAudioId?.token == "7.0")
    #expect(first.rows[1].release.releaseKey == nil)
    let cursor = try #require(first.cursor)
    #expect(cursor.coordinate == PlaylistCoordinate(order: 0, rowid: 1))
    let second = try await store.loadPage(listId: "love", offset: 2, limit: 1, cursor: cursor)
    #expect(second.memberIDs == ["7.0"])
    #expect(second.rows.first?.release.songId == (try RawID(text: "7.0")))
    #expect(second.rows.first?.release.txSongId?.token == "1.20e+2")
    #expect(second.rows.first?.interval == "")
    let final = try await store.loadPage(listId: "love", offset: 3, limit: 1, cursor: second.cursor)
    #expect(final.memberIDs == ["末尾"])
    #expect(final.cursor == nil)
    let current = try await store.locateTrack(listId: "love", trackId: "7.0")
    #expect(current?.rowIndex == 2)
    #expect(current?.coordinate == second.cursor?.coordinate)
    let anchor = try #require(current?.anchor)
    let wrong = PlaybackAnchor(listId: anchor.listId, id: anchor.id, orderRevision: anchor.orderRevision, coordinate: cursor.coordinate)
    #expect(try await store.validateAnchor(wrong).status == .needsRelocation)
    let other = try RawID(text: "default")
    for bad in [
        PlaylistCursor(listId: other, version: first.version, offset: 2, coordinate: cursor.coordinate),
        PlaylistCursor(listId: first.listId, version: first.version, offset: 3, coordinate: cursor.coordinate),
        PlaylistCursor(listId: first.listId, version: first.version, offset: 2, coordinate: anchor.coordinate),
        PlaylistCursor(listId: first.listId, version: first.version, offset: 2, coordinate: .init(order: Int64.max, rowid: 1)),
    ] {
        await #expect(throws: LibraryError.invalidCursor) { try await store.loadPage(listId: "love", offset: 2, cursor: bad) }
    }
    for (offset, limit) in [(-1, 1), (0, 0), (0, 501), (5, 2)] {
        await #expect(throws: LibraryError.invalidCursor) { try await store.loadPage(listId: "love", offset: offset, limit: limit) }
    }
    #expect(try await store.loadPage(listId: "love", offset: 4).rows.isEmpty)
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("不同字节的等价 Unicode 成员分别编辑，定位和首屏不解析其他歌曲的坏元数据")
func libraryBinaryIDsAndIsolation() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES
            ('正常','love','正常','','kw',NULL,'{"songId":1}'), ('损坏','love','损坏','','kw',NULL,'{');
        INSERT INTO my_list_music_info_order VALUES ('love','正常',1), ('love','损坏',2);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let first = try await store.loadPage(listId: "love", limit: 1)
    #expect(first.memberIDs == ["正常"])
    #expect(try await store.locateTrack(listId: "love", trackId: "损坏")?.rowIndex == 1)
    await #expect(throws: LibraryError.invalidValue("my_list_music_info.meta")) {
        try await store.loadPage(listId: "love", offset: 1, limit: 1, cursor: first.cursor)
    }
    try await store.addTracks(to: "default", tracks: libraryTracks(["é", "e\u{301}", "é"]))
    let page = try await store.loadPage(listId: "default")
    #expect(page.totalCount == 2)
    #expect(page.rows[0].release.track.id != page.rows[1].release.track.id)
    try await store.removeTracks(from: "default", ids: ["é"])
    let left = try await store.loadPage(listId: "default")
    #expect(left.rows.first?.release.track.id == (try RawID(text: "e\u{301}")))
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("自动分配的排序行号越过安全整数后，写后和重开均禁用游标与播放锚点")
func libraryUnsafeInsertedRowID() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES ('甲','love','甲','','kw',NULL,'{"songId":1}');
        INSERT INTO my_list_music_info_order (rowid, listId, musicInfoId, "order")
        VALUES (9007199254740991, 'love', '甲', 1024);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let old = try await store.locateTrack(listId: "love", trackId: "甲")
    let anchor = try #require(old?.anchor)
    try await store.addTracks(to: "love", tracks: libraryTracks(["乙"]))
    #expect(await !store.hasVerifiedOrder("love"))
    #expect(try await store.validateAnchor(anchor).status == .needsRelocation)
    func check(_ current: LibraryDatabaseStore) async throws {
        let page = try await current.loadPage(listId: "love", limit: 1)
        #expect(page.cursor == nil)
        let second = try await current.locateTrack(listId: "love", trackId: "乙")
        let coordinate = try #require(second?.coordinate)
        #expect(coordinate.rowid == 9_007_199_254_740_992)
        #expect(second?.rowIndex == 1)
        #expect(second?.anchor == nil)
        #expect(await !current.hasVerifiedOrder("love"))
    }
    try await check(store)
    try await store.close()
    let cold = try LibraryDatabaseStore(at: fixture.source)
    try await check(cold)
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

@Test("并发读写看到完整提交，同版竞争写入仅一笔成功")
func libraryConcurrentAccess() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let id = "并发"
    try await store.createPlaylist(id: id, name: id)
    try await withThrowingTaskGroup(of: Void.self) { group in
        for worker in 0..<8 {
            group.addTask {
                for item in 0..<40 {
                    let track = try libraryTrack("\(worker)-\(item)")
                    let changed = try await store.addTracks(to: id, tracks: [track])
                    #expect(changed)
                }
            }
            group.addTask {
                for _ in 0..<40 {
                    let page = try await store.loadPage(listId: id, limit: 12)
                    #expect(page.rows.count == min(12, page.totalCount))
                    #expect(Int(page.version.split(separator: "/").last ?? "") == page.totalCount + 1)
                    #expect(page.cursor?.version == (page.totalCount > 12 ? page.version : nil))
                    if let last = page.memberIDs.last {
                        let location = try await store.locateTrack(listId: id, trackId: last)
                        #expect(location?.rowIndex == page.rows.count - 1)
                    }
                }
            }
        }
        try await group.waitForAll()
    }
    let before = try await store.playlistVersion(listId: id)
    let successes = try await withThrowingTaskGroup(of: Int.self) { group in
        for worker in 0..<12 {
            group.addTask {
                do {
                    try await store.addTracks(to: id, tracks: [libraryTrack("竞争\(worker)")], expectedVersion: before)
                    return 1
                } catch LibraryError.staleVersion {
                    return 0
                }
            }
        }
        var wins = 0
        for try await count in group { wins += count }
        return wins
    }
    #expect(successes == 1)
    let result = try await store.loadPage(listId: id, limit: 500)
    #expect(result.totalCount == 321)
    #expect(Set(result.memberIDs).count == 321)
    #expect(result.version == (await store.libraryRevision))
    try await store.close()
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.musicInfo.count == 321)
    #expect(snapshot.orders.count == 321)
}
