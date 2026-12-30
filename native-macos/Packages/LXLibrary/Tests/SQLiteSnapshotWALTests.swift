import Foundation
import LXLibrary
import SQLite3
import Testing

private func withCommittedWAL(_ body: (LibraryFixture, OpaquePointer) throws -> Void) throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    try fixture.withWriter { db in
        try execute(db, """
            PRAGMA journal_mode = WAL;
            PRAGMA wal_autocheckpoint = 0;
            PRAGMA wal_checkpoint(TRUNCATE);
            INSERT INTO music_url VALUES ('已提交','仅在日志中');
            """)
        let wal = URL(fileURLWithPath: fixture.source.path + "-wal")
        try #require(Data(contentsOf: wal).count > 32)
        try #require(fixture.names(in: fixture.inputDirectory) == ["lx.data.db", "lx.data.db-shm", "lx.data.db-wal"])
        let withoutWAL = fixture.root.appending(path: "仅主库.db")
        try FileManager.default.copyItem(at: fixture.source, to: withoutWAL)
        try #require(fixture.reader.read(from: withoutWAL).musicURLs.isEmpty)
        try body(fixture, db)
    }
}

private func verifySnapshot(_ fixture: LibraryFixture, _ strategy: SnapshotStrategy) throws {
    let hashes = try fixture.digests(in: fixture.inputDirectory)
    let version = try SQLiteSnapshotService().snapshot(from: fixture.source, to: fixture.destination, strategy: strategy)
    #expect(version == 7)
    #expect(try fixture.digests(in: fixture.inputDirectory) == hashes)
    let rows = try fixture.reader.read(from: fixture.destination).musicURLs
    #expect(rows.map(\.id) == ["已提交"])
    #expect(rows.map(\.url) == ["仅在日志中"])
    #expect(try fixture.names(in: fixture.root).allSatisfy {
        !$0.hasPrefix(".snapshot-") && !$0.hasSuffix("-wal") && !$0.hasSuffix("-shm") && !$0.hasSuffix("-journal")
    })
}

@Test("已提交但未回写的 WAL 进入独立快照，主库及两个侧车的摘要不变", arguments: strategies)
func committedWAL(strategy: SnapshotStrategy) throws {
    try withCommittedWAL { fixture, _ in
        let hashes = try fixture.digests(in: fixture.inputDirectory)
        #expect(throws: LibraryError.pendingJournal) { try fixture.reader.read(from: fixture.source) }
        try verifySnapshot(fixture, strategy)
        #expect(try fixture.digests(in: fixture.inputDirectory) == hashes)
    }
}

@Test("缺少共享内存文件时只在副本重建", arguments: strategies)
func walWithoutSharedMemory(strategy: SnapshotStrategy) throws {
    try withCommittedWAL { live, _ in
        let fixture = try LibraryFixture()
        for suffix in ["", "-wal"] {
            try FileManager.default.copyItem(atPath: live.source.path + suffix, toPath: fixture.source.path + suffix)
        }
        try verifySnapshot(fixture, strategy)
        #expect(try fixture.names(in: fixture.inputDirectory) == ["lx.data.db", "lx.data.db-wal"])
    }
}

@Test("只读目录和只读三件套仍可备份", arguments: strategies)
func readOnlyDirectory(strategy: SnapshotStrategy) throws {
    try withCommittedWAL { live, _ in
        let fixture = try LibraryFixture()
        let manager = FileManager.default
        for suffix in ["", "-wal", "-shm"] {
            let target = fixture.source.path + suffix
            try manager.copyItem(atPath: live.source.path + suffix, toPath: target)
            try manager.setAttributes([.posixPermissions: 0o400], ofItemAtPath: target)
        }
        try manager.setAttributes([.posixPermissions: 0o500], ofItemAtPath: fixture.inputDirectory.path)
        defer { try? manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fixture.inputDirectory.path) }
        #expect(!manager.isWritableFile(atPath: fixture.inputDirectory.path))
        try verifySnapshot(fixture, strategy)
    }
}

@Test("未提交事务写出的 WAL 帧不进入快照", arguments: strategies)
func uncommittedWAL(strategy: SnapshotStrategy) throws {
    try withCommittedWAL { fixture, db in
        let wal = URL(fileURLWithPath: fixture.source.path + "-wal")
        let before = try Data(contentsOf: wal).count
        try execute(db, """
            PRAGMA cache_size = 4;
            PRAGMA cache_spill = ON;
            BEGIN IMMEDIATE;
            INSERT INTO music_url VALUES ('未提交', hex(zeroblob(256 * 1024)));
            """)
        try #require(sqlite3_get_autocommit(db) == 0)
        try #require(Data(contentsOf: wal).count > before)
        try verifySnapshot(fixture, strategy)
        try execute(db, "ROLLBACK")
    }
}

@Test("无侧车的独立 WAL 文件头 (2,2) 数据库支持两种策略备份并交付 D02", arguments: strategies)
func standaloneWALHeaderWithoutSidecars(strategy: SnapshotStrategy) async throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    try fixture.withWriter { db in
        try execute(db, """
            PRAGMA journal_mode = WAL;
            INSERT INTO music_url VALUES ('wal-only','已检查点');
            PRAGMA wal_checkpoint(TRUNCATE);
            """)
    }
    let manager = FileManager.default
    for suffix in ["-wal", "-shm"] {
        let sidecar = fixture.source.path + suffix
        if manager.fileExists(atPath: sidecar) { try manager.removeItem(atPath: sidecar) }
    }
    try #require(fixture.names(in: fixture.inputDirectory) == ["lx.data.db"])
    let sourceHeader = try Data(contentsOf: fixture.source).subdata(in: 18..<20)
    #expect([UInt8](sourceHeader) == [2, 2])
    let sourceDigests = try fixture.digests(in: fixture.inputDirectory)

    let version = try SQLiteSnapshotService().snapshot(
        from: fixture.source, to: fixture.destination, strategy: strategy, requireV7: true
    )
    #expect(version == 7)
    #expect(try fixture.digests(in: fixture.inputDirectory) == sourceDigests)
    #expect(try fixture.names(in: fixture.inputDirectory) == ["lx.data.db"])

    let snapshotHeader = try Data(contentsOf: fixture.destination).subdata(in: 18..<20)
    #expect([UInt8](snapshotHeader) == [1, 1])
    let snapshot = try fixture.reader.read(from: fixture.destination)
    #expect(snapshot.musicURLs.contains { $0.id == "wal-only" && $0.url == "已检查点" })

    // 可继续交付 D02 打开、写入、冷重开，且产物可再次备份。
    let store = try LibraryDatabaseStore(at: fixture.destination)
    try await store.createPlaylist(id: "after_wal_bak", name: "续写")
    try await store.close()
    let reopened = try LibraryDatabaseStore(at: fixture.destination)
    #expect(try await reopened.listPlaylists().contains { $0.id == "after_wal_bak" })
    try await reopened.close()

    let rebackup = fixture.root.appending(path: "rebackup.db")
    #expect(try SQLiteSnapshotService().snapshot(
        from: fixture.destination, to: rebackup, strategy: strategy, requireV7: true
    ) == 7)
    #expect(try fixture.reader.read(from: rebackup).lists.contains { $0.id == "after_wal_bak" })
}
