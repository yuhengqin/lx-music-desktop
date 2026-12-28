import Foundation

enum DataDirectory {
    static func prepare(override: String?) throws -> URL {
        let path = override ?? URL.applicationSupportDirectory
            .appending(path: "LXMusicNativeValidation").path(percentEncoded: false)
        var components = path.split(separator: "/").map(String.init)
        guard path.hasPrefix("/"), !components.isEmpty,
              !components.contains("."), !components.contains(".."),
              !components.contains(where: { $0.caseInsensitiveCompare("lx-music-desktop") == .orderedSame })
        else {
            throw DirectoryError("请使用独立的绝对路径，不能含 .、.. 或旧版目录。")
        }

        // macOS 的 /tmp 和 /var 是系统链接。其余路径逐级打开，不跟随符号链接。
        if components.first == "tmp" || components.first == "var" {
            components.insert("private", at: 0)
        }
        var directory = open("/", O_RDONLY | O_DIRECTORY)
        guard directory >= 0 else { throw DirectoryError("无法打开根目录", errno) }
        defer { close(directory) }

        for component in components {
            let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW
            var child = openat(directory, component, flags)
            if child < 0 && errno == ENOENT {
                guard mkdirat(directory, component, 0o700) == 0 || errno == EEXIST else {
                    throw DirectoryError("创建目录失败", errno)
                }
                child = openat(directory, component, flags)
            }
            guard child >= 0 else { throw DirectoryError("无法打开目录，请检查权限或符号链接", errno) }
            close(directory)
            directory = child
        }

        let probe = ".lx-write-\(UUID().uuidString)"
        let file = openat(directory, probe, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard file >= 0 else { throw DirectoryError("目录不可写", errno) }
        defer { close(file) }
        guard unlinkat(directory, probe, 0) == 0 else {
            throw DirectoryError("清理写入探针失败", errno)
        }
        return URL(filePath: path, directoryHint: .isDirectory)
    }

    private struct DirectoryError: Error, CustomStringConvertible {
        let description: String

        init(_ message: String, _ code: Int32? = nil) {
            description = message + (code.map { " (errno=\($0))" } ?? "")
        }
    }
}
