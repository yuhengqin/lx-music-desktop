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
    #expect(first.rows[0].release?.track.filePath == "/合成样本.flac")
    #expect(first.rows[1].trackID == (try RawID(text: "7")))
    #expect(first.rows[1].release?.songId?.token == "9007199254740993")
    #expect(first.rows[1].release?.albumAudioId?.token == "7.0")
    #expect(first.rows[1].release?.releaseKey == nil)
    let cursor = try #require(first.cursor)
    #expect(cursor.coordinate == PlaylistCoordinate(order: 0, rowid: 1))
    let second = try await store.loadPage(listId: "love", offset: 2, limit: 1, cursor: cursor)
    #expect(second.memberIDs == ["7.0"])
    #expect(second.rows.first?.release?.songId == (try RawID(text: "7.0")))
    #expect(second.rows.first?.release?.txSongId?.token == "1.20e+2")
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
    #expect(page.rows[0].trackID != page.rows[1].trackID)
    try await store.removeTracks(from: "default", ids: ["é"])
    let left = try await store.loadPage(listId: "default")
    #expect(left.rows.first?.trackID == (try RawID(text: "e\u{301}")))
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("成员键和标题开头的 U+FEFF 在摘要、筛选和定位中都作为正文保留")
func libraryLeadingScalar() async throws {
    let fixture = try LibraryFixture()
    let decorated = "\u{FEFF}同名"
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.addTracks(to: "love", tracks: libraryTracks([decorated, "同名"]))
    let page = try await store.loadPage(listId: "love")
    #expect(page.memberIDs.map { Data($0.utf8) } == [Data(decorated.utf8), Data("同名".utf8)])
    #expect(page.rows.first?.name.utf8.elementsEqual(decorated.utf8) == true)
    let matches = try await store.searchPlaylist(listId: "love", expectedVersion: page.version,
                                                  keyword: "\u{FEFF}", reusing: nil)
    #expect(matches.positions == [0])
    let filtered = try await store.loadSearchPage(matches, offset: 0, limit: 1)
    #expect(filtered.memberIDs == [decorated])
    #expect(try await store.locateTrack(listId: "love", trackId: decorated)?.rowIndex == 0)
    #expect(try await store.locateTrack(listId: "love", trackId: "同名")?.rowIndex == 1)
    let prepared = try PlaylistSearchIndex(prepared: Data("\(decorated)\0同名\0".utf8), count: 2)
    #expect(try prepared.matches("\u{FEFF}") == [0])
    #expect(try prepared.matches("同名") == [0, 1])
    try await store.close()
    withExtendedLifetime(fixture) {}
}

@Test("损坏元数据不阻断其他成员搜索，筛选位置仍映射到原始行", arguments: [
    "{", #"{"songId":2,"albumName":[]}"#, #"{"songId":{},"albumName":"样本"}"#
])
func librarySearchIsolation(bad: String) async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES
            ('一','love','首曲','共同歌手','kw',NULL,'{"songId":1}'),
            ('二','love','坏曲','共同歌手','kw',NULL,'\(bad)'),
            ('三','love','尾曲','共同歌手','kw',NULL,'{"songId":3,"albumName":"样本"}');
        INSERT INTO my_list_music_info_order VALUES ('love','一',1), ('love','二',2), ('love','三',3);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let version = try await store.playlistVersion(listId: "love")
    let all = try await store.searchPlaylist(listId: "love", expectedVersion: version,
                                             keyword: "共同歌手", reusing: nil)
    #expect(all.originalCount == 3 && all.positions == [0, 2])
    #expect(all.skippedCount == 1)
    #expect(all.row(forOriginalIndex: 1) == nil && all.row(forOriginalIndex: 2) == 1)
    #expect(try await store.loadSearchPage(all, offset: 1, limit: 1).memberIDs == ["三"])
    let filtered = try await store.searchPlaylist(listId: "love", expectedVersion: version,
                                                  keyword: "样本", reusing: all)
    #expect(filtered.positions == [2] && filtered.skippedCount == 1)
    #expect(try await store.loadSearchPage(filtered, offset: 0, limit: 1).rows.first?.coordinate?.order == 3)
    await #expect(throws: LibraryError.self) { try await store.loadPage(listId: "love", offset: 1, limit: 1) }
    #expect(try await store.playlistVersion(listId: "love") == version)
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

@Test("103 首含历史平台 xm/bd 歌曲的歌单完整分页、定位且仍拒绝未知来源")
func libraryLegacySourceRows() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "legacy_mix", name: "历史混排")
    var inputs = try libraryTracks((0..<100).map { "kw_\($0)" })
    inputs.append(try LibraryTrackInput(
        id: "xm_1", name: "旧虾米一", singer: "歌手甲", source: "xm", interval: "03:00",
        meta: LegacyJSON(Data(#"{"songId":9001,"albumId":"alb_xm","albumName":"虾米专辑"}"#.utf8))
    ))
    inputs.append(try LibraryTrackInput(
        id: "bd_2", name: "旧百度二", singer: "歌手乙", source: "bd", interval: nil,
        meta: LegacyJSON(Data(#"{}"#.utf8))
    ))
    inputs.append(try LibraryTrackInput(
        id: "xm_3", name: "旧虾米三", singer: "歌手丙", source: "xm", interval: "04:12",
        meta: LegacyJSON(Data(#"{"songId":"s3"}"#.utf8))
    ))
    try await store.addTracks(to: "legacy_mix", tracks: inputs)

    let page1 = try await store.loadPage(listId: "legacy_mix", offset: 0, limit: 100)
    #expect(page1.totalCount == 103 && page1.rows.count == 100)
    #expect(page1.rows.allSatisfy { $0.isPlayableSource })
    let cursor = try #require(page1.cursor)

    let page2 = try await store.loadPage(listId: "legacy_mix", offset: 100, limit: 100, cursor: cursor)
    #expect(page2.rows.count == 3)
    #expect(page2.rows.map(\.sourceName) == ["xm", "bd", "xm"])
    #expect(page2.rows.allSatisfy { !$0.isPlayableSource && $0.release == nil })
    #expect(page2.rows[0].legacy?.songId?.token == "9001")
    #expect(page2.rows[0].legacy?.albumId?.value == "alb_xm")
    #expect(page2.rows[0].albumName == "虾米专辑")
    #expect(page2.rows[1].legacy?.id.value == "bd_2")
    #expect(page2.rows[1].legacy?.songId == nil)
    #expect(page2.rows[2].legacy?.songId?.value == "s3")

    let pos = try #require(try await store.locateTrack(listId: "legacy_mix", trackId: "bd_2"))
    #expect(pos.rowIndex == 101)
    let anchor = try #require(pos.anchor)
    #expect(try await store.validateAnchor(anchor).status == .valid)

    // 未知平台依然严格拒收。
    let bad = try LibraryTrackInput(
        id: "unknown_1", name: "未知", singer: "无", source: "unknown",
        meta: LegacyJSON(Data(#"{"songId":"1"}"#.utf8))
    )
    await #expect(throws: LibraryError.invalidValue("source/meta")) {
        try await store.addTracks(to: "legacy_mix", tracks: [bad])
    }
    try await store.close()
    withExtendedLifetime(fixture) {}
}
