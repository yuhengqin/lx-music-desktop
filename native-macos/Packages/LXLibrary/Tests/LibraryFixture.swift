import CryptoKit
import Foundation
@testable import LXLibrary
import SQLite3
import Testing

let strategies: [SnapshotStrategy] = [.onlineBackup(pagesPerStep: 1), .vacuumInto]

final class LibraryFixture {
    let root: URL
    let inputDirectory: URL
    let source: URL
    let destination: URL
    let reader = LibrarySnapshotReader()

    init() throws {
        let manager = FileManager.default
        root = manager.temporaryDirectory.resolvingSymlinksInPath()
            .appending(path: "LXLibraryTests-\(UUID().uuidString) '样本' #", directoryHint: .isDirectory)
        inputDirectory = root.appending(path: "输入", directoryHint: .isDirectory)
        source = inputDirectory.appending(path: "lx.data.db")
        destination = root.appending(path: "离线 '曲库' #1.db")
        try manager.createDirectory(at: inputDirectory, withIntermediateDirectories: true)
    }

    deinit {
        do {
            try FileManager.default.removeItem(at: root)
        } catch {
            Issue.record("清理测试目录失败")
        }
    }

    func withWriter(_ body: (OpaquePointer) throws -> Void) throws {
        var db: OpaquePointer?
        let result = sqlite3_open_v2(source.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil)
        guard result == SQLITE_OK, let db else {
            sqlite3_close_v2(db)
            throw LibraryError.sqlite("打开测试库", result)
        }
        defer { sqlite3_close(db) }
        try body(db)
    }

    func seed(_ extra: String = "", version: Int64 = 7) throws {
        let definitions = SQLiteV7Schema.definitions.filter { version == 7 || $0.name == "db_info" }
        try withWriter { db in
            try execute(db, """
                BEGIN;
                \(definitions.map(\.sql).joined(separator: "\n"))
                INSERT INTO db_info (field_name, field_value) VALUES ('version', '\(version)');
                \(extra)
                COMMIT;
                """)
        }
    }

    func names(in directory: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
    }

    func digests(in directory: URL) throws -> [String: Data] {
        var result = [String: Data]()
        for name in try names(in: directory) {
            result[name] = try digest(directory.appending(path: name))
        }
        return result
    }

    /// 对照失败前后的源库及侧车、已有目标和目录内容，覆盖暂存文件清理。
    func failure(
        service: SQLiteSnapshotService = SQLiteSnapshotService(),
        strategy: SnapshotStrategy = .onlineBackup(),
        requireV7: Bool = false, shouldCancel: () -> Bool = { false }
    ) throws -> LibraryError {
        try Data("原有目标，不能被覆盖".utf8).write(to: destination)
        let before = try digests(in: inputDirectory)
        let oldTarget = try digest(destination)
        let previousNames = try names(in: root)
        do {
            try service.snapshot(
                from: source, to: destination, strategy: strategy, requireV7: requireV7, shouldCancel: shouldCancel
            )
            Issue.record("应当拒绝本次备份")
            throw LibraryError.integrityCheckFailed("测试")
        } catch let error as LibraryError {
            #expect(try digests(in: inputDirectory) == before)
            #expect(try digest(destination) == oldTarget)
            #expect(try names(in: root) == previousNames)
            return error
        }
    }
}

func execute(_ db: OpaquePointer, _ sql: String) throws {
    let result = sqlite3_exec(db, sql, nil, nil, nil)
    guard result == SQLITE_OK else { throw LibraryError.sqlite("执行测试语句", result) }
}

func digest(_ file: URL) throws -> Data {
    try Data(SHA256.hash(data: Data(contentsOf: file)))
}
