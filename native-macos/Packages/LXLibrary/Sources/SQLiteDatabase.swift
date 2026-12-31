import Foundation
import LXDomain
import SQLite3

public enum LibraryError: LocalizedError, Equatable, Sendable {
    case protectedPath
    case sourceIsDestination
    case invalidPath
    case invalidSource
    case invalidDestination
    case sourceChanged
    case pendingJournal
    case invalidConfiguration
    case insufficientSpace
    case capacityUnavailable
    case cancelled
    case file(String, Int32)
    case sqlite(String, Int32)
    case integrityCheckFailed(String)
    case invalidSchemaVersion(String)
    case unsupportedFutureVersion(Int64)
    case requiresV7(Int64)
    case schemaMismatch(String)
    case invalidValue(String)
    case invalidLyric(rowid: Int64, encoding: String)
    case databaseClosed
    case staleVersion
    case invalidCursor
    case playlistNotFound
    case playlistAlreadyExists
    case sourceListConflict
    case unexpectedRowCount(expected: Int, actual: Int)

    public var errorDescription: String? {
        switch self {
        case .protectedPath: "禁止访问受保护的旧版目录。"
        case .sourceIsDestination: "不能用快照覆盖源库或它的日志。"
        case .invalidPath: "路径无效或符号链接无法解析。"
        case .invalidSource: "源库必须是存在的普通文件。"
        case .invalidDestination: "目标必须是独立文件路径，不能是目录或带有侧车文件的数据库。"
        case .sourceChanged: "复制时源库或日志发生变化，请在旧版停止写入后重试。"
        case .pendingJournal: "数据库仍有日志，请先生成独立快照。"
        case .invalidConfiguration: "每步页数必须为正数，预留空间不能为负数。"
        case .insufficientSpace: "快照可用空间不足。"
        case .capacityUnavailable: "无法获取快照所在卷的可用空间。"
        case .cancelled: "快照已取消。"
        case .file(let operation, let code): "\(operation)失败，系统错误码 \(code)。"
        case .sqlite(let operation, let code): "\(operation)失败，SQLite 错误码 \(code)。"
        case .integrityCheckFailed(let name): "快照完整性检查 \(name) 失败。"
        case .invalidSchemaVersion(let detail): "数据库版本无效，\(detail)。"
        case .unsupportedFutureVersion(let version): "数据库版本 v\(version) 高于当前支持的 v7。"
        case .requiresV7(let version): "需要 v7 数据库，实际为 v\(version)。"
        case .schemaMismatch(let name): "核心对象 \(name) 缺失或定义不匹配。"
        case .invalidValue(let column): "字段 \(column) 缺失、类型错误或内容无效。"
        case .invalidLyric(let rowid, let encoding): "歌词第 \(rowid) 行的 \(encoding) 编码无效。"
        case .databaseClosed: "曲库已关闭。"
        case .staleVersion: "歌单版本已变化，请重新读取。"
        case .invalidCursor: "分页位置或游标与当前歌单不符。"
        case .playlistNotFound: "歌单不存在。"
        case .playlistAlreadyExists: "歌单标识已存在。"
        case .sourceListConflict: "来源、歌单名称或歌曲列表已变化，请重新核对。"
        case .unexpectedRowCount(let expected, let actual): "曲库写入应影响 \(expected) 行，实际影响 \(actual) 行。"
        }
    }
}

// 连接及语句仅在调用线程的同步作用域内使用，不跨任务传递。
final class SQLiteDatabase {
    enum Mode {
        case offline, offlineVacuum, isolatedSource, isolatedVacuum, destination
    }

    let handle: OpaquePointer
    private var closed = false

    init(_ file: URL, mode: Mode) throws {
        var path = file.path
        var flags = mode == .destination ? SQLITE_OPEN_READWRITE : SQLITE_OPEN_READONLY
        let isOffline = mode == .offline || mode == .offlineVacuum
        if isOffline {
            // 离线文件没有可回放的日志。禁止 SQLite 为保留 WAL 文件头的快照或副本创建侧车。
            for suffix in ["-wal", "-journal"] where try fileStatus(path + suffix) != nil {
                throw LibraryError.pendingJournal
            }
            path = file.absoluteString + "?immutable=1"
            flags |= SQLITE_OPEN_URI
        }
        let suffixes = isOffline ? [""] : ["", "-wal", "-shm", "-journal"]
        var preOpen: [(String, Darwin.stat)] = []
        for suffix in suffixes {
            guard let status = try fileStatus(file.path + suffix) else { continue }
            guard status.st_mode & S_IFMT != S_IFLNK, status.st_nlink == 1 else {
                throw LibraryError.protectedPath
            }
            guard status.st_mode & S_IFMT == S_IFREG else {
                throw mode == .destination ? LibraryError.invalidDestination : LibraryError.invalidSource
            }
            preOpen.append((suffix, status))
        }
        var db: OpaquePointer?
        let result = sqlite3_open_v2(path, &db, flags | SQLITE_OPEN_NOFOLLOW, nil)
        guard result == SQLITE_OK, let db else {
            sqlite3_close_v2(db)
            throw LibraryError.sqlite("打开数据库", result)
        }
        for (suffix, expected) in preOpen {
            guard let current = try fileStatus(file.path + suffix) else {
                sqlite3_close_v2(db)
                throw LibraryError.sourceChanged
            }
            guard current.st_mode & S_IFMT == S_IFREG, current.st_nlink == 1 else {
                sqlite3_close_v2(db)
                throw LibraryError.protectedPath
            }
            guard current.st_dev == expected.st_dev, current.st_ino == expected.st_ino else {
                sqlite3_close_v2(db)
                throw LibraryError.sourceChanged
            }
        }
        handle = db
        if mode == .offline || mode == .isolatedSource {
            try execute("PRAGMA query_only = ON")
        }
    }

    deinit {
        if !closed { sqlite3_close_v2(handle) }
    }

    func close() throws {
        try check(sqlite3_close(handle), "关闭数据库")
        closed = true
    }

    func check(_ result: Int32, _ operation: String) throws {
        if result == SQLITE_FULL { throw LibraryError.insufficientSpace }
        if result != SQLITE_OK { throw LibraryError.sqlite(operation, result) }
    }

    func execute(_ sql: String) throws {
        try check(sqlite3_exec(handle, sql, nil, nil, nil), "执行数据库语句")
    }

    func statement<T>(_ sql: String, _ body: (OpaquePointer) throws -> T) throws -> T {
        var statement: OpaquePointer?
        try check(sqlite3_prepare_v2(handle, sql, -1, &statement, nil), "准备数据库语句")
        guard let statement else { throw LibraryError.sqlite("准备数据库语句", SQLITE_ERROR) }
        defer { sqlite3_finalize(statement) }
        return try body(statement)
    }

    func rows<T>(_ sql: String, _ parameters: [SQLiteValue] = [], _ transform: (SQLiteRow) throws -> T) throws -> [T] {
        try statement(sql) { statement in
            try bind(parameters, to: statement)
            var values: [T] = []
            while true {
                let result = sqlite3_step(statement)
                switch result {
                case SQLITE_ROW: values.append(try transform(SQLiteRow(statement: statement)))
                case SQLITE_DONE: return values
                default: throw LibraryError.sqlite("读取数据行", result)
                }
            }
        }
    }

    // 批量编辑时复用预编译语句，每轮完整绑定，文本按实际字节数复制。
    func bind(_ values: [SQLiteValue], to statement: OpaquePointer) throws {
        guard sqlite3_bind_parameter_count(statement) == values.count else {
            throw LibraryError.invalidValue("数据库参数数量")
        }
        try check(sqlite3_reset(statement), "重置数据库语句")
        for (offset, value) in values.enumerated() {
            let index = Int32(offset + 1)
            let code: Int32
            switch value {
            case .integer(let number):
                code = sqlite3_bind_int64(statement, index, number)
            case .text(nil):
                code = sqlite3_bind_null(statement, index)
            case .text(let string?):
                guard let size = Int32(exactly: string.utf8.count) else { throw LibraryError.invalidValue("文本长度") }
                code = string.withCString {
                    sqlite3_bind_text(statement, index, $0, size, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
                }
            }
            try check(code, "绑定数据库参数")
        }
    }

    func next(_ statement: OpaquePointer, _ values: [SQLiteValue]) throws -> SQLiteRow? {
        try bind(values, to: statement)
        let result = sqlite3_step(statement)
        if result == SQLITE_ROW { return SQLiteRow(statement: statement) }
        guard result == SQLITE_DONE else { throw LibraryError.sqlite("查询数据库", result) }
        return nil
    }

    @discardableResult
    func run(_ statement: OpaquePointer, _ values: [SQLiteValue], expecting expected: Int? = nil) throws -> Int {
        try bind(values, to: statement)
        let result = sqlite3_step(statement)
        if result != SQLITE_DONE { try check(result, "写入曲库") }
        // BEFORE 触发器的 RAISE(IGNORE) 也返回 SQLITE_DONE，必须另核对实际影响行数。
        let changed = Int(sqlite3_changes(handle))
        if let expected, changed != expected {
            throw LibraryError.unexpectedRowCount(expected: expected, actual: changed)
        }
        return changed
    }

    @discardableResult
    func run(_ sql: String, _ values: [SQLiteValue], expecting expected: Int? = nil) throws -> Int {
        try statement(sql) { try run($0, values, expecting: expected) }
    }

    func scalar(_ sql: String, _ values: [SQLiteValue] = []) throws -> Int64 {
        try statement(sql) {
            guard let row = try next($0, values) else { throw LibraryError.invalidValue("数据库标量") }
            return try row.integer(0)
        }
    }
}

enum SQLiteValue {
    case text(String?)
    case integer(Int64)
}

struct SQLiteRow {
    let statement: OpaquePointer

    private func invalid(_ column: Int32) -> LibraryError {
        .invalidValue(String(cString: sqlite3_column_name(statement, column)))
    }

    // 借用的字节仅在当前行有效。转出时立即构造独立的字符串或 Data。
    private func textBytes(_ column: Int32) throws -> UnsafeBufferPointer<UInt8> {
        guard sqlite3_column_type(statement, column) == SQLITE_TEXT,
              let bytes = sqlite3_column_text(statement, column) else { throw invalid(column) }
        return UnsafeBufferPointer(start: bytes, count: Int(sqlite3_column_bytes(statement, column)))
    }

    func text(_ column: Int32) throws -> String {
        guard let value = String(legacyUTF8: try textBytes(column)) else { throw invalid(column) }
        return value
    }

    func optionalText(_ column: Int32) throws -> String? {
        sqlite3_column_type(statement, column) == SQLITE_NULL ? nil : try text(column)
    }

    func integer(_ column: Int32) throws -> Int64 {
        guard sqlite3_column_type(statement, column) == SQLITE_INTEGER else { throw invalid(column) }
        return sqlite3_column_int64(statement, column)
    }

    func optionalInteger(_ column: Int32) throws -> Int64? {
        sqlite3_column_type(statement, column) == SQLITE_NULL ? nil : try integer(column)
    }

    func json(_ column: Int32, _ field: String) throws -> LegacyJSON {
        do {
            return try LegacyJSON(Data(buffer: textBytes(column)))
        } catch {
            throw LibraryError.invalidValue(field)
        }
    }
}
