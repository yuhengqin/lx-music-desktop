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
        }
    }
}

// 连接及语句仅在调用线程的同步作用域内使用，不跨任务传递。
final class SQLiteDatabase {
    enum Mode {
        case offline, isolatedSource, isolatedVacuum, destination
    }

    let handle: OpaquePointer
    private var closed = false

    init(_ file: URL, mode: Mode) throws {
        var path = file.path
        var flags = mode == .destination ? SQLITE_OPEN_READWRITE : SQLITE_OPEN_READONLY
        if mode == .offline {
            // 离线文件没有可回放的日志。禁止 SQLite 为保留 WAL 文件头的快照创建侧车。
            for suffix in ["-wal", "-journal"] where try fileStatus(path + suffix) != nil {
                throw LibraryError.pendingJournal
            }
            path = file.absoluteString + "?immutable=1"
            flags |= SQLITE_OPEN_URI
        }
        var db: OpaquePointer?
        let result = sqlite3_open_v2(path, &db, flags | SQLITE_OPEN_NOFOLLOW, nil)
        guard result == SQLITE_OK, let db else {
            sqlite3_close_v2(db)
            throw LibraryError.sqlite("打开数据库", result)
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

    func rows<T>(_ sql: String, _ transform: (SQLiteRow) throws -> T) throws -> [T] {
        try statement(sql) { statement in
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
}

struct SQLiteRow {
    let statement: OpaquePointer

    private func invalid(_ column: Int32) -> LibraryError {
        .invalidValue(String(cString: sqlite3_column_name(statement, column)))
    }

    func text(_ column: Int32) throws -> String {
        guard sqlite3_column_type(statement, column) == SQLITE_TEXT,
              let bytes = sqlite3_column_text(statement, column),
              let value = String(bytes: UnsafeBufferPointer(
                start: bytes, count: Int(sqlite3_column_bytes(statement, column))
              ), encoding: .utf8) else { throw invalid(column) }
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
            return try LegacyJSON(Data(text(column).utf8))
        } catch {
            throw LibraryError.invalidValue(field)
        }
    }
}
