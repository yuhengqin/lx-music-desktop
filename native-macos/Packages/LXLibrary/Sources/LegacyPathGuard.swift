import Darwin
import Foundation

public struct LegacyPathGuard: Sendable {
    // 沙盒及隔离测试可重定向进程主目录。另从账户记录取宿主目录，只构造路径，不探测正式库。
    private static let production: Result<Set<String>, LibraryError> = {
        var capacity = max(4096, sysconf(_SC_GETPW_R_SIZE_MAX))
        while capacity <= 1 << 20 {
            var account = passwd()
            var found: UnsafeMutablePointer<passwd>?
            var bytes = [CChar](repeating: 0, count: capacity)
            let result: Result<String, LibraryError> = bytes.withUnsafeMutableBufferPointer { buffer in
                let code = getpwuid_r(getuid(), &account, buffer.baseAddress!, buffer.count, &found)
                guard code == 0 else { return .failure(.file("查询宿主目录", code)) }
                guard let path = found?.pointee.pw_dir, let home = String(validatingCString: path),
                      home.hasPrefix("/") else { return .failure(.invalidPath) }
                return .success(home)
            }
            switch result {
            case .failure(.file(_, ERANGE)): capacity *= 2
            case .failure(let error): return .failure(error)
            case .success(let home):
                var homes = Set([home, NSHomeDirectory()])
                if let env = ProcessInfo.processInfo.environment["HOME"], env.hasPrefix("/") { homes.insert(env) }
                return .success(Set(homes.map { path in
                    let base = "/" + path.split(separator: "/").joined(separator: "/")
                    return (base == "/" ? "" : base) + "/Library/Application Support/lx-music-desktop"
                }))
            }
        }
        return .failure(.file("查询宿主目录", ERANGE))
    }()
    private let additionalProtectedPrefixes: [URL]
    private let allowProtectedSourceRead: Bool

    /// 显式放行仅适用于额外配置的只读样本，正式目录始终禁用。
    public init(additionalProtectedPrefixes: [URL] = [], allowProtectedSourceRead: Bool = false) {
        self.additionalProtectedPrefixes = additionalProtectedPrefixes
        self.allowProtectedSourceRead = allowProtectedSourceRead
    }

    public func validate(source: URL, destination: URL) throws -> (source: URL, destination: URL) {
        let input = try checkedURL(source, writing: false)
        let output = try checkedURL(destination, writing: true)
        guard !destination.hasDirectoryPath else { throw LibraryError.invalidDestination }
        let inputPath = input.path
        let outputPath = output.path
        for suffix in ["", "-wal", "-shm", "-journal"] {
            if outputPath.caseInsensitiveCompare(inputPath + suffix) == .orderedSame {
                throw LibraryError.sourceIsDestination
            }
        }
        if let target = try fileStatus(outputPath) {
            guard target.st_mode & S_IFMT == S_IFREG else { throw LibraryError.invalidDestination }
            if let source = try fileStatus(inputPath), source.st_dev == target.st_dev, source.st_ino == target.st_ino {
                throw LibraryError.sourceIsDestination
            }
        }
        // 不替换带有旧日志的数据库，否则旧帧可能被应用到新快照。
        for suffix in ["-wal", "-shm", "-journal"] where try fileStatus(outputPath + suffix) != nil {
            throw LibraryError.invalidDestination
        }
        let validatedInput = try sourceURL(source)
        return (validatedInput, output)
    }

    func sourceURL(_ source: URL) throws -> URL {
        let file = try checkedURL(source, writing: false)
        for suffix in ["", "-wal", "-shm", "-journal"] {
            guard let info = try fileStatus(file.path + suffix) else {
                if suffix.isEmpty { throw LibraryError.invalidSource }
                continue
            }
            guard info.st_mode & S_IFMT != S_IFLNK, info.st_nlink == 1 else {
                throw LibraryError.protectedPath
            }
            guard info.st_mode & S_IFMT == S_IFREG else {
                throw LibraryError.invalidSource
            }
        }
        return file
    }

    /// 可写库只允许普通目录与独占的普通文件。逐级拒绝软链接，避免沿别名探测正式库。
    func writableDatabaseURL(_ url: URL) throws -> URL {
        let path = try Self.filePath(url)
        try Self.excludeProduction(path)
        guard !url.hasDirectoryPath, path != "/" else { throw LibraryError.invalidDestination }
        var current = ""
        for part in path.split(separator: "/") {
            guard part != ".", part != ".." else { throw LibraryError.invalidPath }
            if current.isEmpty && (part == "var" || part == "tmp") { current = "/private" }
            current += "/" + part
            try Self.excludeProduction(current)
            if let status = try fileStatus(current), status.st_mode & S_IFMT == S_IFLNK {
                throw LibraryError.protectedPath
            }
        }
        let file = try checkedURL(URL(fileURLWithPath: current, isDirectory: false), writing: true)
        for suffix in ["", "-wal", "-shm", "-journal"] {
            guard let status = try fileStatus(file.path + suffix) else { continue }
            guard status.st_mode & S_IFMT != S_IFLNK, status.st_nlink == 1 else { throw LibraryError.protectedPath }
            guard status.st_mode & S_IFMT == S_IFREG else { throw LibraryError.invalidDestination }
            if suffix == "-journal" { throw LibraryError.pendingJournal }
        }
        return file
    }

    func checkedURL(_ url: URL, writing: Bool) throws -> URL {
        let path = try Self.filePath(url)
        try Self.excludeProduction(path)
        let resolved = try Self.resolve(path)
        try Self.excludeProduction(resolved)
        if writing || !allowProtectedSourceRead {
            for prefix in additionalProtectedPrefixes {
                let raw = try Self.filePath(prefix)
                try Self.excludeProduction(raw)
                let canonical = try Self.resolve(raw)
                if Self.contains(raw, path) || Self.contains(canonical, resolved) {
                    throw LibraryError.protectedPath
                }
            }
        }
        return URL(fileURLWithPath: resolved, isDirectory: false)
    }

    private static func filePath(_ url: URL) throws -> String {
        var path = url.path(percentEncoded: false)
        guard url.isFileURL, path.hasPrefix("/"), !path.utf8.contains(0) else { throw LibraryError.invalidPath }
        while path != "/" && path.hasSuffix("/") { path.removeLast() }
        return path
    }

    private static func contains(_ prefix: String, _ path: String) -> Bool {
        let root = prefix.lowercased()
        let file = path.lowercased()
        return root == "/" || file == root || file.hasPrefix(root + "/")
    }

    static func excludeProduction(_ path: String) throws {
        for prefix in try production.get() where contains(prefix, path) || contains("/System/Volumes/Data" + prefix, path) {
            throw LibraryError.protectedPath
        }
    }

    // 不预先折叠 ..，它可能跟在符号链接之后。缺失的末级只允许普通路径分量。
    private static func resolve(_ path: String) throws -> String {
        var parent = path
        var missing = [String]()
        while true {
            if let result = realpath(parent, nil) {
                defer { free(result) }
                guard var resolved = String(validatingCString: result) else { throw LibraryError.invalidPath }
                for name in missing.reversed() {
                    resolved = (resolved == "/" ? "/" : resolved + "/") + name
                }
                return resolved
            }
            guard errno == ENOENT, try fileStatus(parent) == nil,
                  let slash = parent.lastIndex(of: "/") else { throw LibraryError.invalidPath }
            let name = String(parent[parent.index(after: slash)...])
            guard !name.isEmpty, name != ".", name != ".." else { throw LibraryError.invalidPath }
            missing.append(name)
            parent = slash == parent.startIndex ? "/" : String(parent[..<slash])
        }
    }
}

func fileStatus(_ path: String) throws -> stat? {
    var info = stat()
    if lstat(path, &info) == 0 { return info }
    if errno == ENOENT { return nil }
    throw LibraryError.file("检查文件", errno)
}
