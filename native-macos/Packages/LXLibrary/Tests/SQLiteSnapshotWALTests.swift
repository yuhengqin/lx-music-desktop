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
