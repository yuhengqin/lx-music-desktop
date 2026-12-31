import Darwin
import Foundation
import LXDomain

/// C02 原型与 SQLite 共用同一套精确匹配规则，首次显式查询才建索引。
package struct PlaylistSearchIndex: Sendable {
    private var storage = ""
    private var offsets = [0]
    private(set) var skippedCount = 0

    package init(prepared data: Data, count: Int) throws {
        guard let string = String(data: data, encoding: .utf8), data.last == 0 else {
            throw ContractError.invalidField("索引编码")
        }
        storage = string
        offsets.reserveCapacity(count + 1)
        try data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { throw ContractError.invalidField("空索引") }
            var start = 0
            while let end = memchr(base + start, 0, bytes.count - start) {
                guard offsets.count <= count else { throw ContractError.invalidField("索引行数") }
                start = base.distance(to: end) + 1
                offsets.append(start)
            }
        }
        guard offsets.count == count + 1 else { throw ContractError.invalidField("索引行数") }
    }

    init(capacity: Int) {
        storage.reserveCapacity(capacity * 104)
        offsets.reserveCapacity(capacity + 1)
    }

    package init(_ rows: [PlaylistPage.Row]) throws {
        self.init(capacity: rows.count)
        for row in rows {
            try append(name: row.name, singer: row.singer, album: row.albumName)
        }
    }

    mutating func append(name: String, singer: String, album: String?) throws {
        if (offsets.count - 1).isMultiple(of: 128) { try Task.checkCancellation() }
        let text = "\(name)\n\(singer)\n\(album ?? "")"
        storage.append(text.lowercased().precomposedStringWithCanonicalMapping)
        // 隔开相邻行的组合字符。行界只由偏移量决定，字段本身也可以含有空字符。
        storage.append("\0")
        offsets.append(storage.utf8.count)
    }

    mutating func skipInvalidRow() throws {
        try Task.checkCancellation()
        storage.append("\0")
        offsets.append(storage.utf8.count)
        skippedCount += 1
    }

    package func matches(_ keyword: String) throws -> [Int] {
        // 两侧统一为 NFC，让预组字符与分解写法具有相同的字节序列。
        var word = keyword.precomposedStringWithCanonicalMapping
        var text = storage
        var matches: [Int] = []
        try text.withUTF8 { buffer in
            try word.withUTF8 { pattern in
                guard let base = buffer.baseAddress, let key = pattern.baseAddress else { return }
                for index in 0..<(offsets.count - 1) {
                    if index.isMultiple(of: 128) { try Task.checkCancellation() }
                    var start = offsets[index]
                    let end = offsets[index + 1] - 1
                    while end - start >= pattern.count,
                          let hit = memmem(base + start, end - start, key, pattern.count) {
                        let offset = UnsafeRawPointer(base).distance(to: hit)
                        let lower = storage.utf8.index(storage.startIndex, offsetBy: offset)
                        let upper = storage.utf8.index(lower, offsetBy: pattern.count)
                        if lower.samePosition(in: storage) != nil && upper.samePosition(in: storage) != nil {
                            matches.append(index)
                            break
                        }
                        // 若命中切开了组合字符（如 İ 小写后的 i 和点），继续查找，保留重叠候选。
                        start = offset + 1
                    }
                }
            }
        }
        return matches
    }
}

/// 只保留文本缓冲区与成员键，搜索结果按需取回当前页的发行和坐标。
package struct LibraryPlaylistSearch: Sendable {
    let listId: String
    let version: String
    let index: PlaylistSearchIndex
    let ids: [String]
    let positions: [Int]

    package var originalCount: Int { ids.count }
    package var skippedCount: Int { index.skippedCount }

    package func row(forOriginalIndex index: Int) -> Int? {
        positions.firstIndex(of: index)
    }
}
