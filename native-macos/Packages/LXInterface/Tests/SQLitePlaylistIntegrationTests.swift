import Foundation
import LXDomain
@testable import LXInterface
import LXLibrary
import Testing

private func makeLongTextTracks(count: Int) throws -> [LibraryTrackInput] {
    let sources = ["kw", "wy", "kg", "tx", "mg"]
    var tracks = [LibraryTrackInput]()
    tracks.reserveCapacity(count)
    for index in 0..<count {
        let source = sources[index % sources.count]
        let id = "\(source)_c02_\(index)"
        let name = "星辰大海长曲目测试样本 \(index) (Extended Acoustic Remaster Edition)"
        let singer = "合成测试歌手 \(index % 37) / 合唱乐团"
        let meta = try LegacyJSON(Data("""
            {"songId":\(index),"albumId":\(index / 12),"albumName":"隔离长歌单专辑 \(index / 12) (Deluxe)"}
            """.utf8))
        tracks.append(LibraryTrackInput(
            id: id, name: name, singer: singer, source: source, interval: "03:45", meta: meta
        ))
    }
    return tracks
}

private func elapsedMs(_ start: UInt64) -> Double {
    Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
}

@Suite("SQLitePlaylistAdapter 真实曲库分页复测")
struct SQLitePlaylistIntegrationTests {
    @Test("C02 真实 SQLite 50k 长文本分页、游标、定位与冷重开一致性")
    func realSQLiteFiftyThousandPaging() async throws {
        let root = FileManager.default.temporaryDirectory
            .appending(path: "lx-c02-sqlite-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let dbURL = root.appending(path: "library-c02.db")
        let listId = "c02_50k"
        let tracks = try makeLongTextTracks(count: 50_000)

        let writeStart = DispatchTime.now().uptimeNanoseconds
        let store = try LibraryDatabaseStore(at: dbURL)
        try await store.createPlaylist(id: listId, name: "C02 五万首")
        try await store.addTracks(to: listId, tracks: tracks, location: .bottom)
        let writeMs = elapsedMs(writeStart)

        let adapter = SQLitePlaylistAdapter(store: store, listId: listId)
        let version = try await adapter.playlistVersion()
        #expect(try await adapter.totalCount() == 50_000)

        let firstStart = DispatchTime.now().uptimeNanoseconds
        let firstPage = try await adapter.loadPage(expectedVersion: version, offset: 0, limit: 100)
        let firstMs = elapsedMs(firstStart)
        #expect(firstPage.rows.count == 100)
        #expect(firstPage.totalCount == 50_000)
        #expect(firstPage.rows.first?.release.track.id?.value == "kw_c02_0")

        let cursor = try #require(firstPage.cursor)
        let nextStart = DispatchTime.now().uptimeNanoseconds
        let nextPage = try await adapter.loadPage(expectedVersion: version, offset: 100, limit: 100, cursor: cursor)
        let nextMs = elapsedMs(nextStart)
        #expect(nextPage.rows.count == 100)
        #expect(nextPage.rows.first?.release.track.id?.value == "kw_c02_100")

        let jumpStart = DispatchTime.now().uptimeNanoseconds
        let midPage = try await adapter.loadPage(expectedVersion: version, offset: 25_000, limit: 100)
        let jumpMs = elapsedMs(jumpStart)
        #expect(midPage.rows.count == 100)
        #expect(midPage.rows.first?.release.track.id?.value == "kw_c02_25000")

        let locateStart = DispatchTime.now().uptimeNanoseconds
        let pos = try #require(try await adapter.locateTrack(trackId: "kw_c02_43210", expectedVersion: version))
        let locateMs = elapsedMs(locateStart)
        #expect(pos.rowIndex == 43_210)
        let anchor = try #require(pos.anchor)
        let check = try await adapter.validateAnchor(anchor)
        #expect(check.status == .valid)
        #expect(check.position?.rowIndex == 43_210)

        // 错误映射与旧游标保护
        do {
            _ = try await adapter.loadPage(expectedVersion: "stale-version", offset: 0, limit: 100)
            Issue.record("expected staleVersion")
        } catch let error as PageError {
            #expect(error == .staleVersion)
        }
        do {
            _ = try await adapter.loadPage(expectedVersion: version, offset: 101, limit: 100, cursor: cursor)
            Issue.record("expected invalidCursor")
        } catch let error as PageError {
            #expect(error == .invalidCursor)
        }

        // 关闭并冷重开核对一致性与首屏时延
        try await store.close()
        let reopenStart = DispatchTime.now().uptimeNanoseconds
        let reopened = try LibraryDatabaseStore(at: dbURL)
        let coldAdapter = SQLitePlaylistAdapter(store: reopened, listId: listId)
        let coldPage = try await coldAdapter.loadPage(offset: 0, limit: 100)
        let coldMs = elapsedMs(reopenStart)
        #expect(coldPage.totalCount == 50_000)
        #expect(coldPage.rows.count == 100)
        #expect(coldPage.rows.first?.release.track.id?.value == "kw_c02_0")
        #expect(coldPage.rows.last?.release.track.id?.value == "mg_c02_99")
        let coldLast = try await coldAdapter.locateTrack(trackId: "mg_c02_49999")
        #expect(coldLast?.rowIndex == 49_999)
        let oldAnchorStatus = try await coldAdapter.validateAnchor(anchor)
        #expect(oldAnchorStatus.status == .staleVersion)
        try await reopened.close()

        print(String(
            format: "C02_SQLITE_50K write=%.3fms first100=%.3fms cursor100=%.3fms jump25k=%.3fms locate43210=%.3fms coldReopenFirst100=%.3fms",
            writeMs, firstMs, nextMs, jumpMs, locateMs, coldMs
        ))
    }
}
