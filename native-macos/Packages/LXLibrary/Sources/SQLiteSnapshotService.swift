import Darwin
import Foundation
import SQLite3

public enum SnapshotStrategy: Sendable {
    case onlineBackup(pagesPerStep: Int32 = 64)
    case vacuumInto
}

public struct SQLiteSnapshotService: Sendable {
    public typealias FreeSpaceProvider = @Sendable (URL) throws -> Int64

    private let pathGuard: LegacyPathGuard
    private let minimumFreeBytes: Int64
    private let freeSpaceProvider: FreeSpaceProvider

    public init(
        pathGuard: LegacyPathGuard = LegacyPathGuard(),
        minimumFreeBytes: Int64 = 0,
        freeSpaceProvider: FreeSpaceProvider? = nil
    ) {
        self.pathGuard = pathGuard
        self.minimumFreeBytes = minimumFreeBytes
        self.freeSpaceProvider = freeSpaceProvider ?? Self.availableBytes
    }

    /// 只在校验和落盘成功后替换目标，返回快照自身的版本。调用方应在后台任务中执行。
    @discardableResult
    public func snapshot(
        from source: URL, to destination: URL, strategy: SnapshotStrategy = .onlineBackup(),
        requireV7: Bool = false, shouldCancel: () -> Bool = { false }
    ) throws -> Int64 {
        guard minimumFreeBytes >= 0 else { throw LibraryError.invalidConfiguration }
        if case .onlineBackup(let pages) = strategy, pages <= 0 { throw LibraryError.invalidConfiguration }
        func checkCancellation() throws {
            if Task.isCancelled || shouldCancel() { throw LibraryError.cancelled }
        }
        try checkCancellation()
        let (input, output) = try pathGuard.validate(source: source, destination: destination)
        let directory = output.deletingLastPathComponent()
        let files = try sourceFiles(input)
        let estimate = try files.reduce(Int64(0)) { total, file in
            let (size, overflow) = total.addingReportingOverflow(file.size)
            guard !overflow else { throw LibraryError.insufficientSpace }
            return size
        }
        try checkSpace(directory, bytes: estimate)
        let directoryFD = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard directoryFD >= 0 else { throw LibraryError.file("打开目标目录", errno) }
        defer { close(directoryFD) }

        let name = ".snapshot-\(UUID().uuidString).tmp"
        let stage = directory.appending(path: name)
        // 系统 SQLite 的 VACUUM INTO 要求目标不存在，连预建的空文件也会拒绝。
        if case .onlineBackup = strategy {
            let fd = openat(directoryFD, name, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            guard fd >= 0 else { throw LibraryError.file("创建暂存文件", errno) }
            close(fd)
        }
        defer {
            for suffix in ["", "-journal", "-wal", "-shm"] { unlinkat(directoryFD, name + suffix, 0) }
        }

        let hasSidecars = files.contains { !$0.suffix.isEmpty }
        let originalVersion = try withIsolatedCopy(input, files: files) { copy in
            try checkCancellation()
            let db = try SQLiteDatabase(copy, mode: hasSidecars ? .isolatedSource : .offline)
            let version = try SQLiteV7Schema.version(in: db, requireV7: requireV7)
            switch strategy {
            case .onlineBackup(let pages):
                try onlineBackup(db, to: stage, pages: pages, checkCancellation: checkCancellation)
            case .vacuumInto:
                // 压缩可能重建索引，先检查原副本，避免掩盖原有损坏。
                try verify("integrity_check", in: db)
                try checkCancellation()
                try vacuum(copy, to: stage, hasSidecars: hasSidecars)
            }
            try db.close()
            return version
        }

        try checkCancellation()
        try checkSpace(directory, bytes: 0)
        let stageFD = openat(directoryFD, name, O_RDWR | O_NOFOLLOW | O_CLOEXEC)
        guard stageFD >= 0 else { throw LibraryError.file("打开暂存文件", errno) }
        defer { close(stageFD) }
        guard fchmod(stageFD, 0o600) == 0 else { throw LibraryError.file("保护暂存文件", errno) }
        let snapshot = try SQLiteDatabase(stage, mode: .offline)
        for pragma in ["quick_check", "integrity_check"] {
            try verify(pragma, in: snapshot)
            try checkCancellation()
        }
        let version = try SQLiteV7Schema.version(in: snapshot, requireV7: requireV7)
        guard version == originalVersion else { throw LibraryError.integrityCheckFailed("db_info") }
        if version == SQLiteV7Schema.currentVersion { try SQLiteV7Schema.verify(in: snapshot) }
        try snapshot.close()
        try checkCancellation()

        guard fsync(stageFD) == 0, fsync(directoryFD) == 0 else { throw LibraryError.file("同步快照", errno) }
        guard renameat(directoryFD, name, directoryFD, output.lastPathComponent) == 0 else {
            throw LibraryError.file("原子替换快照", errno)
        }
        guard fsync(directoryFD) == 0 else { throw LibraryError.file("同步目标目录", errno) }
        return version
    }

    private static func availableBytes(at directory: URL) throws -> Int64 {
        // 每次重建 URL 避免复用 Foundation 对同一实例缓存的旧容量读数。
        var fresh = URL(fileURLWithPath: directory.path, isDirectory: true)
        fresh.removeCachedResourceValue(forKey: .volumeAvailableCapacityKey)
        let values = try fresh.resourceValues(forKeys: [.volumeAvailableCapacityKey])
        if let bytes = values.volumeAvailableCapacity { return Int64(bytes) }
        throw LibraryError.capacityUnavailable
    }

    private func checkSpace(_ directory: URL, bytes: Int64) throws {
        let available = try freeSpaceProvider(directory)
        guard available > bytes, available - bytes >= minimumFreeBytes else { throw LibraryError.insufficientSpace }
    }

    private func verify(_ pragma: String, in db: SQLiteDatabase) throws {
        let result = try db.rows("PRAGMA \(pragma)") { try $0.text(0) }
        guard result == ["ok"] else { throw LibraryError.integrityCheckFailed(pragma) }
    }

    private func onlineBackup(
        _ source: SQLiteDatabase, to stage: URL, pages: Int32, checkCancellation: () throws -> Void
    ) throws {
        let target = try SQLiteDatabase(stage, mode: .destination)
        guard let backup = sqlite3_backup_init(target.handle, "main", source.handle, "main") else {
            throw LibraryError.sqlite("初始化联机备份", sqlite3_errcode(target.handle))
        }
        do {
            while true {
                try checkCancellation()
                let step = sqlite3_backup_step(backup, pages)
                if step == SQLITE_DONE { break }
                try target.check(step, "复制数据库页")
            }
        } catch {
            sqlite3_backup_finish(backup)
            throw error
        }
        try target.check(sqlite3_backup_finish(backup), "结束联机备份")
        let mode = try target.rows("PRAGMA journal_mode = DELETE") { try $0.text(0) }
        guard mode == ["delete"] else { throw LibraryError.invalidValue("journal_mode") }
        try target.close()
    }

    private func vacuum(_ copy: URL, to stage: URL, hasSidecars: Bool) throws {
        // query_only 会连 INTO 目标一起禁写。仅在私有副本上另开只读句柄执行这一条语句。
        // 无侧车时用 offlineVacuum（immutable=1），兼容保留 WAL 文件头的独立库。
        let vacuum = try SQLiteDatabase(copy, mode: hasSidecars ? .isolatedVacuum : .offlineVacuum)
        try stage.path.withCString { path in
            try vacuum.statement("VACUUM INTO ?") { statement in
                try vacuum.check(sqlite3_bind_text(statement, 1, path, -1, nil), "绑定快照路径")
                let result = sqlite3_step(statement)
                if result != SQLITE_DONE { try vacuum.check(result, "压缩备份") }
            }
        }
        try vacuum.close()
    }

    private struct SourceFile: Equatable {
        let suffix: String
        let device: dev_t
        let inode: ino_t
        let size: Int64
        let modified: Duration
        let changed: Duration
    }

    private func sourceFiles(_ input: URL) throws -> [SourceFile] {
        guard try fileStatus(input.path + "-journal") == nil else { throw LibraryError.pendingJournal }
        return try ["", "-wal", "-shm"].compactMap { suffix in
            guard let info = try fileStatus(input.path + suffix) else {
                if suffix.isEmpty { throw LibraryError.invalidSource }
                return nil
            }
            guard info.st_mode & S_IFMT != S_IFLNK, info.st_nlink == 1 else {
                throw LibraryError.protectedPath
            }
            guard info.st_mode & S_IFMT == S_IFREG else { throw LibraryError.invalidSource }
            return SourceFile(
                suffix: suffix, device: info.st_dev, inode: info.st_ino, size: info.st_size,
                modified: .seconds(info.st_mtimespec.tv_sec) + .nanoseconds(info.st_mtimespec.tv_nsec),
                changed: .seconds(info.st_ctimespec.tv_sec) + .nanoseconds(info.st_ctimespec.tv_nsec)
            )
        }
    }

    // 即使没有 WAL 文件，带 WAL 文件头的主库也可能触发侧车创建，因此一律隔离。
    private func withIsolatedCopy<T>(_ input: URL, files: [SourceFile], _ body: (URL) throws -> T) throws -> T {
        let manager = FileManager.default
        // Foundation 可能保留 /var 别名，SQLite 的 NOFOLLOW 需要 realpath 解析后的路径。
        let temporary = try pathGuard.checkedURL(manager.temporaryDirectory, writing: true)
        let directory = temporary.appending(path: "LXLibrary-\(UUID().uuidString)", directoryHint: .isDirectory)
        try manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let copy = directory.appending(path: input.lastPathComponent)
        do {
            for file in files {
                let sourceFD = open(input.path + file.suffix, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
                guard sourceFD >= 0 else { throw LibraryError.file("只读打开源文件", errno) }
                defer { close(sourceFD) }
                var opened = stat()
                guard fstat(sourceFD, &opened) == 0 else {
                    throw LibraryError.file("检查源文件", errno)
                }
                guard opened.st_mode & S_IFMT == S_IFREG, opened.st_nlink == 1 else {
                    throw LibraryError.protectedPath
                }
                guard opened.st_dev == file.device, opened.st_ino == file.inode else {
                    throw LibraryError.sourceChanged
                }
                let destFD = open(copy.path + file.suffix, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
                guard destFD >= 0 else { throw LibraryError.file("创建隔离副本", errno) }
                defer { close(destFD) }
                guard fcopyfile(sourceFD, destFD, nil, copyfile_flags_t(COPYFILE_DATA)) == 0 else {
                    throw LibraryError.file("复制源文件", errno)
                }
            }
            guard try sourceFiles(input) == files else { throw LibraryError.sourceChanged }
            let result = try body(copy)
            try manager.removeItem(at: directory)
            return result
        } catch {
            try? manager.removeItem(at: directory)
            throw error
        }
    }
}
