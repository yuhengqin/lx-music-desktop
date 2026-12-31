import Darwin
import Foundation
import LXDomain
import SQLite3

/// 同一个文件的读写共用一个实例。事务内没有挂起点，其他任务只能读到已提交的快照。
public actor LibraryDatabaseStore {
    typealias Change = LibraryRevisionTracker.Change

    let db: SQLiteDatabase
    private var closed = false
    private var dataVersion: Int64
    private(set) var revisions = LibraryRevisionTracker()
    var orderSummaries: [LibraryKey: PlaylistOrderSummary] = [:]
    var recentCursors: [PlaylistCursor] = []

    public var libraryRevision: String { revisions.library }
    public var directoryRevision: String { revisions.directory }

    public init(at url: URL, pathGuard: LegacyPathGuard = LegacyPathGuard()) throws {
        let file = try pathGuard.writableDatabaseURL(url)
        if try fileStatus(file.path) != nil {
            // 先只读校验，拒绝在旧库、空文件或损坏库上切换日志模式或补建对象。
            // 若无 WAL/SHM 侧车，用 offline（immutable=1）兼容独立保留 WAL 文件头的快照。
            let hasSidecars = try fileStatus(file.path + "-wal") != nil || fileStatus(file.path + "-shm") != nil
            let reader = try SQLiteDatabase(file, mode: hasSidecars ? .isolatedSource : .offline)
            if hasSidecars { try reader.execute("PRAGMA busy_timeout = 5000") }
            try Self.verify(reader)
            try reader.close()
            (db, dataVersion) = try Self.openConnection(file, existing: true)
        } else {
            (db, dataVersion) = try Self.withNewFile(at: file) {
                try Self.openConnection(file, existing: false)
            }
        }
    }

    /// 仅在独占创建成功后负责清理。若目标已被替换，不能删除新文件或它的日志。
    static func withNewFile<T>(at file: URL, _ initialize: () throws -> T) throws -> T {
        for suffix in ["-wal", "-shm", "-journal"] where try fileStatus(file.path + suffix) != nil {
            throw LibraryError.invalidDestination
        }
        let fd = open(file.path, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw LibraryError.file("创建曲库", errno) }
        var created = stat()
        guard fstat(fd, &created) == 0 else {
            let code = errno
            Darwin.close(fd)
            unlink(file.path)
            throw LibraryError.file("检查新建曲库", code)
        }
        Darwin.close(fd)
        do {
            return try initialize()
        } catch {
            if let current = try fileStatus(file.path),
               current.st_dev == created.st_dev, current.st_ino == created.st_ino {
                for suffix in ["-wal", "-shm", "-journal", ""] {
                    if unlink(file.path + suffix) != 0 && errno != ENOENT {
                        throw LibraryError.file("清理建库残留", errno)
                    }
                }
            }
            throw error
        }
    }

    private static func openConnection(_ file: URL, existing: Bool) throws -> (SQLiteDatabase, Int64) {
        let connection = try SQLiteDatabase(file, mode: .destination)
        try connection.execute("PRAGMA busy_timeout = 5000")
        if existing {
            _ = try SQLiteV7Schema.version(in: connection, requireV7: true)
            try SQLiteV7Schema.verify(in: connection)
        }
        let mode = try connection.rows("PRAGMA journal_mode = WAL") { try $0.text(0) }
        guard mode == ["wal"] else { throw LibraryError.invalidValue("journal_mode") }
        try connection.execute("PRAGMA synchronous = NORMAL")
        if !existing {
            try connection.transaction(writing: true) {
                for item in SQLiteV7Schema.definitions { try connection.execute(item.sql) }
                try connection.execute("INSERT INTO db_info(field_name, field_value) VALUES ('version', '7')")
                try Self.verify(connection)
            }
        }
        return try (connection, connection.scalar("PRAGMA data_version"))
    }

    private static func verify(_ db: SQLiteDatabase) throws {
        _ = try SQLiteV7Schema.version(in: db, requireV7: true)
        try SQLiteV7Schema.verify(in: db)
        let result = try db.rows("PRAGMA integrity_check(1)") { try $0.text(0) }
        guard result == ["ok"] else { throw LibraryError.integrityCheckFailed("integrity_check") }
    }

    public func close() throws {
        guard !closed else { return }
        try db.close()
        closed = true
        orderSummaries.removeAll()
        recentCursors.removeAll()
    }

    private func transaction<T>(writing: Bool, _ operation: () throws -> T) throws -> T {
        guard !closed else { throw LibraryError.databaseClosed }
        return try db.transaction(writing: writing) {
            let current = try db.scalar("PRAGMA data_version")
            if current != dataVersion {
                revisions.invalidateAll()
                orderSummaries.removeAll()
                recentCursors.removeAll()
                dataVersion = current
            }
            return try operation()
        }
    }

    func read<T>(_ operation: () throws -> T) throws -> T {
        try transaction(writing: false, operation)
    }

    /// 写入入口仅在确有变更时返回分类。COMMIT 成功前不发布版本和新行数。
    @discardableResult
    func write(_ operation: () throws -> Change?) throws -> Bool {
        try writeReturning {
            let change = try operation()
            return (change != nil, change)
        }
    }

    /// 在同一事务中取得返回值。提交后只发布内存版本，不再启动可能被取消的读事务。
    func writeReturning<T>(_ operation: () throws -> (T, Change?)) throws -> T {
        try writeChanges {
            let (value, change) = try operation()
            return (value, change.map { [$0] } ?? [])
        }
    }

    /// 跨歌单编辑的所有版本与页边界在同一次提交后发布，期间不会向其他任务让出 actor。
    func writeChanges<T>(_ operation: () throws -> (T, [Change])) throws -> T {
        let (value, pending) = try transaction(writing: true) {
            let (value, changes) = try operation()
            return try (value, changes.map { ($0, try summary(after: $0)) })
        }
        for (change, summary) in pending {
            revisions.publish(change)
            guard let id = change.listId else { continue }
            let key = LibraryKey(id)
            if let summary {
                orderSummaries[key] = summary
            } else if change.rewrite {
                orderSummaries.removeValue(forKey: key)
            }
            recentCursors.removeAll { $0.listId.value.utf8.elementsEqual(id.utf8) }
        }
        return value
    }

    private func summary(after change: Change) throws -> PlaylistOrderSummary? {
        guard let id = change.listId, let count = change.verifiedCount else { return nil }
        // 自动分配的 rowid 可能越过 JS 安全范围。分开查主键两端，避免每次编辑扫描整单。
        let unsafe = try db.scalar("""
            SELECT EXISTS (SELECT 1 FROM my_list_music_info_order NOT INDEXED
                           WHERE rowid > 9007199254740991 AND listId = ?1)
                OR EXISTS (SELECT 1 FROM my_list_music_info_order NOT INDEXED
                           WHERE rowid < -9007199254740991 AND listId = ?1)
            """, [.text(id)])
        return PlaylistOrderSummary(count: count, reliable: unsafe == 0)
    }
}

private extension SQLiteDatabase {
    func transaction<T>(writing: Bool, _ operation: () throws -> T) throws -> T {
        if Task.isCancelled { throw LibraryError.cancelled }
        try execute(writing ? "BEGIN IMMEDIATE" : "BEGIN")
        do {
            if Task.isCancelled { throw LibraryError.cancelled }
            let result = try operation()
            if Task.isCancelled { throw LibraryError.cancelled }
            try execute("COMMIT")
            return result
        } catch {
            // 约束冲突或磁盘故障可能已由 SQLite 自动回滚。
            if sqlite3_get_autocommit(handle) == 0 { try execute("ROLLBACK") }
            throw error
        }
    }
}
