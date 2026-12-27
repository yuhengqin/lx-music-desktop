import Foundation
import zlib

public struct LocalLyrics: Equatable, Sendable {
    public var lyric: String
    public var lxlyric: String?
    public var tlyric: String?
    public var rlyric: String?

    static let limit = 10 * 1024 * 1024

    static func decodeLRC(_ data: Data) -> String? {
        guard data.count < limit else { return nil }
        if data.starts(with: [0xff, 0xfe]) || data.starts(with: [0xfe, 0xff]) {
            guard data.count.isMultiple(of: 2) else { return nil }
            return String(data: data.dropFirst(2), encoding: data.first == 0xff ? .utf16LittleEndian : .utf16BigEndian)
        }
        if data.starts(with: [0xef, 0xbb, 0xbf]) { return String(data: data.dropFirst(3), encoding: .utf8) }
        // 无 BOM 的合法 UTF-8 优先，含 C2 A9 等短歧义串。非法 UTF-8 再按 GB18030 解码。
        let gb = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(
            UInt32(CFStringEncodings.GB_18030_2000.rawValue)))
        return String(data: data, encoding: .utf8) ?? String(data: data, encoding: gb)
    }

    private static func base64(_ field: Substring) -> Data? {
        var bytes = field.utf8.filter { $0 != 9 && $0 != 10 && $0 != 13 && $0 != 32 }
        guard bytes.count % 4 != 1 else { return nil }
        while !bytes.count.isMultiple(of: 4) { bytes.append(61) }
        for i in bytes.indices {
            if bytes[i] == 45 { bytes[i] = 43 }
            if bytes[i] == 95 { bytes[i] = 47 }
        }
        return Data(base64Encoded: Data(bytes))
    }

    public static func parse(_ text: String) throws -> Self {
        guard text.utf8.count < limit else { throw LocalAudioError.lyricsTooLarge }
        let trim = CharacterSet.whitespacesAndNewlines
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        guard let tag = normalized.firstMatch(of: /(?:^|\n\s*)\[awlrc:([^\]]+)\]/.ignoresCase()) else {
            return Self(lyric: text.trimmingCharacters(in: trim))
        }
        var result = Self(lyric: normalized.replacingCharacters(in: tag.range, with: "").trimmingCharacters(in: trim))
        let fields = tag.1.split(separator: ",", maxSplits: 64, omittingEmptySubsequences: false)
        guard fields.count <= 64 else { throw LocalAudioError.lyricsTooLarge }
        for field in fields {
            let parts = field.trimmingCharacters(in: trim).split(separator: ":", maxSplits: 1)
            guard parts.count == 2, let data = base64(parts[1]),
                  let decoded = String(data: data, encoding: .utf8)?.trimmingCharacters(in: trim),
                  decoded.contains(/\[\d+:\d+\.\d+\].+/) else { continue }
            switch parts[0].lowercased() {
            case "lrc": result.lyric = decoded
            case "tlrc": result.tlyric = decoded
            case "rlrc": result.rlyric = decoded
            case "awlrc" where decoded.contains(/\[\d+:\d+\.\d+\]<\d+,\d+>.+/): result.lxlyric = decoded
            default: continue
            }
        }
        return result
    }

    public static func decodeKRC(_ data: Data) throws -> Self {
        guard data.count > 4, data.count < limit, data.starts(with: "krc1".utf8)
        else { throw LocalAudioError.invalidContainer("krc") }
        // src/common/utils/lyricUtils/kg.js 的固定文件格式掩码。
        let mask: [UInt8] = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
                             0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69]
        let compressed = data.dropFirst(4).enumerated().map { $1 ^ mask[$0 % mask.count] }
        var size = uLongf(limit)
        var buffer = [UInt8](repeating: 0, count: limit)
        let status = uncompress(&buffer, &size, compressed, uLong(compressed.count))
        guard status == Z_OK, let text = String(bytes: buffer.prefix(Int(size)), encoding: .utf8) else {
            throw LocalAudioError.failed("KRC 解压或 UTF-8 解码失败，zlib \(status)")
        }
        return try parseKRC(text)
    }

    private static let maxLines = 20_000

    private static func languageTracks(_ encoded: Substring) throws -> [Int: [[String]]] {
        guard encoded.utf8.count <= 1024 * 1024 else { throw LocalAudioError.lyricsTooLarge }
        guard let data = base64(encoded) else { throw LocalAudioError.invalidContainer("language") }
        // 限制 JSON 展开前的结构规模，包括未知类型与畸形项。
        guard data.count(where: { $0 == 44 || $0 == 91 || $0 == 123 }) <= 100_000 else {
            throw LocalAudioError.lyricsTooLarge
        }
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = json["content"] as? [Any] else { throw LocalAudioError.invalidContainer("language") }
        guard items.count <= 16 else { throw LocalAudioError.lyricsTooLarge }
        var tracks: [Int: [[String]]] = [:]
        var remaining = 60_000
        for case let item as [String: Any] in items {
            guard let type = item["type"] as? Int, type == 0 || type == 1,
                  let lines = item["lyricContent"] as? [[String]] else { continue }
            guard lines.count <= maxLines else { throw LocalAudioError.lyricsTooLarge }
            for line in lines {
                remaining -= line.count
                guard remaining >= 0 else { throw LocalAudioError.lyricsTooLarge }
            }
            tracks[type] = lines
        }
        return tracks
    }

    static func parseKRC(_ input: String) throws -> Self {
        guard input.utf8.count < limit else { throw LocalAudioError.lyricsTooLarge }
        // 在正则替换和创建数组之前计数，同一行的重复标签也计入上限。
        var lines = 1, tags = 0
        for byte in input.utf8 {
            if byte == 10 { lines += 1 }
            if byte == 91 || byte == 60 { tags += 1 }
            guard lines <= maxLines, tags <= 100_000 else { throw LocalAudioError.lyricsTooLarge }
        }
        var text = input.replacingOccurrences(of: "\r", with: "")
            .replacing(/^.*\[id:\$\w+\]\n/, with: "")
        var languages: [Int: [[String]]] = [:]
        if let tag = text.firstMatch(of: /\[language:([^\]]+)\]\n?/) {
            languages = try languageTracks(tag.1)
            text.removeSubrange(tag.range)
        }
        var times: [String] = []
        var timed = ""
        for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if index > 0 { timed += "\n" }
            guard let match = line.firstMatch(of: /\[(\d+),\d+\]/) else {
                timed += line
                continue
            }
            guard let ms = Int(match.1) else { throw LocalAudioError.invalidContainer("KRC 时间") }
            let time = String(format: "[%02ld:%02ld.%03ld]", ms / 60000, ms / 1000 % 60, ms % 1000)
            times.append(time)
            timed += line[..<match.range.lowerBound]
            timed += time
            timed += line[match.range.upperBound...]
        }
        let words = decodeEntities(timed.replacing(/<(\d+,\d+),\d+>/) { "<\($0.1)>" })
        let plain = words.replacing(/<\d+,\d+>/, with: "")
        var remaining = limit - words.utf8.count - plain.utf8.count
        guard remaining >= 0 else { throw LocalAudioError.lyricsTooLarge }
        func language(_ type: Int) throws -> String? {
            guard let lines = languages[type] else { return nil }
            var output = ""
            for i in 0..<max(times.count, lines.count) {
                if i > 0 { output += "\n" }
                if i < times.count { output += times[i] }
                if i < lines.count { output += lines[i].joined(separator: i < times.count ? "" : ",") }
                guard output.utf8.count <= remaining else { throw LocalAudioError.lyricsTooLarge }
            }
            remaining -= output.utf8.count
            return decodeEntities(output)
        }
        return try Self(lyric: plain, lxlyric: words, tlyric: language(1), rlyric: language(0))
    }

    private static func decodeEntities(_ text: String) -> String {
        let codes = ["&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">",
                     "&quot;": "\"", "&apos;": "'", "&#039;": "'"]
        return text.replacing(/&(?:nbsp|amp|lt|gt|quot|apos|#039);/) { codes[String($0.0)]! }
    }
}
