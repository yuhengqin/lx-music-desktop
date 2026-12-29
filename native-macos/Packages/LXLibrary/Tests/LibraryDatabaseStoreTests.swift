import Foundation
import LXDomain
@testable import LXLibrary
import SQLite3
import Testing

func libraryTrack(_ id: String, name: String? = nil, meta: String? = nil) throws -> LibraryTrackInput {
    let json = try meta ?? String(decoding: JSONEncoder().encode(["songId": id]), as: UTF8.self)
    return try LibraryTrackInput(
        id: id, name: name ?? id, singer: "歌手", source: "kw", meta: LegacyJSON(Data(json.utf8))
    )
}

func libraryTracks(_ ids: [String]) throws -> [LibraryTrackInput] {
    try ids.map { try libraryTrack($0) }
}

extension PlaylistPage {
    var memberIDs: [String] { rows.compactMap { $0.release.track.id?.value } }
}

extension LibraryFixture {
    // 关闭 WAL 连接后系统可以保留空日志。D01 离线读取只接收独立快照。
    func readStoreSnapshot() throws -> LibrarySnapshot {
        try SQLiteSnapshotService().snapshot(from: source, to: destination, requireV7: true)
        return try reader.read(from: destination)
    }
}

extension LibraryDatabaseStore {
    // 只在测试目标内增加连接内观测点。临时触发器不会留在被测文件里。
    func executeTestSQL(_ sql: String) throws { try db.execute(sql) }

    func testInteger(_ sql: String) throws -> Int64 { try db.scalar(sql) }

    func hasVerifiedOrder(_ id: String) -> Bool { orderSummaries[LibraryKey(id)]?.reliable == true }

    func installWriteCounters() throws {
        try db.execute("""
            CREATE TEMP TABLE write_counts(info INTEGER, ordering INTEGER, sync INTEGER);
            INSERT INTO write_counts VALUES (0, 0, 0);
            """)
        for (table, column) in [
            ("my_list_music_info", "info"), ("my_list_music_info_order", "ordering"), ("my_list_source_sync", "sync"),
        ] {
            for operation in ["INSERT", "UPDATE", "DELETE"] {
                try db.execute("""
                    CREATE TEMP TRIGGER count_\(column)_\(operation) AFTER \(operation) ON main.\(table)
                    BEGIN UPDATE write_counts SET \(column) = \(column) + 1; END;
                    """)
            }
        }
    }

    func readWriteCounts() throws -> [Int64] {
        try db.rows("SELECT info, ordering, sync FROM temp.write_counts") {
            try [$0.integer(0), $0.integer(1), $0.integer(2)]
        }.flatMap { $0 }
    }

    func resetWriteCounts() throws {
        try db.execute("UPDATE temp.write_counts SET info = 0, ordering = 0, sync = 0")
    }

    func checkSetup() throws {
        let objects = try db.rows("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") {
            try ($0.text(0), $0.text(1))
        }
        let ddl = Dictionary(uniqueKeysWithValues: objects)
        for (name, sql) in SQLiteV7Schema.definitions {
            #expect(ddl[name] == String(sql.dropLast()))
        }
        #expect(try db.scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'") == 12)
        #expect(try db.scalar("SELECT count(*) FROM sqlite_master WHERE type='index' AND sql IS NOT NULL") == 7)
        #expect(try SQLiteV7Schema.version(in: db) == 7)
        #expect(try db.rows("PRAGMA journal_mode") { try $0.text(0) } == ["wal"])
        #expect(try db.scalar("PRAGMA busy_timeout") == 5000)
        #expect(try db.scalar("PRAGMA synchronous") == 1)
    }
}

@Test("新库按 19 项原文建表建索引，关库后由 D01 生成并读取离线快照")
func libraryStoreSetup() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.checkSetup()
    #expect(try await store.listPlaylists().isEmpty)
    #expect(try await store.totalCount(listId: "love") == 0)
    let version = try await store.playlistVersion(listId: "love")
    try await store.close()
    try await store.close()
    await #expect(throws: LibraryError.databaseClosed) { try await store.totalCount(listId: "love") }
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.report.verifiedSchemaObjects.count == 19)
    #expect(snapshot.report.rowCounts.values.reduce(0, +) == 1)
    let reopened = try LibraryDatabaseStore(at: fixture.source)
    try await reopened.checkSetup()
    #expect(try await reopened.playlistVersion(listId: "love") != version)
    try await reopened.close()
}

@Test("拒绝旧版本、未来版本、错误定义、空文件与损坏文件，拒绝前后原件一致")
func libraryStoreInvalidFile() throws {
    for version in [6, 8, 7, 0, -1] {
        let fixture = try LibraryFixture()
        if version > 0 {
            try fixture.seed(version == 7 ? "DROP INDEX idx_playlist_order_range;" : "", version: Int64(version))
        } else {
            try Data(repeating: 0xab, count: version == 0 ? 0 : 4096).write(to: fixture.source)
        }
        let before = try fixture.digests(in: fixture.inputDirectory)
        do {
            _ = try LibraryDatabaseStore(at: fixture.source)
            Issue.record("既有异常库不应打开")
        } catch let error as LibraryError {
            switch version {
            case 6: #expect(error == .requiresV7(6))
            case 8: #expect(error == .unsupportedFutureVersion(8))
            case 7: #expect(error == .schemaMismatch("idx_playlist_order_range"))
            case 0:
                guard case .invalidSchemaVersion = error else { throw error }
            default:
                guard case .sqlite = error else { throw error }
            }
        }
        #expect(try fixture.digests(in: fixture.inputDirectory) == before)
    }
}

@Test("新建库中途失败仅清理本次创建的文件和日志，原路径可以重试")
func libraryStoreCreationFailure() async throws {
    let fixture = try LibraryFixture()
    let file = try LegacyPathGuard().writableDatabaseURL(fixture.source)
    #expect(throws: LibraryError.sqlite("执行数据库语句", SQLITE_ERROR)) {
        try LibraryDatabaseStore.withNewFile(at: file) {
            let writer = try SQLiteDatabase(file, mode: .destination)
            try writer.execute("PRAGMA journal_mode = WAL")
            try writer.execute("CREATE TABLE partial(id INTEGER)")
            try writer.execute("CREATE TABLE partial(id INTEGER)")
        }
    }
    #expect(try fixture.names(in: fixture.inputDirectory).isEmpty)
    let store = try LibraryDatabaseStore(at: file)
    try await store.checkSetup()
    try await store.close()
    #expect(try fixture.readStoreSnapshot().report.version == 7)
}

@Test("目录重排只给主动移动项记时间，保留被动移位和位置空档对应的原时间")
func libraryDirectoryMoveTimes() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list (id, name, position, locationUpdateTime) VALUES
            ('甲','一',10,11), ('乙','二',20,22), ('丙','三',30,33), ('丁','四',40,NULL);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.reorderPlaylists(orderedIds: ["丙", "甲", "乙", "丁"])
    let first = try await store.listPlaylists()
    let movedTime = try #require(first[0].locationUpdateTime)
    #expect(movedTime > 33)
    #expect(first.map(\.locationUpdateTime) == [movedTime, 11, 22, nil])
    let next = ["丙", "乙", "甲", "丁"]
    await #expect(throws: LibraryError.invalidValue("移动歌单标识")) {
        try await store.reorderPlaylists(orderedIds: next, movedIds: ["丁"])
    }
    try await store.reorderPlaylists(orderedIds: next, movedIds: ["乙"])
    let second = try await store.listPlaylists()
    #expect(second.map(\.id) == next)
    let secondTime = try #require(second[1].locationUpdateTime)
    #expect(secondTime > 22)
    #expect(second.map(\.locationUpdateTime) == [movedTime, secondTime, 11, nil])
    try await store.close()
    #expect(try fixture.readStoreSnapshot().lists.map(\.locationUpdateTime) == second.map(\.locationUpdateTime))
}

@Test("临时受保护前缀、两层数据、软链接和主库及侧车的硬链接均拒绝读写")
func libraryStorePathProtection() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let manager = FileManager.default
    let root = fixture.inputDirectory
    let guardPolicy = LegacyPathGuard(additionalProtectedPrefixes: [root], allowProtectedSourceRead: true)
    let bounds = ["LxDatas", "Partitions"].map { root.appending(path: $0, directoryHint: .isDirectory) }
    for directory in bounds { try manager.createDirectory(at: directory, withIntermediateDirectories: false) }
    let alias = fixture.root.appending(path: "别名", directoryHint: .isDirectory)
    try manager.createSymbolicLink(at: alias, withDestinationURL: root)
    let hard = fixture.root.appending(path: "硬链接")
    try manager.linkItem(at: fixture.source, to: hard)
    let before = try digest(fixture.source)
    for file in [fixture.source, alias.appending(path: "新建"), hard] + bounds.map({ $0.appending(path: "新建") }) {
        #expect(throws: LibraryError.protectedPath) { try LibraryDatabaseStore(at: file, pathGuard: guardPolicy) }
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        let log = URL(fileURLWithPath: fixture.destination.path + suffix)
        try manager.linkItem(at: fixture.source, to: log)
        #expect(throws: LibraryError.protectedPath) {
            try LibraryDatabaseStore(at: fixture.destination, pathGuard: guardPolicy)
        }
        try manager.removeItem(at: log)
    }
    #expect(!manager.fileExists(atPath: fixture.destination.path))
    #expect(try digest(fixture.source) == before)
    for directory in bounds { #expect(try fixture.names(in: directory).isEmpty) }
}

@Test("目录插入、重排和改名只推进目录与曲库版本，删除重建更换身份")
func libraryDirectoryChanges() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "甲", name: "一")
    try await store.createPlaylist(id: "乙", name: "二", position: 0)
    try await store.createPlaylist(id: "丙", name: "三", position: 1)
    #expect(try await store.listPlaylists().map(\.id) == ["乙", "丙", "甲"])
    await #expect(throws: LibraryError.playlistAlreadyExists) { try await store.createPlaylist(id: "甲", name: "重名") }
    await #expect(throws: LibraryError.invalidValue("歌单顺序")) {
        try await store.reorderPlaylists(orderedIds: ["甲", "甲", "乙"])
    }
    let version = try await store.playlistVersion(listId: "甲")
    let directory = await store.directoryRevision
    try await store.renamePlaylist(id: "甲", name: "改名")
    #expect(await store.directoryRevision != directory)
    try await store.reorderPlaylists(orderedIds: ["甲", "乙", "丙"])
    #expect(try await store.listPlaylists().map(\.name) == ["改名", "二", "三"])
    #expect(try await store.playlistVersion(listId: "甲") == version)
    let library = await store.libraryRevision
    try await store.reorderPlaylists(orderedIds: ["甲", "乙", "丙"])
    try await store.renamePlaylist(id: "甲", name: "改名")
    try await store.addTracks(to: "temp", tracks: libraryTracks(["临时"]))
    #expect(await store.libraryRevision == library)
    try await store.addTracks(to: "甲", tracks: libraryTracks(["曲"]))
    let old = try await store.locateTrack(listId: "甲", trackId: "曲")
    let anchor = try #require(old?.anchor)
    try await store.removePlaylist(id: "甲")
    await #expect(throws: LibraryError.playlistNotFound) { try await store.addTracks(to: "甲", tracks: []) }
    #expect(try await store.validateAnchor(anchor).status == .staleVersion)
    try await store.createPlaylist(id: "甲", name: "重建")
    #expect(try await store.totalCount(listId: "甲") == 0)
    #expect(try await store.playlistVersion(listId: "甲") != version)
    #expect(try await store.validateAnchor(anchor).status == .staleVersion)
    try await store.close()
    #expect(try fixture.readStoreSnapshot().orders.map(\.listId) == ["temp"])
}
