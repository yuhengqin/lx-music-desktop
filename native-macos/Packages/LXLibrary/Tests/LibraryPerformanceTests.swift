import Foundation
import LXDomain
@testable import LXLibrary
import Testing

private func elapsedMilliseconds(_ start: ContinuousClock.Instant) -> String {
    let duration = start.duration(to: .now).components
    let milliseconds = Double(duration.seconds) * 1000 + Double(duration.attoseconds) / 1e15
    return String(format: "%.3f", milliseconds)
}

@Test("五万首真实数据库的重复添加零写入、首屏、游标、定位与关库重开")
func libraryLargePlaylist() async throws {
    let fixture = try LibraryFixture()
    let id = "五万首"
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: id, name: id)
    try await store.installWriteCounters()
    let tracks = try (0..<50_000).map { index in
        try LibraryTrackInput(
            id: "kw_\(index)", name: "长歌名 第 \(index) 首 现场演出版本", singer: "歌手甲、歌手乙",
            source: "kw", interval: "03:26",
            meta: LegacyJSON(Data(#"{"songId":\#(index),"albumName":"测试专辑","albumId":"7.0"}"#.utf8))
        )
    }
    var start = ContinuousClock.now
    let added = try await store.addTracks(to: id, tracks: tracks, location: .bottom)
    let insertTime = elapsedMilliseconds(start)
    #expect(added)
    try #require(await store.readWriteCounts() == [50_000, 50_000, 0])
    try await store.resetWriteCounts()
    let version = try await store.playlistVersion(listId: id)
    let order = try await store.orderRevision(listId: id)
    let library = await store.libraryRevision
    start = .now
    let duplicate = try await store.addTracks(to: id, tracks: tracks, location: .top, expectedVersion: version)
    let duplicateTime = elapsedMilliseconds(start)
    let counts = try await store.readWriteCounts()
    let afterVersion = try await store.playlistVersion(listId: id)
    let afterOrder = try await store.orderRevision(listId: id)
    let afterLibrary = await store.libraryRevision
    let unchanged = afterVersion == version && afterOrder == order && afterLibrary == library
    try #require(!duplicate)
    try #require(counts == [0, 0, 0])
    try #require(unchanged)

    start = .now
    let first = try await store.loadPage(listId: id, expectedVersion: version, offset: 0, limit: 100)
    let firstTime = elapsedMilliseconds(start)
    #expect(first.totalCount == 50_000)
    #expect(first.memberIDs == (0..<100).map { "kw_\($0)" })
    let cursor = try #require(first.cursor)
    start = .now
    let second = try await store.loadPage(listId: id, offset: cursor.offset, limit: 100, cursor: cursor)
    let nextTime = elapsedMilliseconds(start)
    #expect(second.memberIDs == (100..<200).map { "kw_\($0)" })
    #expect(second.cursor?.offset == 200)
    start = .now
    let found = try await store.locateTrack(listId: id, trackId: "kw_43210", expectedVersion: version)
    let lookupTime = elapsedMilliseconds(start)
    #expect(found?.rowIndex == 43_210)
    let coordinate = try #require(found?.coordinate)
    let expectedOrder: Int64 = 43_211 * 1024
    try #require(coordinate.order == expectedOrder)
    let last = try await store.loadPage(listId: id, offset: 49_997, limit: 100)
    #expect(last.memberIDs == ["kw_49997", "kw_49998", "kw_49999"])
    #expect(last.cursor == nil)
    try await store.close()

    start = .now
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let openTime = elapsedMilliseconds(start)
    start = .now
    let firstCold = try await cold.loadPage(listId: id, limit: 100)
    let coldTime = elapsedMilliseconds(start)
    try #require(firstCold.rows == first.rows)
    try #require(firstCold.totalCount == first.totalCount)
    try #require(firstCold.version != version)
    await #expect(throws: LibraryError.staleVersion) {
        try await cold.loadPage(listId: id, offset: cursor.offset, cursor: cursor)
    }
    let nextCold = try await cold.loadPage(listId: id, offset: 100, limit: 100, cursor: firstCold.cursor)
    try #require(nextCold.rows == second.rows)
    let locatedCold = try await cold.locateTrack(listId: id, trackId: "kw_43210")
    try #require(locatedCold?.coordinate == found?.coordinate)
    try #require(locatedCold?.rowIndex == found?.rowIndex)
    try await cold.close()
    print("""
        D02 五万首（毫秒） 初次写入=\(insertTime) 重复添加=\(duplicateTime) 首屏100=\(firstTime) \
        游标续页100=\(nextTime) 定位43210=\(lookupTime) 重开校验=\(openTime) 冷读首屏100=\(coldTime)
        D02 重复添加 歌曲写入=\(counts[0]) 排序写入=\(counts[1]) 来源写入=\(counts[2]) 版本保持=\(unchanged)
        """)
    withExtendedLifetime(fixture) {}
}
