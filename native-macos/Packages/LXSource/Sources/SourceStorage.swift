import CryptoKit
import Darwin
import Foundation
import LXNetwork
import zlib

public enum SourceStorageError: Error, Equatable, Sendable {
    case invalidFile, invalidScript, invalidCompression, invalidIndex, tooLarge
    case directoryInUse, hostInUse, unsafeDirectory, temporaryFileChanged
    case duplicate(String), notFound, httpStatus(Int)
}

public struct SourceScript: Equatable, Sendable {
    public let id: String
    public let name: String
    public let description: String
    public let version: String
    public let author: String
    public let homepage: String
    public let scriptRevision: String
    public let origin: String?
    /// 旧记录缺失时间时保留未知，单位为 Unix 毫秒。
    public let createdAt: UInt64?
    public internal(set) var enabled: Bool
    public internal(set) var allowShowUpdateAlert: Bool

    var info: HostScriptInfo {
        HostScriptInfo(name: name, description: description, version: version, author: author, homepage: homepage)
    }
}

struct StoredScript: Sendable {
    var metadata: SourceScript
    let script: String

    private static let limits = ["name": 24, "description": 36, "version": 36, "author": 56, "homepage": 1024]

    private static func fields(_ text: String) throws -> [String: String] {
        guard text.utf8.starts(with: "/*".utf8),
              let end = text.utf8.dropFirst(3).firstRange(of: "*/".utf8) else {
            throw SourceStorageError.invalidScript
        }
        let header = String(decoding: text.utf8[..<end.upperBound], as: UTF8.self)
        var fields = [String: String]()
        for line in header.split(whereSeparator: { $0 == "\n" || $0 == "\r\n" }) {
            guard let match = line.wholeMatch(of: /\s?\*\s?@([a-zA-Z0-9_]+)\s(.+)/) else { continue }
            let key = String(match.1)
            guard let limit = limits[key] else { continue }
            let value = match.2.trimmingCharacters(in: .whitespacesAndNewlines)
            fields[key] = value.utf16.count > limit ? String(decoding: value.utf16.prefix(limit), as: UTF16.self) + "..." : value
        }
        return fields
    }

    init(data: Data, origin: String, replacing old: SourceScript?) throws {
        script = try Self.decode(data)
        let fields = try Self.fields(script)
        let now = Date()
        let name = fields["name"] ?? ""
        metadata = SourceScript(id: old?.id ?? "user_api_" + UUID().uuidString,
            name: name.isEmpty ? "user_api_" + now.formatted() : name,
            description: fields["description"] ?? "", version: fields["version"] ?? "",
            author: fields["author"] ?? "", homepage: fields["homepage"] ?? "",
            scriptRevision: Self.revision(script), origin: origin,
            createdAt: old == nil ? UInt64(now.timeIntervalSince1970 * 1000) : old?.createdAt,
            enabled: old?.enabled ?? false, allowShowUpdateAlert: old?.allowShowUpdateAlert ?? true)
    }

    private static func revision(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func decode(_ data: Data, plain: Bool = false) throws -> String {
        guard data.count <= RequestGuard.maxResponseBytes else { throw SourceStorageError.tooLarge }
        let raw: Data
        if !plain, data.starts(with: "gz_".utf8) {
            let encoded = data.dropFirst(3)
            guard let compressed = Data(base64Encoded: encoded), !compressed.isEmpty,
                  compressed.base64EncodedData().elementsEqual(encoded) else { throw SourceStorageError.invalidCompression }
            // 多留一字节区分恰好达限与超限。必须读到校验和，且不能有尾随数据。
            var length = uLongf(HostCommand.scriptLimit + 1)
            var consumed = uLong(compressed.count)
            var output = Data(count: Int(length))
            let status = output.withUnsafeMutableBytes { dest in
                compressed.withUnsafeBytes { src in
                    uncompress2(dest.bindMemory(to: Bytef.self).baseAddress, &length,
                                src.bindMemory(to: Bytef.self).baseAddress, &consumed)
                }
            }
            guard status != Z_BUF_ERROR, length <= HostCommand.scriptLimit else { throw SourceStorageError.tooLarge }
            guard status == Z_OK, consumed == compressed.count else { throw SourceStorageError.invalidCompression }
            output.count = Int(length)
            raw = output
        } else {
            guard data.count <= HostCommand.scriptLimit else { throw SourceStorageError.tooLarge }
            raw = data
        }
        guard let text = String(data: raw, encoding: .utf8), !text.isEmpty else { throw SourceStorageError.invalidScript }
        return text
    }
}

// 保持旧 userApis 的扁平布局。读取时才解压和补元数据，成功提交下一次变更时统一保存原文。
extension StoredScript: Codable {
    private enum CodingKeys: CodingKey {
        case id, name, description, version, author, homepage, scriptRevision, origin, createdAt
        case enabled, allowShowUpdateAlert, script, encoding
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let id = try values.decode(String.self, forKey: .id)
        let raw = try values.decode(String.self, forKey: .script)
        // 无编码字段才沿用旧版前缀探测。新版原文自身也可能以 gz_ 开头。
        if values.contains(.encoding) {
            guard try values.decode(String.self, forKey: .encoding) == "plain" else { throw SourceStorageError.invalidIndex }
            script = try Self.decode(Data(raw.utf8), plain: true)
        } else {
            script = try Self.decode(Data(raw.utf8))
        }
        let version = try values.decodeIfPresent(String.self, forKey: .version)
        let fields = try version == nil ? Self.fields(script) : [:]
        let digest = Self.revision(script)
        let expected = try values.decodeIfPresent(String.self, forKey: .scriptRevision)
        guard expected == nil || expected == digest else { throw SourceStorageError.invalidIndex }
        metadata = try SourceScript(id: id,
            name: values.decodeIfPresent(String.self, forKey: .name) ?? fields["name"] ?? id,
            description: values.decodeIfPresent(String.self, forKey: .description) ?? fields["description"] ?? "",
            version: version ?? fields["version"] ?? "",
            author: values.decodeIfPresent(String.self, forKey: .author) ?? fields["author"] ?? "",
            homepage: values.decodeIfPresent(String.self, forKey: .homepage) ?? fields["homepage"] ?? "",
            scriptRevision: digest, origin: values.decodeIfPresent(String.self, forKey: .origin),
            createdAt: values.decodeIfPresent(UInt64.self, forKey: .createdAt),
            enabled: values.decodeIfPresent(Bool.self, forKey: .enabled) ?? false,
            allowShowUpdateAlert: values.decodeIfPresent(Bool.self, forKey: .allowShowUpdateAlert) ?? false)
        try HostCommand.loadScript(generation: 0, scriptId: id, source: script, info: metadata.info).validate()
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(metadata.id, forKey: .id)
        try values.encode(metadata.name, forKey: .name)
        try values.encode(metadata.description, forKey: .description)
        try values.encode(metadata.version, forKey: .version)
        try values.encode(metadata.author, forKey: .author)
        try values.encode(metadata.homepage, forKey: .homepage)
        try values.encode(metadata.scriptRevision, forKey: .scriptRevision)
        try values.encodeIfPresent(metadata.origin, forKey: .origin)
        try values.encodeIfPresent(metadata.createdAt, forKey: .createdAt)
        try values.encode(metadata.enabled, forKey: .enabled)
        try values.encode(metadata.allowShowUpdateAlert, forKey: .allowShowUpdateAlert)
        try values.encode("plain", forKey: .encoding)
        try values.encode(script, forKey: .script)
    }
}

struct SourceIndex: Codable, Sendable {
    var userApis: [StoredScript] = []
    var generation: UInt64 = 0
    var selected: StoredScript? { userApis.first { $0.metadata.enabled } }

    init() {}

    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        generation = try fields.decodeIfPresent(UInt64.self, forKey: .generation) ?? 0
        var records = try fields.nestedUnkeyedContainer(forKey: .userApis)
        var ids = Set<String>()
        var size = 0
        var selected = false
        while !records.isAtEnd {
            let record = try records.decode(StoredScript.self)
            size += record.script.utf8.count
            guard size <= SourceStorage.indexLimit else { throw SourceStorageError.tooLarge }
            guard ids.insert(record.metadata.id).inserted, !selected || !record.metadata.enabled else {
                throw SourceStorageError.invalidIndex
            }
            selected = selected || record.metadata.enabled
            userApis.append(record)
        }
    }
}

final class SourceStorage: Sendable {
    struct DirectoryID: Hashable, Sendable {
        let device: dev_t
        let inode: ino_t
    }

    let id: DirectoryID
    static let indexLimit = 64 * 1024 * 1024
    private static let filename = "user_api.json"
    private let directory: FileHandle
    private let beforeReplace: @Sendable () throws -> Void

    init(directory url: URL, beforeReplace: @escaping @Sendable () throws -> Void = {}) throws {
        let path = try Self.path(url)
        let parent = (path as NSString).deletingLastPathComponent
        let name = (path as NSString).lastPathComponent
        guard !name.isEmpty, name != ".", name != "..", name != "/" else { throw SourceStorageError.invalidFile }
        let fd = open(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard fd >= 0 else { throw Self.failure() }
        defer { close(fd) }
        guard mkdirat(fd, name, 0o700) == 0 || errno == EEXIST else { throw Self.failure() }
        let handle = openat(fd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard handle >= 0 else { throw Self.failure() }
        let directory = FileHandle(fileDescriptor: handle, closeOnDealloc: true)
        let info = try Self.checkDirectory(directory.fileDescriptor)
        guard flock(directory.fileDescriptor, LOCK_EX | LOCK_NB) == 0 else {
            if errno == EWOULDBLOCK { throw SourceStorageError.directoryInUse }
            throw Self.failure()
        }
        self.directory = directory
        id = DirectoryID(device: info.st_dev, inode: info.st_ino)
        self.beforeReplace = beforeReplace
    }

    private static func checkDirectory(_ fd: Int32) throws -> stat {
        var info = stat()
        guard fstat(fd, &info) == 0 else { throw failure() }
        guard info.st_uid == getuid(), info.st_mode & 0o022 == 0 else { throw SourceStorageError.unsafeDirectory }
        try checkACL(fd)
        return info
    }

    // Darwin 的扩展 ACL 可在 0700 之外授权。保守拒绝任何允许修改的条目，包含可继承权限。
    private static func checkACL(_ fd: Int32) throws {
        guard let acl = acl_get_fd(fd) else {
            if errno == ENOENT { return } // 已打开的描述符上没有扩展 ACL。
            throw failure()
        }
        defer { acl_free(UnsafeMutableRawPointer(acl)) }
        let writes = [ACL_ADD_FILE, ACL_ADD_SUBDIRECTORY, ACL_DELETE, ACL_DELETE_CHILD, ACL_WRITE_ATTRIBUTES,
                      ACL_WRITE_EXTATTRIBUTES, ACL_WRITE_SECURITY, ACL_CHANGE_OWNER]
            .reduce(acl_permset_mask_t(0)) { $0 | acl_permset_mask_t($1.rawValue) }
        var entry: acl_entry_t?
        var cursor = ACL_FIRST_ENTRY
        while acl_get_entry(acl, Int32(cursor.rawValue), &entry) == 0 {
            guard let entry else { throw SourceStorageError.unsafeDirectory }
            var tag = ACL_UNDEFINED_TAG
            var permissions: acl_permset_mask_t = 0
            guard acl_get_tag_type(entry, &tag) == 0, acl_get_permset_mask_np(entry, &permissions) == 0
            else { throw failure() }
            guard tag == ACL_EXTENDED_DENY || (tag == ACL_EXTENDED_ALLOW && permissions & writes == 0)
            else { throw SourceStorageError.unsafeDirectory }
            cursor = ACL_NEXT_ENTRY
        }
        // Darwin 用 EINVAL 表示迭代到末尾。
        guard errno == EINVAL else { throw failure() }
    }

    private static func failure() -> POSIXError { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }

    // 只展开系统固定别名，其他分量由内核在同一次打开时拒绝符号链接。
    private static func path(_ url: URL) throws -> String {
        let path = url.path
        guard url.isFileURL, url.host().map({ $0.isEmpty || $0 == "localhost" }) ?? true,
              path.hasPrefix("/"), !path.utf8.contains(0), !path.split(separator: "/").contains("..")
        else { throw SourceStorageError.invalidFile }
        return path.hasPrefix("/var/") || path.hasPrefix("/tmp/") ? "/private" + path : path
    }

    static func local(_ url: URL) throws -> Data {
        let fd = open(try path(url), O_RDONLY | O_NONBLOCK | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard fd >= 0 else { throw failure() }
        return try read(fd, limit: RequestGuard.maxResponseBytes)
    }

    private static func read(_ fd: Int32, limit: Int) throws -> Data {
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0 else { throw failure() }
        guard info.st_mode & S_IFMT == S_IFREG else { throw SourceStorageError.invalidFile }
        guard info.st_size <= limit else { throw SourceStorageError.tooLarge }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        var data = Data()
        while let chunk = try file.read(upToCount: min(65536, limit + 1 - data.count)), !chunk.isEmpty {
            guard chunk.count <= limit - data.count else { throw SourceStorageError.tooLarge }
            data.append(chunk)
        }
        return data
    }

    func load() throws -> SourceIndex {
        let fd = openat(directory.fileDescriptor, Self.filename, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        if fd < 0 && errno == ENOENT { return SourceIndex() }
        guard fd >= 0 else { throw Self.failure() }
        return try JSONDecoder().decode(SourceIndex.self, from: Self.read(fd, limit: Self.indexLimit))
    }

    func save(_ index: SourceIndex) throws {
        let data = try JSONEncoder().encode(index)
        guard data.count <= Self.indexLimit else { throw SourceStorageError.tooLarge }
        let dir = directory.fileDescriptor
        _ = try Self.checkDirectory(dir)
        let name = ".user_api.\(UUID().uuidString).tmp"
        let fd = openat(dir, name, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Self.failure() }
        defer { close(fd) }
        var original = stat()
        guard fstat(fd, &original) == 0 else { throw Self.failure() }
        func unchanged() throws -> Bool {
            var current = stat()
            guard fstatat(dir, name, &current, AT_SYMLINK_NOFOLLOW) == 0 else {
                if errno == ENOENT { return false }
                throw Self.failure()
            }
            return current.st_mode & S_IFMT == S_IFREG && current.st_dev == original.st_dev &&
                current.st_ino == original.st_ino
        }
        do {
            let file = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
            try file.write(contentsOf: data)
            guard fsync(fd) == 0 else { throw Self.failure() }
            try beforeReplace()
            _ = try Self.checkDirectory(dir)
            // 保持原描述符打开到替换结束，避免路径被移走后原 inode 被复用。
            guard try unchanged() else { throw SourceStorageError.temporaryFileChanged }
            guard renameat(dir, name, dir, Self.filename) == 0 else { throw Self.failure() }
        } catch {
            if try unchanged(), unlinkat(dir, name, 0) != 0, errno != ENOENT { throw Self.failure() }
            throw error
        }
    }
}
