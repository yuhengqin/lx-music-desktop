import Darwin
import Foundation
import LXDomain

/// O_NOFOLLOW_ANY 在同一次 open 中检查所有分量。只展开 macOS 的两个系统别名。
package enum PlayerFiles {
    private static func openChecked(_ url: URL, directory: Bool) throws -> FileHandle {
        let path = url.path(percentEncoded: false)
        let parts = path.split(separator: "/")
        guard url.isFileURL, url.host().map({ $0.isEmpty || $0 == "localhost" }) ?? true,
              path.hasPrefix("/"), !path.utf8.contains(0),
              !parts.contains(".."), !parts.contains(where: { $0.lowercased() == "lx-music-desktop" })
        else { throw ContractError.invalidField("样本路径") }
        let canonical = parts.first == "tmp" || parts.first == "var" ? "/private" + path : path
        let fd = open(canonical, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW_ANY | (directory ? O_DIRECTORY : 0))
        guard fd >= 0 else { throw ContractError.invalidField("样本路径不可访问或包含符号链接") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG)
        else { throw ContractError.invalidField("样本类型") }
        return file
    }

    package static func checkDirectory(_ url: URL) throws {
        try openChecked(url, directory: true).close()
    }

    static func checkFile(_ url: URL) throws {
        try openChecked(url, directory: false).close()
    }

    package static func read(_ url: URL, limit: Int = Int.max) throws -> Data {
        let file = try openChecked(url, directory: false)
        defer { file.closeFile() }
        guard try file.seekToEnd() <= limit else { throw ContractError.invalidField("样本大小") }
        try file.seek(toOffset: 0)
        guard let data = try file.readToEnd(), data.count <= limit else { throw ContractError.invalidField("样本内容") }
        return data
    }
}
