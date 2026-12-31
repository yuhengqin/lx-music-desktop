import Foundation

public enum ContractError: Error, Equatable, Sendable {
    case invalidField(String)
    case invalidJSON(byteOffset: Int)
}

extension String {
    /// 对应旧端的 UTF-8 字段。开头的 U+FEFF 也是正文，不能按带签名的文件读取。
    @inlinable
    package init?<Bytes: Collection>(legacyUTF8 bytes: Bytes) where Bytes.Element == UInt8 {
        if #available(macOS 15, *) {
            self.init(validating: bytes, as: UTF8.self)
        } else {
            self.init(decoding: bytes, as: UTF8.self)
            guard utf8.elementsEqual(bytes) else { return nil }
        }
    }
}

/// 旧版原文与有序视图共用不可变数据。nil 表示键缺省，显式 null 是独立节点。
public struct LegacyJSON: Codable, Hashable, Sendable {
    public struct Member: Sendable {
        public let key: String
        public let value: LegacyJSON
    }

    public enum Value: Sendable {
        case object([Member])
        case array([LegacyJSON])
        case string(String)
        case number(String)
        case boolean(Bool)
        case null
    }

    public let value: Value
    public let bytes: Data

    public subscript(key: String) -> LegacyJSON? {
        guard case .object(let members) = value else { return nil }
        let count = key.utf8.count
        return members.first { $0.key.utf8.count == count && $0.key.utf8.elementsEqual(key.utf8) }?.value
    }

    public init(_ data: Data) throws {
        // 顺序扫描只借用一次缓冲区。节点持有原 Data 的切片，不保留借用的地址。
        value = try data.withUnsafeBytes { buffer in
            var parser = Parser(data: data, buffer: buffer.bindMemory(to: UInt8.self), index: data.startIndex)
            parser.skipWhitespace()
            let parsed = try parser.read(depth: 0).value
            parser.skipWhitespace()
            guard parser.index == data.endIndex else { throw parser.error }
            return parsed
        }
        bytes = data
    }

    private init(value: Value, bytes: Data) {
        self.value = value
        self.bytes = bytes
    }

    public static func == (lhs: Self, rhs: Self) -> Bool { lhs.bytes == rhs.bytes }

    public func hash(into hasher: inout Hasher) { hasher.combine(bytes) }

    // 跨模块传输以 UTF-8 原文字符串封装，写回旧端直接使用 bytes。
    public init(from decoder: any Decoder) throws {
        let text = try decoder.singleValueContainer().decode(String.self)
        try self.init(Data(text.utf8))
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(String(decoding: bytes, as: UTF8.self))
    }

    // 键序、数值拼法与节点范围在 Foundation 转换为字典或数值后都不可恢复。
    private struct Parser {
        let data: Data
        let buffer: UnsafeBufferPointer<UInt8>
        var index: Int
        // Data 切片可从非零下标开始，缓冲区及错误位置均从零计。
        var offset: Int { index - data.startIndex }
        var error: ContractError { .invalidJSON(byteOffset: offset) }
        var next: UInt8? { offset < buffer.count ? buffer[offset] : nil }

        mutating func skipWhitespace() {
            while let byte = next, byte == 32 || byte == 9 || byte == 10 || byte == 13 { index += 1 }
        }

        mutating func take(_ byte: UInt8) -> Bool {
            guard next == byte else { return false }
            index += 1
            return true
        }

        mutating func string() throws -> String {
            let start = index
            guard take(UInt8(ascii: "\"")) else { throw error }
            var escaped = false
            while let byte = next {
                guard byte >= 0x20 else { throw error }
                index += 1
                if byte == UInt8(ascii: "\"") {
                    // 歌单批量读取时，普通键和值只需校验 UTF-8。转义和代理对仍交给系统解码。
                    if escaped { return try JSONDecoder().decode(String.self, from: data[start..<index]) }
                    let begin = start - data.startIndex
                    guard let value = String(legacyUTF8: buffer[(begin + 1)..<(offset - 1)]) else {
                        throw ContractError.invalidJSON(byteOffset: begin)
                    }
                    return value
                }
                if byte == UInt8(ascii: "\\") {
                    guard next != nil else { throw error }
                    escaped = true
                    index += 1
                }
            }
            throw error
        }

        mutating func read(depth: Int) throws -> LegacyJSON {
            guard depth <= 128 else { throw error }
            let start = index
            let value: Value
            if take(UInt8(ascii: "{")) {
                var members: [Member] = []
                var keys = Set<Data>()
                skipWhitespace()
                if !take(UInt8(ascii: "}")) {
                    repeat {
                        skipWhitespace()
                        let key = try string()
                        guard keys.insert(Data(key.utf8)).inserted else { throw error }
                        skipWhitespace()
                        guard take(UInt8(ascii: ":")) else { throw error }
                        skipWhitespace()
                        members.append(Member(key: key, value: try read(depth: depth + 1)))
                        skipWhitespace()
                    } while take(UInt8(ascii: ","))
                    guard take(UInt8(ascii: "}")) else { throw error }
                }
                value = .object(members)
            } else if take(UInt8(ascii: "[")) {
                var elements: [LegacyJSON] = []
                skipWhitespace()
                if !take(UInt8(ascii: "]")) {
                    repeat {
                        skipWhitespace()
                        elements.append(try read(depth: depth + 1))
                        skipWhitespace()
                    } while take(UInt8(ascii: ","))
                    guard take(UInt8(ascii: "]")) else { throw error }
                }
                value = .array(elements)
            } else if next == UInt8(ascii: "\"") {
                value = .string(try string())
            } else {
                while let byte = next, byte > 32, byte != 44, byte != 93, byte != 125 { index += 1 }
                let token = String(decoding: data[start..<index], as: UTF8.self)
                switch token {
                case "true": value = .boolean(true)
                case "false": value = .boolean(false)
                case "null": value = .null
                default:
                    guard token.wholeMatch(of: /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/) != nil
                    else { throw error }
                    value = .number(token)
                }
            }
            return LegacyJSON(value: value, bytes: data[start..<index])
        }
    }
}
