import Foundation

// 与 tx/qrcDecode.js 对齐。构建时直接读取仓库协议表，运行时无 JS 依赖。
enum QRC {
    static let initial = [1, 3, 5, 7, 0, 2, 4, 6].flatMap { column in
        (0..<8).reversed().map { $0 * 8 + column }
    }
    static let permutation = [
        15, 6, 19, 20, 28, 11, 27, 16, 0, 14, 22, 25, 4, 17, 30, 9,
        1, 7, 23, 13, 31, 26, 2, 8, 18, 12, 29, 5, 21, 10, 3, 24,
    ]

    // 每四个字节按原插件的小端字序读写。
    static func bit(_ bytes: [UInt8], _ i: Int) -> UInt32 {
        UInt32((bytes[(i / 8) ^ 3] >> (7 - i % 8)) & 1)
    }

    static func schedule(_ offset: Int) -> [[UInt32]] {
        let key = keyBytes[offset..<(offset + 8)].map { UInt8($0) }
        var c = key_perm_c.reduce(UInt32(0)) { ($0 << 1) | bit(key, $1) }
        var d = key_perm_d.reduce(UInt32(0)) { ($0 << 1) | bit(key, $1) }
        return key_rnd_shift.map { shift in
            c = ((c << shift) | (c >> (28 - shift))) & 0xfffffff
            d = ((d << shift) | (d >> (28 - shift))) & 0xfffffff
            var groups = [UInt32](repeating: 0, count: 8)
            for (j, index) in key_compression.enumerated() {
                // 旧版第二半使用 index - 27，含最低补零位。
                let value = j < 24 ? c >> (27 - index) : (d << 4) >> (58 - index)
                groups[j / 6] = (groups[j / 6] << 1) | (value & 1)
            }
            return groups
        }
    }

    static func round(_ state: UInt32, _ key: [UInt32]) -> UInt32 {
        var s: UInt32 = 0
        for i in 0..<8 {
            let shift = 27 - 4 * i
            let bits = shift < 0 ? (state << 1) | (state >> 31) : (state >> shift) | (state << (32 - shift))
            let x = Int((bits & 63) ^ key[i])
            let index = (x & 32) | ((x & 31) >> 1) | ((x & 1) << 4)
            s = (s << 4) | UInt32(sbox[i][index])
        }
        return permutation.reduce(UInt32(0)) { ($0 << 1) | ((s >> (31 - $1)) & 1) }
    }

    static func decrypt(_ hex: String) throws -> Data {
        guard !hex.isEmpty, hex.utf8.count % 16 == 0, hex.utf8.allSatisfy({ $0 < 128 }),
              sbox[1][23] == 15, sbox[3][53] == 10 else { throw Failure("QRC 分组或协议表无效") }
        let stages = [Array(schedule(16).reversed()), schedule(8), Array(schedule(0).reversed())]
        var bytes = Data()
        var cursor = hex.startIndex
        while cursor < hex.endIndex {
            var block = [UInt8]()
            for _ in 0..<8 {
                let next = hex.index(cursor, offsetBy: 2)
                guard let byte = UInt8(hex[cursor..<next], radix: 16) else { throw Failure("密文编码错误") }
                block.append(byte)
                cursor = next
            }
            // 相邻两级的逆置换与初始置换互消。
            var left = initial.prefix(32).reduce(UInt32(0)) { ($0 << 1) | bit(block, $1) }
            var right = initial.suffix(32).reduce(UInt32(0)) { ($0 << 1) | bit(block, $1) }
            for stage in stages {
                for key in stage { (left, right) = (right, left ^ round(right, key)) }
                swap(&left, &right)
            }
            var output = [UInt8](repeating: 0, count: 8)
            for (i, position) in initial.enumerated() {
                let value = ((i < 32 ? left : right) >> (31 - i % 32)) & 1
                output[(position / 8) ^ 3] |= UInt8(value) << (7 - position % 8)
            }
            bytes.append(contentsOf: output)
        }
        return bytes
    }

    static func parse(_ hex: String) throws -> Object {
        let data = try decrypt(hex)
        let xml = try unpack(data)
        guard let start = xml.range(of: "LyricContent=\"")?.upperBound,
              let end = xml.range(of: "\"/>", range: start..<xml.endIndex)?.lowerBound else {
            throw Failure("缺少 QRC 歌词属性")
        }
        var plain = [String](), timed = [String]()
        for raw in xml[start..<end].split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("[offset") { plain.append(line); timed.append(line); continue }
            guard let header = line.prefixMatch(of: /^\[([0-9]+),[0-9]+\]/),
                  let ms = Int(header.1) else {
                if line.contains(/^\[[0-9:.]+\]/) { plain.append(line) }
                continue
            }
            let stamp = String(format: "[%02ld:%02ld.%03ld]", ms / 60000, ms / 1000 % 60, ms % 1000)
            let words = line[header.range.upperBound...]
            let pattern = /\(([0-9]+),([0-9]+)\)/
            plain.append(stamp + words.replacing(pattern, with: ""))
            var cursor = words.startIndex, result = ""
            for match in words.matches(of: pattern) {
                guard let time = Int(match.1) else { throw Failure("字时间越界") }
                result += "<\(max(0, time - ms)),\(match.2)>" + words[cursor..<match.range.lowerBound]
                cursor = match.range.upperBound
            }
            if !result.isEmpty { timed.append(stamp + result) }
        }
        return ["packed": data.hex, "xml": xml, "lyric": plain.joined(separator: "\n"),
                "lxlyric": timed.joined(separator: "\n"), "tlyric": "", "rlyric": ""]
    }
}
